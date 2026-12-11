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
      // The home currency's figures, which is all the Part 1 UI shows.
      tally: tallies[HOME_CURRENCY] ?? 0,
      trust_limit: getTrustLimit(friend, HOME_CURRENCY),
      // Held for routed payments still in progress (TIP-7), home currency:
      // `held_out` toward this friend, `held_in` from them.
      held_out: getHeld(state, friend.person_id, Direction.OUT, HOME_CURRENCY),
      held_in: getHeld(state, friend.person_id, Direction.IN, HOME_CURRENCY),
      pending_trust_limit: getPendingTrustLimit(friend, HOME_CURRENCY),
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

  // Totals in the home currency only: amounts in different currencies are
  // never added together.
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
    totals: {
      currency: HOME_CURRENCY,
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
