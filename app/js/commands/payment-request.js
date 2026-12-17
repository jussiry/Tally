/*
Payment-request commands: asking a friend to pay you, responding to one of
their requests, and cancelling one of your own.

Any number of requests can be open with the same friend. None of them is
stored on the friend record: a request is open for as long as the ledger holds
no response or cancel for its request_id (see getOpenPaymentRequests in
ledger.ts). So these commands only append messages; the friend page reads the
open list back off the ledger, on every device, whatever order sync delivers
entries in.

Paying a request also creates the mirroring IOU transaction in the same tick —
accepting is equivalent to sending the friend an IOU, so tallies stay
consistent. That transaction goes through routeOutboundEntry like any other.
A request carrying a `schedule` asks for a recurring payment instead: it is
sent once, and accepting it sets up the recurring payment from this side
(commands/recurring-payment.js), which then pays on its own schedule.
@category command
*/

import { HOME_CURRENCY, isKnownCurrency, moneyPayload, toMinor } from "../money.js";
import { MessageType } from "../peer/messages.js";
import { isAcceptedFriendshipStatus } from "../utils/friendships.js";
import { asTrimmedString, createId, hasUser } from "../state-utils.js";
import {
  loadData,
  loadState,
  persistAndBuildView,
} from "../app-state.js";
import { queuePeerMessage } from "../peer/outbox.js";
import { getFriend } from "../friends-helpers.js";
import { appendLedgerEntryFromMessage, getOpenPaymentRequests } from "../ledger.js";
import { routeOutboundEntry } from "../peer/handlers.js";
import { normalizeSchedule } from "../recurring.js";
import { queueRecurringPaymentCreated } from "./recurring-payment.js";

/**
 * @param {{ friendId: string, amount: number, message?: string, schedule?: object | null, currency?: string }} options
 */
export const requestPayment = async ({ friendId, amount, message, schedule = null, currency = HOME_CURRENCY }) => {
  const normalizedFriendId = asTrimmedString(friendId);
  if (!isKnownCurrency(currency)) return loadData();
  // A decimal amount as typed, in `currency`.
  const normalizedAmount = toMinor(amount, currency);
  if (!normalizedFriendId || !(normalizedAmount > 0)) {
    return loadData();
  }

  const state = await loadState();
  if (!hasUser(state)) {
    return null;
  }

  const friend = getFriend(state, normalizedFriendId);
  if (!friend || !isAcceptedFriendshipStatus(friend.friendship_status)) {
    return loadData();
  }

  const trimmedMessage = asTrimmedString(message);
  const requestId = createId("pr");
  const normalizedSchedule = normalizeSchedule(schedule);

  const prMsg = await queuePeerMessage(state, {
    toUserId: normalizedFriendId,
    type: MessageType.PAYMENT_REQUEST,
    payload: {
      request_id: requestId,
      ...moneyPayload(normalizedAmount, currency),
      note: trimmedMessage,
      ...(normalizedSchedule ? { schedule: normalizedSchedule } : {}),
    },
  });
  appendLedgerEntryFromMessage(state, prMsg);

  return persistAndBuildView(state);
};

// Load state and find one of this friend's still-open requests, in the given
// direction. Returns null (and the caller bails) when the friend is gone, no
// longer accepted, or the request has meanwhile been answered or cancelled.
const loadOpenRequest = async (friendId, requestId, { incoming }) => {
  const normalizedFriendId = asTrimmedString(friendId);
  const normalizedRequestId = asTrimmedString(requestId);
  if (!normalizedFriendId || !normalizedRequestId) return null;

  const state = await loadState();
  if (!hasUser(state)) return null;

  const friend = getFriend(state, normalizedFriendId);
  if (!friend || !isAcceptedFriendshipStatus(friend.friendship_status)) return null;

  const request = (getOpenPaymentRequests(state.ledger, state.user.id).get(normalizedFriendId) ?? [])
    .find((open) => open.id === normalizedRequestId && open.is_incoming === incoming);
  return request ? { state, friendId: normalizedFriendId, request } : null;
};

export const respondToPaymentRequest = async (friendId, requestId, accepted) => {
  const found = await loadOpenRequest(friendId, requestId, { incoming: true });
  if (!found) return loadData();
  const { state, friendId: toUserId, request } = found;

  const responseMsg = await queuePeerMessage(state, {
    toUserId,
    type: MessageType.PAYMENT_REQUEST_RESPONSE,
    payload: {
      request_id: request.id,
      accepted,
    },
  });
  appendLedgerEntryFromMessage(state, responseMsg);

  if (accepted && request.schedule) {
    await queueRecurringPaymentCreated(state, {
      toUserId,
      amount: request.amount,
      currency: request.currency,
      note: request.note,
      schedule: request.schedule,
      requestId: request.id,
    });
  } else if (accepted) {
    const transactionId = createId("tx");
    const date = new Date().toISOString().slice(0, 10);
    const note = request.note || "Payment request accepted";

    const txMsg = await queuePeerMessage(state, {
      toUserId,
      type: MessageType.TRANSACTION_CREATED,
      payload: {
        transaction_id: transactionId,
        // Paid in the request's currency; anything but euros only as version 2.
        ...moneyPayload(request.amount, request.currency),
        date,
        note,
        message: request.note,
      },
    });
    appendLedgerEntryFromMessage(state, txMsg);
    routeOutboundEntry(state, txMsg);
  }

  return persistAndBuildView(state);
};

// Withdraw one of our own open requests. Unlike a local dismissal, this tells
// the friend: the cancel is a durable message, so their copy closes too.
export const cancelPaymentRequest = async (friendId, requestId) => {
  const found = await loadOpenRequest(friendId, requestId, { incoming: false });
  if (!found) return loadData();
  const { state, friendId: toUserId, request } = found;

  const cancelMsg = await queuePeerMessage(state, {
    toUserId,
    type: MessageType.PAYMENT_REQUEST_CANCEL,
    payload: { request_id: request.id },
  });
  appendLedgerEntryFromMessage(state, cancelMsg);

  return persistAndBuildView(state);
};
