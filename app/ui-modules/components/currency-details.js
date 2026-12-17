/*
A currency's details (TIP-11 §In the UI), opened from the ⓘ on a currency
chooser row.

Shows what the chooser has no room for: the whole meaning of a defined
currency, its smallest step, whether it is private and what that means, and
how this user uses it: their tally over all friends, how many friends use it
and how many records they have in it. "Use" makes it the active currency.

All of it comes from the view's currency data (js/ui/view-model.js); the
dialog sits on the confirm modal's frame, like the New currency dialog.
@category ui
*/

import { formatAmount, getCurrency, isDefinedCurrency } from "../../js/money.js";

let open = false;

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** "0.01", "1", "0.00000001": the smallest amount one record can hold. */
const stepText = (decimals) => (decimals > 0 ? `0.${"0".repeat(decimals - 1)}1` : "1");

const PRIVATE_TEXT =
  "Private: nobody announces it to their friends. It reaches only the people who send each other records in it. No trust limits are used for it.";
const SHARED_TEXT = "Shared: friends who use it tell their friends it exists, so it can spread.";

/**
 * @param {string} code
 * @param {{ currencies?: any, onChoose?: (() => void) | null }} [options]
 *   `currencies` is the view's currency data; `onChoose` adds a "Use" button.
 */
export const openCurrencyDetails = (code, { currencies = {}, onChoose = null } = {}) => {
  if (open) return;
  const info = getCurrency(code);
  if (!info) return;
  open = true;
  const defined = isDefinedCurrency(code);
  const isPrivate = Boolean(currencies.private?.includes(code));

  const backdrop = el("div", "confirm-modal-backdrop");
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-labelledby", "currency-details-title");
  const box = el("div", "confirm-modal currency-details");
  backdrop.append(box);

  const head = el("div", "currency-details-head");
  const symbol = el("span", `currency-menu-symbol currency-details-symbol${isPrivate ? " is-private" : ""}`);
  if (info.icon) {
    const icon = el("img", "currency-icon");
    icon.src = info.icon;
    icon.alt = info.symbol;
    symbol.append(icon);
  } else {
    symbol.textContent = info.symbol.trim();
  }
  const title = el("h3", "confirm-modal-title", defined ? (isPrivate ? "Private currency" : "Currency") : info.name);
  title.id = "currency-details-title";
  const kind = el(
    "small",
    "currency-details-kind",
    defined
      ? currencies.definedByMe?.includes(code)
        ? "Defined by you"
        : "Defined by a Tally user"
      : `Standard currency · ${code}`
  );
  const titles = el("div", "currency-details-titles");
  titles.append(title, kind);
  head.append(symbol, titles);
  box.append(head);

  if (defined && info.meaning) box.append(el("p", "currency-details-meaning", info.meaning));

  const facts = el("dl", "currency-details-facts");
  const fact = (term, value, className = "") => {
    facts.append(el("dt", "", term), el("dd", className, value));
  };
  fact("Smallest step", `${stepText(info.decimals)} ${info.symbol.trim()}`);
  const total = currencies.tallies?.[code]?.total ?? 0;
  fact("Your tally", formatAmount(total, code, "signed"), total > 0 ? "pos" : total < 0 ? "neg" : "");
  const users = currencies.users?.[code] ?? 0;
  fact("Friends using it", String(users));
  fact("Your records in it", String(currencies.records?.[code] ?? 0));
  box.append(facts);

  if (defined) box.append(el("p", "currency-details-privacy", isPrivate ? PRIVATE_TEXT : SHARED_TEXT));

  const actions = el("div", "confirm-modal-actions");
  const closeButton = el("button", "confirm-modal-cancel", "Close");
  closeButton.type = "button";
  actions.append(closeButton);
  if (onChoose) {
    const use = el("button", "confirm-modal-confirm currency-details-use", "Use");
    use.type = "button";
    use.addEventListener("click", () => {
      close();
      onChoose();
    });
    actions.append(use);
  }
  box.append(actions);

  const close = () => {
    open = false;
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("hashchange", close);
    backdrop.remove();
  };
  const onKey = (event) => {
    if (event.key === "Escape") close();
  };
  document.addEventListener("keydown", onKey);
  window.addEventListener("hashchange", close);
  closeButton.addEventListener("click", close);
  backdrop.addEventListener("pointerdown", (event) => {
    if (event.target === backdrop) close();
  });
  document.body.append(backdrop);
  closeButton.focus();
};
