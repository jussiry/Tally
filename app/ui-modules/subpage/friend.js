/*
This module binds the friend detail subpage. It renders tally/trust summary cards, injects friend-specific labels, and lists recent transactions.

The tally and trust limit show as one box per currency with this friend (TIP-11), two to a row: the active currency's first, then the others with a tally or a trust limit. A private currency's box has no trust limit; a trust limit opens the trust page in its currency. The records card can be filtered to one currency.

A deactivated friendship (after a default) shows its records read-only as history, with the default notice on top, a way to suggest or answer reactivation, and a button to delete the history (commands/friendship-default.js).

An incoming friend request shows only the request with its Accept and Reject buttons: the tally and trust cards and the records card are removed.

Records of routed payments (TIP-7) are muted rows. The payer's and payee's say whom the payment went to or came from; an intermediary's links the friend on the other side, whose row has the opposite amount, so the two add up to zero. While a routed payment is in progress, the amount it holds shows under the tally.
@category ui
*/

import {
  acceptFriend,
  rejectFriend,
  removeFriendRequest,
} from "../../js/commands/friendship.js";
import {
  cancelTrustLimitSuggestion,
  dismissTrustLimitNotification,
  respondToTrustLimitSuggestion,
} from "../../js/commands/trust-limit.js";
import {
  cancelPaymentRequest,
  respondToPaymentRequest,
} from "../../js/commands/payment-request.js";
import { dismissNameChangeNotification } from "../../js/commands/user.js";
import { cancelRecurringPayment } from "../../js/commands/recurring-payment.js";
import { describeSchedule } from "../../js/recurring.js";
import {
  defaultOnFriendship,
  deleteDeactivatedFriendHistory,
  respondToReactivation,
  suggestReactivation,
} from "../../js/commands/friendship-default.js";
import {
  FriendshipStatus,
  PENDING_CREDIT_LIMIT_LOWERED,
  isAcceptedFriendshipStatus,
  isDeactivatedFriendshipStatus,
} from "../../js/utils/friendships.js";
import { formatDate } from "../../js/ui/format.js";
import { formatAmount, getCurrency, isDefinedCurrency, isKnownCurrency } from "../../js/money.js";
import { getTrustLimit } from "../../js/utils/trust-limits.js";
import { setActiveCurrency } from "../../js/commands/currency.js";
import { setAmount } from "../../js/ui/amount.js";
import { createFriendIcon, setFriendIconStatus } from "../components/friend-icon.js";
import { initInfiniteList } from "../../js/ui/infinite-list.js";
import { getConnectedPeerIds, getServerPresentPeerIds } from "../../js/peer/status.js";
import { ConfirmVariant, showConfirmModal } from "../components/confirm-modal.js";
import { isSameRelayUrl } from "../../js/utils/relay-url.js";

/**
 * The currencies to show a box for with this friend: the active one always,
 * first, then any with a tally (largest first) or a trust limit.
 */
const friendCurrencyCodes = (friend, active) => {
  const tallies = friend?.tallies || {};
  const withTally = Object.keys(tallies)
    .filter((code) => tallies[code] && code !== active)
    .sort((left, right) => Math.abs(tallies[right]) - Math.abs(tallies[left]));
  const withTrust = Object.keys({ ...(friend?.trust_limits || {}), ...(friend?.pending_trust_limits || {}) }).filter(
    (code) => code !== active && !withTally.includes(code) && isKnownCurrency(code)
  );
  return [active, ...withTally, ...withTrust];
};

/**
 * One box per currency (TIP-11), two to a row: who owes whom, the tally, and
 * unless the currency is private, the trust limit as a button that opens the
 * trust page in that currency. The active currency's box comes first; what a
 * routed payment holds is known for the active currency only.
 */
const renderCurrencyBoxes = (root, data, { friend, friendId, friendshipStatus, hasRecords, isDeactivated }) => {
  const listEl = root.querySelector('[data-list="friend-currencies"]');
  const template = root.querySelector('[data-template="friend-currency"]');
  if (!listEl || !(template instanceof HTMLTemplateElement)) return;
  const active = data.totals.currency;
  const privateCodes = data.currencies?.private || [];
  const codes = hasRecords ? friendCurrencyCodes(friend, active) : [active];
  const canEditTrust =
    Boolean(friendId) &&
    (friendshipStatus === FriendshipStatus.ACCEPTED || friendshipStatus === FriendshipStatus.PENDING_OUTGOING);
  listEl.replaceChildren(
    ...codes.map((code) => {
      const box = /** @type {HTMLElement} */ (template.content.firstElementChild.cloneNode(true));
      const name = getCurrency(code)?.name ?? code;
      const isPrivate = privateCodes.includes(code);
      box.dataset.currency = code;

      const tally = friend?.tallies?.[code] ?? 0;
      const labelEl = box.querySelector('[data-bind="tally-label"]');
      if (labelEl) {
        labelEl.textContent = isDeactivated
          ? tally >= 0 ? "owed you" : "you owed"
          : isAcceptedFriendshipStatus(friendshipStatus)
          ? tally >= 0 ? "owes you" : "you owe"
          : "Friendship";
      }
      const amountEl = /** @type {HTMLElement | null} */ (box.querySelector('[data-bind="tally-amount"]'));
      if (amountEl) {
        if (hasRecords) {
          setAmount(amountEl, tally, code, "signed");
          amountEl.classList.toggle("pos", tally >= 0);
          amountEl.classList.toggle("neg", tally < 0);
          amountEl.title = name;
        } else {
          amountEl.textContent = friendshipStatus === FriendshipStatus.REJECTED ? "Rejected" : "Pending";
        }
      }
      const heldEl = /** @type {HTMLElement | null} */ (box.querySelector('[data-bind="tally-held"]'));
      if (heldEl && code === active) {
        const held = Math.max(friend?.held_out || 0, friend?.held_in || 0);
        heldEl.hidden = !(held > 0);
        heldEl.textContent = held > 0 ? `${formatAmount(held, code)} held for a payment in progress` : "";
      }

      const trustButton = box.querySelector('[data-section="trust-limit"]');
      if (trustButton instanceof HTMLButtonElement) {
        if (isPrivate) {
          // Private currencies aren't routed, so they have no trust limits.
          trustButton.remove();
        } else {
          const limit = getTrustLimit(friend, code);
          const suggested = friendshipStatus === FriendshipStatus.PENDING_OUTGOING;
          const trustAmountEl = /** @type {HTMLElement | null} */ (trustButton.querySelector('[data-bind="trust-amount"]'));
          if (trustAmountEl) setAmount(trustAmountEl, limit, code);
          const what = suggested ? "Suggested trust limit" : "Trust limit";
          trustButton.title = what;
          trustButton.setAttribute("aria-label", `${what}: ${formatAmount(limit, code)}`);
          if (canEditTrust) {
            trustButton.addEventListener("click", async () => {
              if (code !== active) await setActiveCurrency(code);
              window.location.hash = `trust/${friendId}`;
            });
          } else {
            trustButton.disabled = true;
          }
        }
      }
      return box;
    })
  );
};

/** The records filter's choice per friend, kept while the page redraws. */
const recordsFilterByFriend = new Map();

const formatDefaultDate = (iso) => {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
};

/** "€20.00, $5.00 and 3 🧽": amounts of several currencies, largest first. */
const listAmounts = (entries) => {
  const texts = [...entries]
    .sort((left, right) => Math.abs(right.amount) - Math.abs(left.amount))
    .map(({ amount, currency }) => formatAmount(amount, currency));
  return texts.length > 1 ? `${texts.slice(0, -1).join(", ")} and ${texts.at(-1)}` : texts[0] ?? "";
};

/** A friend's non-zero tallies split by sign, as `{currency, amount}` lists. */
const splitTallies = (entries) => ({
  owed: entries.filter((entry) => entry.amount < 0),
  owing: entries.filter((entry) => entry.amount > 0),
});

// The default notice, from this user's side. The tallies are the author's at
// the time, in every currency: negative where the author owed (defaulted),
// positive where the author was owed (absolved). A default covers them all.
const describeDefault = (info, friendName) => {
  if (!info) return "This friend connection is deactivated.";
  const { owed, owing } = splitTallies(info.tallies || []);
  const date = formatDefaultDate(info.created_at);
  const who = info.is_mine ? "You" : friendName;
  const whose = info.is_mine ? `${friendName}'s` : "your";
  const parts = [
    owed.length ? `defaulted on ${listAmounts(owed)}` : "",
    owing.length ? `absolved ${whose} tally of ${listAmounts(owing)}` : "",
  ].filter(Boolean);
  const text = parts.length ? `${who} ${parts.join(" and ")}` : `${who} deactivated this friend connection`;
  return date ? `${text} on ${date}.` : `${text}.`;
};

const renderDeactivatedFriendship = (root, { friend, friendId, friendName, friendFirstName, isDeactivated }) => {
  const infoEl = root.querySelector('[data-section="default-info"]');
  const requestEl = root.querySelector('[data-section="reactivation-request"]');
  if (!isDeactivated || !infoEl || !friendId) return;

  const textEl = infoEl.querySelector('[data-bind="default-info-text"]');
  const noteEl = infoEl.querySelector('[data-bind="default-info-note"]');
  const statusEl = infoEl.querySelector('[data-bind="reactivation-status"]');
  const suggestButton = infoEl.querySelector('[data-action="suggest-reactivation"]');
  const info = friend?.default_info;
  const pending = friend?.pending_reactivation;

  infoEl.hidden = false;
  textEl.textContent = describeDefault(info, friendName);
  noteEl.textContent = info?.note ? `“${info.note}”` : "";
  noteEl.hidden = !info?.note;

  if (pending?.is_incoming && requestEl) {
    requestEl.hidden = false;
    requestEl.querySelector('[data-bind="reactivation-request-label"]').textContent =
      `${friendFirstName} suggests reactivating your friendship`;
    requestEl.querySelector('[data-action="accept-reactivation"]').addEventListener("click", async () => {
      const confirmed = await showConfirmModal({
        title: "Reactivate friendship",
        body: `Your friendship with ${friendName} becomes active again, and your historic records count in your total tally again.`,
        confirmLabel: "Reactivate",
        variant: ConfirmVariant.SUCCESS,
      });
      if (!confirmed) return;
      requestEl.hidden = true;
      await respondToReactivation(friendId, pending.id, true);
    });
    requestEl.querySelector('[data-action="decline-reactivation"]').addEventListener("click", async () => {
      requestEl.hidden = true;
      await respondToReactivation(friendId, pending.id, false);
    });
  } else if (pending) {
    statusEl.hidden = false;
    statusEl.textContent = `Reactivation suggested to ${friendFirstName}`;
  } else if (suggestButton) {
    suggestButton.hidden = false;
    suggestButton.addEventListener("click", async () => {
      const confirmed = await showConfirmModal({
        title: "Suggest reactivation",
        body: `If ${friendName} accepts, your friendship and your historic records are reactivated and count in your total tally again.\n\nYour copy of the records goes along with the suggestion, in case ${friendFirstName} no longer has theirs.`,
        confirmLabel: "Suggest",
        variant: ConfirmVariant.SUCCESS,
      });
      if (!confirmed) return;
      await suggestReactivation(friendId);
    });
  }
};

// "Mon, Dec 1, 09:00" in the device's time zone.
const formatDueTime = (iso) =>
  new Date(iso).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

export const bindFriendDetail = (root, data, friendId) => {
  const friend = data.friends.find((entry) => entry.person_id === friendId);
  const friendshipStatus = friend?.friendship_status || FriendshipStatus.ACCEPTED;
  // An incoming request has nothing to show yet but the request itself.
  if (friendshipStatus === FriendshipStatus.PENDING_INCOMING) {
    root.querySelector(".friend-stats")?.remove();
    root.querySelector('[data-section="friend-body"]')?.remove();
  }

  const titleEl = root.querySelector('[data-bind="page-title"]');
  const labelEl = root.querySelector('[data-bind="friend-label"]');
  const headerRight = root.querySelector('[data-slot="subpage-header-right"]');
  const bodyEl = root.querySelector('[data-section="friend-body"]');
  const listEl = root.querySelector('[data-list="friend-transactions"]');
  const txTemplate = root.querySelector('[data-template="tx-item"]');
  const friendRequestEl = root.querySelector('[data-section="friend-request-notification"]');
  const friendRequestLabelEl = root.querySelector('[data-bind="friend-request-label"]');
  const friendAcceptActionsEl = root.querySelector('[data-section="friend-accept-actions"]');
  const friendRemoveActionsEl = root.querySelector('[data-section="friend-remove-actions"]');
  const suggestionEl = root.querySelector('[data-section="trust-suggestion"]');
  const suggestionLabelEl = root.querySelector('[data-bind="trust-suggestion-label"]');
  const suggestionActionsEl = root.querySelector('[data-section="trust-suggestion-actions"]');
  const suggestionCancelActionsEl = root.querySelector('[data-section="trust-cancel-actions"]');
  const suggestionOkActionsEl = root.querySelector('[data-section="trust-ok-actions"]');

  const paymentRequestListEl = root.querySelector('[data-list="payment-requests"]');
  const paymentRequestTemplate = root.querySelector('[data-template="payment-request"]');

  const syncInfoEl = root.querySelector('[data-section="sync-info"]');
  const syncTimeEl = root.querySelector('[data-bind="sync-time"]');
  const friendKeyLabelEl = root.querySelector('[data-bind="friend-key-label"]');
  const friendDangerButton = root.querySelector('[data-action="friend-danger-action"]');
  const friendDangerLabelEl = root.querySelector('[data-bind="friend-danger-label"]');

  const friendName = friend?.person_name || "Friend";
  const friendFirstName = friendName.split(/\s+/)[0] || friendName;
  // The page shows the active currency's figures (TIP-11; view-model.js).
  const currency = data.totals.currency;
  const isOnline = getConnectedPeerIds().includes(friendId);
  const isRelay = !isOnline && getServerPresentPeerIds().includes(friendId);
  const isDeactivated = isDeactivatedFriendshipStatus(friendshipStatus);
  // Accepted and deactivated friendships both have records to show.
  const hasRecords = isAcceptedFriendshipStatus(friendshipStatus) || isDeactivated;
  // Defaulting covers every currency at once (commands/friendship-default.js),
  // so the label and text name all of them, not just the active one.
  const { owed, owing } = splitTallies(
    Object.entries(friend?.tallies || {}).map(([code, amount]) => ({ currency: code, amount }))
  );
  const owedText = listAmounts(owed);
  const owingText = listAmounts(owing);
  const friendDangerActionLabel = isDeactivated
    ? "Delete history"
    : owed.length ? "Default on tally" : owing.length ? "Absolve tally" : "Deactivate friend connection";
  const friendDangerBody = isDeactivated
    ? `This deletes your records with ${friendName} from this device and your other devices. **After this you can't restore the friendship yourself.**\n\nIf ${friendName} keeps their copy, they can still suggest reactivating it, and their copy of the records comes back with the suggestion.`
    : owed.length
    ? `You currently **owe ${friendName} ${owedText}**.${owing.length ? ` ${friendName} owes you ${owingText}, which this also absolves.` : ""} Resetting the tally can damage your friendship badly. It is strongly recommended to talk this through with ${friendName} before taking this step.\n\nThis action also stops any activity between you two. Though if both of you agree, the friend connection and current tally can be reactivated later.`
    : owing.length
    ? `${friendName} currently **owes you ${owingText}**. This action will absolve ${friendName} and also deactivate your friend connection, stopping any activity between you two.\n\nIf you want to reset the tally without deactivating the connection, you can do this by sending them ${owingText}.\n\nIt is still possible to reactivate the friend connection and this tally later, if both of you agree to do so.`
    : `With this action, you deactivate your friend connection to ${friendName}, stopping any activity between you two. The record history will remain visible on this page.\n\nThe friend connection can be reactivated later if both of you agree to do so.`;

  if (titleEl) {
    titleEl.textContent = friendName;
    if (isOnline || isRelay) {
      const icon = createFriendIcon();
      setFriendIconStatus(icon, isOnline, isRelay);
      titleEl.append(icon);
    }
  }

  if (friendKeyLabelEl) friendKeyLabelEl.textContent = `${friendFirstName}'s key`;
  if (friendDangerLabelEl) friendDangerLabelEl.textContent = friendDangerActionLabel;
  // Only accepted and deactivated friendships have a danger action; pending
  // requests have their own buttons.
  if (friendDangerButton) friendDangerButton.hidden = !hasRecords;
  if (friendDangerButton && hasRecords && friendId) {
    friendDangerButton.addEventListener("click", async () => {
      if (isDeactivated) {
        const confirmed = await showConfirmModal({
          title: friendDangerActionLabel,
          body: friendDangerBody,
          confirmLabel: friendDangerActionLabel,
        });
        if (!confirmed) return;
        await deleteDeactivatedFriendHistory(friendId);
        window.location.hash = "friends";
        return;
      }
      const note = await showConfirmModal({
        title: friendDangerActionLabel,
        body: friendDangerBody,
        confirmLabel: friendDangerActionLabel,
        textInput: {
          label: `Message to ${friendFirstName} (optional)`,
          placeholder: "Sent along with the notice",
        },
      });
      if (note === null) return;
      await defaultOnFriendship(friendId, note);
    });
  }

  renderDeactivatedFriendship(root, { friend, friendId, friendName, friendFirstName, isDeactivated });

  if (syncInfoEl && syncTimeEl) {
    if (friend?.last_synced_at) {
      const syncDate = new Date(friend.last_synced_at);
      if (!Number.isNaN(syncDate.getTime())) {
        const now = new Date();
        const diffMs = now.getTime() - syncDate.getTime();
        const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
        const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
        const diffMinutes = Math.floor(diffMs / (1000 * 60));

        let timeAgo;
        if (diffDays > 0) {
          timeAgo = `${diffDays} day${diffDays === 1 ? "" : "s"} ago`;
        } else if (diffHours > 0) {
          timeAgo = `${diffHours} hour${diffHours === 1 ? "" : "s"} ago`;
        } else {
          timeAgo = `${diffMinutes} minute${diffMinutes === 1 ? "" : "s"} ago`;
        }

        syncTimeEl.textContent = timeAgo;
        syncInfoEl.hidden = false;
      }
    } else {
      syncTimeEl.textContent = "Never";
      syncInfoEl.hidden = false;
    }
  }
  if (labelEl) {
    labelEl.textContent = isDeactivated
      ? `Historic records with ${friendFirstName}`
      : isAcceptedFriendshipStatus(friendshipStatus)
      ? `My records with ${friendFirstName}`
      : `Friendship with ${friendFirstName}`;
  }
  if (headerRight) {
    if (friendshipStatus === FriendshipStatus.ACCEPTED) {
      headerRight.innerHTML = `
        <button class="friend-send surface-box" type="button" data-action="send" aria-label="Record tally">
          <svg class="friend-send-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <use href="#icon-send" />
          </svg>
          <span class="friend-send-label">Send</span>
        </button>
        <button class="friend-send friend-request surface-box" type="button" data-action="request" aria-label="Request payment">
          <svg class="friend-send-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <use href="#icon-request" />
          </svg>
        </button>
      `;
    } else if (friendshipStatus === FriendshipStatus.REJECTED) {
      headerRight.innerHTML = `
        <span class="friend-status-chip surface-box">Rejected</span>
      `;
    } else if (isDeactivated) {
      headerRight.innerHTML = `
        <span class="friend-status-chip surface-box">Deactivated</span>
      `;
    }
  }
  if (friendRequestEl) {
    if (friendshipStatus === FriendshipStatus.PENDING_INCOMING) {
      friendRequestEl.hidden = false;
      if (friendRequestLabelEl) friendRequestLabelEl.textContent = `${friendFirstName} wants to be friends`;
      if (friendAcceptActionsEl) friendAcceptActionsEl.hidden = false;
    } else if (friendshipStatus === FriendshipStatus.PENDING_OUTGOING) {
      friendRequestEl.hidden = false;
      if (friendRequestLabelEl) friendRequestLabelEl.textContent = `Friend request sent to ${friendFirstName}`;
      if (friendRemoveActionsEl) friendRemoveActionsEl.hidden = false;
    }
  }
  renderCurrencyBoxes(root, data, {
    friend,
    friendId,
    friendshipStatus,
    hasRecords,
    isDeactivated,
  });

  const acceptButton = root.querySelector('[data-action="accept-friend"]');
  if (acceptButton && friendId) {
    acceptButton.addEventListener("click", async () => {
      await acceptFriend(friendId);
    });
  }
  const rejectButton = root.querySelector('[data-action="reject-friend"]');
  if (rejectButton && friendId) {
    rejectButton.addEventListener("click", async () => {
      await rejectFriend(friendId);
      window.location.hash = "friends";
    });
  }
  const removeRequestButton = root.querySelector('[data-action="remove-request"]');
  if (removeRequestButton && friendId) {
    removeRequestButton.addEventListener("click", async () => {
      await removeFriendRequest(friendId);
      window.location.hash = "friends";
    });
  }

  const pendingLimit = friend?.pending_trust_limit?.amount;
  const isIncoming = friend?.pending_trust_limit?.is_incoming;
  const hasPendingSuggestion = Boolean(friend?.pending_trust_limit);

  if (suggestionEl && hasPendingSuggestion) {
    suggestionEl.hidden = false;
    if (isIncoming === PENDING_CREDIT_LIMIT_LOWERED) {
      const amountText = `${friendFirstName} lowered trust limit to ${formatAmount(pendingLimit, currency)}`;
      if (suggestionLabelEl) suggestionLabelEl.textContent = amountText;
      if (suggestionOkActionsEl) suggestionOkActionsEl.hidden = false;
    } else {
      const amountText = `Suggested trust limit* of ${formatAmount(pendingLimit, currency)}`;
      if (suggestionLabelEl) suggestionLabelEl.textContent = amountText;
      if (isIncoming === true && suggestionActionsEl) suggestionActionsEl.hidden = false;
      if (isIncoming === false && suggestionCancelActionsEl) suggestionCancelActionsEl.hidden = false;
    }
  }

  const agreeTrustButton = root.querySelector('[data-action="agree-trust"]');
  if (agreeTrustButton && friendId) {
    agreeTrustButton.addEventListener("click", async () => {
      if (suggestionEl) suggestionEl.hidden = true;

      await respondToTrustLimitSuggestion(friendId, true, currency);
    });
  }
  const disagreeTrustButton = root.querySelector('[data-action="disagree-trust"]');
  if (disagreeTrustButton && friendId) {
    disagreeTrustButton.addEventListener("click", async () => {
      if (suggestionEl) suggestionEl.hidden = true;

      await respondToTrustLimitSuggestion(friendId, false, currency);
    });
  }
  const cancelTrustButton = root.querySelector('[data-action="cancel-trust"]');
  if (cancelTrustButton && friendId) {
    cancelTrustButton.addEventListener("click", async () => {
      if (suggestionEl) suggestionEl.hidden = true;

      await cancelTrustLimitSuggestion(friendId, currency);
    });
  }

  const dismissTrustButton = root.querySelector('[data-action="dismiss-trust"]');
  if (dismissTrustButton && friendId) {
    dismissTrustButton.addEventListener("click", async () => {
      if (suggestionEl) suggestionEl.hidden = true;
      await dismissTrustLimitNotification(friendId, currency);
    });
  }

  const nameChangeEl = root.querySelector('[data-section="name-change-notification"]');
  const nameChangeLabelEl = root.querySelector('[data-bind="name-change-label"]');
  const pendingNameChange = friend?.pending_name_change;
  if (nameChangeEl && pendingNameChange) {
    nameChangeEl.hidden = false;
    if (nameChangeLabelEl) {
      nameChangeLabelEl.textContent = `${pendingNameChange.oldName} changed their name to ${pendingNameChange.newName}`;
    }
  }

  const dismissNameChangeButton = root.querySelector('[data-action="dismiss-name-change"]');
  if (dismissNameChangeButton && friendId) {
    dismissNameChangeButton.addEventListener("click", async () => {
      if (nameChangeEl) nameChangeEl.hidden = true;
      await dismissNameChangeNotification(friendId);
    });
  }

  // One box per open request, in either direction. The box hides itself on
  // click so the answer feels instant; the re-render after the command
  // persists drops it for good.
  const renderPaymentRequest = (request) => {
    const box = paymentRequestTemplate.content.firstElementChild.cloneNode(true);
    const recurrence = request.schedule ? ` ${describeSchedule(request.schedule)}` : "";
    const amountEl = document.createElement("span");
    amountEl.className = "actionable-box-amount";
    setAmount(amountEl, request.amount, request.currency);
    const [before, after] = request.is_incoming
      ? [`${friendFirstName} requests a record of `, recurrence]
      : ["You requested ", `${recurrence} from ${friendFirstName}`];
    const note = request.note ? ` — ${request.note}` : "";
    box.querySelector('[data-bind="payment-request-label"]').replaceChildren(before, amountEl, after + note);

    const onClick = (action, handler) => {
      box.querySelector(`[data-action="${action}"]`).addEventListener("click", async () => {
        box.hidden = true;
        await handler();
      });
    };
    if (request.is_incoming) {
      box.querySelector('[data-section="payment-request-accept-actions"]').hidden = false;
      // Accepting a recurring request sets up payments from this side.
      if (request.schedule) box.querySelector('[data-action="accept-payment-request"]').textContent = "Accept";
      onClick("accept-payment-request", () => respondToPaymentRequest(friendId, request.id, true));
      onClick("decline-payment-request", () => respondToPaymentRequest(friendId, request.id, false));
    } else {
      box.querySelector('[data-section="payment-request-cancel-actions"]').hidden = false;
      onClick("cancel-payment-request", () => cancelPaymentRequest(friendId, request.id));
    }
    return box;
  };

  if (paymentRequestListEl && paymentRequestTemplate && friendId) {
    paymentRequestListEl.replaceChildren(
      ...(friend?.pending_payment_requests ?? []).map(renderPaymentRequest)
    );
  }

  // One box per active recurring payment, in either direction. Only the payer
  // can cancel, after confirming.
  const recurringListEl = root.querySelector('[data-list="recurring-payments"]');
  const recurringTemplate = root.querySelector('[data-template="recurring-payment"]');
  const renderRecurringPayment = (recurring) => {
    const box = recurringTemplate.content.firstElementChild.cloneNode(true);
    const amount = `${formatAmount(recurring.amount, recurring.currency)} ${describeSchedule(recurring.schedule)}`;
    const label = recurring.is_outgoing
      ? `You pay ${friendFirstName} ${amount}`
      : `${friendFirstName} pays you ${amount}`;
    box.querySelector('[data-bind="recurring-payment-label"]').textContent =
      recurring.note ? `${label} — ${recurring.note}` : label;
    box.querySelector('[data-bind="recurring-payment-next"]').textContent =
      `Next payment ${formatDueTime(recurring.next_due_at)}`;
    if (recurring.is_outgoing) {
      box.querySelector('[data-section="recurring-payment-cancel-actions"]').hidden = false;
      box.querySelector('[data-action="cancel-recurring-payment"]').addEventListener("click", async () => {
        const confirmed = await showConfirmModal({
          title: "Cancel recurring payment",
          body: `No more payments of ${amount} go to ${friendName}. Payments already made stay in your tally.`,
          confirmLabel: "Cancel payment",
          cancelLabel: "Keep",
        });
        if (!confirmed) return;
        box.hidden = true;
        await cancelRecurringPayment(friendId, recurring.id);
      });
    }
    return box;
  };
  if (recurringListEl && recurringTemplate && friendId) {
    recurringListEl.replaceChildren(...(friend?.recurring_payments ?? []).map(renderRecurringPayment));
  }

  const friendKeyEl = root.querySelector('[data-bind="friend-public-key"]');
  if (friendKeyEl) friendKeyEl.textContent = friendId;

  // Relay servers shared by the friend
  const friendRelaysSectionEl = root.querySelector('[data-section="friend-relays"]');
  if (friendRelaysSectionEl) {
    const friendRelays = Array.isArray(friend?.relays) ? friend.relays : [];
    const myRelayUrls = Array.isArray(data?.relays) ? data.relays.map((r) => r.url) : [];

    friendRelaysSectionEl.innerHTML = "";

    if (friendRelays.length === 0) {
      // Friend hasn't shared relay info — hide the section entirely.
      // We don't know if they want to share, so showing a warning would be misleading.
    } else {

    const labelEl = document.createElement("div");
    labelEl.className = "friend-key-label";
    labelEl.textContent = "Relay servers";
    friendRelaysSectionEl.appendChild(labelEl);

    {
      const listEl = document.createElement("ul");
      listEl.className = "friend-relay-list";
      friendRelays.forEach((url) => {
        const isShared = myRelayUrls.some((myUrl) => isSameRelayUrl(myUrl, url));
        const li = document.createElement("li");
        const span = document.createElement("span");
        span.className = `friend-relay-url ${isShared ? "friend-relay-url--shared" : "friend-relay-url--other"}`;
        // Format same as settings: strip protocol, show host+path
        try {
          const parsed = new URL(url);
          const path = parsed.pathname === "/" ? "" : parsed.pathname;
          span.textContent = `${parsed.host}${path}`;
        } catch {
          span.textContent = url;
        }
        li.appendChild(span);
        listEl.appendChild(li);
      });
      friendRelaysSectionEl.appendChild(listEl);
    }
  }
  }

  if (!bodyEl || !listEl || !txTemplate) return;
  listEl.innerHTML = "";

  if (!hasRecords) {
    const statusBodyText =
      friendshipStatus === FriendshipStatus.REJECTED
        ? "This friendship request has been rejected."
        : "This friend request is pending until the other user accepts it.";
    bodyEl.innerHTML = `<div class="empty">${statusBodyText}</div>`;
    return;
  }

  const transactions = Array.isArray(friend?.transactions)
    ? friend.transactions
    : [];
  const lastViewedTransactionIds = new Set(
    Array.isArray(friend?.last_viewed_transaction_ids)
      ? friend.last_viewed_transaction_ids
      : []
  );

  if (!transactions.length) {
    bodyEl.innerHTML = `<div class="empty">No transactions yet.</div>`;
    return;
  }

  const routedNoteTemplate = root.querySelector('[data-template="tx-routed-note"]');
  const friendNameOf = (id) =>
    (data?.friends || []).find((candidate) => candidate.person_id === id)?.person_name || "a friend";
  // "Paid to Dave via friends — lamp", or for an intermediary
  // "Passed on to Carol", linking Carol's page.
  const renderRoutedNote = (tx) => {
    const node = routedNoteTemplate.content.firstElementChild.cloneNode(true);
    const textEl = node.querySelector('[data-bind="routed-text"]');
    const linkEl = node.querySelector('[data-bind="routed-link"]');
    const extraEl = node.querySelector('[data-bind="routed-note"]');
    const { role, name, note, other_friend_id: otherId } = tx.routed;
    if (role === "intermediary") {
      // A positive amount here means this friend now owes you: the payment
      // came in from them and went on to the other friend.
      textEl.textContent = tx.amount >= 0 ? "Passed on to " : "Passed on from ";
      if (otherId) {
        linkEl.hidden = false;
        linkEl.href = `#friend/${otherId}`;
        linkEl.textContent = friendNameOf(otherId);
      } else {
        textEl.textContent += "another friend";
      }
      extraEl.textContent = "";
    } else {
      const who = name || "someone";
      textEl.textContent = role === "payer" ? `Paid to ${who} via friends` : `Paid by ${who} via friends`;
      extraEl.textContent = note ? ` — ${note}` : "";
    }
    return node;
  };

  const renderTx = (tx) => {
    const txNode = txTemplate.content.firstElementChild.cloneNode(true);
    const dateEl = txNode.querySelector('[data-bind="date"]');
    const amountTxEl = txNode.querySelector('[data-bind="amount"]');
    const noteEl = txNode.querySelector('[data-bind="note"]');
    const isNewTransaction = tx?.id && !lastViewedTransactionIds.has(tx.id);

    txNode.classList.toggle("tx-item--new", Boolean(isNewTransaction));
    txNode.classList.toggle("tx-item--routed", Boolean(tx.routed));
    if (dateEl) dateEl.textContent = formatDate(tx.date);
    if (amountTxEl) setAmount(amountTxEl, tx.amount, tx.currency, "signed");
    if (noteEl && tx.routed && routedNoteTemplate) {
      noteEl.replaceWith(renderRoutedNote(tx));
    } else if (noteEl) {
      noteEl.textContent = tx.note;
    }
    return txNode;
  };

  // The filter in the card's corner: all records, or one currency's. Shown
  // when the records are in more than one currency.
  const filterEl = /** @type {HTMLSelectElement | null} */ (root.querySelector('[data-bind="records-filter"]'));
  const recordCurrencies = Array.from(new Set(transactions.map((tx) => tx.currency).filter(Boolean)));
  let stopList = () => {};
  const showRecords = (code) => {
    stopList();
    listEl.replaceChildren();
    const shown = code ? transactions.filter((tx) => tx.currency === code) : transactions;
    stopList = initInfiniteList(listEl, shown, renderTx);
  };
  let chosen = recordsFilterByFriend.get(friendId) ?? "";
  if (!recordCurrencies.includes(chosen)) chosen = "";
  if (filterEl && recordCurrencies.length > 1) {
    const option = (value, text) => {
      const node = document.createElement("option");
      node.value = value;
      node.textContent = text;
      return node;
    };
    filterEl.replaceChildren(
      option("", "All"),
      ...recordCurrencies.map((code) => {
        const info = getCurrency(code);
        const symbol = (info?.symbol ?? code).trim();
        return option(code, isDefinedCurrency(code) ? `${symbol} ${info?.name ?? ""}` : `${symbol} ${code}`);
      })
    );
    filterEl.value = chosen;
    filterEl.hidden = false;
    filterEl.addEventListener("change", () => {
      recordsFilterByFriend.set(friendId, filterEl.value);
      showRecords(filterEl.value);
    });
  }
  showRecords(chosen);
};
