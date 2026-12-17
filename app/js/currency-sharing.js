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

Sharing is a choice per currency, kept as `currency_settings` self entries
so all of the user's devices agree (`getCurrencySettings`). Without one, a
standard currency is shared, and a defined currency only when some friend
already shares it: a currency someone keeps private then stays with the
people who hold records in it, instead of being announced onwards by
everyone they paid (`isCurrencyShared`).

Definitions travel separately (`currency_definitions`): to a friend, those
of the defined currencies in records between the two and in what this user
shares; to the user's own devices, all of them (`definitionsFor`).
@category data
*/

import { getFriendBalances } from "./ledger.js";
import { isAcceptedFriendshipStatus } from "./utils/friendships.js";
import { normalizeSharedCurrencies } from "./models/data-model.js";
import { MessageType } from "./peer/messages.js";
import { upcastPayload } from "./record-versions.js";
import { isDefinedCurrencyId } from "./currency-definitions.js";

/**
 * This user's sharing choice per currency, the latest `currency_settings`
 * self entry for each.
 * @param {any[]} ledger
 * @param {string} myId
 * @returns {Record<string, { share: boolean, at: string }>}
 */
export const getCurrencySettings = (ledger, myId) => {
  /** @type {Record<string, { share: boolean, at: string }>} */
  const settings = {};
  (Array.isArray(ledger) ? ledger : []).forEach((entry) => {
    if (entry?.type !== MessageType.CURRENCY_SETTINGS) return;
    if (entry.from_user_id !== myId || entry.to_user_id !== myId) return;
    const { currency, share } = entry.payload || {};
    if (typeof currency !== "string" || typeof share !== "boolean") return;
    // The author's time (signed), else when this device stored it.
    const at = String(entry.originated_at || entry.timestamp || entry.created_at || "");
    if (!settings[currency] || settings[currency].at < at) settings[currency] = { share, at };
  });
  return settings;
};

/**
 * The definitions carried by this user's `currency_settings` self entries:
 * the currencies they defined, on whichever device. Unchecked; callers check
 * each against its id before storing it.
 * @returns {Array<{ id: string, definition: unknown }>}
 */
export const getSelfDefinitions = (ledger, myId) =>
  (Array.isArray(ledger) ? ledger : [])
    .filter(
      (entry) =>
        entry?.type === MessageType.CURRENCY_SETTINGS &&
        entry.from_user_id === myId &&
        entry.to_user_id === myId &&
        isDefinedCurrencyId(entry.payload?.currency) &&
        entry.payload?.definition
    )
    .map((entry) => ({ id: entry.payload.currency, definition: entry.payload.definition }));

/**
 * Whether this user shares a currency: their own choice when they made one,
 * else on for a standard currency, and for a defined one only when a friend
 * shares it too.
 * @param {string} code
 * @param {Record<string, { share: boolean }>} settings
 * @param {Record<string, number>} [friendsShare] How many friends share each currency.
 */
export const isCurrencyShared = (code, settings, friendsShare = {}) => {
  const choice = settings?.[code]?.share;
  if (typeof choice === "boolean") return choice;
  return isDefinedCurrencyId(code) ? (friendsShare[code] ?? 0) > 0 : true;
};

/**
 * The defined currencies named in some ledger entries: amounts, trust limits
 * and default tallies.
 * @param {any[]} entries
 * @returns {Set<string>}
 */
export const definedCurrenciesIn = (entries) => {
  const ids = new Set();
  const note = (value) => {
    if (isDefinedCurrencyId(value)) ids.add(value);
  };
  (Array.isArray(entries) ? entries : []).forEach((entry) => {
    const payload = upcastPayload(entry?.type, entry?.payload);
    if (!payload) return;
    note(payload.currency);
    Object.values(payload).forEach((value) => {
      if (value && typeof value === "object" && !Array.isArray(value)) note(/** @type {any} */ (value).currency);
    });
    if (Array.isArray(payload.tallies)) payload.tallies.forEach((money) => note(money?.currency));
  });
  return ids;
};

/**
 * The definitions to give one peer: for a friend, those of the defined
 * currencies in the records between you and in what you share; for your own
 * device, every one you hold. Only those you hold a definition for.
 * @param {{ scope: "self" | "friend", entries: any[], shared?: Record<string, number>, definitions: Record<string, any> }} input
 * @returns {Record<string, any>} id → definition
 */
export const definitionsFor = ({ scope, entries, shared = {}, definitions }) => {
  const ids =
    scope === "self"
      ? new Set(Object.keys(definitions || {}))
      : new Set([...definedCurrenciesIn(entries), ...Object.keys(shared).filter(isDefinedCurrencyId)]);
  /** @type {Record<string, any>} */
  const out = {};
  ids.forEach((id) => {
    if (definitions?.[id]) out[id] = definitions[id];
  });
  return out;
};

/**
 * What this user shares: per currency they share (`isCurrencyShared`), how
 * many accepted friends they hold a non-zero balance in it with.
 * @param {any[]} ledger
 * @param {string} myId
 * @param {any[]} friends
 * @param {Record<string, Record<string, number>>} [friendCurrencies] What each friend shares.
 * @returns {Record<string, number>}
 */
export const getMySharedCurrencies = (ledger, myId, friends, friendCurrencies = {}) => {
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
  const settings = getCurrencySettings(ledger, myId);
  const friendsShare = countSharedCurrencies(friendCurrencies, accepted);
  Object.keys(counts).forEach((code) => {
    if (!isCurrencyShared(code, settings, friendsShare)) delete counts[code];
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
