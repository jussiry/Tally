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

Every currency in use is shared except a private one: privacy is part of a
defined currency's definition, the same for everyone who holds it
(`isCurrencyShared`). A private currency so stays with the people who send
each other records in it. A defined currency whose definition hasn't
arrived isn't shared either, since nobody can tell yet.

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
import { isDefinedCurrencyId, isPrivateDefinition } from "./currency-definitions.js";

/**
 * The definitions carried by this user's `currency_defined` self entries:
 * the currencies they defined, on whichever device. Unchecked; callers check
 * each against its id before storing it.
 * @returns {Array<{ id: string, definition: unknown }>}
 */
export const getSelfDefinitions = (ledger, myId) =>
  (Array.isArray(ledger) ? ledger : [])
    .filter(
      (entry) =>
        entry?.type === MessageType.CURRENCY_DEFINED &&
        entry.from_user_id === myId &&
        entry.to_user_id === myId &&
        isDefinedCurrencyId(entry.payload?.currency) &&
        entry.payload?.definition
    )
    .map((entry) => ({ id: entry.payload.currency, definition: entry.payload.definition }));

/**
 * Whether a currency is announced to friends: a standard one always, a
 * defined one when its definition is known and it isn't private.
 * @param {string} code
 * @param {Record<string, any>} [definitions] id → definition
 */
export const isCurrencyShared = (code, definitions = {}) => {
  if (!isDefinedCurrencyId(code)) return true;
  const definition = definitions?.[code];
  return Boolean(definition) && !isPrivateDefinition(definition);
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
 * What this user shares: per currency that is shared (`isCurrencyShared`),
 * how many accepted friends they hold a non-zero balance in it with.
 * @param {any[]} ledger
 * @param {string} myId
 * @param {any[]} friends
 * @param {Record<string, any>} [definitions] Known definitions, id → definition.
 * @returns {Record<string, number>}
 */
export const getMySharedCurrencies = (ledger, myId, friends, definitions = {}) => {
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
  Object.keys(counts).forEach((code) => {
    if (!isCurrencyShared(code, definitions)) delete counts[code];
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
