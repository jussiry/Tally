/*
This module binds the record-tally subpage form. It populates selectable friends, updates explanatory copy, and returns a payload reader for submit handling.

Only accepted friendships can be used for transactions, so the binder also owns the empty states shown when the user has no friends yet or only pending friendships.

The submit button label names the chosen friend. Opened from a friend page (`#record/<friendId>`) that friend is preselected; opened from the Tally page the select starts on "Choose friend…" and the submit stays disabled until a friend and a positive amount are given (see `bindFriendSelect`).

The currency is the active one (TIP-11). A chooser in the page header, also opened from the currency next to the amount, switches it; the chosen friend's currencies come first. Switching redraws the page, so what was typed (friend, amount, note) is kept in `draft` until the user leaves the page.

Someone who isn't a friend can be paid through a route of friends (TIP-7): choosing "Key or link" (the first entry in the select) and entering their key or payment link, scanning their QR code, opening their payment link (`#pay?key=…`, made on Request → Via friends), or opening `#record/<their key>`, puts them in a key field in place of the select, named "Dave (via friends)", and switches the page to routed mode (record-routed.js), where "Pay Dave" finds a route and pays along it.
@category ui
*/

import { isAcceptedFriendshipStatus } from "../../js/utils/friendships.js";
import { loadVendorScript } from "../../js/utils/vendor-loader.js";
import { parseIouUri, payUriFromHash } from "../../js/utils/qr-uri.js";
import { bindFriendSelect, bindOwesPreview } from "../components/owes-sentence.js";
import { randomNotePlaceholder } from "../../js/utils/note-placeholders.js";
import { mountRecurrenceField } from "../components/recurrence-field.js";
import { bindRoutedPayment, getRoutedPageState } from "./record-routed.js";
import { mountPageCurrencyChooser } from "../components/currency-chooser.js";
import { setActiveCurrency } from "../../js/commands/currency.js";
import { isKnownCurrency } from "../../js/money.js";

/**
 * What was typed on the open Record page, kept across its redraws (a data
 * change, a peer status change, a currency switch) and dropped when the user
 * leaves the page.
 * @type {null | { friendId: string, amount: string, note: string }}
 */
let draft = null;
if (typeof window !== "undefined") {
  window.addEventListener("hashchange", () => {
    draft = null;
  });
}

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

export const bindRecord = (root, data, friendId, payUri = null) => {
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

  const redrawn = Boolean(draft);
  draft ??= { friendId: "", amount: "", note: "" };
  const pageDraft = draft;
  if (redrawn) {
    if (amountEl) amountEl.value = pageDraft.amount;
    if (messageEl) messageEl.value = pageDraft.note;
  }
  amountEl?.addEventListener("input", () => {
    pageDraft.amount = amountEl.value;
  });
  messageEl?.addEventListener("input", () => {
    pageDraft.note = messageEl.value;
  });

  // The header: the currency chooser, then the QR scanner.
  const headerRightEl = root.querySelector('[data-slot="subpage-header-right"]');
  if (headerRightEl) {
    headerRightEl.innerHTML = `
      <span data-slot="page-currency"></span>
      <button class="send-scan-button" type="button" data-action="scan-send-qr" aria-label="Scan QR code">
        <svg class="send-scan-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <use href="#icon-qr-scan" />
        </svg>
      </button>
    `;
  }
  const pageCurrency = mountPageCurrencyChooser(root, data, {
    key: "record",
    host: root.querySelector('[data-slot="page-currency"]'),
    onChoose: (code) => void setActiveCurrency(code),
  });
  const currency = pageCurrency.currency;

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
    currency,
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
  /** @type {any} */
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
    currency,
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

  const draftFriendId = acceptedFriends.some((friend) => friend.person_id === pageDraft.friendId)
    ? pageDraft.friendId
    : "";
  bindFriendSelect({
    selectEl,
    friends: acceptedFriends,
    friendId: draftFriendId || (resumed && !friendId ? resumed.id : friendId),
    amountEl,
    submitEl,
    onChange: (friend) => {
      if (friend) pageDraft.friendId = friend.person_id;
      pageCurrency.setFriend(friend);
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

  // --- "Key or link": pay someone by their key or a payment link ---
  // The first choice in the select swaps it for a text field (with an × back
  // to the select). A key or link of someone who isn't a friend is paid
  // through friends; a link also fills in the amount and note.
  const sentenceEl = root.querySelector(".owes-sentence");
  const keySectionEl = root.querySelector('[data-section="send-key"]');
  /** @type {HTMLInputElement | null} */
  const keyInputEl = root.querySelector('[data-bind="send-key"]');
  const keyClearEl = root.querySelector('[data-action="clear-send-key"]');
  const keyErrorEl = root.querySelector('[data-bind="send-key-error"]');
  const KEY_OPTION = "key-or-link";
  if (selectEl) {
    const keyOption = document.createElement("option");
    keyOption.value = KEY_OPTION;
    keyOption.textContent = "Key or link";
    selectEl.insertBefore(keyOption, Array.from(selectEl.options).find((option) => option.value !== "") || null);
  }

  const showKeyError = (text) => {
    if (!keyErrorEl) return;
    keyErrorEl.textContent = text;
    keyErrorEl.hidden = !text;
  };
  const setKeyMode = (on) => {
    sentenceEl?.classList.toggle("is-key-mode", on);
    if (selectEl) selectEl.hidden = on;
    if (keySectionEl) keySectionEl.hidden = !on;
    if (!on) showKeyError("");
  };
  const selectPayee = (id) => {
    if (!selectEl) return;
    selectEl.value = id;
    selectEl.dispatchEvent(new Event("change", { bubbles: true }));
  };

  // A bare key, a payment link (https://…/#pay?…) or an iou:// code.
  const parseKeyOrLink = (text) => {
    const trimmed = text.trim();
    if (looksLikeKey(trimmed)) return { key: trimmed };
    const linkAt = trimmed.indexOf("#pay?");
    const parsed = parseIouUri(linkAt >= 0 ? payUriFromHash(trimmed.slice(linkAt)) : trimmed);
    return parsed?.key ? parsed : null;
  };

  // Choose the payee the key field names; a link's amount and note fill the form.
  const selectFromKeyInput = (parsed = parseKeyOrLink(keyInputEl?.value || "")) => {
    const text = keyInputEl?.value.trim() || "";
    let payeeId = "";
    if (!parsed) {
      showKeyError(text ? "Enter a key (npub1…) or a payment link." : "");
    } else if (parsed.key === data?.you?.id) {
      showKeyError("That's your own key.");
    } else if (
      acceptedFriends.some((friend) => friend.person_id === parsed.key) ||
      addRoutedPayee({ id: parsed.key, name: parsed.name || "" })
    ) {
      payeeId = parsed.key;
      showKeyError("");
    } else {
      showKeyError("This key can't be paid.");
    }
    if (payeeId && parsed.amount && amountEl) {
      amountEl.value = String(parsed.amount);
      amountEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (payeeId && parsed.note && messageEl) {
      messageEl.value = parsed.note;
      messageEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
    selectPayee(payeeId);
    if (payeeId && parsed.currency && parsed.currency !== currency && isKnownCurrency(parsed.currency)) {
      void setActiveCurrency(parsed.currency);
    }
  };

  selectEl?.addEventListener("change", () => {
    if (selectEl.value !== KEY_OPTION) return;
    setKeyMode(true);
    if (keyInputEl) {
      keyInputEl.value = "";
      keyInputEl.focus();
    }
  });
  keyInputEl?.addEventListener("input", () => selectFromKeyInput());
  keyClearEl?.addEventListener("click", () => {
    if (keyInputEl) keyInputEl.value = "";
    // Forget the person to pay through friends, and go back to "Choose friend…".
    const routedIndex = acceptedFriends.findIndex((friend) => friend.routed);
    if (routedIndex !== -1) {
      const [removed] = acceptedFriends.splice(routedIndex, 1);
      Array.from(selectEl?.options || [])
        .filter((option) => option.value === removed.person_id)
        .forEach((option) => option.remove());
    }
    if (selectEl && !Array.from(selectEl.options).some((option) => option.value === "")) {
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.disabled = true;
      placeholder.textContent = "Choose friend…";
      selectEl.insertBefore(placeholder, selectEl.firstChild);
    }
    setKeyMode(false);
    selectPayee("");
    selectEl?.focus();
  });

  // Fill the form from a scanned pay code or an opened pay link. A friend is
  // chosen in the select; anyone else goes in the key field, shown as `display`
  // (the link that was opened) or their key.
  const applyPayUri = (text, display = "") => {
    const parsed = parseIouUri(text);
    if (!parsed || !parsed.key) {
      return false;
    }
    // A code in another currency switches the page to it; the redraw that
    // follows applies the code again (a link stays in the URL, a scan in
    // `draft` and record-routed.js).
    if (parsed.currency && parsed.currency !== currency && isKnownCurrency(parsed.currency)) {
      void setActiveCurrency(parsed.currency);
    }
    if (acceptedFriends.some((friend) => !friend.routed && friend.person_id === parsed.key)) {
      setKeyMode(false);
      if (selectEl) selectEl.value = parsed.key;
      if (parsed.amount && amountEl) {
        amountEl.value = String(parsed.amount);
        amountEl.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (parsed.note && messageEl) {
        messageEl.value = parsed.note;
        messageEl.dispatchEvent(new Event("input", { bubbles: true }));
      }
      selectPayee(parsed.key);
      return true;
    }
    setKeyMode(true);
    if (keyInputEl) keyInputEl.value = display || parsed.key;
    selectFromKeyInput(parsed);
    return true;
  };

  if (payUri) {
    applyPayUri(payUri, window.location.href);
  } else if (routedPayee) {
    // Opened as #record/<key> (or redrawn mid-payment): show the key, not the select.
    setKeyMode(true);
    if (keyInputEl) keyInputEl.value = routedPayee.person_id;
  }

  const onScanSuccess = (decodedText) => {
    if (!parseIouUri(decodedText)?.key) return;
    applyPayUri(decodedText);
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
        currency,
        schedule: routedPayee ? null : recurrence.getSchedule(),
      };
    },
  };
};
