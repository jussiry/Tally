/*
Derives a read-only view model from persisted app state.

The view model aggregates balance totals, trust agreements, and connection
data so that page binders never need to compute these values themselves.
@category ui
*/

import { createPublicPersonModel } from "../models/data-model.js";
import {
  isAcceptedFriendshipStatus,
  isDeactivatedFriendshipStatus,
} from "../utils/friendships.js";
import { getMainRelayUrl } from "../utils/relay-url.js";
import { getRelayStatus } from "../signaling/relay-status-registry.js";
import { HOME_CURRENCY } from "../money.js";
import { orderCurrencies } from "../utils/currency-order.js";
import { countSharedCurrencies, getSelfDefinitions } from "../currency-sharing.js";
import { isPrivateDefinition } from "../currency-definitions.js";
import { MessageType } from "../peer/messages.js";
import { upcastPayload } from "../record-versions.js";
import { getPendingTrustLimit, getTrustLimit } from "../utils/trust-limits.js";
import {
  getFriendBalances,
  getLatestFriendshipDefaults,
  getOpenOfflineClaims,
  getOpenPaymentRequests,
  getOpenReactivationRequests,
} from "../ledger.js";
import { getActiveRecurringPayments, getUnpaidOccurrences } from "../recurring.js";
import { Direction, getHeld } from "../routed/reservations.js";

export const buildView = (state) => {
  const user = state.user;
  const friends = Array.isArray(user.friends) ? user.friends : [];
  const openPaymentRequests = getOpenPaymentRequests(state.ledger, user.id);
  const latestDefaults = getLatestFriendshipDefaults(state.ledger, user.id);
  const openReactivations = getOpenReactivationRequests(state.ledger, user.id);
  const recurringPayments = getActiveRecurringPayments(state.ledger, user.id);
  const balances = getFriendBalances(state.ledger, user.id);
  // The currency the UI shows (TIP-11): the one chosen last in a chooser.
  const currency = state.active_currency || HOME_CURRENCY;
  const friendCurrencies = state.friend_currencies || {};

  const friendsWithInbound = friends.map((friend) => {
    const contact = state.contacts?.[friend.person_id];
    const balance = balances.get(friend.person_id);
    const tallies = balance?.tallies ?? {};

    return {
      ...friend,
      person_name: contact?.name || friend.person_name || friend.person_id,
      // Derived from the ledger (TIP-11): per currency, in whole smallest
      // units, + = the friend owes this user. The records behind them, newest first.
      tallies,
      transactions: balance?.transactions ?? [],
      // The active currency's figures, which is what the pages show.
      tally: tallies[currency] ?? 0,
      trust_limit: getTrustLimit(friend, currency),
      // Held for routed payments still in progress (TIP-7), active currency:
      // `held_out` toward this friend, `held_in` from them.
      held_out: getHeld(state, friend.person_id, Direction.OUT, currency),
      held_in: getHeld(state, friend.person_id, Direction.IN, currency),
      pending_trust_limit: getPendingTrustLimit(friend, currency),
      // What the friend shares (TIP-11 §Sharing): currency → how many of
      // their friends they hold a balance in it with.
      shared_currencies: friendCurrencies[friend.person_id] ?? {},
      // Only an accepted friend can be asked to pay or answer a request.
      pending_payment_requests: isAcceptedFriendshipStatus(friend.friendship_status)
        ? openPaymentRequests.get(friend.person_id) ?? []
        : [],
      // Each with when it next pays: the oldest unpaid due time, or the next.
      recurring_payments: isAcceptedFriendshipStatus(friend.friendship_status)
        ? (recurringPayments.get(friend.person_id) ?? []).map((recurring) => {
            const { due, next } = getUnpaidOccurrences(recurring);
            return { ...recurring, next_due_at: due[0] ?? next };
          })
        : [],
      // A deactivated friend's page shows the default and any open suggestion.
      default_info: isDeactivatedFriendshipStatus(friend.friendship_status)
        ? latestDefaults.get(friend.person_id) ?? null
        : null,
      pending_reactivation: isDeactivatedFriendshipStatus(friend.friendship_status)
        ? openReactivations.get(friend.person_id) ?? null
        : null,
    };
  });

  const acceptedFriends = friendsWithInbound.filter((friend) =>
    isAcceptedFriendshipStatus(friend.friendship_status)
  );

  // Per currency over accepted friends (never added across currencies):
  // `total` the net tally, `gross` the sum of each friend's tally's size,
  // `friends` how many friends have a tally in it. Whole smallest units.
  /** @type {Record<string, { total: number, gross: number, friends: number }>} */
  const currencyTallies = {};
  acceptedFriends.forEach((friend) => {
    Object.entries(friend.tallies).forEach(([code, amount]) => {
      if (!amount) return;
      const entry = (currencyTallies[code] ??= { total: 0, gross: 0, friends: 0 });
      entry.total += amount;
      entry.gross += Math.abs(amount);
      entry.friends += 1;
    });
  });
  const acceptedIds = new Set(acceptedFriends.map((friend) => friend.person_id));
  const sharedCounts = countSharedCurrencies(friendCurrencies, acceptedIds);
  // Currencies this user defined, whose definition this device holds. Other
  // defined currencies are offered only while in use or shared, so one
  // nobody uses any more drops out of the lists (TIP-11 §Sharing).
  const definedByMe = new Set(getSelfDefinitions(state.ledger, user.id).map(({ id }) => id));
  const definedKnown = Object.keys(state.currency_definitions || {}).filter((id) => definedByMe.has(id));
  // Per currency, how many friends use it: hold a tally in it with this
  // user, or announce it themselves. Shown in the chooser.
  const usersOf = {};
  acceptedFriends.forEach((friend) => {
    const codes = new Set([
      ...Object.keys(friend.tallies).filter((code) => friend.tallies[code]),
      ...Object.keys(friendCurrencies[friend.person_id] || {}),
    ]);
    codes.forEach((code) => {
      usersOf[code] = (usersOf[code] ?? 0) + 1;
    });
  });
  const definitions = state.currency_definitions || {};
  const privateCurrencies = Object.keys(definitions).filter((id) => isPrivateDefinition(definitions[id]));
  // Per currency, how many records this user has in it (the details popup).
  const recordsIn = {};
  (state.ledger || []).forEach((entry) => {
    if (entry?.type !== MessageType.TRANSACTION_CREATED && entry?.type !== MessageType.ROUTED_PAYMENT) return;
    const code = upcastPayload(entry.type, entry.payload)?.currency;
    if (code) recordsIn[code] = (recordsIn[code] ?? 0) + 1;
  });

  // Totals in the active currency only.
  const trustAgreements = acceptedFriends.reduce((sum, friend) => {
    return sum + friend.trust_limit;
  }, 0);

  const friendsOweTotal = acceptedFriends.reduce((sum, friend) => {
    return sum + Math.max(friend.tally, 0);
  }, 0);
  const youOweTotal = acceptedFriends.reduce((sum, friend) => {
    return sum + Math.max(-friend.tally, 0);
  }, 0);
  const totalTally = friendsOweTotal - youOweTotal;

  // What could still leave through each friend, less what routed payments
  // in progress already hold toward them.
  const availableTrust = acceptedFriends.reduce((sum, friend) => {
    return sum + Math.max(friend.trust_limit + friend.tally - friend.held_out, 0);
  }, 0);

  // Relay list: the main relay (current host) is always first and undeletable.
  // Secondary relays come from `state.relays`. Live connection statuses come
  // from `relay-status-registry`, which the relay pool writes to as sockets
  // open and close. The view-model reads the current snapshot at build time
  // and the pool re-emits the view whenever a status flips.
  const mainRelayUrl = getMainRelayUrl();
  const secondaryRelayUrls = Array.isArray(state.relays) ? state.relays : [];
  const relays = [
    { url: mainRelayUrl, is_main: true, status: getRelayStatus(mainRelayUrl) },
    ...secondaryRelayUrls.map((url) => ({
      url,
      is_main: false,
      status: getRelayStatus(url),
    })),
  ];

  return {
    you: createPublicPersonModel(user),
    friends: friendsWithInbound,
    // The currency choosers' data (TIP-11; ui-modules/components/currency-chooser.js).
    currencies: {
      active: currency,
      // The main order: tallies, then what friends share, then the presets.
      order: orderCurrencies({ tallies: currencyTallies, shared: sharedCounts, defined: definedKnown }),
      tallies: currencyTallies,
      shared: sharedCounts,
      defined: definedKnown,
      definedByMe: Array.from(definedByMe),
      // Private defined currencies: never announced, no trust limits shown.
      private: privateCurrencies,
      users: usersOf,
      records: recordsIn,
    },
    totals: {
      currency,
      totalTally,
      friendsOweTotal,
      youOweTotal,
      trustAgreements,
      availableTrust,
    },
    ledger: Array.isArray(state.ledger) ? state.ledger : [],
    relays,
    shareMyRelays: state.share_my_relays !== false,
    // STUN servers hold no persistent connection, so (unlike relays) there is
    // no live status to surface — just the configured URL list.
    stunServers: Array.isArray(state.stun_servers) ? state.stun_servers : [],
    offlineClaims: getOpenOfflineClaims(state.ledger, user.id),
  };
};
