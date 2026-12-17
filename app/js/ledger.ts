/*
Central module for the local ledger — the append-only log of every peer
message the user has produced or received.

Responsibilities live here rather than scattered across app-state.js,
state-utils.js, and the realtime module so the invariants of the ledger
(canonical entry shape, signature coverage, per-peer slicing, sync merge
semantics) can be reasoned about in one place.

Domain callers still decide *when* to append (a transaction, a friend
accept, a trust-limit nudge) and supply the payload — this module only
owns how entries are shaped, how they're filtered for sync, and how
untrusted entries are vetted before they enter the local log.
@category data
*/

import {
  createLedgerEntryModel,
  createTransactionModel,
  type AuthorshipProof,
  type LedgerEntryModel,
  type PeerMessageModel,
  type RootState,
  type TransactionModel,
} from "./models/data-model.js";
import { verifyTallyAuthorship } from "./peer/authorship.js";
import { MessageType } from "./peer/messages.js";
import { isValidSchedule, normalizeSchedule } from "./recurring.js";
import { isCurrencyCode, isKnownCurrency } from "./money.js";
import {
  isPresent,
  readAmount,
  readLimit,
  readTallies,
  upcastPayload,
  type Money,
} from "./record-versions.js";
import { createId } from "./state-utils.js";
import { reportError } from "./ui/error-report.js";
import { hasValidLegValues, legId, verifyLegCommit } from "./routed/core.js";
import type { OutcomeProof, RoutedLegInfo } from "./models/data-model.js";

// ---------------------------------------------------------------------------
// Local appends
// ---------------------------------------------------------------------------

export interface AppendLedgerEntryOptions {
  id?: string;
  type?: string;
  fromUserId?: string;
  toUserId?: string;
  payload?: Record<string, unknown>;
  signature?: string;
  authorship?: AuthorshipProof | null;
  originatedAt?: string;
  /** A routed leg's commit (TIP-7), stored beside it. */
  commit?: OutcomeProof | null;
}

// Primitive append. Callers pass the domain fields; this normalizes through
// the model factory so shape drift can only happen in one place. The local
// `timestamp` is set here — peer-asserted timing lives in `originated_at`.
export const appendLedgerEntry = (
  state: RootState,
  {
    id,
    type,
    fromUserId,
    toUserId,
    payload = {},
    signature = "",
    authorship = null,
    originatedAt = "",
    commit = null,
  }: AppendLedgerEntryOptions = {}
): LedgerEntryModel => {
  state.ledger = Array.isArray(state.ledger) ? state.ledger : [];
  const entry = createLedgerEntryModel({
    id: id || createId("ledger"),
    timestamp: new Date().toISOString(),
    type,
    from_user_id: fromUserId || "",
    to_user_id: toUserId || "",
    signature,
    authorship,
    originated_at: originatedAt,
    payload,
    commit,
  });
  state.ledger.unshift(entry);
  return entry;
};

// Convenience wrapper: mirror an outbound or verified inbound peer message
// into the ledger. The message's `created_at` becomes `originated_at` so the
// Schnorr digest remains reproducible from the stored entry. Returns the
// appended entry so callers can derive state directly from the ledger
// representation (the same shape replay and sync will see).
export const appendLedgerEntryFromMessage = (
  state: RootState,
  message: PeerMessageModel | null | undefined
): LedgerEntryModel | null => {
  if (!message) return null;
  return appendLedgerEntry(state, {
    id: message.id,
    type: message.type,
    fromUserId: message.from_user_id,
    toUserId: message.to_user_id,
    payload: message.payload,
    signature: message.signature,
    authorship: message.authorship,
    originatedAt: message.created_at,
  });
};

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

// Entries that belong to the conversation between `myId` and `peerId` — the
// slice we offer during sync. Entries involving third parties never flow to
// this peer.
export const getLedgerEntriesForPeer = (
  ledger: LedgerEntryModel[] | null | undefined,
  myId: string,
  peerId: string
): LedgerEntryModel[] => {
  if (!Array.isArray(ledger)) return [];
  return ledger.filter(
    (entry) =>
      (entry.from_user_id === myId && entry.to_user_id === peerId) ||
      (entry.from_user_id === peerId && entry.to_user_id === myId)
  );
};

// The full ledger as-is — used for same-user (device-to-device) sync where
// every entry is in-scope because every entry was authored or received by
// *this* user regardless of which friend it concerned.
export const getAllLedgerEntries = (
  ledger: LedgerEntryModel[] | null | undefined
): LedgerEntryModel[] => {
  if (!Array.isArray(ledger)) return [];
  return ledger.slice();
};

// ---------------------------------------------------------------------------
// Derived queries
// ---------------------------------------------------------------------------

export const ClaimDirection = Object.freeze({
  /** An invitation: opening it makes the two friends, with no record. */
  FRIEND: "friend",
  /** The link's author owes: opening it brings a record from the author. */
  SEND: "send",
  /** The link's author asks: opening it and accepting sends the author a record. */
  REQUEST: "request",
});

export interface OpenOfflineClaim {
  claim_id: string;
  direction: string;
  /** SHA-256 hex of the link's secret. */
  commitment: string;
  /** The secret itself, so this user can share the link again. */
  secret: string;
  /** 0 for an invitation. */
  amount: number;
  currency: string;
  note: string;
  recipient_name: string;
  created_at: string;
}

// Claim ids that already have their record, in either direction.
const settledClaimIds = (ledger: LedgerEntryModel[], myId: string): Set<string> => {
  const settled = new Set<string>();
  ledger.forEach((entry) => {
    const claimId = entry.payload?.claim_id;
    if (typeof claimId !== "string" || !claimId) return;
    if (entry.type === MessageType.TRANSACTION_CREATED && (entry.from_user_id === myId || entry.to_user_id === myId)) {
      settled.add(claimId);
    }
    if (entry.type === MessageType.OFFLINE_CLAIM_REVOKED && entry.from_user_id === myId) {
      settled.add(claimId);
    }
  });
  return settled;
};

const isSelfEntry = (entry: LedgerEntryModel, myId: string, type: string): boolean =>
  entry.type === type && entry.from_user_id === myId && entry.to_user_id === myId;

// Links this user shared for someone not on Tally yet (TIP-4). A link is a
// self-addressed entry; it stays open until the user withdraws it, until the
// transaction_created carrying its claim_id exists, or, for an invitation,
// until it is used (also an offline_claim_revoked). Newest first.
export const getOpenOfflineClaims = (
  ledger: LedgerEntryModel[] | null | undefined,
  myId: string
): OpenOfflineClaim[] => {
  if (!Array.isArray(ledger)) return [];
  const settled = settledClaimIds(ledger, myId);
  return ledger
    .filter((entry) => isSelfEntry(entry, myId, MessageType.OFFLINE_CLAIM))
    .filter((entry) => !settled.has(String(entry.payload?.claim_id)))
    .map((entry) => {
      const p = upcastPayload(entry.type, entry.payload) || {};
      const money = readAmount(p);
      return {
        claim_id: String(p.claim_id),
        direction: (Object.values(ClaimDirection) as unknown[]).includes(p.direction)
          ? String(p.direction)
          : ClaimDirection.SEND,
        commitment: String(p.commitment),
        secret: typeof p.secret === "string" ? p.secret : "",
        amount: money?.amount ?? 0,
        currency: money?.currency ?? "EUR",
        note: typeof p.note === "string" ? p.note : "",
        recipient_name: typeof p.recipient_name === "string" ? p.recipient_name : "",
        created_at: entry.originated_at || entry.timestamp,
      };
    });
};

export interface PendingLinkPayment extends Money {
  claim_id: string;
  note: string;
}

// Requests this user accepted from someone's link and hasn't paid yet: the
// record goes out once that person accepts the friendship.
export const getPendingLinkPayments = (
  ledger: LedgerEntryModel[] | null | undefined,
  myId: string,
  friendId: string
): PendingLinkPayment[] => {
  if (!Array.isArray(ledger)) return [];
  const settled = settledClaimIds(ledger, myId);
  return ledger
    .filter((entry) => isSelfEntry(entry, myId, MessageType.LINK_PAYMENT))
    .filter((entry) => entry.payload?.friend_id === friendId && !settled.has(String(entry.payload?.claim_id)))
    .flatMap((entry) => {
      const p = upcastPayload(entry.type, entry.payload);
      const money = readAmount(p);
      if (!p || !money) return [];
      return [{ claim_id: String(p.claim_id), ...money, note: typeof p.note === "string" ? p.note : "" }];
    });
};

export interface OpenPaymentRequest extends Money {
  /** The request's `request_id` — what a response or cancel refers to. */
  id: string;
  note: string;
  /** `true` when the friend asked us; `false` when we asked them. */
  is_incoming: boolean;
  created_at: string;
  /** Set when the request asks for a recurring payment (js/recurring.js). */
  schedule: Record<string, unknown> | null;
}

const requestIdOf = (entry: LedgerEntryModel): string =>
  typeof entry.payload?.request_id === "string" ? entry.payload.request_id.trim() : "";

// Payment requests are not stored on the friend record — they are read off the
// ledger. A request stays open until the ledger holds a closing entry for its
// request_id: a response authored by the recipient, or a cancel authored by the
// requester. Any number can be open at once, and the result does not depend on
// arrival order (sync can deliver a response before the request it answers).
//
// Keyed by the friend's user id; each list is newest-first, like the ledger.
export const getOpenPaymentRequests = (
  ledger: LedgerEntryModel[] | null | undefined,
  myId: string
): Map<string, OpenPaymentRequest[]> => {
  const open = new Map<string, OpenPaymentRequest[]>();
  if (!Array.isArray(ledger) || !myId) return open;

  // `requester|recipient|request_id` for every request something has closed.
  const closed = new Set<string>();
  for (const entry of ledger) {
    const requestId = requestIdOf(entry);
    if (!requestId) continue;
    if (entry.type === MessageType.PAYMENT_REQUEST_RESPONSE) {
      closed.add(`${entry.to_user_id}|${entry.from_user_id}|${requestId}`);
    } else if (entry.type === MessageType.PAYMENT_REQUEST_CANCEL) {
      closed.add(`${entry.from_user_id}|${entry.to_user_id}|${requestId}`);
    }
  }

  for (const entry of ledger) {
    if (entry.type !== MessageType.PAYMENT_REQUEST) continue;
    const isIncoming = entry.to_user_id === myId;
    if (!isIncoming && entry.from_user_id !== myId) continue;
    // Requests predating request_id fall back to the message id, as the
    // inbound handler always has.
    const requestId = requestIdOf(entry) || entry.id;
    if (closed.has(`${entry.from_user_id}|${entry.to_user_id}|${requestId}`)) continue;
    const payload = upcastPayload(entry.type, entry.payload);
    const money = readAmount(payload);
    if (!payload || !money) continue;

    const friendId = isIncoming ? entry.from_user_id : entry.to_user_id;
    const list = open.get(friendId) ?? [];
    list.push({
      id: requestId,
      ...money,
      note: typeof payload.note === "string" ? payload.note.trim() : "",
      is_incoming: isIncoming,
      created_at: entry.originated_at || entry.timestamp,
      schedule: normalizeSchedule(payload.schedule),
    });
    open.set(friendId, list);
  }
  return open;
};

const originOf = (entry: LedgerEntryModel): string => entry.originated_at || entry.timestamp || "";

// The friend an entry concerns, from `myId`'s point of view ("" for entries
// that don't involve exactly one other user).
const counterpartOf = (entry: LedgerEntryModel, myId: string): string => {
  if (entry.from_user_id === myId && entry.to_user_id !== myId) return entry.to_user_id;
  if (entry.to_user_id === myId && entry.from_user_id !== myId) return entry.from_user_id;
  return "";
};

export interface FriendshipDefault {
  /** `true` when this user defaulted; `false` when the friend did. */
  is_mine: boolean;
  note: string;
  /** The tallies at default time, from the author's side (+ = friend owed the author). */
  tallies: Money[];
  created_at: string;
}

// The latest friendship_default between this user and each friend, either
// direction. The friend page shows it while the friendship is deactivated.
export const getLatestFriendshipDefaults = (
  ledger: LedgerEntryModel[] | null | undefined,
  myId: string
): Map<string, FriendshipDefault> => {
  const latest = new Map<string, FriendshipDefault>();
  if (!Array.isArray(ledger) || !myId) return latest;
  for (const entry of ledger) {
    if (entry.type !== MessageType.FRIENDSHIP_DEFAULT) continue;
    const friendId = counterpartOf(entry, myId);
    if (!friendId) continue;
    const createdAt = originOf(entry);
    const previous = latest.get(friendId);
    if (previous && previous.created_at >= createdAt) continue;
    const payload = upcastPayload(entry.type, entry.payload) || {};
    latest.set(friendId, {
      is_mine: entry.from_user_id === myId,
      note: typeof payload.note === "string" ? payload.note.trim() : "",
      tallies: readTallies(payload.tallies),
      created_at: createdAt,
    });
  }
  return latest;
};

export interface OpenReactivationRequest {
  id: string;
  /** `true` when the friend suggested it; `false` when this user did. */
  is_incoming: boolean;
  created_at: string;
}

// Like payment requests, a reactivation suggestion is open until the ledger
// holds a response for its request_id. Keyed by friend; the newest open one.
export const getOpenReactivationRequests = (
  ledger: LedgerEntryModel[] | null | undefined,
  myId: string
): Map<string, OpenReactivationRequest> => {
  const open = new Map<string, OpenReactivationRequest>();
  if (!Array.isArray(ledger) || !myId) return open;

  const answered = new Set<string>();
  for (const entry of ledger) {
    if (entry.type === MessageType.REACTIVATION_RESPONSE) {
      answered.add(`${entry.to_user_id}|${requestIdOf(entry)}`);
    }
  }
  for (const entry of ledger) {
    if (entry.type !== MessageType.REACTIVATION_REQUEST) continue;
    const requestId = requestIdOf(entry);
    const friendId = counterpartOf(entry, myId);
    if (!requestId || !friendId || answered.has(`${entry.from_user_id}|${requestId}`)) continue;
    const createdAt = originOf(entry);
    const previous = open.get(friendId);
    if (previous && previous.created_at >= createdAt) continue;
    open.set(friendId, { id: requestId, is_incoming: entry.to_user_id === myId, created_at: createdAt });
  }
  return open;
};

// Whether each friendship that has ever been deactivated is active now, read
// off the ledger: the latest friendship_default (either direction) against
// the latest accepted reactivation_response that answers a request in the
// ledger. The later of the two wins. Friends with neither are left out.
//
// Applying these entries one at a time depends on the order they arrive in:
// own devices and friends sync in batches, so an old reactivation can land
// after a newer default, or a response before its request. Reading the
// outcome from the whole ledger gives every device the same answer.
export const getFriendshipActivity = (
  ledger: LedgerEntryModel[] | null | undefined,
  myId: string
): Map<string, boolean> => {
  const activity = new Map<string, boolean>();
  if (!Array.isArray(ledger) || !myId) return activity;
  const latest = new Map<string, { at: string; active: boolean }>();

  // Requests by `${requester}|${request_id}`, each with its recipient.
  const requests = new Map<string, string>();
  for (const entry of ledger) {
    if (entry.type !== MessageType.REACTIVATION_REQUEST) continue;
    const requestId = requestIdOf(entry);
    if (requestId) requests.set(`${entry.from_user_id}|${requestId}`, entry.to_user_id);
  }

  const note = (friendId: string, at: string, active: boolean) => {
    const previous = latest.get(friendId);
    // On a tie the default wins: deactivating is the safe side.
    if (previous && (previous.at > at || (previous.at === at && !previous.active))) return;
    latest.set(friendId, { at, active });
  };
  for (const entry of ledger) {
    const friendId = counterpartOf(entry, myId);
    if (!friendId) continue;
    if (entry.type === MessageType.FRIENDSHIP_DEFAULT) {
      note(friendId, originOf(entry), false);
    } else if (
      entry.type === MessageType.REACTIVATION_RESPONSE &&
      entry.payload?.accepted === true &&
      requests.get(`${entry.to_user_id}|${requestIdOf(entry)}`) === entry.from_user_id
    ) {
      note(friendId, originOf(entry), true);
    }
  }

  latest.forEach(({ active }, friendId) => activity.set(friendId, active));
  return activity;
};

export interface FriendBalance {
  /** Per currency, in whole smallest units: + = the friend owes this user. */
  tallies: Record<string, number>;
  /** The records behind them, newest first, amounts signed the same way. */
  transactions: TransactionModel[];
}

const emptyBalance = (): FriendBalance => ({ tallies: {}, transactions: [] });

/**
 * Every friend's balance, computed from the ledger alone (TIP-11 §Balances):
 * the sum of the balance-affecting records between this user and each friend,
 * per currency. Today those are transactions. A record counts once by its
 * transaction id, whatever order the records arrived in or how many copies
 * are stored. Records in a currency this app doesn't know are counted nowhere.
 * Keyed by friend id; friends with no records are absent.
 */
// A routed leg counts once its commit is stored beside it (TIP-7). Entries
// reach the ledger only verified (verifyLedgerEntryAuthorship), so the commit
// is not checked again here.
const isBindingLeg = (entry: LedgerEntryModel): boolean =>
  entry.type === MessageType.ROUTED_LEG && entry.commit?.outcome === "commit";

const paymentIdOfLeg = (entry: LedgerEntryModel): string => {
  const header = entry.payload?.header as { id?: unknown } | undefined;
  return typeof header?.id === "string" ? header.id : "";
};

// How a binding leg relates to its payment, for its row on a friend page:
// the endpoint record names the payer or payee; otherwise this user passed
// the payment on, and its other leg names the other friend.
const routedInfoOf = (
  entry: LedgerEntryModel,
  myId: string,
  friendId: string,
  endpoints: Map<string, LedgerEntryModel>,
  legsByPayment: Map<string, LedgerEntryModel[]>
): RoutedLegInfo => {
  const paymentId = paymentIdOfLeg(entry);
  const endpoint = endpoints.get(paymentId);
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  if (endpoint && (endpoint.from_user_id === myId || endpoint.to_user_id === myId)) {
    const isPayer = endpoint.from_user_id === myId;
    return {
      payment_id: paymentId,
      role: isPayer ? "payer" : "payee",
      other_friend_id: "",
      name: text(isPayer ? endpoint.payload?.payee_name : endpoint.payload?.payer_name),
      note: text(endpoint.payload?.note),
    };
  }
  const otherLeg = (legsByPayment.get(paymentId) ?? []).find(
    (leg) => leg.id !== entry.id && counterpartOf(leg, myId) && counterpartOf(leg, myId) !== friendId
  );
  return {
    payment_id: paymentId,
    role: "intermediary",
    other_friend_id: otherLeg ? counterpartOf(otherLeg, myId) : "",
    name: "",
    note: "",
  };
};

export const getFriendBalances = (
  ledger: LedgerEntryModel[] | null | undefined,
  myId: string
): Map<string, FriendBalance> => {
  const balances = new Map<string, FriendBalance>();
  if (!Array.isArray(ledger) || !myId) return balances;
  const endpoints = new Map<string, LedgerEntryModel>();
  const legsByPayment = new Map<string, LedgerEntryModel[]>();
  ledger.forEach((entry) => {
    if (entry.type === MessageType.ROUTED_PAYMENT && typeof entry.payload?.header_id === "string") {
      endpoints.set(entry.payload.header_id, entry);
    } else if (isBindingLeg(entry)) {
      const paymentId = paymentIdOfLeg(entry);
      legsByPayment.set(paymentId, [...(legsByPayment.get(paymentId) ?? []), entry]);
    }
  });
  const records = ledger
    .filter(
      (entry) =>
        (entry.type === MessageType.TRANSACTION_CREATED || isBindingLeg(entry)) && counterpartOf(entry, myId)
    )
    // Oldest first, ties by id: of two copies of one transaction every device
    // keeps the same one, the earliest.
    .sort((a, b) => (originOf(a) === originOf(b) ? (a.id < b.id ? -1 : 1) : originOf(a) < originOf(b) ? -1 : 1));
  const seen = new Set<string>();
  for (const entry of records) {
    const payload = upcastPayload(entry.type, entry.payload);
    const money = readAmount(payload);
    if (!payload || !money || !isKnownCurrency(money.currency)) continue;
    const friendId = counterpartOf(entry, myId);
    const id = (typeof payload.transaction_id === "string" && payload.transaction_id) || entry.id;
    const key = `${friendId}|${id}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const isMine = entry.from_user_id === myId;
    const signed = isMine ? -money.amount : money.amount;
    const balance = balances.get(friendId) ?? emptyBalance();
    balance.tallies[money.currency] = (balance.tallies[money.currency] ?? 0) + signed;
    const routed = isBindingLeg(entry) ? routedInfoOf(entry, myId, friendId, endpoints, legsByPayment) : null;
    balance.transactions.push(
      createTransactionModel({
        id,
        date: typeof payload.date === "string" && payload.date ? payload.date : originOf(entry).slice(0, 10),
        amount: signed,
        currency: money.currency,
        note: routed
          ? routed.note || "routed payment"
          : (typeof payload.note === "string" && payload.note.trim()) || (isMine ? "record signed" : "IOU received"),
        routed,
      })
    );
    balances.set(friendId, balance);
  }
  balances.forEach((balance) => balance.transactions.reverse());
  return balances;
};

/** One friend's balance (see getFriendBalances). */
export const getFriendBalance = (
  ledger: LedgerEntryModel[] | null | undefined,
  myId: string,
  friendId: string
): FriendBalance =>
  getFriendBalances(getLedgerEntriesForPeer(ledger, myId, friendId), myId).get(friendId) ?? emptyBalance();

// ---------------------------------------------------------------------------
// Deleted history
// ---------------------------------------------------------------------------

// When the user deletes their history with a deactivated friend, a self-addressed
// friendship_history_deleted entry records it, so the user's other devices
// delete their copy too and sync can't bring the old entries back. An entry
// counts as deleted history when it concerns a friend this user has no record
// of and dates from before that friend's latest deletion. A friend that came
// back through a reactivation suggestion has a record again, so their history
// flows normally from then on.
export const isDeletedHistoryEntry = (
  state: RootState,
  entry: {
    from_user_id: string;
    to_user_id: string;
    originated_at?: string;
    timestamp?: string;
    created_at?: string;
  }
): boolean => {
  const myId = state?.user?.id;
  if (!myId || !Array.isArray(state.ledger)) return false;
  const friendId = counterpartOf(entry as LedgerEntryModel, myId);
  if (!friendId) return false;
  if (state.user.friends?.some((friend) => friend.person_id === friendId)) return false;
  const origin = entry.originated_at || entry.created_at || entry.timestamp || "";
  return state.ledger.some(
    (deletion) =>
      deletion.type === MessageType.HISTORY_DELETED &&
      deletion.from_user_id === myId &&
      deletion.payload?.friend_id === friendId &&
      origin <= originOf(deletion)
  );
};

// ---------------------------------------------------------------------------
// Signature verification for untrusted entries
// ---------------------------------------------------------------------------

// Reconstructs the original inner-message shape from a stored ledger entry and
// runs the same authorship verification that `peer-envelope` uses for live
// messages. AES-GCM on the sync envelope only proves the *transport* peer
// produced the batch — for forwarded or third-party entries we also need this
// authorship check to trust who actually authored the entry.
//
// Accepts either a TIP-6 authorship proof (`tally-nostr-event-v1` /
// `tally-canonical-schnorr-v1`) or, for pre-migration entries, a bare
// top-level `signature` — `verifyTallyAuthorship` handles both.
export const verifyLedgerEntryAuthorship = async (
  entry: LedgerEntryModel | null | undefined
): Promise<boolean> => {
  if (!entry || typeof entry !== "object") return false;
  const innerShape = {
    id: entry.id,
    type: entry.type,
    from_user_id: entry.from_user_id,
    to_user_id: entry.to_user_id,
    created_at: entry.originated_at || entry.timestamp || "",
    payload: entry.payload || {},
    signature: entry.signature,
    authorship: entry.authorship || null,
  };
  if (!(await verifyTallyAuthorship(innerShape))) return false;
  // A routed leg is only ever stored binding (TIP-7 §Validation rules): its id
  // derived from the payment and both friends, and a commit that verifies
  // against the commit key in its header.
  if (entry.type === MessageType.ROUTED_LEG) {
    const header = entry.payload?.header as { id?: unknown } | undefined;
    if (typeof header?.id !== "string") return false;
    if (entry.id !== (await legId(header.id, entry.from_user_id, entry.to_user_id))) return false;
    return verifyLegCommit(entry);
  }
  return true;
};

// ---------------------------------------------------------------------------
// Value validation for untrusted entries
// ---------------------------------------------------------------------------

// A valid signature proves who wrote an entry, not that its values make sense.
// These rules reject entries whose money values could never have come from a
// command: a non-positive IOU or payment request, or a negative trust limit.
// They run on the upcast (version 2) payload, so one rule covers both
// versions; a version 1 record lacking its `*_eur` amount fails as before.
// They are state-independent (no friend lookup), so they can run before an
// entry is stored. Types without a money value always pass.
const hasAmount = (p: Record<string, unknown>): boolean => readAmount(p) !== null;

const hasLimit = (value: unknown): boolean => readLimit(value) !== null;

// Optional limits: commands sometimes omit them, and handlers then leave the
// stored limit untouched.
const isAbsentOrLimit = (value: unknown): boolean => !isPresent(value) || hasLimit(value);

const VALUE_RULES: Record<string, (payload: Record<string, unknown>) => boolean> = {
  [MessageType.TRANSACTION_CREATED]: (p) => hasAmount(p),
  // A request with a schedule asks for a recurring payment.
  [MessageType.PAYMENT_REQUEST]: (p) =>
    hasAmount(p) && (p.schedule === undefined || isValidSchedule(p.schedule)),
  [MessageType.RECURRING_PAYMENT_CREATED]: (p) =>
    typeof p.recurring_id === "string" &&
    p.recurring_id.length > 0 &&
    hasAmount(p) &&
    isValidSchedule(p.schedule) &&
    typeof p.first_due_at === "string" &&
    !Number.isNaN(Date.parse(p.first_due_at)),
  [MessageType.RECURRING_PAYMENT_CANCEL]: (p) =>
    typeof p.recurring_id === "string" && p.recurring_id.length > 0,
  [MessageType.TRUST_LIMIT_SUGGESTION]: (p) => hasLimit(p.trust_limit),
  [MessageType.FRIEND_ACCEPT]: (p) => isAbsentOrLimit(p.trust_limit),
  [MessageType.FRIEND_REQUEST]: (p) => isAbsentOrLimit(p.suggested_trust_limit),
  [MessageType.FRIENDSHIP_DEFAULT]: (p) =>
    Array.isArray(p.tallies) &&
    readTallies(p.tallies).length === p.tallies.length &&
    (p.note === undefined || typeof p.note === "string"),
  // The embedded history is vetted entry by entry on receipt (verifyReactivationHistory).
  [MessageType.REACTIVATION_REQUEST]: (p) =>
    Array.isArray(p.history) && isAbsentOrLimit(p.trust_limit),
  // A friend invitation carries no amount; a record sent or requested does.
  [MessageType.OFFLINE_CLAIM]: (p) =>
    typeof p.claim_id === "string" &&
    p.claim_id.length > 0 &&
    typeof p.commitment === "string" &&
    /^[0-9a-f]{64}$/.test(p.commitment) &&
    (p.direction === "friend" || hasAmount(p)),
  [MessageType.OFFLINE_CLAIM_REVOKED]: (p) => typeof p.claim_id === "string" && p.claim_id.length > 0,
  [MessageType.LINK_PAYMENT]: (p) =>
    typeof p.claim_id === "string" &&
    p.claim_id.length > 0 &&
    typeof p.friend_id === "string" &&
    p.friend_id.length > 0 &&
    hasAmount(p),
  [MessageType.HISTORY_DELETED]: (p) => typeof p.friend_id === "string" && p.friend_id.length > 0,
  // A leg carries its header; its amount equals the header's (TIP-7 version 1).
  [MessageType.ROUTED_LEG]: (p) => hasValidLegValues(p),
  // The endpoint record between payer and payee: not a debt, but it names one.
  [MessageType.ROUTED_PAYMENT]: (p) =>
    typeof p.header_id === "string" &&
    p.header_id.length > 0 &&
    hasAmount(p) &&
    (p.note === undefined || typeof p.note === "string"),
  // A self entry (TIP-11): sharing on or off for one currency, and for a
  // currency this user defined, its definition so their other devices know it.
  [MessageType.CURRENCY_SETTINGS]: (p) =>
    isCurrencyCode(p.currency) &&
    typeof p.share === "boolean" &&
    (p.definition === undefined || (typeof p.definition === "object" && p.definition !== null)),
  // Not a money value, but readers trust the shape: a list of type names.
  // `choices`, when present, maps type names to on/off.
  [MessageType.NOTIFICATION_PREFS]: (p) =>
    Array.isArray(p.enabled) &&
    p.enabled.every((type) => typeof type === "string") &&
    (p.choices === undefined ||
      (typeof p.choices === "object" &&
        p.choices !== null &&
        !Array.isArray(p.choices) &&
        Object.values(p.choices).every((value) => typeof value === "boolean"))),
};

export const hasValidLedgerValues = (
  entry: Pick<LedgerEntryModel, "type" | "payload"> | null | undefined
): boolean => {
  if (!entry) return false;
  const payload = upcastPayload(entry.type, entry.payload);
  if (!payload) return false;
  const rule = VALUE_RULES[entry.type];
  return !rule || rule(payload);
};

// ---------------------------------------------------------------------------
// Reactivation history
// ---------------------------------------------------------------------------

// A reactivation suggestion carries the requester's copy of the shared
// history, because the recipient may have deleted theirs. The outer message's
// signature only proves the requester sent the list, so every entry must stand
// on its own: between exactly these two users, plausible values, and a valid
// authorship proof by its own author (which may be either of them — the
// recipient's own entries come back signed by the recipient). One bad entry
// rejects the whole list: a partial history would give a wrong tally.
// Returns the normalized entries, or null.
export const verifyReactivationHistory = async (
  history: unknown,
  requesterId: string,
  myId: string
): Promise<LedgerEntryModel[] | null> => {
  if (!Array.isArray(history)) return null;
  const verified: LedgerEntryModel[] = [];
  for (const raw of history) {
    const entry = createLedgerEntryModel(raw);
    const isBetween =
      (entry.from_user_id === requesterId && entry.to_user_id === myId) ||
      (entry.from_user_id === myId && entry.to_user_id === requesterId);
    if (!entry.id || !isBetween) return null;
    // Requests are left out by the sender so histories never nest.
    if (entry.type === MessageType.REACTIVATION_REQUEST) return null;
    if (!hasValidLedgerValues(entry)) return null;
    if (!(await verifyLedgerEntryAuthorship(entry))) return null;
    verified.push(entry);
  }
  return verified;
};

// Add verified history entries this ledger lacks, keeping it newest-first.
export const mergeVerifiedEntries = (state: RootState, entries: LedgerEntryModel[]): number => {
  const existingIds = new Set(state.ledger.map((entry) => entry.id));
  const fresh = entries.filter((entry) => !existingIds.has(entry.id));
  if (fresh.length === 0) return 0;
  state.ledger.push(...fresh);
  state.ledger.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
  return fresh.length;
};

// ---------------------------------------------------------------------------
// Sync merge
// ---------------------------------------------------------------------------

const transactionIdOf = (entry: LedgerEntryModel): string =>
  entry.type === MessageType.TRANSACTION_CREATED && typeof entry.payload?.transaction_id === "string"
    ? entry.payload.transaction_id
    : "";

// Merge a batch of entries received from a sync peer into the local ledger.
// Entries without a valid Schnorr signature by their claimed `from_user_id`
// are rejected — this is what blocks a compromised peer from backfilling
// forged history during recovery. Entries with impossible money values
// (see hasValidLedgerValues) are rejected too, so they never reach storage.
// A transaction whose transaction_id is already stored is skipped too: two
// devices of a payer can both send the same due recurring payment (same
// derived transaction id, different message ids), and the second copy would
// otherwise show twice in the logs. Tallies dedupe on the id regardless.
// Returns the count actually added.
//
// Does not persist; callers own persistence so a single save can cover
// whatever else changed in the same tick.
export const mergeSyncedLedgerEntries = async (
  state: RootState,
  entries: unknown
): Promise<number> => {
  if (!Array.isArray(entries) || entries.length === 0) return 0;

  state.ledger = Array.isArray(state.ledger) ? state.ledger : [];
  const existingIds = new Set(state.ledger.map((entry) => entry.id));
  const existingTransactionIds = new Set(state.ledger.map(transactionIdOf).filter(Boolean));
  let added = 0;

  for (const entry of entries) {
    const normalized = createLedgerEntryModel(entry);
    if (!normalized.id || existingIds.has(normalized.id)) continue;
    const transactionId = transactionIdOf(normalized);
    if (transactionId && existingTransactionIds.has(transactionId)) continue;
    if (isDeletedHistoryEntry(state, normalized)) continue;
    if (!hasValidLedgerValues(normalized)) {
      reportError("Ignored a synced record with invalid values", { detail: normalized.id });
      continue;
    }
    const authorshipValid = await verifyLedgerEntryAuthorship(normalized);
    if (!authorshipValid) {
      reportError("Ignored a synced record with an invalid signature", { detail: normalized.id });
      continue;
    }
    state.ledger.unshift(normalized);
    existingIds.add(normalized.id);
    if (transactionId) existingTransactionIds.add(transactionId);
    added += 1;
  }

  if (added > 0) {
    state.ledger.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
  }
  return added;
};
