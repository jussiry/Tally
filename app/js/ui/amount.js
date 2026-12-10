/*
Puts an amount into an element, drawing the currency's icon where it has one
(the gold and silver coins, money.ts STANDARD_CURRENCIES). Text elsewhere —
notifications, logs, copied text — uses formatAmount and the text symbol; the
icon's alt is that symbol, so copying an amount from the page still reads.
@category ui
*/

import { formatAmount, getCurrency } from "../money.js";

/**
 * Sets `el` to the formatted amount, with an icon in place of the symbol when
 * the currency has one.
 * @param {HTMLElement} el
 * @param {number} amount
 * @param {string} currency
 * @param {import("../money.js").AmountStyle} [style]
 */
export const setAmount = (el, amount, currency, style = "plain") => {
  const text = formatAmount(amount, currency, style);
  const info = getCurrency(currency);
  const at = info?.icon ? text.lastIndexOf(info.symbol) : -1;
  if (at < 0) {
    el.textContent = text;
    return el;
  }
  const icon = document.createElement("img");
  icon.className = "currency-icon";
  icon.src = info.icon;
  icon.alt = info.symbol;
  icon.title = currency;
  el.replaceChildren(text.slice(0, at), icon, text.slice(at + info.symbol.length));
  return el;
};
