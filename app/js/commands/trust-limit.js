/*
Trust-limit commands: raising/lowering the amount you allow a friend to owe
you, responding to a suggestion from them, withdrawing your own pending
suggestion, and dismissing the "they lowered it" notification.

The asymmetry between raising and lowering is load-bearing: lowering takes
effect immediately (you can always reduce your own exposure), while raising
requires the peer's agreement and sits in a pending state until they echo
it back. routeOutboundEntry encodes this logic so both this command path and
the self-mesh sync path apply the same state transition.
@category command
*/

import { HOME_CURRENCY, isKnownCurrency, toMinor } from "../money.js";
import {
  getPendingTrustLimit,
  getTrustLimit,
  setPendingTrustLimit,
  setTrustLimit,
} from "../utils/trust-limits.js";
import {
  isPeerEligibleFriendshipStatus,
  FriendshipStatus,
  PENDING_CREDIT_LIMIT_LOWERED,
} from "../utils/friendships.js";
import { asTrimmedString, hasUser } from "../state-utils.js";
import { buildView } from "../ui/view-model.js";
import {
  loadData,
  loadState,
  persistAndBuildView,
} from "../app-state.js";
import { queueTrustLimitSuggestion } from "../peer/outbox.js";
import { getFriend } from "../friends-helpers.js";
import { appendLedgerEntryFromMessage } from "../ledger.js";
import { routeOutboundEntry } from "../peer/handlers.js";

// Every command works on one currency's limit (TIP-11: limits are per
// currency), the home currency's by default; `trustLimit` is a decimal
// amount as typed.

export const updateTrustLimit = async (friendId, trustLimit, currency = HOME_CURRENCY) => {
  if (!isKnownCurrency(currency)) return loadData();
  const normalizedFriendId = asTrimmedString(friendId);
  const normalizedTrustLimit = toMinor(trustLimit, currency);
  if (!normalizedFriendId || !(normalizedTrustLimit >= 0)) {
    return loadData();
  }

  const state = await loadState();
  if (!hasUser(state)) {
    return null;
  }

  const friend = getFriend(state, normalizedFriendId);
  if (!friend) {
    return loadData();
  }
  if (
    friend.friendship_status === FriendshipStatus.PENDING_INCOMING ||
    friend.friendship_status === FriendshipStatus.REJECTED
  ) {
    return buildView(state);
  }

  const existingLimit = getTrustLimit(friend, currency);
  if (normalizedTrustLimit === existingLimit) {
    return buildView(state);
  }

  const msg = await queueTrustLimitSuggestion(state, normalizedFriendId, normalizedTrustLimit, currency);
  appendLedgerEntryFromMessage(state, msg);
  routeOutboundEntry(state, msg);

  return persistAndBuildView(state);
};

export const respondToTrustLimitSuggestion = async (friendId, accepted, currency = HOME_CURRENCY) => {
  if (!isKnownCurrency(currency)) return loadData();
  const normalizedFriendId = asTrimmedString(friendId);
  if (!normalizedFriendId) {
    return loadData();
  }

  const state = await loadState();
  if (!hasUser(state)) {
    return null;
  }

  const friend = getFriend(state, normalizedFriendId);
  const pending = getPendingTrustLimit(friend, currency);
  if (!friend || pending?.is_incoming !== true) {
    return loadData();
  }

  const pendingLimit = pending.amount;

  // Apply state directly on this device first — the agreed/rejected limit must
  // be set before the response message is created so the payload is correct.
  // routeOutboundEntry applied to the same message is a no-op on this device
  // (it sees the already-applied state) but correctly rehydrates the other device.
  if (accepted) {
    setTrustLimit(friend, currency, pendingLimit);
  }
  setPendingTrustLimit(friend, currency, null);

  // On agree: echo the agreed limit so the peer applies it. On disagree: echo
  // the current (unchanged) limit so the peer reverts their pending state.
  const responseLimit = accepted ? pendingLimit : getTrustLimit(friend, currency);

  if (isPeerEligibleFriendshipStatus(friend.friendship_status)) {
    const msg = await queueTrustLimitSuggestion(state, normalizedFriendId, responseLimit, currency);
    appendLedgerEntryFromMessage(state, msg);
    routeOutboundEntry(state, msg);
  }

  return persistAndBuildView(state);
};

export const cancelTrustLimitSuggestion = async (friendId, currency = HOME_CURRENCY) => {
  if (!isKnownCurrency(currency)) return loadData();
  const normalizedFriendId = asTrimmedString(friendId);
  if (!normalizedFriendId) {
    return loadData();
  }

  const state = await loadState();
  if (!hasUser(state)) {
    return null;
  }

  const friend = getFriend(state, normalizedFriendId);
  if (!friend || getPendingTrustLimit(friend, currency)?.is_incoming !== false) {
    return loadData();
  }

  const currentLimit = getTrustLimit(friend, currency);

  if (isPeerEligibleFriendshipStatus(friend.friendship_status)) {
    const msg = await queueTrustLimitSuggestion(state, normalizedFriendId, currentLimit, currency);
    appendLedgerEntryFromMessage(state, msg);
    routeOutboundEntry(state, msg);
  }

  return persistAndBuildView(state);
};

export const dismissTrustLimitNotification = async (friendId, currency = HOME_CURRENCY) => {
  if (!isKnownCurrency(currency)) return loadData();
  const normalizedFriendId = asTrimmedString(friendId);
  if (!normalizedFriendId) {
    return loadData();
  }

  const state = await loadState();
  if (!hasUser(state)) {
    return null;
  }

  const friend = getFriend(state, normalizedFriendId);
  if (!friend || getPendingTrustLimit(friend, currency)?.is_incoming !== PENDING_CREDIT_LIMIT_LOWERED) {
    return loadData();
  }

  setPendingTrustLimit(friend, currency, null);

  return persistAndBuildView(state);
};
