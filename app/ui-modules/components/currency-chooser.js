/*
The currency chooser (TIP-11 §In the UI): a button showing the active
currency that opens a menu of currencies to switch to.

The Tally and Friends pages put it in the header's top right corner. The
Record and Request pages have no button: their amount row's currency opens
the menu. Picking a currency
calls `onChoose`, which sets the active currency (commands/currency.js), so
the last currency picked anywhere is the one every page shows.

The menu lists `order` (js/utils/currency-order.js): the first few that fit
the screen, then "Show more" for the rest, and "New currency", which opens
the New currency dialog (new-currency.js). Each row can carry a detail, such
as the tally in that currency, then how many friends use the currency (hold
a tally in it with you or announce it), and an ⓘ button that opens its
details (currency-details.js). A private currency's symbol has a dashed
ring, in the menu and on the button.

A standard currency shows its symbol, name and code (€, Euro, EUR): the code
is its id. A defined currency has no code, only a hash for an id, so it shows
its symbol and the start of what one unit is.

On the Record and Request pages (`mountPageCurrencyChooser`) the currencies
of the friend in the sentence come first, each with your tally with them.

The app redraws the open page on every data change, which builds a new
chooser. An open menu survives that: it is kept by `key` outside the page,
closed and opened again on the new button, until a currency is picked, the
user closes it, or the page changes.
@category ui
*/

import { formatAmount, getCurrency, isDefinedCurrency } from "../../js/money.js";
import { friendCurrencies, orderCurrencies } from "../../js/utils/currency-order.js";
import { openNewCurrency } from "./new-currency.js";
import { openCurrencyDetails } from "./currency-details.js";

/** Whether the view says a currency is private. */
const isPrivateIn = (currencies, code) => Boolean(currencies?.private?.includes(code));

/** At most this many currencies show before "Show more". */
const MAX_FIRST_ROWS = 6;
const MIN_FIRST_ROWS = 4;
const ROW_HEIGHT = 52;

/**
 * The open menu, kept across redraws of the page.
 * @type {null | { key: string, expanded: boolean, el: HTMLElement | null, cleanup: () => void }}
 */
let openMenu = null;

const removeMenu = () => {
  if (!openMenu) return;
  openMenu.cleanup();
  openMenu.el?.remove();
  openMenu.el = null;
};

const closeMenu = () => {
  removeMenu();
  openMenu = null;
  document.querySelectorAll(".currency-chooser-button[aria-expanded='true']").forEach((button) => {
    button.setAttribute("aria-expanded", "false");
  });
};

if (typeof window !== "undefined") {
  window.addEventListener("hashchange", closeMenu);
}

/** The symbol, or the currency's own picture (gold and silver coins). */
const symbolNode = (code) => {
  const info = getCurrency(code);
  if (info?.icon) {
    const icon = document.createElement("img");
    icon.className = "currency-icon";
    icon.src = info.icon;
    icon.alt = info.symbol;
    return icon;
  }
  return document.createTextNode((info?.symbol ?? code).trim());
};

/** "€ EUR", just "KSAT" where the symbol is the code, just "h" for a defined one. */
const buttonContent = (code, isPrivate) => {
  const info = getCurrency(code);
  const symbol = (info?.symbol ?? "").trim();
  const nodes = [];
  if (isDefinedCurrency(code)) {
    const symbolEl = document.createElement("span");
    symbolEl.className = `currency-chooser-defined${isPrivate ? " is-private" : ""}`;
    symbolEl.textContent = symbol || "¤";
    if (isPrivate) symbolEl.title = "Private currency";
    nodes.push(symbolEl);
  } else if (info?.icon || (symbol && symbol.toUpperCase() !== code)) {
    const symbolEl = document.createElement("span");
    symbolEl.className = "currency-chooser-symbol";
    symbolEl.append(symbolNode(code));
    nodes.push(symbolEl);
  }
  if (!isDefinedCurrency(code)) {
    const codeEl = document.createElement("span");
    codeEl.className = "currency-chooser-code";
    codeEl.textContent = code;
    nodes.push(codeEl);
  }
  const caret = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  caret.setAttribute("class", "currency-chooser-caret");
  caret.setAttribute("viewBox", "0 0 24 24");
  caret.setAttribute("aria-hidden", "true");
  caret.innerHTML = '<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>';
  nodes.push(caret);
  return nodes;
};

/** How many rows fit before "Show more", by the window's height. */
const firstRowCount = () =>
  Math.max(MIN_FIRST_ROWS, Math.min(MAX_FIRST_ROWS, Math.floor((window.innerHeight - 330) / ROW_HEIGHT)));

/**
 * @typedef {{ text: string, className?: string }} CurrencyDetail
 * @typedef {{
 *   key: string,
 *   active: string,
 *   order: string[],
 *   detail?: (code: string) => CurrencyDetail | null,
 *   onChoose: (code: string) => void,
 *   label?: string,
 *   usage?: (code: string) => string,
 *   currencies?: any,
 *   anchor?: HTMLElement | null,
 * }} ChooserOptions
 */

/**
 * Mount a chooser into `host`. Returns controls for the page: `open(anchor)`
 * opens the menu under `anchor` (the button by default), `setOrder` changes
 * the list (the Record page does when the friend changes). With no `host`
 * there is no button, and the menu opens under `anchor`. `currencies` is the
 * view's currency data (view-model.js), for privacy and friend counts.
 * @param {HTMLElement | null} host
 * @param {ChooserOptions} options
 */
export const mountCurrencyChooser = (host, options) => {
  let { order } = options;
  const { key, active, detail, onChoose, label = "Currency", usage, currencies } = options;

  const button = document.createElement("button");
  button.type = "button";
  button.className = "currency-chooser-button";
  button.setAttribute("aria-haspopup", "listbox");
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-label", `${label}: ${getCurrency(active)?.name ?? active}`);
  button.dataset.currency = active;
  button.append(...buttonContent(active, isPrivateIn(currencies, active)));
  host?.replaceChildren(button);
  // Where the menu opens when nothing else is asked: the button, or for a
  // chooser with no button the element the page gave.
  /** @type {HTMLElement | null} */
  const home = host ? button : options.anchor ?? null;

  /** @type {HTMLElement} */
  let anchor = home ?? button;

  const row = (code) => {
    const info = getCurrency(code);
    const wrap = document.createElement("div");
    wrap.className = "currency-menu-row";
    const item = document.createElement("button");
    item.type = "button";
    item.className = "currency-menu-item";
    item.setAttribute("role", "option");
    item.dataset.currency = code;
    const selected = code === active;
    item.setAttribute("aria-selected", String(selected));
    item.classList.toggle("is-active", selected);

    const symbolEl = document.createElement("span");
    symbolEl.className = "currency-menu-symbol";
    symbolEl.append(symbolNode(code));
    if (isPrivateIn(currencies, code)) {
      symbolEl.classList.add("is-private");
      symbolEl.title = "Private currency";
    }
    if (!info?.icon && [...(info?.symbol ?? code).trim()].length > 2) symbolEl.classList.add("is-long");
    const nameEl = document.createElement("span");
    nameEl.className = "currency-menu-name";
    nameEl.textContent = info?.name ?? code;
    if (isDefinedCurrency(code)) {
      nameEl.title = info?.meaning ?? "";
    } else {
      const codeEl = document.createElement("small");
      codeEl.textContent = code;
      nameEl.append(" ", codeEl);
    }
    item.append(symbolEl, nameEl);

    const extra = detail?.(code);
    if (extra?.text) {
      const detailEl = document.createElement("span");
      detailEl.className = `currency-menu-detail ${extra.className || ""}`.trim();
      detailEl.textContent = extra.text;
      item.append(detailEl);
    }
    const users = currencies?.users?.[code] ?? 0;
    if (users) {
      const usersEl = document.createElement("span");
      usersEl.className = "currency-menu-users";
      usersEl.title = `${users} ${users === 1 ? "friend uses" : "friends use"} it`;
      usersEl.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="#icon-person" /></svg>';
      usersEl.append(String(users));
      item.append(usersEl);
    }
    item.addEventListener("click", () => {
      closeMenu();
      if (code !== active) onChoose(code);
    });
    const infoButton = document.createElement("button");
    infoButton.type = "button";
    infoButton.className = "currency-menu-info";
    infoButton.setAttribute("aria-label", `About ${info?.name ?? code}`);
    infoButton.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 11v6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="7.6" r="1.2" fill="currentColor"/></svg>';
    infoButton.addEventListener("click", () => {
      closeMenu();
      openCurrencyDetails(code, { currencies, onChoose: code === active ? null : () => onChoose(code) });
    });
    wrap.append(item, infoButton);
    return wrap;
  };

  const place = (menu) => {
    const rect = anchor.getBoundingClientRect();
    const navTop = document.querySelector("nav")?.getBoundingClientRect().top ?? window.innerHeight;
    const bottomLimit = Math.min(navTop, window.innerHeight) - 8;
    const width = Math.min(320, window.innerWidth - 16);
    // Under the anchor's left edge when the menu fits there, else ending at
    // its right edge (the header buttons sit on the right).
    const fitsFromLeft = rect.left - 12 + width <= window.innerWidth - 8;
    const left = Math.max(8, Math.min(fitsFromLeft ? rect.left - 12 : rect.right - width, window.innerWidth - width - 8));
    menu.style.width = `${width}px`;
    menu.style.left = `${left}px`;
    const below = bottomLimit - rect.bottom - 6;
    const above = rect.top - 14;
    if (below >= 240 || below >= above) {
      menu.style.top = `${rect.bottom + 6}px`;
      menu.style.bottom = "";
      menu.style.maxHeight = `${Math.max(160, below)}px`;
    } else {
      menu.style.top = "";
      menu.style.bottom = `${window.innerHeight - rect.top + 6}px`;
      menu.style.maxHeight = `${Math.max(160, above)}px`;
    }
  };

  const render = () => {
    if (!openMenu) return;
    removeMenu();
    const menu = document.createElement("div");
    menu.className = "currency-menu surface-box";
    menu.setAttribute("role", "listbox");
    menu.setAttribute("aria-label", label);

    const count = firstRowCount();
    let shown = openMenu.expanded ? order : order.slice(0, count);
    // The active currency is always among the rows, so it shows as chosen.
    if (!shown.includes(active) && order.includes(active)) shown = [...shown.slice(0, count - 1), active];
    menu.append(...shown.map(row));

    const footer = document.createElement("div");
    footer.className = "currency-menu-footer";
    if (!openMenu.expanded && order.length > shown.length) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "currency-menu-more";
      more.textContent = `Show more (${order.length - shown.length})`;
      more.addEventListener("click", () => {
        if (!openMenu) return;
        openMenu.expanded = true;
        render();
      });
      footer.append(more);
    }
    const create = document.createElement("button");
    create.type = "button";
    create.className = "currency-menu-new";
    create.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="#icon-plus" /></svg><span>New currency</span>';
    create.addEventListener("click", () => {
      closeMenu();
      openNewCurrency({ candidates: order, usage });
    });
    footer.append(create);
    menu.append(footer);

    document.body.append(menu);
    place(menu);

    const onPointerDown = (event) => {
      const target = /** @type {Node} */ (event.target);
      if (menu.contains(target) || anchor.contains(target) || button.contains(target)) return;
      closeMenu();
    };
    const onKey = (event) => {
      if (event.key === "Escape") closeMenu();
    };
    const onResize = () => place(menu);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    openMenu.el = menu;
    openMenu.cleanup = () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
    button.setAttribute("aria-expanded", "true");
  };

  // Open once the button is on screen: a redraw builds the page before
  // swapping it in.
  const openWhenShown = (tries = 0) => {
    if (!openMenu || openMenu.key !== key) return;
    if (!anchor.isConnected && home) anchor = home;
    if (anchor.isConnected) {
      render();
    } else if (tries < 60) {
      requestAnimationFrame(() => openWhenShown(tries + 1));
    }
  };

  /** @param {HTMLElement} [from] Where to open the menu, the button by default. */
  const open = (from = home ?? button) => {
    if (openMenu?.key === key && openMenu.el && anchor === from) {
      closeMenu();
      return;
    }
    removeMenu();
    anchor = from;
    openMenu = { key, expanded: openMenu?.key === key ? openMenu.expanded : false, el: null, cleanup: () => {} };
    openWhenShown();
  };

  button.addEventListener("click", () => open(button));

  // A redraw while this chooser's menu was open: open it again here.
  if (openMenu?.key === key && home) {
    anchor = home;
    removeMenu();
    openWhenShown();
  }

  return {
    button,
    open,
    /** @param {string[]} next */
    setOrder: (next) => {
      order = next;
      if (openMenu?.key === key && openMenu.el) render();
    },
  };
};

/**
 * "3 friends use it", or empty when none do. For the New currency dialog.
 * @param {any} data The view (view-model.js).
 * @param {string} code
 */
export const usageText = (data, code) => {
  const users = data?.currencies?.users?.[code] ?? 0;
  return users ? `${users} ${users === 1 ? "friend uses" : "friends use"} it` : "";
};

/**
 * The Record and Request pages' chooser, opened from each amount row's
 * currency. `setFriend` puts the chosen friend's currencies first
 * (js/utils/currency-order.js friendCurrencies), each with your tally with
 * them.
 * @param {HTMLElement} root The page.
 * @param {any} data The view (view-model.js).
 * @param {{ key: string, onChoose: (code: string) => void }} options
 */
export const mountPageCurrencyChooser = (root, data, { key, onChoose }) => {
  const { active, tallies, shared, defined } = data.currencies;
  /** @type {any} */
  let friend = null;
  const orderFor = () =>
    orderCurrencies({
      tallies,
      shared,
      defined,
      first: friend ? friendCurrencies(friend.tallies, friend.shared_currencies) : [],
    });
  const triggers = Array.from(root.querySelectorAll(".amount-row-currency")).filter(
    (el) => el instanceof HTMLElement
  );
  const chooser = mountCurrencyChooser(null, {
    key,
    active,
    order: orderFor(),
    onChoose,
    currencies: data.currencies,
    anchor: /** @type {HTMLElement | undefined} */ (triggers.find((el) => el.offsetParent !== null) ?? triggers[0]),
    usage: (code) => usageText(data, code),
    detail: (code) => {
      const amount = friend?.tallies?.[code] ?? 0;
      if (!amount) return null;
      return { text: formatAmount(amount, code, "signed"), className: amount > 0 ? "pos" : "neg" };
    },
  });
  const isPrivate = isPrivateIn(data.currencies, active);
  triggers.forEach((el) => {
    el.replaceChildren(symbolNode(active));
    el.classList.toggle("is-private", isPrivate);
    el.title = `${getCurrency(active)?.name ?? active}${isPrivate ? " (private currency)" : ""}`;
    el.setAttribute("aria-label", `Currency: ${getCurrency(active)?.name ?? active}`);
    el.addEventListener("click", () => chooser.open(el));
  });
  return {
    currency: active,
    /** @param {any} next The friend in the sentence, or null. */
    setFriend: (next) => {
      friend = next?.routed ? null : next || null;
      chooser.setOrder(orderFor());
    },
  };
};
