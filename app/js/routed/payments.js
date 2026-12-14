/*
Routed payments, version 1 (TIP-7): paying someone who isn't a friend by
passing IOUs along a route of friends, all-or-nothing.

One state machine covers the three roles a device can have in a payment:

  payer         makes the header and a one-time commit key, signs its leg to
                the first hop and sends routed_propose. When the payee's
                ready proof arrives before its deadline, it signs the commit
                and sends it two ways: to the first hop, and straight to the
                payee. On a decline or its deadline it signs a cancel instead.
  intermediary  checks the incoming leg and both of its edges' capacity
                (reservations.js), holds the amount on both, signs its own
                leg onward and passes the proposal on. Signs automatically,
                within the trust limits it already agreed.
  payee         opens the sealed endpoint record (who paid, for what),
                accepts and answers with routed_ready.

Every node that learns a valid commit appends its legs, with the commit, to
its ledger, releases its holds and passes the commit to its other neighbour
through the outbox. A commit beats a cancel, even one that came first. Legs
are only ever stored binding, so the ledger never holds a half-made payment.

In-flight payments live in `state.routed_payments`, persisted, so a reload
keeps the holds. A sweep handles deadlines: the payer cancels at its own; a
signed node asks its neighbours (routed_status) after its deadline plus a
grace period, then releases what it passed on. What it was given (its
incoming edge) stays held until a commit or cancel arrives, because a node
can't tell whether the friend before it is the payer, whose credit must stay
held (TIP-7 §Deadline).

Messages travel through the routing transport (routing/index.js), which the
realtime client sets. Failures are written to the routed log (log.js).
@category command
*/

import { loadState, persistAndBuildView } from "../app-state.js";
import { hasUser } from "../state-utils.js";
import { MessageType, ReceiptResult } from "../peer/messages.js";
import { queuePeerMessage } from "../peer/outbox.js";
import { signTallyMessage, verifyTallyAuthorship } from "../peer/authorship.js";
import { createKeyProviderFromState } from "../crypto/key-provider.js";
import { encrypt as nip44Encrypt } from "../crypto/nip44.js";
import { normalizePublicKeyHex } from "../utils/nostr-keys.js";
import { isAcceptedFriendshipStatus } from "../utils/friendships.js";
import { getMainRelayUrl } from "../utils/relay-url.js";
import { SignerType } from "../models/data-model.js";
import { appendLedgerEntry, hasValidLedgerValues, mergeSyncedLedgerEntries } from "../ledger.js";
import { formatAmount } from "../money.js";
import { findRoutes, getRoute, getRoutingTransport, registerPurpose, subscribeRoutingEvents } from "../routing/index.js";
import { showNotification } from "../ui/notifications.js";
import { showLocalOsNotification } from "../notify/local-os-notification.js";
import {
  GRACE_MS,
  Outcome,
  RECORD_VERSION,
  ROUTED_TTL_MS,
  createCommitKey,
  createPaymentId,
  endpointId,
  isValidHeader,
  readyCore,
  signLeg,
  signOutcome,
  verifyLeg,
  verifyOutcome,
  verifyReady,
} from "./core.js";
import { Direction, getCapacityIn, getCapacityOut } from "./reservations.js";
import { logRoutedEvent } from "./log.js";
import { describeSearch } from "./search-log.js";

export const PAY_PURPOSE = "pay";

export const Role = Object.freeze({ PAYER: "payer", INTERMEDIARY: "intermediary", PAYEE: "payee" });

export const Status = Object.freeze({
  PROPOSED: "proposed",
  COMMITTED: "committed",
  CANCELLED: "cancelled",
  DECLINED: "declined",
  EXPIRED: "expired",
});

export const DeclineReason = Object.freeze({
  INSUFFICIENT_CAPACITY: "insufficient_capacity",
  PEER_OFFLINE: "peer_offline",
  EXPIRED: "expired",
  UNKNOWN_ROUTE: "unknown_route",
  DECLINED: "declined",
});

/** After asking its neighbours, a node waits this long for an answer. */
const STATUS_WAIT_MS = 5 * 1000;
/** A node still holding credit asks again this often while it gets no answer. */
const STATUS_REPEAT_MS = 30 * 1000;
/** Finished payments are kept this long, so a late commit still finds its legs. */
const KEEP_FINISHED_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 1000;

const ROUTED_MESSAGE_TYPES = new Set([
  MessageType.ROUTED_PROPOSE,
  MessageType.ROUTED_DECLINE,
  MessageType.ROUTED_READY,
  MessageType.ROUTED_COMMIT,
  MessageType.ROUTED_CANCEL,
  MessageType.ROUTED_STATUS,
  MessageType.ROUTED_RECEIVED,
]);
export const isRoutedMessageType = (type) => ROUTED_MESSAGE_TYPES.has(type);

const ROUTED_RECORD_TYPES = new Set([MessageType.ROUTED_LEG, MessageType.ROUTED_PAYMENT]);
export const isRoutedRecordType = (type) => ROUTED_RECORD_TYPES.has(type);

// ---------------------------------------------------------------------------
// The "pay" purpose (TIP-15 §Trust on every hop)
// ---------------------------------------------------------------------------

const isLocalSigner = (state) => createKeyProviderFromState(state)?.type === SignerType.LOCAL;

registerPurpose(PAY_PURPOSE, {
  // A search enters through an edge only if the friend can come to owe this
  // user the amount, and only on an app that can sign without asking (TIP-7
  // §External signers).
  canEnter: (fromFriend, query, state) =>
    isLocalSigner(state) && getCapacityIn(state, fromFriend, query.currency) >= query.amount,
  // The payer runs no check: paying is a decision made by hand, and the first
  // hop checks the payer's edge. Every other node checks its outgoing edge.
  canLeave: (toFriend, query, state, /** @type {{ isOrigin?: boolean }} */ { isOrigin } = {}) =>
    isOrigin || getCapacityOut(state, toFriend, query.currency) >= query.amount,
});

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

// Every change to routed payments runs one at a time, so a message, the
// sweep and the payer's command never interleave their reads and writes.
/** @type {Promise<any>} */
let chain = Promise.resolve();
/**
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
const serially = (task) => {
  const run = chain.then(task);
  chain = run.catch(() => {});
  return run;
};

// Load the state, let `work` change it and register what to do once it is
// saved (send, notify); save only if `work` marked it changed. The follow-ups
// run after the lock is released, so one may start another change.
/**
 * @template T
 * @param {(state: any, ctx: { changed: () => void, later: (effect: () => any) => void }) => Promise<T>} work
 * @returns {Promise<T | null>}
 */
const withState = async (work) => {
  const effects = [];
  const result = await serially(async () => {
    const state = await loadState();
    if (!hasUser(state)) return null;
    state.routed_payments = Array.isArray(state.routed_payments) ? state.routed_payments : [];
    let dirty = false;
    const ctx = {
      changed: () => {
        dirty = true;
      },
      later: (effect) => {
        effects.push(effect);
      },
    };
    const value = await work(state, ctx);
    if (dirty) await persistAndBuildView(state);
    return value;
  });
  for (const effect of effects) {
    try {
      await effect();
    } catch (error) {
      console.warn("[Routed] follow-up failed", error);
    }
  }
  return result;
};

const sendNow = async (toUserId, type, payload) => {
  const transport = getRoutingTransport();
  if (!transport || !toUserId) return false;
  try {
    return Boolean(await transport.send(toUserId, type, payload));
  } catch {
    return false;
  }
};

const isOnline = (userId) => Boolean(userId && getRoutingTransport()?.isOnline(userId));
// Messages reach every device of this user, but a payment lives on one.
const hasOtherOwnDevice = () => Boolean(getRoutingTransport()?.hasOtherOwnDevice?.());

const listeners = new Set();
/** Called with a payment's public view whenever it changes. Returns an unsubscribe. */
export const subscribeRoutedPayments = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const publicView = (payment) => ({
  id: payment.id,
  role: payment.role,
  status: payment.status,
  stage: payment.stage,
  reason: payment.reason || "",
  amount: payment.header.amount,
  currency: payment.header.currency,
  legs: payment.legs || 0,
  received: Boolean(payment.received),
  late: Boolean(payment.late),
  payee_id: payment.payee_id || "",
  payee_name: payment.payee_name || "",
  first_hop: payment.role === Role.PAYER ? payment.next : "",
});

const emit = (payment) => {
  const view = publicView(payment);
  listeners.forEach((listener) => {
    try {
      listener(view);
    } catch {
      // A listener's failure is its own.
    }
  });
};

const findPayment = (state, id) =>
  typeof id === "string" ? state.routed_payments.find((payment) => payment.id === id) : undefined;

const nameOf = (state, userId) => {
  if (!userId) return "someone";
  const friend = (state.user.friends || []).find((candidate) => candidate.person_id === userId);
  return state.contacts?.[userId]?.name || friend?.person_name || "someone";
};

const acceptedFriend = (state, userId) => {
  const friend = (state.user.friends || []).find((candidate) => candidate.person_id === userId);
  return friend && isAcceptedFriendshipStatus(friend.friendship_status) ? friend : null;
};

const amountText = (payment) => formatAmount(payment.header.amount, payment.header.currency);

const isActive = (payment) =>
  !payment.commit &&
  !payment.cancel &&
  (payment.status === Status.PROPOSED || (Array.isArray(payment.held) && payment.held.length > 0));

// Store a signed message as a ledger entry, once.
const appendOnce = (state, message, commit = null) => {
  if (!message?.id || state.ledger.some((entry) => entry.id === message.id)) return false;
  appendLedgerEntry(state, {
    id: message.id,
    type: message.type,
    fromUserId: message.from_user_id,
    toUserId: message.to_user_id,
    payload: message.payload,
    authorship: message.authorship,
    originatedAt: message.created_at,
    commit,
  });
  return true;
};

const relaysOf = (state) =>
  Array.from(new Set([getMainRelayUrl(), ...(Array.isArray(state.relays) ? state.relays : [])].filter(Boolean)));

// ---------------------------------------------------------------------------
// Failure log
// ---------------------------------------------------------------------------

const REASON_TEXT = {
  [DeclineReason.INSUFFICIENT_CAPACITY]: "not enough trust along the route",
  [DeclineReason.PEER_OFFLINE]: "someone on the route was offline",
  [DeclineReason.EXPIRED]: "no answer in time",
  [DeclineReason.UNKNOWN_ROUTE]: "the route was no longer known",
  [DeclineReason.DECLINED]: "declined",
  no_route: "no route with enough trust",
  route_expired: "the route expired before paying; search again",
  abandoned: "cancelled",
};

const reasonText = (reason) => REASON_TEXT[reason] || reason || "unknown reason";

/** A decline or failure reason in words, for the payer's screen. */
export const describeRoutedReason = (reason) => reasonText(reason);

const describeFailure = (state, payment, reason) => {
  const amount = amountText(payment);
  if (payment.role === Role.PAYER) {
    const via = payment.next ? ` (reported through ${nameOf(state, payment.next)})` : "";
    return `Payment of ${amount} to ${payment.payee_name || "someone"} failed: ${reasonText(reason)}${
      reason === DeclineReason.INSUFFICIENT_CAPACITY || reason === DeclineReason.PEER_OFFLINE ? via : ""
    }`;
  }
  if (payment.role === Role.PAYEE) {
    return `A routed payment of ${amount} to you via ${nameOf(state, payment.prev)} didn't arrive: ${reasonText(reason)}`;
  }
  return `A routed payment of ${amount} from ${nameOf(state, payment.prev)} to ${nameOf(
    state,
    payment.next
  )} didn't go through: ${reasonText(reason)}`;
};

const logFailure = (state, payment, reason) =>
  logRoutedEvent({
    paymentId: payment.id,
    role: payment.role,
    stage: payment.stage || "propose",
    reason,
    text: describeFailure(state, payment, reason),
  });

// A step that went as planned, or a message this device ignored. With the
// failures, these let a payment be followed device by device on the Logs page.
const trace = (payment, reason, text, role = payment?.role || "unknown") =>
  logRoutedEvent({
    paymentId: typeof payment === "string" ? payment : payment?.id || "",
    role,
    stage: payment?.stage || "propose",
    reason,
    text,
  });

const shortId = (userId) => (typeof userId === "string" ? `${userId.slice(0, 12)}…` : "someone");

// ---------------------------------------------------------------------------
// Payer
// ---------------------------------------------------------------------------

/**
 * Ask routing for a "pay" route to `payeeId` that can carry the amount (whole
 * smallest units). Resolves to `{ route_id, first_hop, legs, asked }` (asked:
 * how many friends the search went to), or null.
 */
export const findPaymentRoute = async ({ payeeId, payeeName = "", amount, currency }) => {
  // The search's own report (whom it asked, who was offline) goes in the log.
  /** @type {any} */
  let searched = null;
  const stop = subscribeRoutingEvents((event) => {
    if (event?.kind === "searched" && event.target === payeeId && event.purpose === PAY_PURPOSE) searched = event;
  });
  let routes = [];
  try {
    routes = await findRoutes({ purpose: PAY_PURPOSE, target: payeeId, amount, currency });
  } finally {
    stop();
  }
  const state = await loadState();
  logRoutedEvent({
    paymentId: "",
    role: Role.PAYER,
    stage: "route",
    reason: routes.length > 0 ? "route_found" : "no_route",
    text:
      searched && hasUser(state)
        ? describeSearch(state, searched, payeeName)
        : routes.length > 0
        ? `Route search to ${payeeName || "the payee"} for ${formatAmount(amount, currency)}: route found.`
        : `No route to ${payeeName || "the payee"} with enough trust for ${formatAmount(amount, currency)}: nobody to ask (not connected?).`,
  });
  // How many friends the search went to, for the payer's progress lines.
  return routes[0] ? { ...routes[0], asked: searched?.asked.length ?? 0 } : null;
};

/**
 * Pay `payeeId` along `route` (from findPaymentRoute). Resolves to
 * `{ id }` once the proposal is on its way, or `{ error }`. Progress arrives
 * through subscribeRoutedPayments.
 */
export const startRoutedPayment = ({ payeeId, payeeName = "", amount, currency, note = "", route }) =>
  withState(async (state, ctx) => {
    const myId = state.user.id;
    const keyProvider = createKeyProviderFromState(state);
    if (!keyProvider || !route?.first_hop || !payeeId || payeeId === myId) return { error: "invalid" };
    if (!Number.isSafeInteger(amount) || amount <= 0) return { error: "invalid" };

    const known = getRoute(route.route_id);
    if (!known || known.next !== route.first_hop) {
      logRoutedEvent({
        paymentId: "",
        role: Role.PAYER,
        stage: "route",
        reason: "route_expired",
        text: `Payment of ${formatAmount(amount, currency)} to ${payeeName || "the payee"} failed: ${reasonText("route_expired")}`,
      });
      return { error: "route_expired" };
    }

    const id = createPaymentId();
    const commitKey = createCommitKey();
    const trimmedNote = typeof note === "string" ? note.trim() : "";

    // The endpoint record: who paid whom, for what. Only the payee can read
    // it, sealed with the commit key to the payee's key.
    const endpointCore = {
      id: endpointId(id),
      type: MessageType.ROUTED_PAYMENT,
      from_user_id: myId,
      to_user_id: payeeId,
      created_at: new Date().toISOString(),
      payload: {
        v: RECORD_VERSION,
        header_id: id,
        amount,
        currency,
        note: trimmedNote,
        payer_name: state.user.name || "",
        payee_name: payeeName,
      },
    };
    const endpoint = { ...endpointCore, authorship: await signTallyMessage(endpointCore, keyProvider) };
    const sealed = nip44Encrypt(JSON.stringify(endpoint), {
      privateKeyHex: commitKey.secretHex,
      peerPublicKeyHex: normalizePublicKeyHex(payeeId),
    });

    const header = { id, amount, currency, ttl_ms: ROUTED_TTL_MS, commit_key: commitKey.publicHex, sealed };
    const leg = await signLeg({ header, fromUserId: myId, toUserId: route.first_hop, keyProvider });
    const now = Date.now();
    const payment = {
      id,
      role: Role.PAYER,
      header,
      status: Status.PROPOSED,
      stage: "propose",
      first_seen_at: now,
      deadline_at: now + header.ttl_ms,
      updated_at: now,
      prev: null,
      next: route.first_hop,
      route_id: route.route_id,
      legs: route.legs,
      in_leg: null,
      out_leg: leg,
      // The payer's own credit at the first hop: shown as held until the
      // commit or cancel.
      held: [{ friend_id: route.first_hop, direction: Direction.OUT, currency, amount }],
      commit: null,
      cancel: null,
      late: false,
      commit_secret: commitKey.secretHex,
      payee_id: payeeId,
      payee_name: payeeName,
      note: trimmedNote,
      endpoint,
      received: false,
    };
    state.routed_payments.push(payment);
    ctx.changed();
    ctx.later(async () => {
      emit(payment);
      ensureSweeping();
      const sent = await sendNow(route.first_hop, MessageType.ROUTED_PROPOSE, {
        route_id: route.route_id,
        header,
        leg,
      });
      if (!sent) {
        await abandonPayment(id, DeclineReason.PEER_OFFLINE);
        return;
      }
      trace(payment, "proposed", `Paying ${payeeName || "the payee"} ${amountText(payment)}: proposal sent to ${nameOf(state, route.first_hop)}, waiting for ${payeeName || "the payee"} to answer.`);
    });
    return { id };
  });

// Sign and send the cancel. Mutates `payment`; the caller saves.
const cancelAsPayer = async (state, ctx, payment, reason) => {
  if (payment.commit || payment.cancel || !payment.commit_secret) return;
  const cancel = { ...(await signOutcome(payment.header, Outcome.CANCEL, payment.commit_secret)), reason };
  payment.cancel = cancel;
  payment.status = reason === DeclineReason.EXPIRED ? Status.EXPIRED : reason === "abandoned" ? Status.CANCELLED : Status.DECLINED;
  payment.reason = reason;
  payment.held = [];
  payment.updated_at = Date.now();
  delete payment.commit_secret;
  const payload = { header: payment.header, cancel };
  await queuePeerMessage(state, { toUserId: payment.next, type: MessageType.ROUTED_CANCEL, payload });
  logFailure(state, payment, reason);
  ctx.changed();
  ctx.later(async () => {
    emit(payment);
    await sendNow(payment.next, MessageType.ROUTED_CANCEL, payload);
    await sendNow(payment.payee_id, MessageType.ROUTED_CANCEL, payload);
  });
};

/** The payer gives up on a payment that hasn't committed (`reason` for the log). */
export const abandonPayment = (id, reason = "abandoned") =>
  withState(async (state, ctx) => {
    const payment = findPayment(state, id);
    if (payment?.role === Role.PAYER) await cancelAsPayer(state, ctx, payment, reason);
  });

// Sign the commit, store the payer's leg and the endpoint record, and send
// the commit to the first hop (outbox) and straight to the payee.
const commitAsPayer = async (state, ctx, payment) => {
  const commit = await signOutcome(payment.header, Outcome.COMMIT, payment.commit_secret);
  payment.commit = commit;
  payment.status = Status.COMMITTED;
  payment.stage = "commit";
  payment.held = [];
  payment.updated_at = Date.now();
  delete payment.commit_secret;
  appendOnce(state, payment.out_leg, commit);
  appendOnce(state, payment.endpoint);
  const payload = { header: payment.header, commit };
  await queuePeerMessage(state, { toUserId: payment.next, type: MessageType.ROUTED_COMMIT, payload });
  ctx.changed();
  ctx.later(async () => {
    emit(payment);
    await sendNow(payment.next, MessageType.ROUTED_COMMIT, payload);
    await sendNow(payment.payee_id, MessageType.ROUTED_COMMIT, payload);
  });
};

// ---------------------------------------------------------------------------
// Proposals: intermediary and payee
// ---------------------------------------------------------------------------

// The endpoint record, if this user is the payee: sealed to its key with the
// commit key, signed by the payer, and naming this payment.
const openSealed = async (state, header) => {
  const keyProvider = createKeyProviderFromState(state);
  if (!keyProvider) return null;
  let endpoint;
  try {
    endpoint = JSON.parse(await keyProvider.nip44Decrypt(header.commit_key, header.sealed));
  } catch {
    return null;
  }
  const payload = endpoint?.payload || {};
  const fits =
    endpoint?.type === MessageType.ROUTED_PAYMENT &&
    endpoint.to_user_id === state.user.id &&
    typeof endpoint.from_user_id === "string" &&
    endpoint.from_user_id !== state.user.id &&
    endpoint.id === endpointId(header.id) &&
    payload.header_id === header.id &&
    payload.amount === header.amount &&
    payload.currency === header.currency &&
    hasValidLedgerValues(endpoint);
  if (!fits || !(await verifyTallyAuthorship(endpoint))) return null;
  return endpoint;
};

const proposeAsIntermediary = async (state, ctx, { from, route, routeId, header, leg }) => {
  const myId = state.user.id;
  const next = route.next;
  const decline = (reason) =>
    ctx.later(() => sendNow(from, MessageType.ROUTED_DECLINE, { id: header.id, reason }));

  if (!isLocalSigner(state)) return decline(DeclineReason.DECLINED);
  if (
    getCapacityIn(state, from, header.currency) < header.amount ||
    getCapacityOut(state, next, header.currency) < header.amount
  ) {
    return decline(DeclineReason.INSUFFICIENT_CAPACITY);
  }
  if (!acceptedFriend(state, next) || !isOnline(next)) return decline(DeclineReason.PEER_OFFLINE);

  const keyProvider = createKeyProviderFromState(state);
  const outLeg = await signLeg({ header, fromUserId: myId, toUserId: next, keyProvider });
  const now = Date.now();
  const payment = {
    id: header.id,
    role: Role.INTERMEDIARY,
    header,
    status: Status.PROPOSED,
    stage: "propose",
    first_seen_at: now,
    deadline_at: now + header.ttl_ms,
    updated_at: now,
    prev: from,
    next,
    route_id: routeId,
    in_leg: leg,
    out_leg: outLeg,
    held: [
      { friend_id: from, direction: Direction.IN, currency: header.currency, amount: header.amount },
      { friend_id: next, direction: Direction.OUT, currency: header.currency, amount: header.amount },
    ],
    commit: null,
    cancel: null,
    late: false,
    status_asked_at: 0,
  };
  state.routed_payments.push(payment);
  ctx.changed();
  ctx.later(async () => {
    ensureSweeping();
    const sent = await sendNow(next, MessageType.ROUTED_PROPOSE, { route_id: routeId, header, leg: outLeg });
    if (!sent) {
      await failIntermediary(header.id, next, DeclineReason.PEER_OFFLINE);
      return;
    }
    trace(payment, "passed_on", `${amountText(payment)} from ${nameOf(state, from)} passing through you: proposal passed on to ${nameOf(state, next)}.`);
  });
};

const proposeAsPayee = async (state, ctx, { from, header, leg, endpoint }) => {
  const myId = state.user.id;
  const payerId = endpoint.from_user_id;
  const now = Date.now();
  const payment = {
    id: header.id,
    role: Role.PAYEE,
    header,
    status: Status.PROPOSED,
    stage: "ready",
    first_seen_at: now,
    deadline_at: now + header.ttl_ms,
    updated_at: now,
    prev: from,
    next: null,
    in_leg: leg,
    out_leg: null,
    held: [],
    commit: null,
    cancel: null,
    late: false,
    status_asked_at: 0,
    payer_id: payerId,
    endpoint,
  };
  state.routed_payments.push(payment);
  ctx.changed();

  // The payee accepts automatically: the IOU it receives comes from a friend.
  const keyProvider = createKeyProviderFromState(state);
  const createdAt = new Date().toISOString();
  const core = await readyCore({ header, payeeId: myId, payerId, createdAt });
  const ready = { created_at: createdAt, authorship: await signTallyMessage(core, keyProvider) };
  const payload = { id: header.id, ready, relays: relaysOf(state) };
  ctx.later(async () => {
    ensureSweeping();
    const viaFriend = await sendNow(from, MessageType.ROUTED_READY, payload);
    const direct = await sendNow(payerId, MessageType.ROUTED_READY, payload);
    const payerName = endpoint.payload?.payer_name || nameOf(state, payerId);
    const how = (ok) => (ok ? "sent" : "couldn't send");
    trace(payment, "ready_sent", `${amountText(payment)} from ${payerName} on the way via ${nameOf(state, from)}: accepted. Answer ${how(viaFriend)} back via ${nameOf(state, from)}, ${how(direct)} straight to ${payerName}.`);
  });
};

const onPropose = async (state, ctx, from, payload) => {
  const { route_id: routeId, header, leg } = payload;
  if (!isValidHeader(header)) {
    trace(header?.id || "", "ignored", `Ignored a payment proposal from ${nameOf(state, from)}: it isn't well formed (another app version?).`);
    return;
  }
  if (findPayment(state, header.id)) return;
  if (!acceptedFriend(state, from)) {
    trace(header.id, "ignored", `Ignored a payment proposal from ${shortId(from)}: not an accepted friend on this device.`);
    return;
  }
  const decline = (reason) =>
    ctx.later(() => sendNow(from, MessageType.ROUTED_DECLINE, { id: header.id, reason }));
  if (!(await verifyLeg(leg, { header, fromUserId: from, toUserId: state.user.id }))) {
    trace(header.id, "declined", `Declined a payment proposal from ${nameOf(state, from)}: its IOU's signature didn't check out.`);
    decline(DeclineReason.DECLINED);
    return;
  }
  const route = typeof routeId === "string" ? getRoute(routeId) : null;
  if (route && route.previous === from && route.next) {
    await proposeAsIntermediary(state, ctx, { from, route, routeId, header, leg });
    return;
  }
  // Not a route this node is on: the end of it, if the sealed record opens.
  const endpoint = await openSealed(state, header);
  if (endpoint) {
    await proposeAsPayee(state, ctx, { from, header, leg, endpoint });
    return;
  }
  // Another device of this user may hold the route: it answers, not this one.
  if (hasOtherOwnDevice()) return;
  trace(header.id, "unknown_route", `Declined a payment proposal from ${nameOf(state, from)}: it names no route through this device and isn't addressed to you (the route was forgotten after a reload or after a minute).`);
  decline(DeclineReason.UNKNOWN_ROUTE);
};

// An intermediary that couldn't pass the proposal on: release and decline.
const failIntermediary = (id, from, reason) =>
  withState(async (state, ctx) => {
    const payment = findPayment(state, id);
    if (!payment || payment.role !== Role.INTERMEDIARY || payment.next !== from) return;
    if (payment.commit || payment.cancel || payment.status !== Status.PROPOSED) return;
    payment.status = Status.DECLINED;
    payment.reason = reason;
    payment.held = [];
    payment.updated_at = Date.now();
    logFailure(state, payment, reason);
    ctx.changed();
    ctx.later(() => sendNow(payment.prev, MessageType.ROUTED_DECLINE, { id, reason }));
  });

// ---------------------------------------------------------------------------
// Replies travelling back, and outcomes
// ---------------------------------------------------------------------------

const onDecline = async (state, ctx, from, { id, reason }) => {
  const payment = findPayment(state, id);
  if (!payment || payment.next !== from) return;
  if (payment.commit || payment.cancel || payment.status !== Status.PROPOSED) return;
  const why = typeof reason === "string" && reason ? reason : DeclineReason.DECLINED;
  if (payment.role === Role.PAYER) {
    await cancelAsPayer(state, ctx, payment, why);
    return;
  }
  payment.status = Status.DECLINED;
  payment.reason = why;
  payment.held = [];
  payment.updated_at = Date.now();
  logFailure(state, payment, why);
  ctx.changed();
  ctx.later(() => sendNow(payment.prev, MessageType.ROUTED_DECLINE, { id, reason: why }));
};

const onReady = async (state, ctx, from, payload) => {
  const payment = findPayment(state, payload.id);
  if (!payment || payment.commit || payment.cancel) return;
  if (payment.role === Role.INTERMEDIARY) {
    if (from !== payment.next || payment.ready_passed) return;
    payment.ready_passed = true;
    ctx.changed();
    ctx.later(async () => {
      const sent = await sendNow(payment.prev, MessageType.ROUTED_READY, payload);
      trace(payment, "ready_passed", `The payee's answer to ${amountText(payment)} ${sent ? "passed back" : "couldn't be passed back"} to ${nameOf(state, payment.prev)}.`);
    });
    return;
  }
  if (payment.role !== Role.PAYER || payment.status !== Status.PROPOSED) return;
  if (from !== payment.next && from !== payment.payee_id) return;
  const valid = await verifyReady({
    header: payment.header,
    payeeId: payment.payee_id,
    payerId: state.user.id,
    ready: payload.ready,
  });
  if (!valid) {
    trace(payment, "ignored", `An answer to ${amountText(payment)} came from ${nameOf(state, from)}, but its signature didn't check out.`);
    return;
  }
  if (Date.now() > payment.deadline_at) {
    await cancelAsPayer(state, ctx, payment, DeclineReason.EXPIRED);
    return;
  }
  const how = from === payment.next ? `via ${nameOf(state, from)}` : "straight from them";
  const afterS = ((Date.now() - payment.first_seen_at) / 1000).toFixed(1);
  trace(payment, "ready", `${payment.payee_name || "The payee"} accepted ${amountText(payment)} (${how}) ${afterS} s after the proposal: committing.`);
  await commitAsPayer(state, ctx, payment);
};

const notifyCommitted = (state, payment) => {
  const amount = amountText(payment);
  if (payment.role === Role.INTERMEDIARY) {
    // No OS notification for a payment passing through: an in-app toast.
    showNotification({
      text: `${amount} from ${nameOf(state, payment.prev)} passed on to ${nameOf(state, payment.next)}`,
      hash: `friend/${payment.prev}`,
    });
    return;
  }
  if (payment.role === Role.PAYEE) {
    const payerName = payment.endpoint?.payload?.payer_name || "Someone";
    const note = payment.endpoint?.payload?.note;
    const notification = {
      text: `${payerName} paid you ${amount}${note ? ` for ${note}` : ""}, via ${nameOf(state, payment.prev)}`,
      hash: `friend/${payment.prev}`,
    };
    showNotification(notification);
    // The user's "payment received" choice decides the OS notification.
    void showLocalOsNotification(
      state,
      { id: payment.endpoint?.id || payment.id, type: MessageType.TRANSACTION_CREATED },
      notification
    );
  }
};

// Apply a verified commit or cancel to a payment. Mutates `payment` and
// queues what to pass on; the caller saves. `sender` is the neighbour it came
// from (null when unknown), which doesn't get it back.
const applyOutcome = async (state, ctx, payment, outcome, proof, sender) => {
  if (outcome === Outcome.COMMIT) {
    if (payment.commit) return;
    // Holds released already (cancel, decline, expiry) make this a late
    // commit: still applied, so every leg of the payment binds, and flagged.
    const late = payment.status !== Status.PROPOSED;
    payment.commit = { outcome: Outcome.COMMIT, sig: proof.sig };
    payment.status = Status.COMMITTED;
    payment.stage = "commit";
    payment.late = late;
    payment.held = [];
    payment.updated_at = Date.now();
    delete payment.commit_secret;
    if (payment.in_leg) appendOnce(state, payment.in_leg, payment.commit);
    if (payment.out_leg) appendOnce(state, payment.out_leg, payment.commit);
    if (payment.role === Role.PAYEE && payment.endpoint) appendOnce(state, payment.endpoint);
    const forward = { header: payment.header, commit: payment.commit };
    const passTo = [payment.prev, payment.next].filter((neighbour) => neighbour && neighbour !== sender);
    for (const neighbour of passTo) {
      await queuePeerMessage(state, { toUserId: neighbour, type: MessageType.ROUTED_COMMIT, payload: forward });
    }
    if (late) {
      logRoutedEvent({
        paymentId: payment.id,
        role: payment.role,
        stage: "commit",
        reason: "late",
        text: `A routed payment of ${amountText(payment)} committed after its credit was released`,
      });
    }
    ctx.changed();
    ctx.later(async () => {
      emit(payment);
      notifyCommitted(state, payment);
      // Also straight to every device of each neighbour: the outbox delivers
      // to one, which may not be the one holding the payment.
      for (const neighbour of passTo) await sendNow(neighbour, MessageType.ROUTED_COMMIT, forward);
      if (payment.role === Role.PAYEE && payment.payer_id) {
        await sendNow(payment.payer_id, MessageType.ROUTED_RECEIVED, { id: payment.id });
      }
    });
    return;
  }

  // A cancel: ignored once committed (the commit wins) or already cancelled.
  if (payment.commit || payment.cancel) return;
  const reason = typeof proof.reason === "string" ? proof.reason : "";
  payment.cancel = { outcome: Outcome.CANCEL, sig: proof.sig, reason };
  const wasSigned = payment.status === Status.PROPOSED;
  payment.status = Status.CANCELLED;
  payment.reason = payment.reason || reason;
  payment.held = [];
  payment.updated_at = Date.now();
  const forward = { header: payment.header, cancel: payment.cancel };
  const passTo = [payment.prev, payment.next].filter((neighbour) => neighbour && neighbour !== sender);
  for (const neighbour of passTo) {
    await queuePeerMessage(state, { toUserId: neighbour, type: MessageType.ROUTED_CANCEL, payload: forward });
  }
  // A payment that had already failed here was logged then.
  if (wasSigned) logFailure(state, payment, reason || "abandoned");
  ctx.changed();
  ctx.later(async () => {
    emit(payment);
    for (const neighbour of passTo) await sendNow(neighbour, MessageType.ROUTED_CANCEL, forward);
  });
};

const onOutcome = async (state, ctx, from, payload, outcome) => {
  const payment = findPayment(state, payload.header?.id);
  if (!payment) return;
  const proof = outcome === Outcome.COMMIT ? payload.commit : payload.cancel;
  if (!(await verifyOutcome(payment.header, proof, outcome))) return;
  await applyOutcome(state, ctx, payment, outcome, proof, from);
};

const onStatus = async (state, ctx, from, { id }) => {
  const payment = findPayment(state, id);
  if (!payment) return;
  const knows = [payment.prev, payment.next, payment.payee_id, payment.payer_id].includes(from);
  if (!knows) return;
  if (payment.commit) {
    ctx.later(() => sendNow(from, MessageType.ROUTED_COMMIT, { header: payment.header, commit: payment.commit }));
  } else if (payment.cancel) {
    ctx.later(() => sendNow(from, MessageType.ROUTED_CANCEL, { header: payment.header, cancel: payment.cancel }));
  }
};

const onReceived = async (state, ctx, from, { id }) => {
  const payment = findPayment(state, id);
  if (!payment || payment.role !== Role.PAYER || from !== payment.payee_id || payment.received) return;
  payment.received = true;
  ctx.changed();
  ctx.later(async () => emit(payment));
};

/**
 * Handle a routed-payment message from another user. Resolves to a receipt
 * result for commits and cancels (which may come through the sender's
 * outbox), otherwise null.
 */
export const handleRoutedMessage = (message) =>
  withState(async (state, ctx) => {
    const from = message?.from_user_id;
    const payload = message?.payload && typeof message.payload === "object" ? message.payload : {};
    if (!from || from === state.user.id) return null;
    // A message about a payment this device never saw. Relays copy messages
    // to every device of a user, so only friends' messages are noted (the
    // payee's direct answer and receipt reach the payer's other devices too).
    const aboutUnknown =
      ![MessageType.ROUTED_PROPOSE, MessageType.ROUTED_RECEIVED].includes(message.type) &&
      typeof payload.id === "string" &&
      !findPayment(state, payload.id) &&
      acceptedFriend(state, from) &&
      !hasOtherOwnDevice();
    if (aboutUnknown) {
      trace(payload.id, "unknown_payment", `Got ${message.type.replace("routed_", "a routed ")} from ${nameOf(state, from)} about a payment this device doesn't know.`);
    }
    switch (message.type) {
      case MessageType.ROUTED_PROPOSE:
        await onPropose(state, ctx, from, payload);
        return null;
      case MessageType.ROUTED_DECLINE:
        await onDecline(state, ctx, from, payload);
        return null;
      case MessageType.ROUTED_READY:
        await onReady(state, ctx, from, payload);
        return null;
      case MessageType.ROUTED_COMMIT:
        await onOutcome(state, ctx, from, payload, Outcome.COMMIT);
        return ReceiptResult.PROCESSED;
      case MessageType.ROUTED_CANCEL:
        await onOutcome(state, ctx, from, payload, Outcome.CANCEL);
        return ReceiptResult.PROCESSED;
      case MessageType.ROUTED_STATUS:
        await onStatus(state, ctx, from, payload);
        return null;
      case MessageType.ROUTED_RECEIVED:
        await onReceived(state, ctx, from, payload);
        return null;
      default:
        return null;
    }
  });

/**
 * Routed legs and endpoint records that arrived through sync (from a friend,
 * or this user's other device). A binding leg is how a node that missed the
 * commit message learns it from its other neighbour. Resolves to the count
 * stored.
 */
export const applySyncedRoutedEntries = (entries, fromUserId = null) =>
  withState(async (state, ctx) => {
    const known = new Set(state.ledger.map((entry) => entry.id));
    const added = await mergeSyncedLedgerEntries(state, entries);
    if (added === 0) return 0;
    ctx.changed();
    const fresh = state.ledger.filter((entry) => !known.has(entry.id));
    for (const entry of fresh) {
      if (entry.type !== MessageType.ROUTED_LEG || !entry.commit) continue;
      const payment = findPayment(state, entry.payload?.header?.id);
      if (payment && !payment.commit) {
        await applyOutcome(state, ctx, payment, Outcome.COMMIT, entry.commit, fromUserId);
      }
    }
    return added;
  });

// ---------------------------------------------------------------------------
// Deadlines
// ---------------------------------------------------------------------------

let sweepTimer = null;

const sweep = () =>
  withState(async (state, ctx) => {
    const now = Date.now();
    for (const payment of state.routed_payments) {
      if (!isActive(payment)) continue;
      if (payment.role === Role.PAYER) {
        // The payer cancels as soon as its own deadline passes unanswered.
        if (payment.status === Status.PROPOSED && now > payment.deadline_at) {
          await cancelAsPayer(state, ctx, payment, DeclineReason.EXPIRED);
        }
        continue;
      }
      if (now < payment.deadline_at + GRACE_MS) continue;
      const askedAt = payment.status_asked_at || 0;
      if (now - askedAt >= STATUS_REPEAT_MS) {
        // Ask the neighbours (and the payee's payer) whether it committed. A
        // node never releases on the deadline alone: only once it has asked.
        const ask = [payment.prev, payment.next, payment.payer_id].filter((userId) => userId && isOnline(userId));
        if (ask.length > 0) {
          payment.status_asked_at = now;
          ctx.changed();
          ctx.later(async () => {
            for (const userId of ask) await sendNow(userId, MessageType.ROUTED_STATUS, { id: payment.id });
          });
        }
        continue;
      }
      if (payment.status === Status.PROPOSED && askedAt > 0 && now - askedAt >= STATUS_WAIT_MS) {
        // Nobody knew. Release what this node passed on; what it was given
        // stays held until a commit or cancel (see the header comment).
        payment.status = Status.EXPIRED;
        payment.reason = DeclineReason.EXPIRED;
        payment.held = (payment.held || []).filter((hold) => hold.direction === Direction.IN);
        payment.updated_at = now;
        logFailure(state, payment, DeclineReason.EXPIRED);
        ctx.changed();
      }
    }
    // Forget finished payments after a while.
    const kept = state.routed_payments.filter(
      (payment) => isActive(payment) || now - (payment.updated_at || 0) < KEEP_FINISHED_MS
    );
    if (kept.length !== state.routed_payments.length) {
      state.routed_payments = kept;
      ctx.changed();
    }
    return state.routed_payments.some(isActive);
  });

const ensureSweeping = () => {
  if (sweepTimer) return;
  sweepTimer = setInterval(async () => {
    const stillActive = await sweep().catch(() => true);
    if (!stillActive && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }, SWEEP_INTERVAL_MS);
};

/** Called once the realtime client is up: resume deadlines of payments in flight. */
export const resumeRoutedPayments = () => {
  ensureSweeping();
};

/** The public view of one payment, or null. */
export const getRoutedPayment = async (id) => {
  const state = await loadState();
  const payment = hasUser(state) ? (state.routed_payments || []).find((candidate) => candidate.id === id) : null;
  return payment ? publicView(payment) : null;
};
