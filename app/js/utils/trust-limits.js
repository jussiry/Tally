/*
Per-currency trust limits on a friend record (TIP-11 Part 1).

A friend keeps one agreed limit per currency (`trust_limits`) and at most one
limit waiting on a side per currency (`pending_trust_limits`), both in whole
smallest units. A currency with no limit set has none, which reads as 0.
These helpers are the only writers, so a limit of 0 and an absent one stay
the same thing.
@category data
*/

import { HOME_CURRENCY } from "../money.js";

/** The agreed limit in `currency`, in whole smallest units (0 when none). */
export const getTrustLimit = (friend, currency = HOME_CURRENCY) =>
  friend?.trust_limits?.[currency] ?? 0;

export const setTrustLimit = (friend, currency, amount) => {
  const limits = { ...(friend.trust_limits || {}) };
  if (amount > 0) limits[currency] = amount;
  else delete limits[currency];
  friend.trust_limits = limits;
};

/** `{ amount, is_incoming }` waiting in `currency`, or null. */
export const getPendingTrustLimit = (friend, currency = HOME_CURRENCY) =>
  friend?.pending_trust_limits?.[currency] ?? null;

/**
 * Sets the waiting limit in `currency`: `isIncoming` is true for the friend's
 * suggestion, false for ours, or "lowered" for one applied automatically.
 * `amount` null clears it.
 */
export const setPendingTrustLimit = (friend, currency, amount, isIncoming = null) => {
  const pending = { ...(friend.pending_trust_limits || {}) };
  if (amount === null || amount === undefined || isIncoming === null) delete pending[currency];
  else pending[currency] = { amount, is_incoming: isIncoming };
  friend.pending_trust_limits = pending;
};

export const clearPendingTrustLimits = (friend) => {
  friend.pending_trust_limits = {};
};
