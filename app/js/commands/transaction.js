/*
IOU transaction commands. createTransaction records that the user has signed
a tally toward a friend (a "sent IOU") and propagates the transaction to the
peer. The tally itself is derived from the ledger (ledger.ts getFriendBalances).

Paying someone who isn't a friend goes through a route of friends (TIP-7):
findRoutedPaymentRoute asks for one, and createRoutedPayment pays along it.
The payment itself runs in js/routed/payments.js.

State is mutated via routeOutboundEntry so the same logic runs whether the
transaction was created on this device or received via self-mesh sync.
@category command
*/

import { HOME_CURRENCY, moneyPayload, toMinor } from "../money.js";
import { MessageType } from "../peer/messages.js";
import { isAcceptedFriendshipStatus } from "../utils/friendships.js";
import { asTrimmedString, createId, hasUser } from "../state-utils.js";
import {
  loadData,
  loadState,
  persistAndBuildView,
} from "../app-state.js";
import { queuePeerMessage } from "../peer/outbox.js";
import { getDisplayName, getFriend } from "../friends-helpers.js";
import { appendLedgerEntryFromMessage } from "../ledger.js";
import { routeOutboundEntry } from "../peer/handlers.js";
import { findPaymentRoute, startRoutedPayment } from "../routed/payments.js";

/** `amount` is a decimal amount as typed, in the home currency. */
export const createTransaction = async ({ friendId, amount, message }) => {
  const normalizedFriendId = asTrimmedString(friendId);
  const normalizedAmount = toMinor(amount, HOME_CURRENCY);
  if (!normalizedFriendId || !(normalizedAmount > 0)) {
    return loadData();
  }

  const state = await loadState();
  if (!hasUser(state)) {
    return null;
  }

  const displayName = getDisplayName(state, normalizedFriendId);
  const friend = getFriend(state, normalizedFriendId);
  if (!friend || !isAcceptedFriendshipStatus(friend.friendship_status)) {
    return loadData();
  }

  friend.person_name = displayName;

  const trimmedMessage = asTrimmedString(message);
  const timestamp = new Date();
  const date = timestamp.toISOString().slice(0, 10);
  const transactionId = createId("tx");
  const note = trimmedMessage.length ? trimmedMessage : "record signed";

  const txMsg = await queuePeerMessage(state, {
    toUserId: normalizedFriendId,
    type: MessageType.TRANSACTION_CREATED,
    payload: {
      transaction_id: transactionId,
      ...moneyPayload(normalizedAmount, HOME_CURRENCY),
      date,
      note,
      message: trimmedMessage,
    },
  });
  appendLedgerEntryFromMessage(state, txMsg);
  routeOutboundEntry(state, txMsg);

  return persistAndBuildView(state);
};

/**
 * A route of friends to `payeeId` with enough trust for `amount` (a decimal
 * amount as typed, in the home currency): `{ route_id, first_hop, legs }`,
 * or null.
 */
export const findRoutedPaymentRoute = async ({ payeeId, payeeName = "", amount }) => {
  const minor = toMinor(amount, HOME_CURRENCY);
  if (!asTrimmedString(payeeId) || !(minor > 0)) return null;
  return findPaymentRoute({ payeeId, payeeName, amount: minor, currency: HOME_CURRENCY });
};

/**
 * Pay `payeeId` along `route` (from findRoutedPaymentRoute). Resolves to
 * `{ id }` once the proposal is on its way, or `{ error }`; progress comes
 * through subscribeRoutedPayments (js/routed/payments.js).
 */
export const createRoutedPayment = async ({ payeeId, payeeName = "", amount, note = "", route }) => {
  const minor = toMinor(amount, HOME_CURRENCY);
  if (!asTrimmedString(payeeId) || !(minor > 0) || !route) return { error: "invalid" };
  return startRoutedPayment({ payeeId, payeeName, amount: minor, currency: HOME_CURRENCY, note, route });
};
