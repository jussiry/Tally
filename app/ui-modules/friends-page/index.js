/*
This module renders the friends list page. It sorts friendship rows, formats tally and trust summaries, and binds navigation to each friend's detail view.

It also owns the add-friend button behavior and keeps accepted, pending, and rejected friendships visually distinct so the list remains useful after realtime friend requests are introduced. Deactivated friendships (after a default) get their own faded list at the bottom.
@category ui
*/

import { HOME_CURRENCY, formatAmount, fromMinor, getCurrency } from "../../js/money.js";
import { getConnectedPeerIds, getServerPresentPeerIds } from "../../js/peer/status.js";
import { setFriendIconStatus } from "../components/friend-icon.js";
import {
  FriendshipStatus,
  hasActionableNotification,
  isAcceptedFriendshipStatus,
  isDeactivatedFriendshipStatus,
} from "../../js/utils/friendships.js";

// "+12.00 / 100 €": the tally, then the trust limit without trailing zeros.
// Both in whole smallest units of `currency`. The symbol is a built-in one
// (money.ts), or the currency's own picture.
// A private currency has no trust limit (TIP-11), so it shows the tally only.
const formatTallyWithLimit = (tallyValue, trustLimitValue, currency = HOME_CURRENCY, isPrivate = false) => {
  const info = getCurrency(currency);
  const symbol = info?.symbol.trim() ?? currency;
  const symbolHtml = info?.icon ? `<img class="currency-icon" src="${info.icon}" alt="${symbol}" />` : symbol;
  const formattedDebt = formatAmount(tallyValue, currency, "signed").replace(symbol, "").trim();
  if (isPrivate) return `${formattedDebt} <span class="trust-limit">${symbolHtml}</span>`;
  const trustLimit = String(Number(fromMinor(trustLimitValue || 0, currency).toFixed(info?.decimals ?? 2)));
  return `${formattedDebt} <span class="trust-limit">/ ${trustLimit} ${symbolHtml}</span>`;
};

// "+2 ⊙": how many other currencies hold a tally with this friend, so a
// tally outside the active currency isn't hidden. Empty when there are none.
const formatOtherCurrencies = (friend, currency) => {
  const others = Object.entries(friend.tallies || {}).filter(
    ([code, amount]) => code !== currency && amount
  ).length;
  if (!others) return "";
  const label = `Tally in ${others} other ${others === 1 ? "currency" : "currencies"}`;
  return ` <span class="other-currencies" title="${label}" aria-label="${label}">+${others}<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="#icon-coin" /></svg></span>`;
};

const FLOATING_BUTTON_ID = "friends-add-button-floating";
const FRIENDSHIP_SORT_ORDER = {
  [FriendshipStatus.ACCEPTED]: 0,
  [FriendshipStatus.PENDING_INCOMING]: 1,
  [FriendshipStatus.PENDING_OUTGOING]: 2,
  [FriendshipStatus.REJECTED]: 3,
};

const compareFriendNames = (leftFriend, rightFriend) => {
  const leftName = leftFriend.person_name || leftFriend.person_id || "";
  const rightName = rightFriend.person_name || rightFriend.person_id || "";
  return leftName.localeCompare(rightName);
};

const getFriendSortWeight = (friend) => {
  return FRIENDSHIP_SORT_ORDER[friend.friendship_status] ?? 99;
};

const getPendingTrustLimit = (friend) => {
  if (
    friend.friendship_status === FriendshipStatus.PENDING_INCOMING ||
    friend.friendship_status === FriendshipStatus.PENDING_OUTGOING
  ) {
    return friend.trust_limit;
  }
  return 0;
};

const getFriendRowState = (friend, currency, isPrivate) => {
  // A deactivated row looks like an active one; the section fades it.
  if (
    isAcceptedFriendshipStatus(friend.friendship_status) ||
    isDeactivatedFriendshipStatus(friend.friendship_status)
  ) {
    const tallyValue = friend.tally;
    return {
      amountHtml:
        formatTallyWithLimit(tallyValue, friend.trust_limit, currency, isPrivate) +
        formatOtherCurrencies(friend, currency),
      amountClassName: tallyValue >= 0 ? "pos" : "neg",
    };
  }

  if (friend.friendship_status === FriendshipStatus.PENDING_INCOMING) {
    const suggestedTrustLimit = getPendingTrustLimit(friend);
    return {
      amountHtml:
        suggestedTrustLimit > 0
          ? `${formatAmount(suggestedTrustLimit)} <span class="trust-limit">suggested</span>`
          : "Incoming request",
      amountClassName: "amount--muted",
    };
  }

  if (friend.friendship_status === FriendshipStatus.PENDING_OUTGOING) {
    const suggestedTrustLimit = getPendingTrustLimit(friend);
    return {
      amountHtml:
        suggestedTrustLimit > 0
          ? `${formatAmount(suggestedTrustLimit)} <span class="trust-limit">suggested</span>`
          : "Request sent",
      amountClassName: "amount--muted",
    };
  }

  if (friend.friendship_status === FriendshipStatus.REJECTED) {
    return {
      amountHtml: "",
      amountClassName: "amount--muted",
    };
  }

  return {
    amountHtml: "",
    amountClassName: "",
  };
};

const createFloatingButton = (inlineButton) => {
  const button = document.createElement("button");
  button.type = "button";
  button.id = FLOATING_BUTTON_ID;
  button.className = "friends-add-button friends-add-button--floating";
  button.setAttribute("aria-label", inlineButton.getAttribute("aria-label") || "Add a friend");
  button.innerHTML = inlineButton.innerHTML;
  return button;
};

const removeFloatingButton = () => {
  document.getElementById(FLOATING_BUTTON_ID)?.remove();
};

const isInlineButtonVisible = (button) => {
  const navEl = document.querySelector("nav");
  const buttonRect = button.getBoundingClientRect();
  const navTop = navEl?.getBoundingClientRect()?.top ?? window.innerHeight;
  const visibleBottom = Math.min(navTop, window.innerHeight) - 16;

  return buttonRect.top >= 0 && buttonRect.bottom <= visibleBottom;
};

const scheduleAfterLayout = (callback) => {
  let cancelled = false;

  requestAnimationFrame(() => {
    if (cancelled) return;
    requestAnimationFrame(() => {
      if (cancelled) return;
      callback();
    });
  });

  return () => {
    cancelled = true;
  };
};

export const bindFriends = (root, data) => {
  const listContainer = root.querySelector('[data-list="friends"]');
  const friendTemplate = root.querySelector('[data-template="friend-item"]');
  const addFriendButton = root.querySelector('[data-action="add-friend"]');
  const connectedPeerIds = new Set(getConnectedPeerIds());
  const serverPresentPeerIds = new Set(getServerPresentPeerIds());
  if (!listContainer || !friendTemplate) return;

  listContainer.innerHTML = "";

  if (addFriendButton) {
    addFriendButton.addEventListener("click", () => {
      window.location.hash = "add-friend";
    });

    removeFloatingButton();
    addFriendButton.style.visibility = "";

    let floatingButton = null;

    const ensureFloatingButton = () => {
      if (floatingButton?.isConnected) {
        return floatingButton;
      }

      floatingButton = createFloatingButton(addFriendButton);
      floatingButton.addEventListener("click", () => {
        window.location.hash = "add-friend";
      });
      document.body.appendChild(floatingButton);
      return floatingButton;
    };

    const hideFloatingButton = () => {
      floatingButton?.remove();
      floatingButton = null;
    };

    const syncAddFriendButton = () => {
      if (!root.isConnected) return;
      const showFloating = !isInlineButtonVisible(addFriendButton);
      if (showFloating) {
        ensureFloatingButton();
        addFriendButton.style.visibility = "hidden";
        return;
      }

      hideFloatingButton();
      addFriendButton.style.visibility = "visible";
    };

    let rafId = 0;
    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (!root.isConnected) return;
        syncAddFriendButton();
      });
    };

    const controller = new AbortController();
    const cleanup = () => {
      controller.abort();
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      cancelInitialSync();
      hideFloatingButton();
      addFriendButton.style.visibility = "";
    };

    window.addEventListener("scroll", scheduleSync, {
      passive: true,
      signal: controller.signal,
    });
    window.addEventListener("resize", scheduleSync, {
      passive: true,
      signal: controller.signal,
    });
    window.addEventListener("hashchange", cleanup, {
      once: true,
      signal: controller.signal,
    });

    const cancelInitialSync = scheduleAfterLayout(syncAddFriendButton);
  }

  const deactivatedSectionEl = root.querySelector('[data-section="deactivated-friends"]');
  const deactivatedListEl = root.querySelector('[data-list="deactivated-friends"]');
  const activeFriends = data.friends.filter(
    (friend) => !isDeactivatedFriendshipStatus(friend.friendship_status)
  );
  const deactivatedFriends = data.friends
    .filter((friend) => isDeactivatedFriendshipStatus(friend.friendship_status))
    .sort(compareFriendNames);

  const sortedFriends = [...activeFriends].sort((leftFriend, rightFriend) => {
    const sortWeightDifference =
      getFriendSortWeight(leftFriend) - getFriendSortWeight(rightFriend);
    if (sortWeightDifference !== 0) {
      return sortWeightDifference;
    }

    if (
      isAcceptedFriendshipStatus(leftFriend.friendship_status) &&
      isAcceptedFriendshipStatus(rightFriend.friendship_status)
    ) {
      const tallyDifference =
        Math.abs(rightFriend.tally) - Math.abs(leftFriend.tally);
      if (tallyDifference !== 0) {
        return tallyDifference;
      }
    }

    return compareFriendNames(leftFriend, rightFriend);
  });

  const isActivePrivate = (data.currencies?.private || []).includes(data.totals.currency);
  const renderFriendRow = (friend) => {
    const node = friendTemplate.content.firstElementChild.cloneNode(true);
    const nameEl = node.querySelector('[data-bind="name"]');
    const amountEl = node.querySelector('[data-bind="amount"]');
    const iconEl = node.querySelector('[data-bind="friend-icon"]');
    const actionDotEl = node.querySelector('[data-bind="action-dot"]');
    const rowState = getFriendRowState(friend, data.totals.currency, isActivePrivate);
    node.addEventListener("click", () => {
      window.location.hash = `friend/${friend.person_id}`;
    });
    if (nameEl) nameEl.textContent = friend.person_name || friend.person_id;
    if (iconEl) {
      const isOnline = connectedPeerIds.has(friend.person_id);
      const isRelay = !isOnline && serverPresentPeerIds.has(friend.person_id);
      setFriendIconStatus(iconEl, isOnline, isRelay);
    }
    if (actionDotEl) {
      actionDotEl.hidden = !hasActionableNotification(friend);
    }
    if (amountEl) {
      amountEl.innerHTML = rowState.amountHtml;
      amountEl.classList.remove("pos", "neg", "amount--muted");
      if (rowState.amountClassName) {
        amountEl.classList.add(rowState.amountClassName);
      }
    }

    return node;
  };

  sortedFriends.forEach((friend) => listContainer.appendChild(renderFriendRow(friend)));

  if (deactivatedSectionEl && deactivatedListEl) {
    deactivatedListEl.replaceChildren(...deactivatedFriends.map(renderFriendRow));
    deactivatedSectionEl.hidden = deactivatedFriends.length === 0;
  }
};
