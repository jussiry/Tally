/*
This module binds the tally page UI. It renders totals, populates list sections for tallies and trust agreements, and controls expandable detail pills.

It keeps all tally-page specific rendering logic local to this module so the app shell can treat the page as a simple binder callback.
@category ui
*/

import { formatAmount } from "../../js/money.js";
import { setAmount } from "../../js/ui/amount.js";
import { isAcceptedFriendshipStatus } from "../../js/utils/friendships.js";

const closePanel = (button, panel) => {
  if (!panel || button.getAttribute("aria-expanded") !== "true") return;
  panel.style.height = `${panel.getBoundingClientRect().height}px`;
  requestAnimationFrame(() => {
    panel.style.height = "0px";
    panel.style.opacity = "0";
  });
  const onEnd = (event) => {
    if (event.propertyName !== "height") return;
    button.setAttribute("aria-expanded", "false");
    panel.removeEventListener("transitionend", onEnd);
  };
  panel.addEventListener("transitionend", onEnd);
};

const openPanel = (button, panel) => {
  if (!panel || button.getAttribute("aria-expanded") === "true") return;
  button.setAttribute("aria-expanded", "true");
  panel.style.height = "0px";
  panel.style.opacity = "0";
  requestAnimationFrame(() => {
    panel.style.height = `${panel.scrollHeight}px`;
    panel.style.opacity = "1";
  });
  const onEnd = (event) => {
    if (event.propertyName !== "height") return;
    panel.style.height = `${panel.scrollHeight}px`;
    panel.removeEventListener("transitionend", onEnd);
  };
  panel.addEventListener("transitionend", onEnd);
};

export const initTallyToggles = (root) => {
  const groups = Array.from(root.querySelectorAll(".hero-sub"));
  groups.forEach((group) => {
    const toggleButtons = Array.from(group.querySelectorAll(".pill.toggle"));
    if (!toggleButtons.length) return;

    toggleButtons.forEach((button) => {
      const panel = button.querySelector(".sub-card");
      if (!panel) return;
      button.setAttribute("aria-expanded", "false");
      panel.style.height = "0px";
      panel.style.opacity = "0";

      button.addEventListener("click", () => {
        const isOpen = button.getAttribute("aria-expanded") === "true";
        toggleButtons.forEach((other) => {
          if (other === button) return;
          closePanel(other, other.querySelector(".sub-card"));
        });
        if (isOpen) {
          closePanel(button, panel);
        } else {
          openPanel(button, panel);
        }
      });
    });
  });
};

const renderInlineList = (root, list, templateSelector, options = {}) => {
  const container = root.querySelector(templateSelector.list);
  if (!container) return;
  container.innerHTML = "";

  const template = root.querySelector(templateSelector.template);
  if (!template) return;

  list.forEach((entry) => {
    const node = template.content.firstElementChild.cloneNode(true);
    const nameEl = node.querySelector('[data-bind="name"]');
    const amountEl = node.querySelector('[data-bind="amount"]');
    if (nameEl) nameEl.textContent = entry.person_name || entry.name || entry.person_id;

    if (amountEl) {
      const amountValue = options.formatAmount
        ? options.formatAmount(entry)
        : formatAmount(entry.tally, undefined, "signed");
      if (options.amountAsHtml) {
        amountEl.innerHTML = amountValue;
      } else {
        amountEl.textContent = amountValue;
      }
      if (!options.skipSignClass) {
        amountEl.classList.add(entry.tally >= 0 ? "pos" : "neg");
      }
    }

    container.appendChild(node);
  });
};

/**
 * The currency chooser's detail on this page: your tally in each currency.
 * @returns {(code: string) => { text: string, className: string } | null}
 */
export const tallyCurrencyDetail = (data) => (code) => {
  const total = data.currencies.tallies[code]?.total ?? 0;
  if (!total) return null;
  return { text: formatAmount(total, code, "signed"), className: total > 0 ? "pos" : "neg" };
};

export const bindTally = (root, data) => {
  // Totals are in the active currency (view-model.js).
  const currency = data.totals.currency;
  setAmount(root.querySelector('[data-bind="total-tally"]'), data.totals.totalTally, currency, "net");
  setAmount(root.querySelector('[data-bind="friends-owe-total"]'), data.totals.friendsOweTotal, currency, "signed");
  setAmount(root.querySelector('[data-bind="you-owe-total"]'), -data.totals.youOweTotal, currency, "signed");
  const trustAgreementsTotalEl = root.querySelector(
    '[data-bind="trust-agreements-total"]'
  );
  if (trustAgreementsTotalEl) {
    setAmount(trustAgreementsTotalEl, data.totals.trustAgreements || 0, currency);
  }
  setAmount(root.querySelector('[data-bind="available-trust"]'), data.totals.availableTrust, currency);
  // A private currency isn't routed, so it has no trust agreements (TIP-11).
  if (data.currencies?.private?.includes(currency)) root.querySelector(".trust-hero")?.remove();

  const acceptedFriends = data.friends.filter((friend) =>
    isAcceptedFriendshipStatus(friend.friendship_status)
  );

  const friendsOwe = acceptedFriends
    .filter((friend) => friend.tally > 0)
    .sort((a, b) => b.tally - a.tally);

  const youOwe = acceptedFriends
    .filter((friend) => friend.tally < 0)
    .sort((a, b) => Math.abs(b.tally) - Math.abs(a.tally));

  renderInlineList(root, friendsOwe, {
    list: '[data-list="friends-owe"]',
    template: '[data-template="trust-item"]',
  }, {
    formatAmount: (entry) => formatAmount(entry.tally, currency, "signed"),
    skipSignClass: true,
  });
  renderInlineList(root, youOwe, {
    list: '[data-list="you-owe"]',
    template: '[data-template="trust-item"]',
  }, {
    formatAmount: (entry) => formatAmount(entry.tally, currency, "signed"),
    skipSignClass: true,
  });

  const trustAgreements = acceptedFriends
    .filter((friend) => friend.trust_limit > 0)
    .sort((a, b) => b.trust_limit - a.trust_limit);

  renderInlineList(
    root,
    trustAgreements,
    {
      list: '[data-list="trust-agreements"]',
      template: '[data-template="trust-item"]',
    },
    {
      formatAmount: (entry) => formatAmount(entry.trust_limit, currency),
      amountAsHtml: false,
      skipSignClass: true,
    }
  );
};
