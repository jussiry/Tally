/*
This module binds the request subpage. It provides two tabs:

1. "Send request" — select a friend, enter amount and note, and send a payment
   request that appears as an actionable notification on the friend's side.
   Opened from a friend page (`#request/<friendId>`) that friend is preselected
   as the debtor; opened from the Tally page the select starts on "Choose
   friend…" and the submit stays disabled until a friend and a positive amount
   are given (see `bindFriendSelect`).
2. "Create QR code" — generate a QR code encoding the user's public key,
   amount and note so a sender can scan it. It shows only once the amount
   is above zero and the note isn't empty.

What was typed (both tabs' amount and note, the friend, the open tab) is
kept in memory for as long as the app runs: leaving the page, a redraw, or
sending a request or being paid doesn't clear it, since the same request is
often made of several people. A restart starts empty.
@category ui
*/

import { isAcceptedFriendshipStatus } from "../../js/utils/friendships.js";
import { loadVendorScript } from "../../js/utils/vendor-loader.js";
import { encodePayUri } from "../../js/utils/qr-uri.js";
import { bindFriendSelect, bindOwesPreview } from "../components/owes-sentence.js";
import { randomNotePlaceholder } from "../../js/utils/note-placeholders.js";
import { mountRecurrenceField } from "../components/recurrence-field.js";

const getFirstName = (fullName) => fullName.split(/\s+/)[0] || fullName;

const QR_UPDATE_DEBOUNCE_MS = 300;

/** What was typed on this page, kept until the app restarts. */
const remembered = {
  tab: "request-friend",
  friendId: "",
  amount: "",
  note: "",
  qrAmount: "",
  qrNote: "",
};

// Fill an input from memory and keep memory in step with it. The input
// event lets the page's own listeners (previews, QR code) see the value.
const remember = (el, key) => {
  if (!el) return;
  if (remembered[key]) {
    el.value = remembered[key];
    queueMicrotask(() => el.dispatchEvent(new Event("input", { bubbles: true })));
  }
  el.addEventListener("input", () => {
    remembered[key] = el.value;
  });
};

const bindTabs = (root) => {
  const tabs = root.querySelectorAll("[data-tab]");
  const panels = root.querySelectorAll("[data-panel]");

  const show = (target) => {
    remembered.tab = target;
    tabs.forEach((t) => t.classList.toggle("request-tab--active", t.dataset.tab === target));
    panels.forEach((p) => {
      p.hidden = p.dataset.panel !== target;
    });
  };
  tabs.forEach((tab) => {
    tab.addEventListener("click", () => show(tab.dataset.tab));
  });
  if (Array.from(tabs).some((tab) => tab.dataset.tab === remembered.tab)) show(remembered.tab);
};

const bindRequestFriend = (root, data, friendId) => {
  const selectEl = root.querySelector('[data-bind="request-to"]');
  const amountEl = root.querySelector('[data-bind="request-amount"]');
  const messageEl = root.querySelector('[data-bind="request-message"]');
  const submitEl = root.querySelector('[data-bind="request-submit"]');
  const submitLabelEl = submitEl?.querySelector(".primary-button-label");
  const userNameEl = root.querySelector('[data-bind="request-preview-user-name"]');
  const debtorAmountEl = root.querySelector('[data-bind="request-preview-debtor-amount"]');
  const creditorAmountEl = root.querySelector('[data-bind="request-preview-creditor-amount"]');

  // Display the current user on the creditor side of the sentence.
  if (userNameEl) userNameEl.textContent = data?.you?.name || "You";
  if (messageEl) messageEl.placeholder = randomNotePlaceholder();

  bindOwesPreview({ amountEl, debtorAmountEl, creditorAmountEl });

  if (messageEl) {
    const autoGrow = () => {
      messageEl.style.height = "auto";
      messageEl.style.height = messageEl.scrollHeight + "px";
    };
    messageEl.addEventListener("input", autoGrow);
  }

  const allFriends = Array.isArray(data?.friends) ? data.friends : [];
  const acceptedFriends = allFriends
    .filter((friend) => isAcceptedFriendshipStatus(friend.friendship_status))
    .sort((a, b) => {
      const aName = a.person_name || a.person_id || "";
      const bName = b.person_name || b.person_id || "";
      return aName.localeCompare(bName);
    });

  if (!acceptedFriends.length) {
    const panel = root.querySelector('[data-panel="request-friend"]');
    if (panel) {
      const hasAny = allFriends.length > 0;
      panel.innerHTML = hasAny
        ? `<div class="send-empty-state empty">
            No accepted friends yet. Complete a pending friendship or <a class="send-empty-link" href="#add-friend">add a new friend</a>
            before requesting a payment.
          </div>`
        : `<div class="send-empty-state empty">
            No friends exist. <a class="send-empty-link" href="#add-friend">Add a new friend</a> to
            request your first payment.
          </div>`;
    }
    return { submitEl: null, getPayload: () => ({ friendId: "", amount: NaN, message: "" }) };
  }

  let isRecurring = false;
  let currentName = "";
  const updateSubmitLabel = (name = currentName) => {
    currentName = name;
    const who = name ? getFirstName(name) : "friend";
    if (submitLabelEl)
      submitLabelEl.textContent = isRecurring ? `Request recurring payment from ${who}` : `Request payment from ${who}`;
  };
  const recurrence = mountRecurrenceField(root.querySelector('[data-slot="recurrence"]'), {
    onChange: (recurring) => {
      isRecurring = recurring;
      updateSubmitLabel();
    },
  });

  remember(amountEl, "amount");
  remember(messageEl, "note");
  // A friend named by the route wins; else the one chosen last time.
  const rememberedFriend = acceptedFriends.some((friend) => friend.person_id === remembered.friendId)
    ? remembered.friendId
    : undefined;
  bindFriendSelect({
    selectEl,
    friends: acceptedFriends,
    friendId: friendId || rememberedFriend,
    amountEl,
    submitEl,
    onChange: (friend) => {
      remembered.friendId = friend?.person_id || "";
      updateSubmitLabel(friend?.person_name || friend?.person_id);
    },
  });

  return {
    submitEl,
    getPayload: () => {
      const amount = amountEl ? parseFloat(amountEl.value) : NaN;
      const message = messageEl ? messageEl.value : "";
      return { friendId: selectEl?.value || "", amount, message, schedule: recurrence.getSchedule() };
    },
  };
};

const bindQrCode = (root, data) => {
  const amountEl = root.querySelector('[data-bind="qr-amount"]');
  const messageEl = root.querySelector('[data-bind="qr-message"]');
  const qrEl = root.querySelector('[data-bind="request-qr"]');
  const userPublicKey = data?.you?.id || "";

  if (messageEl) {
    const autoGrow = () => {
      messageEl.style.height = "auto";
      messageEl.style.height = messageEl.scrollHeight + "px";
    };
    messageEl.addEventListener("input", autoGrow);
  }

  remember(amountEl, "qrAmount");
  remember(messageEl, "qrNote");

  if (!userPublicKey || !qrEl) {
    return;
  }

  let QRCode = null;
  let debounceTimer = null;

  const renderQr = () => {
    if (!QRCode) return;

    const amount = amountEl ? parseFloat(amountEl.value) : 0;
    const note = messageEl ? messageEl.value.trim() : "";
    // A code is only shown for a whole request: an amount above zero and a
    // note, so nobody scans a half-typed one.
    if (!(Number.isFinite(amount) && amount > 0) || !note) {
      const hint = document.createElement("p");
      hint.className = "request-qr-hint";
      hint.textContent = "Enter an amount and a note to show the QR code.";
      qrEl.replaceChildren(hint);
      return;
    }
    const uri = encodePayUri(userPublicKey, amount, note, { name: data?.you?.name || "" });

    qrEl.innerHTML = "";
    const canvas = document.createElement("canvas");
    QRCode.toCanvas(canvas, uri, {
      width: 200,
      margin: 2,
      color: { dark: "#1b1b1b", light: "#ffffff" },
    });
    qrEl.appendChild(canvas);
  };

  const scheduleRender = () => {
    if (debounceTimer) {
      window.clearTimeout(debounceTimer);
    }
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      renderQr();
    }, QR_UPDATE_DEBOUNCE_MS);
  };

  amountEl?.addEventListener("input", scheduleRender);
  messageEl?.addEventListener("input", scheduleRender);

  loadVendorScript("dist/js/vendor/qrcode.js", "QRCode")
    .then((lib) => {
      QRCode = lib;
      renderQr();
    })
    .catch(() => {
      // QR generation failed silently
    });
};

export const bindRequest = (root, data, friendId) => {
  const titleEl = root.querySelector('[data-bind="page-title"]');
  if (titleEl) titleEl.textContent = "Request";

  bindTabs(root);
  const requestResult = bindRequestFriend(root, data, friendId);
  bindQrCode(root, data);

  return requestResult;
};
