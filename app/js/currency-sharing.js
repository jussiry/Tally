/*
Sharing currencies with friends (TIP-11 §Sharing).

Each app tells its friends which currencies it holds a balance in, and with
how many friends, never with whom and never how much. The friends' apps use
it to offer those currencies near the top of the currency chooser
(js/utils/currency-order.js). A currency nobody holds a balance in is no
longer passed on.

The message is `currencies_shared`, ephemeral like sync_hello: peer/client.js
sends it after sync_hello on every connection to a friend's device, and again
whenever the list changes. Each one replaces what that friend shared before.

Every standard currency is shared; a per-currency "Share with friends"
setting comes with defined currencies.
@category data
*/

import { getFriendBalances } from "./ledger.js";
import { isAcceptedFriendshipStatus } from "./utils/friendships.js";
import { normalizeSharedCurrencies } from "./models/data-model.js";

/**
 * What this user shares: per currency, how many accepted friends they hold a
 * non-zero balance in it with.
 * @param {any[]} ledger
 * @param {string} myId
 * @param {any[]} friends
 * @returns {Record<string, number>}
 */
export const getMySharedCurrencies = (ledger, myId, friends) => {
  const accepted = new Set(
    (Array.isArray(friends) ? friends : [])
      .filter((friend) => isAcceptedFriendshipStatus(friend.friendship_status))
      .map((friend) => friend.person_id)
  );
  /** @type {Record<string, number>} */
  const counts = {};
  getFriendBalances(ledger, myId).forEach((balance, friendId) => {
    if (!accepted.has(friendId)) return;
    Object.entries(balance.tallies).forEach(([code, amount]) => {
      if (amount) counts[code] = (counts[code] ?? 0) + 1;
    });
  });
  return counts;
};

/** A stable text form of a shared list, to tell whether it changed. */
export const sharedCurrenciesKey = (shared) =>
  JSON.stringify(Object.entries(shared || {}).sort(([left], [right]) => (left < right ? -1 : 1)));

/**
 * Store what a friend shared, in place. Only an accepted friend's list is
 * kept. Returns whether anything changed.
 * @param {any} state
 * @param {string} friendId
 * @param {unknown} payload The message payload: `{ currencies: { [code]: count } }`.
 */
export const applySharedCurrencies = (state, friendId, payload) => {
  const friend = (state?.user?.friends || []).find((entry) => entry.person_id === friendId);
  if (!friend || !isAcceptedFriendshipStatus(friend.friendship_status)) return false;
  const shared = normalizeSharedCurrencies(/** @type {any} */ (payload)?.currencies);
  const all = state.friend_currencies || {};
  if (sharedCurrenciesKey(all[friendId]) === sharedCurrenciesKey(shared)) return false;
  const next = { ...all };
  if (Object.keys(shared).length) next[friendId] = shared;
  else delete next[friendId];
  state.friend_currencies = next;
  return true;
};

/**
 * How many friends share each currency, over all accepted friends' lists.
 * @param {Record<string, Record<string, number>>} friendCurrencies
 * @param {Set<string>} acceptedIds
 * @returns {Record<string, number>}
 */
export const countSharedCurrencies = (friendCurrencies, acceptedIds) => {
  /** @type {Record<string, number>} */
  const counts = {};
  Object.entries(friendCurrencies || {}).forEach(([friendId, shared]) => {
    if (!acceptedIds.has(friendId)) return;
    Object.keys(shared || {}).forEach((code) => {
      counts[code] = (counts[code] ?? 0) + 1;
    });
  });
  return counts;
};
