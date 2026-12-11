/*
The record shapes of a routed payment (TIP-7 §The record) and the checks on
them. Pure: no app state, no transport, so the ledger (ledger.ts) can verify
a routed leg arriving through sync with the same code the payment flow uses.

  header   the same on every leg: id, amount, currency, ttl_ms, commit_key
           (a one-time key only the payer holds) and sealed (the endpoint
           record, encrypted to the payee).
  leg      an ordinary signed peer message from the friend who comes to owe
           more to the other, `routed_leg`, with a derived id.
  outcome  "commit" or "cancel", signed by the commit key over the header's
           digest. A leg binds once its debtor's signature and a commit exist.

The commit key also seals the endpoint record: the payer encrypts it with the
commit key's private half to the payee's key (NIP-44), and the payee opens it
with its own key and header.commit_key. The payee needs no other key to learn
who paid.
@category data
*/

import { canonicalJsonForSigning } from "../crypto/canonical.js";
import {
  derivePublicKeyHex,
  generatePrivateKeyHex,
  schnorrSignHex,
  schnorrVerifyHex,
  sha256HexOfString,
} from "../crypto/secp256k1.js";
import { isKnownCurrency } from "../money.js";
import { MessageType } from "../peer/messages.js";
import { signTallyMessage, verifyTallyAuthorship } from "../peer/authorship.js";

export const RECORD_VERSION = 2;
/** Version 1: every hop has this long after first seeing a payment. */
export const ROUTED_TTL_MS = 20 * 1000;
const MIN_TTL_MS = 1000;
const MAX_TTL_MS = 120 * 1000;
/** A signed node asks its neighbours after its deadline plus this much more. */
export const GRACE_MS = ROUTED_TTL_MS;

export const Outcome = Object.freeze({ COMMIT: "commit", CANCEL: "cancel" });

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/;

const randomHex = (bytes) => {
  const values = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(values);
  return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");
};

export const createPaymentId = () => `rpay_${randomHex(16)}`;

/** A one-time commit key: `{ secretHex, publicHex }`. */
export const createCommitKey = () => {
  const secretHex = generatePrivateKeyHex();
  return { secretHex, publicHex: derivePublicKeyHex(secretHex) };
};

export const isValidHeader = (header) =>
  Boolean(header) &&
  typeof header === "object" &&
  typeof header.id === "string" &&
  /^rpay_[0-9a-f]{8,64}$/.test(header.id) &&
  Number.isSafeInteger(header.amount) &&
  header.amount > 0 &&
  typeof header.currency === "string" &&
  isKnownCurrency(header.currency) &&
  Number.isSafeInteger(header.ttl_ms) &&
  header.ttl_ms >= MIN_TTL_MS &&
  header.ttl_ms <= MAX_TTL_MS &&
  typeof header.commit_key === "string" &&
  HEX_64.test(header.commit_key) &&
  typeof header.sealed === "string" &&
  header.sealed.length > 0;

// Only the header's own fields count, so two copies digest the same however
// they were serialised.
const headerCore = (header) => ({
  id: header.id,
  amount: header.amount,
  currency: header.currency,
  ttl_ms: header.ttl_ms,
  commit_key: header.commit_key,
  sealed: header.sealed,
});

export const headerDigest = (header) =>
  sha256HexOfString(
    canonicalJsonForSigning({ id: header.id, type: "routed_header", payload: headerCore(header) })
  );

const outcomeDigest = async (header, outcome) =>
  sha256HexOfString(
    canonicalJsonForSigning({
      id: header.id,
      type: "routed_outcome",
      payload: { header_digest: await headerDigest(header), outcome },
    })
  );

/** The commit or cancel, `{ outcome, sig }`, signed with the commit key's secret. */
export const signOutcome = async (header, outcome, commitSecretHex) => ({
  outcome,
  sig: schnorrSignHex(await outcomeDigest(header, outcome), commitSecretHex),
});

export const verifyOutcome = async (header, proof, outcome) =>
  Boolean(proof) &&
  proof.outcome === outcome &&
  typeof proof.sig === "string" &&
  HEX_128.test(proof.sig) &&
  isValidHeader(header) &&
  schnorrVerifyHex(proof.sig, await outcomeDigest(header, outcome), header.commit_key);

/** The same id on every device and retry: a leg arriving twice counts once. */
export const legId = async (headerId, fromUserId, toUserId) =>
  `leg_${(await sha256HexOfString(`${headerId}|${fromUserId}|${toUserId}`)).slice(0, 40)}`;

/** The debtor's signed leg to the creditor. */
export const signLeg = async ({ header, fromUserId, toUserId, keyProvider }) => {
  const core = {
    id: await legId(header.id, fromUserId, toUserId),
    type: MessageType.ROUTED_LEG,
    from_user_id: fromUserId,
    to_user_id: toUserId,
    created_at: new Date().toISOString(),
    payload: {
      v: RECORD_VERSION,
      header: headerCore(header),
      // Version 1 has no fees, so every leg carries the header's amount.
      amount: header.amount,
      currency: header.currency,
    },
  };
  return { ...core, authorship: await signTallyMessage(core, keyProvider) };
};

/**
 * A leg's own values: its header, an amount equal to the header's (version 1)
 * in the header's currency, and the derived id. Synchronous parts only.
 */
export const hasValidLegValues = (payload) =>
  Boolean(payload) &&
  isValidHeader(payload.header) &&
  Number.isSafeInteger(payload.amount) &&
  payload.amount > 0 &&
  payload.amount === payload.header.amount &&
  payload.currency === payload.header.currency;

/**
 * A leg message or ledger entry, checked in full except for the commit: the
 * values, the derived id, and the debtor's authorship proof. `expect` pins
 * the header, sender and recipient when the caller knows them.
 */
/**
 * @param {any} leg
 * @param {{ header?: any, fromUserId?: string, toUserId?: string }} [expect]
 */
export const verifyLeg = async (leg, { header, fromUserId, toUserId } = {}) => {
  if (!leg || leg.type !== MessageType.ROUTED_LEG) return false;
  const payload = leg.payload || {};
  if (!hasValidLegValues(payload)) return false;
  if (fromUserId && leg.from_user_id !== fromUserId) return false;
  if (toUserId && leg.to_user_id !== toUserId) return false;
  if (header && (await headerDigest(header)) !== (await headerDigest(payload.header))) return false;
  if (leg.id !== (await legId(payload.header.id, leg.from_user_id, leg.to_user_id))) return false;
  return verifyTallyAuthorship({
    id: leg.id,
    type: leg.type,
    from_user_id: leg.from_user_id,
    to_user_id: leg.to_user_id,
    created_at: leg.created_at || leg.originated_at || "",
    payload,
    signature: leg.signature || "",
    authorship: leg.authorship || null,
  });
};

/** A stored leg binds: its commit verifies against its header's commit key. */
export const verifyLegCommit = (entry) =>
  verifyOutcome(entry?.payload?.header, entry?.commit, Outcome.COMMIT);

/** The endpoint record's id, derived from the payment's. */
export const endpointId = (headerId) => `${headerId}_record`;

/** The payee's "ready" proof: its authorship over the header digest. */
export const readyCore = async ({ header, payeeId, payerId, createdAt }) => ({
  id: `${header.id}_ready`,
  type: MessageType.ROUTED_READY,
  from_user_id: payeeId,
  to_user_id: payerId,
  created_at: createdAt,
  payload: { v: RECORD_VERSION, header_id: header.id, header_digest: await headerDigest(header) },
});

export const verifyReady = async ({ header, payeeId, payerId, ready }) => {
  if (!ready || typeof ready.created_at !== "string") return false;
  const core = await readyCore({ header, payeeId, payerId, createdAt: ready.created_at });
  return verifyTallyAuthorship({ ...core, authorship: ready.authorship || null });
};
