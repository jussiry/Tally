/*
This module binds the record-tally subpage form. It populates selectable friends, updates explanatory copy, and returns a payload reader for submit handling.

Only accepted friendships can be used for transactions, so the binder also owns the empty states shown when the user has no friends yet or only pending friendships.

The submit button label names the chosen friend. Opened from a friend page (`#record/<friendId>`) that friend is preselected; opened from the Tally page the select starts on "Choose friend…" and the submit stays disabled until a friend and a positive amount are given (see `bindFriendSelect`).

Someone who isn't a friend can be paid through a route of friends (TIP-7): scanning their QR code, or opening `#record/<their key>`, adds them to the select as "Dave (via friends)" and switches the page to routed mode (record-routed.js), where "Pay Dave" finds a route and pays along it.
@category ui
*/

import { isAcceptedFriendshipStatus } from "../../js/utils/friendships.js";
import { loadVendorScript } from "../../js/utils/vendor-loader.js";
import { parseIouUri } from "../../js/utils/qr-uri.js";
import { showNotification } from "../../js/ui/notifications.js";
import { bindFriendSelect, bindOwesPreview } from "../components/owes-sentence.js";
import { randomNotePlaceholder } from "../../js/utils/note-placeholders.js";
import { mountRecurrenceField } from "../components/recurrence-field.js";
import { bindRoutedPayment, getRoutedPageState } from "./record-routed.js";

// A key that could be someone to pay through a route: not a friend's, but a key.
const looksLikeKey = (value) => typeof value === "string" && /^npub1[02-9ac-hj-np-z]{20,}$/.test(value);


const renderEmptyState = (contentEl, allFriends) => {
  if (!contentEl) {
    return;
  }

  const hasAnyFriends = Array.isArray(allFriends) && allFriends.length > 0;
  contentEl.innerHTML = hasAnyFriends
    ? `
      <div class="send-empty-state empty">
        No accepted friends yet. Complete a pending friendship or <a class="send-empty-link" href="#add-friend">add a new friend</a>
        before making a transaction.
      </div>
    `
    : `
      <div class="send-empty-state empty">
        No friends exist. <a class="send-empty-link" href="#add-friend">Add a new friend</a> to
        make your first transaction.
      </div>
    `;
};

export const bindRecord = (root, data, friendId) => {
  const titleEl = root.querySelector('[data-bind="page-title"]');
  const contentEl = root.querySelector(".send-content");
  const selectEl = root.querySelector('[data-bind="send-to"]');
  const explainerEl = root.querySelector('[data-bind="send-explainer"]');
  const amountEl = root.querySelector('[data-bind="send-amount"]');
  const messageEl = root.querySelector('[data-bind="send-message"]');
  const submitEl = root.querySelector('[data-bind="send-submit"]');
  const submitLabelEl = submitEl?.querySelector(".primary-button-label");
  const previewUserAmountEl = root.querySelector('[data-bind="record-preview-user-amount"]');

  const previewUserNameEl = root.querySelector('[data-bind="record-preview-user-name"]');
  const previewFriendAmountEl = root.querySelector('[data-bind="record-preview-friend-amount"]');

  if (titleEl) titleEl.textContent = "Send a signed record";
  if (messageEl) messageEl.placeholder = randomNotePlaceholder();

  // Tally diff preview — the user (debtor) goes negative, the friend (creditor)
  // goes positive by the same amount. The shared bindOwesPreview helper keeps
  // the preview row in sync with the amount input.
  let currentFriendName = "your friend";
  const userName = data?.you?.name || "You";
  if (previewUserNameEl) previewUserNameEl.textContent = userName;

  const updatePreview = bindOwesPreview({
    amountEl,
    debtorAmountEl: previewUserAmountEl,
    creditorAmountEl: previewFriendAmountEl,
  });

  if (messageEl) {
    const autoGrow = () => {
      messageEl.style.height = "auto";
      messageEl.style.height = messageEl.scrollHeight + "px";
    };
    messageEl.addEventListener("input", autoGrow);
  }

  const allFriends = Array.isArray(data?.friends) ? data.friends : [];
  /** @type {any[]} */
  const acceptedFriends = allFriends
    .filter((friend) => isAcceptedFriendshipStatus(friend.friendship_status))
    .sort((leftFriend, rightFriend) => {
      const leftName = leftFriend.person_name || leftFriend.person_id || "";
      const rightName = rightFriend.person_name || rightFriend.person_id || "";
      return leftName.localeCompare(rightName);
    });
  if (!acceptedFriends.length) {
    renderEmptyState(contentEl, allFriends);
    return {
      submitEl: null,
      getPayload: () => ({
        friendId: "",
        amount: NaN,
        message: "",
      }),
    };
  }

  const getFirstName = (fullName) => fullName.split(/\s+/)[0] || fullName;

  // Routed mode: the selected person is someone to pay through friends.
  const recurrenceSlotEl = root.querySelector('[data-slot="recurrence"]');
  const statusEl = root.querySelector('[data-bind="routed-status"]');
  let routedPayee = null;
  // Someone to pay through friends: a key that is neither a friend's nor this user's own.
  const isRoutedPayeeKey = (id) =>
    looksLikeKey(id) && id !== data?.you?.id && !acceptedFriends.some((friend) => friend.person_id === id);
  const addRoutedPayee = ({ id, name }) => {
    if (!isRoutedPayeeKey(id)) return false;
    const payeeName = name || "This person";
    const existing = acceptedFriends.find((friend) => friend.routed);
    if (existing) {
      Array.from(selectEl?.options || [])
        .filter((option) => option.value === existing.person_id)
        .forEach((option) => option.remove());
      existing.person_id = id;
      existing.person_name = `${payeeName} (via friends)`;
      existing.payee_name = payeeName;
    } else {
      acceptedFriends.push({ person_id: id, person_name: `${payeeName} (via friends)`, payee_name: payeeName, routed: true });
    }
    if (selectEl) {
      const option = document.createElement("option");
      option.value = id;
      option.textContent = `${payeeName} (via friends)`;
      selectEl.appendChild(option);
    }
    return true;
  };
  // A redraw of the page while paying someone through friends: carry on
  // (record-routed.js keeps what is under way).
  const resumed = getRoutedPageState(friendId);
  const routedId = looksLikeKey(friendId) ? friendId : resumed?.id || "";
  if (routedId && isRoutedPayeeKey(routedId)) {
    // A pending friend still has a name; anyone else is "This person".
    const knownName =
      resumed?.name || allFriends.find((friend) => friend.person_id === routedId)?.person_name || "This person";
    acceptedFriends.push({
      person_id: routedId,
      person_name: `${knownName} (via friends)`,
      payee_name: knownName,
      routed: true,
    });
  }
  if (resumed) {
    if (amountEl) amountEl.value = resumed.amount;
    if (messageEl) messageEl.value = resumed.note;
  }
  const friendNameById = (id) =>
    allFriends.find((friend) => friend.person_id === id)?.person_name || "a friend";
  const routed = bindRoutedPayment({
    submitEl,
    submitLabelEl,
    statusEl,
    amountEl,
    messageEl,
    getPayee: () => (routedPayee ? { id: routedPayee.person_id, name: routedPayee.payee_name } : null),
    friendName: friendNameById,
  });

  let isRecurring = false;
  let currentName = "";
  const updateSubmitLabel = (name = currentName) => {
    currentName = name;
    if (routedPayee) {
      routed.select();
      return;
    }
    const who = name ? getFirstName(name) : "friend";
    if (submitLabelEl)
      submitLabelEl.textContent = isRecurring ? `Set up payments to ${who}` : `Sign and send to ${who}`;
  };
  const recurrence = mountRecurrenceField(root.querySelector('[data-slot="recurrence"]'), {
    onChange: (recurring) => {
      isRecurring = recurring;
      updateSubmitLabel();
    },
  });

  const updateExplainer = (name) => {
    if (!explainerEl) return;
    if (routedPayee) {
      // The name came from a QR code, so it goes in as text, never as markup.
      const payee = getFirstName(routedPayee.payee_name);
      const lead = document.createElement("strong");
      lead.textContent = `${payee} isn't your friend, so the payment goes through friends.`;
      const first = document.createElement("p");
      first.append(
        lead,
        ` You sign a record to the first friend on the route, each friend passes it on within the trust they have agreed, and the last one signs a record to ${payee}. Nobody on the way ends up paying anything themselves.`
      );
      const second = document.createElement("p");
      second.textContent = `The friends in between see only their two neighbours and the amount. Only ${payee} sees who paid and what for.`;
      explainerEl.replaceChildren(first, second);
      return;
    }
    const friendName = name ? getFirstName(name) : "your friend";
    explainerEl.innerHTML = `
      <p>In Tally, <strong>instead of sending official euros you sign a record saying you owe euros</strong>. Later ${friendName} can use the value of this record to buy things from you — or from someone else through you, as the payment can flow from friend to friend.</p>
      <p>The signed record is stored on your and ${friendName}'s devices, and only visible to you two.</p>
    `;
  };

  bindFriendSelect({
    selectEl,
    friends: acceptedFriends,
    friendId: resumed && !friendId ? resumed.id : friendId,
    amountEl,
    submitEl,
    onChange: (friend) => {
      routedPayee = friend?.routed ? friend : null;
      // A routed payment is one-off: no schedule.
      if (recurrenceSlotEl) recurrenceSlotEl.hidden = Boolean(routedPayee);
      if (!routedPayee && statusEl) statusEl.hidden = true;
      const name = friend?.routed ? friend.payee_name : friend?.person_name || friend?.person_id;
      currentFriendName = name || "your friend";
      updateExplainer(name);
      updateSubmitLabel(name);
      updatePreview();
    },
  });

  // --- QR code scanning ---
  const headerRightEl = root.querySelector('[data-slot="subpage-header-right"]');
  if (headerRightEl) {
    headerRightEl.innerHTML = `
      <button class="send-scan-button" type="button" data-action="scan-send-qr" aria-label="Scan QR code">
        <svg class="send-scan-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <use href="#icon-qr-scan" />
        </svg>
      </button>
    `;
  }
  const scanQrButtonEl = root.querySelector('[data-action="scan-send-qr"]');
  const scannerSectionEl = root.querySelector('[data-section="send-qr-scanner"]');
  const qrReaderEl = root.querySelector('[data-bind="send-qr-reader"]');
  const closeScannerButtonEl = root.querySelector('[data-action="close-send-scanner"]');
  let html5Qrcode = null;

  const stopScanner = async () => {
    if (html5Qrcode) {
      try { await html5Qrcode.stop(); } catch { /* already stopped */ }
      html5Qrcode.clear();
      html5Qrcode = null;
    }
    if (scannerSectionEl) scannerSectionEl.hidden = true;
  };

  const onScanSuccess = (decodedText) => {
    const parsed = parseIouUri(decodedText);
    if (!parsed || !parsed.key) {
      return;
    }

    // Check if the scanned key is an accepted friend
    const matchedFriend = acceptedFriends.find(
      (friend) => friend.person_id === parsed.key
    );

    // Not a friend: pay them through friends (routed mode).
    const payeeId = matchedFriend ? matchedFriend.person_id : parsed.key;
    if (!matchedFriend && !addRoutedPayee({ id: parsed.key, name: parsed.name || "" })) {
      void stopScanner();
      showNotification({
        text: parsed.key === data?.you?.id ? "That's your own QR code." : "This QR code has no key that can be paid.",
      });
      return;
    }
    if (selectEl) selectEl.value = payeeId;
    if (parsed.amount && amountEl) {
      amountEl.value = parsed.amount;
      amountEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (parsed.note && messageEl) {
      messageEl.value = parsed.note;
      messageEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (selectEl) selectEl.dispatchEvent(new Event("change", { bubbles: true }));

    void stopScanner();
  };

  scanQrButtonEl?.addEventListener("click", async () => {
    try {
      const lib = await loadVendorScript(
        "dist/js/vendor/html5-qrcode.min.js",
        "__Html5QrcodeLibrary__"
      );
      const Html5Qrcode = lib.Html5Qrcode;
      if (scannerSectionEl) scannerSectionEl.hidden = false;

      const readerId = `send-qr-reader-${Date.now()}`;
      qrReaderEl.id = readerId;

      html5Qrcode = new Html5Qrcode(readerId);
      await html5Qrcode.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        onScanSuccess,
      );
    } catch (error) {
      console.warn("[QR] Scanner failed to start", error);
      void stopScanner();
    }
  });

  closeScannerButtonEl?.addEventListener("click", () => {
    void stopScanner();
  });

  // Clean up scanner on page removal
  const observer = new MutationObserver(() => {
    if (!root.isConnected) {
      void stopScanner();
      routed.destroy();
      observer.disconnect();
    }
  });
  observer.observe(root.parentElement || document.body, { childList: true, subtree: true });

  return {
    submitEl,
    getPayload: () => {
      const amount = amountEl ? parseFloat(amountEl.value) : NaN;
      const message = messageEl ? messageEl.value : "";
      // A routed payment is sent by record-routed.js; the page's own submit
      // handler sees no friend and does nothing.
      return {
        friendId: routedPayee ? "" : selectEl?.value || "",
        amount,
        message,
        schedule: routedPayee ? null : recurrence.getSchedule(),
      };
    },
  };
};
