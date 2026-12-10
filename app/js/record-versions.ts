/*
Record versions (TIP-11, Ledger §10).

Signed records are never rewritten, so a payload stays in the version it was
written in. Readers upcast every payload to the latest version on read and
only ever handle that shape. Version 1 wrote amounts as euro decimals
(`amount_eur`, `credit_limit_eur`, …); version 2 writes whole smallest units
with a currency. A version 2 record carries no `*_eur` field, so an app from
before TIP-11 fails its value check and drops it instead of miscounting it.
@category data
*/

import { MessageType } from "./peer/messages.js";
import { isCurrencyCode, toMinor } from "./money.js";


/** An amount in whole smallest units of `currency` (money.ts). */
export interface Money {
  amount: number;
  currency: string;
}

export const PAYLOAD_VERSION = 2;

// Version 1 money fields and where version 2 keeps them. A record's main
// amount becomes `amount` + `currency`; a trust limit becomes a Money object.
const V1_AMOUNT_TYPES = new Set<string>([
  MessageType.TRANSACTION_CREATED,
  MessageType.PAYMENT_REQUEST,
  MessageType.RECURRING_PAYMENT_CREATED,
  MessageType.OFFLINE_CLAIM,
  MessageType.LINK_PAYMENT,
]);
const V1_LIMIT_FIELDS: Record<string, [string, string]> = {
  [MessageType.TRUST_LIMIT_SUGGESTION]: ["credit_limit_eur", "trust_limit"],
  [MessageType.FRIEND_REQUEST]: ["suggested_credit_limit_eur", "suggested_trust_limit"],
  [MessageType.FRIEND_ACCEPT]: ["trust_credit_limit_eur", "trust_limit"],
  [MessageType.REACTIVATION_REQUEST]: ["trust_credit_limit_eur", "trust_limit"],
};

export const isPresent = (value: unknown): boolean => value !== undefined && value !== null;
const euros = (value: unknown): Money => ({ amount: toMinor(value, "EUR"), currency: "EUR" });

/**
 * A payload in the version 2 shape, whatever version it was written in.
 * Version 1 amounts are euros (`*_eur`) and become whole cents; signed
 * records are never rewritten, so this runs on every read. Returns null for
 * a version this app doesn't know, which readers treat as unreadable.
 */
export const upcastPayload = (
  type: string,
  payload: Record<string, unknown> | null | undefined
): Record<string, unknown> | null => {
  const p = payload && typeof payload === "object" ? payload : {};
  if (p.v === PAYLOAD_VERSION) return p;
  if (p.v !== undefined && p.v !== 1) return null;

  const out: Record<string, unknown> = { ...p, v: PAYLOAD_VERSION };
  if (V1_AMOUNT_TYPES.has(type)) {
    delete out.amount_eur;
    if (isPresent(p.amount_eur)) Object.assign(out, euros(p.amount_eur));
  }
  const limit = V1_LIMIT_FIELDS[type];
  if (limit) {
    const [from, to] = limit;
    delete out[from];
    if (isPresent(p[from])) out[to] = euros(p[from]);
  }
  if (type === MessageType.FRIENDSHIP_DEFAULT) {
    delete out.tally_eur;
    if (isPresent(p.tally_eur)) out.tallies = [euros(p.tally_eur)];
  }
  return out;
};

/** The entry with its payload upcast, or null when the payload is unreadable. */
export const upcastEntry = <T extends { type: string; payload: Record<string, unknown> }>(
  entry: T
): T | null => {
  const payload = upcastPayload(entry.type, entry.payload);
  return payload ? { ...entry, payload } : null;
};

export const isMoney = (value: unknown, check: (amount: number) => boolean): value is Money => {
  if (!value || typeof value !== "object") return false;
  const { amount, currency } = value as Record<string, unknown>;
  return Number.isSafeInteger(amount) && check(amount as number) && isCurrencyCode(currency);
};

/** A record's main amount (version 2 payload), when it is a positive one. */
export const readAmount = (payload: Record<string, unknown> | null | undefined): Money | null =>
  isMoney(payload, (amount) => amount > 0)
    ? { amount: payload!.amount as number, currency: payload!.currency as string }
    : null;

/** A trust limit (version 2 Money object), when it is a valid one. */
export const readLimit = (value: unknown): Money | null =>
  isMoney(value, (amount) => amount >= 0) ? { amount: value.amount, currency: value.currency } : null;

// A friendship_default's list of tallies, keeping the well-formed ones.
export const readTallies = (value: unknown): Money[] =>
  Array.isArray(value)
    ? value.filter((money): money is Money => isMoney(money, () => true)).map(({ amount, currency }) => ({ amount, currency }))
    : [];
