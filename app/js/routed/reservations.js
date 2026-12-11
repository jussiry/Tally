/*
In-flight reservations and edge capacity for routed payments (TIP-7
§In-flight reservations, TIP-15 §Trust on every hop).

A node that signs a routed payment holds the amount on both of its edges until
a commit or cancel arrives, so two payments in flight through the same friend
can't together exceed a trust limit that each fits alone. The holds are read
from the payments in `state.routed_payments` (payments.js keeps them there,
persisted), so a reload keeps them.

capacity(X → Y) = L + t − reserved(X → Y): how much more X can come to owe Y,
where L is their agreed trust limit in the currency and t is what Y owes X.
From this user's side, with T its tally with the friend (+ = the friend owes
this user):
  incoming (the friend comes to owe this user more):  L − T − held in
  outgoing (this user comes to owe the friend more):  L + T − held out

Pure: state in, numbers out. The view model reads it too, so held credit
shows on friend pages and comes off available trust.
@category data
*/

import { getFriendBalances } from "../ledger.js";
import { getTrustLimit } from "../utils/trust-limits.js";
import { isAcceptedFriendshipStatus } from "../utils/friendships.js";

export const Direction = Object.freeze({ IN: "in", OUT: "out" });

// Balances are derived from the whole ledger; a search evaluates many edges
// against the same state, so the result is kept per ledger array.
const balanceCache = new WeakMap();
const balancesOf = (state) => {
  const ledger = Array.isArray(state?.ledger) ? state.ledger : [];
  let balances = balanceCache.get(ledger);
  if (!balances) {
    balances = getFriendBalances(ledger, state?.user?.id || "");
    balanceCache.set(ledger, balances);
  }
  return balances;
};

/** This user's tally with a friend in `currency`: + = the friend owes this user. */
export const getTally = (state, friendId, currency) =>
  balancesOf(state).get(friendId)?.tallies?.[currency] ?? 0;

/** Every hold of every payment in flight: `{ payment_id, friend_id, direction, currency, amount }`. */
export const getHolds = (state) =>
  (Array.isArray(state?.routed_payments) ? state.routed_payments : []).flatMap((payment) =>
    (Array.isArray(payment.held) ? payment.held : []).map((hold) => ({ ...hold, payment_id: payment.id }))
  );

/** The amount held on one edge in one direction and currency. */
export const getHeld = (state, friendId, direction, currency) =>
  getHolds(state)
    .filter((hold) => hold.friend_id === friendId && hold.direction === direction && hold.currency === currency)
    .reduce((sum, hold) => sum + hold.amount, 0);

const acceptedFriend = (state, friendId) => {
  const friend = (state?.user?.friends || []).find((candidate) => candidate.person_id === friendId);
  return friend && isAcceptedFriendshipStatus(friend.friendship_status) ? friend : null;
};

/** How much more the friend can come to owe this user, after holds. */
export const getCapacityIn = (state, friendId, currency) => {
  const friend = acceptedFriend(state, friendId);
  if (!friend) return 0;
  const limit = getTrustLimit(friend, currency);
  return limit - getTally(state, friendId, currency) - getHeld(state, friendId, Direction.IN, currency);
};

/** How much more this user can come to owe the friend, after holds. */
export const getCapacityOut = (state, friendId, currency) => {
  const friend = acceptedFriend(state, friendId);
  if (!friend) return 0;
  const limit = getTrustLimit(friend, currency);
  return limit + getTally(state, friendId, currency) - getHeld(state, friendId, Direction.OUT, currency);
};
