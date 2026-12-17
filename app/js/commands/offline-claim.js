/*
Records by link (TIP-4): invite someone not on Tally yet as a friend, give
them a record, or ask them for one, with a link shared any way the user likes.

The author writes a signed, self-addressed entry for the link: its direction,
amount, note, and a commitment to a secret that travels only in the link. The
entry lets the author's devices list the link, share it again or withdraw it,
and recognise the person who opens it. It closes once the record carrying its
claim_id is in the ledger.

The opener's client (claimFromLink) sends the author a friend request carrying
the secret, and the author's client accepts at once (peer/handlers.js). For a
record sent, the author's client then sends it. For a request, the opener has
agreed to the amount, so their client signs the record and sends it right
behind the friend request: the record must not wait on the device where the
link was opened, which may be a browser never used again. The author's client
handles messages in arrival order, so the friendship is accepted first. A
request is no promise, so nothing is owed until the opener signs that record.
@category command
*/

import { HOME_CURRENCY, addDefinedCurrencies, fromMinor, isDefinedCurrency, isKnownCurrency, moneyPayload, toMinor } from "../money.js";
import { verifyDefinition } from "../currency-definitions.js";
import { loadData, loadState, persistAndBuildView } from "../app-state.js";
import { MessageType } from "../peer/messages.js";
import { queuePeerMessage } from "../peer/outbox.js";
import { appendSelfLedgerEntry } from "../peer/self-entry.js";
import { sendLinkRecord } from "../peer/handlers.js";
import { ClaimDirection, getOpenOfflineClaims, appendLedgerEntryFromMessage } from "../ledger.js";
import { sha256HexOfString } from "../crypto/secp256k1.js";
import { asTrimmedString, createId, hasUser } from "../state-utils.js";
import { getFriend } from "../friends-helpers.js";
import { isAcceptedFriendshipStatus, isDeactivatedFriendshipStatus } from "../utils/friendships.js";
import { createFriend } from "./friendship.js";
import { createClaimSecret, encodeClaimLink } from "../utils/claim-link.js";

const getShareableRelays = (state) =>
  state.share_my_relays === false ? [] : Array.isArray(state.relays) ? state.relays : [];

/** The link for an open claim of this user's. */
export const getClaimLink = (state, claim) =>
  encodeClaimLink(window.location.origin, {
    direction: claim.direction,
    claimId: claim.claim_id,
    key: state.user.id,
    secret: claim.secret,
    senderName: state.user.name,
    recipientName: claim.recipient_name,
    // Links carry a decimal amount, its currency, and the definition of a
    // defined one (utils/claim-link.js).
    amount: fromMinor(claim.amount, claim.currency),
    currency: claim.currency,
    definition: state.currency_definitions?.[claim.currency] ?? null,
    note: claim.note,
    relays: getShareableRelays(state),
  });

export const createOfflineClaim = async ({ direction, recipientName, amount, note, currency = HOME_CURRENCY }) => {
  const normalizedDirection = Object.values(ClaimDirection).includes(direction) ? direction : ClaimDirection.SEND;
  const isInvitation = normalizedDirection === ClaimDirection.FRIEND;
  if (!isKnownCurrency(currency)) return null;
  // A decimal amount as typed, in the chosen currency.
  const normalizedAmount = isInvitation ? 0 : toMinor(amount, currency);
  const name = asTrimmedString(recipientName);
  if (!name || (!isInvitation && !(normalizedAmount > 0))) return null;

  const state = await loadState();
  if (!hasUser(state)) return null;

  const secret = createClaimSecret();
  const claim = {
    claim_id: createId("claim"),
    direction: normalizedDirection,
    commitment: await sha256HexOfString(secret),
    // Kept so the link can be shared again, from any of this user's devices.
    // Self-addressed entries never leave the user's own devices.
    secret,
    amount: normalizedAmount,
    currency,
    note: isInvitation ? "" : asTrimmedString(note),
    recipient_name: name,
  };
  const { amount: _amount, currency: _currency, ...fields } = claim;
  await appendSelfLedgerEntry(state, MessageType.OFFLINE_CLAIM, {
    ...fields,
    ...(isInvitation ? {} : moneyPayload(claim.amount, claim.currency)),
  });
  await persistAndBuildView(state);
  return { claim, link: getClaimLink(state, claim) };
};

export const revokeOfflineClaim = async (claimId) => {
  const state = await loadState();
  if (!hasUser(state)) return null;
  const isOpen = getOpenOfflineClaims(state.ledger, state.user.id).some((c) => c.claim_id === claimId);
  if (!isOpen) return loadData();
  await appendSelfLedgerEntry(state, MessageType.OFFLINE_CLAIM_REVOKED, { claim_id: claimId });
  return persistAndBuildView(state);
};

const sendFriendRequestWithProof = async (state, parsed) => {
  const requestMsg = await queuePeerMessage(state, {
    toUserId: parsed.key,
    type: MessageType.FRIEND_REQUEST,
    payload: { requester_name: state.user.name, claim_proof: parsed.secret },
  });
  if (requestMsg) appendLedgerEntryFromMessage(state, requestMsg);
};

/**
 * A link in a defined currency must carry a definition that matches it; the
 * definition is then known for showing the amount, before anything is saved.
 * Returns false for a link whose currency can't be read.
 */
export const verifyClaimCurrency = async (parsed) => {
  if (!parsed?.amount || !isDefinedCurrency(parsed.currency)) return true;
  const definition = await verifyDefinition(parsed.currency, parsed.definition);
  if (!definition) return false;
  parsed.definition = definition;
  addDefinedCurrencies({ [parsed.currency]: definition });
  return true;
};

/**
 * Opener side: act on a record link, on a brand-new account or an existing
 * one, whether or not the author is already a friend. For a request, the
 * caller has already asked the user to agree. Resolves "sent", "self" or
 * "unavailable".
 */
export const claimFromLink = async (parsed) => {
  const state = await loadState();
  if (!hasUser(state) || !parsed?.key || !parsed?.secret) return "unavailable";
  if (parsed.key === state.user.id) return "self";

  const friend = getFriend(state, parsed.key);
  if (isDeactivatedFriendshipStatus(friend?.friendship_status)) return "unavailable";

  if (!(await verifyClaimCurrency(parsed))) return "unavailable";
  if (isDefinedCurrency(parsed.currency) && parsed.definition) {
    state.currency_definitions = { ...(state.currency_definitions || {}), [parsed.currency]: parsed.definition };
  }
  const payment = parsed.isRequest
    ? { claim_id: parsed.claimId, amount: toMinor(parsed.amount, parsed.currency), currency: parsed.currency, note: parsed.note }
    : null;
  if (payment && isAcceptedFriendshipStatus(friend?.friendship_status)) {
    await sendLinkRecord(state, parsed.key, payment);
    await persistAndBuildView(state);
    return "sent";
  }

  if (!friend) {
    await createFriend({
      friendId: parsed.key,
      name: parsed.senderName,
      relays: parsed.relays,
      claimProof: parsed.secret,
    });
  } else {
    // Already connected (or a request is pending): send the proof in a request
    // of its own; the author's client handles it before any status checks.
    await sendFriendRequestWithProof(state, parsed);
  }
  if (payment) {
    // Queued after the friend request, so it arrives after it. Our own tally
    // shows it once the author's accept arrives (applyInboundFriendAccept).
    await sendLinkRecord(await loadState(), parsed.key, payment);
  }
  await persistAndBuildView(await loadState());
  return "sent";
};
