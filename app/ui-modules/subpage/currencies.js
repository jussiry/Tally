/*
Binds Settings → Currencies (TIP-11 §Sharing): the currencies the user has a
tally in, that friends share with them, or that someone defined and this
device knows. Each row says what the currency is and how it is used, with a
"Share with friends" switch (commands/currency.js setCurrencySharing), and
"New currency" opens the New currency dialog.

Standard currencies nobody uses aren't listed: they're always in the
currency chooser anyway.
@category ui
*/

import { setActiveCurrency, setCurrencySharing } from "../../js/commands/index.js";
import { formatAmount, getCurrency, isDefinedCurrency } from "../../js/money.js";
import { initCheckToggle } from "../components/check-toggle.js";
import { openNewCurrency } from "../components/new-currency.js";
import { usageText } from "../components/currency-chooser.js";

/** "Euro · EUR", or what one unit is for a defined currency. */
const describe = (code) => {
  const info = getCurrency(code);
  if (!info) return code;
  return isDefinedCurrency(code) ? info.meaning ?? info.name : `${info.name} · ${code}`;
};

const metaFor = (data, code) => {
  const parts = [];
  const tally = data.currencies.tallies[code];
  if (tally?.total) parts.push(`Your tally ${formatAmount(tally.total, code, "signed")}`);
  const usage = usageText(data, code);
  if (usage) parts.push(usage);
  if (data.currencies.definedByMe.includes(code)) parts.push("You defined it");
  parts.push(data.currencies.sharing[code] ? "Shared with friends" : "Private");
  return parts.join(" · ");
};

export const bindCurrencies = (root, data) => {
  const titleEl = root.querySelector('[data-bind="page-title"]');
  if (titleEl) titleEl.textContent = "Currencies";
  const listEl = root.querySelector('[data-list="currencies"]');
  const templateEl = /** @type {HTMLTemplateElement | null} */ (root.querySelector('[data-template="currency-row"]'));
  if (!listEl || !templateEl || !data) return;

  listEl.replaceChildren(
    ...data.currencies.known.map((code) => {
      const row = /** @type {HTMLElement} */ (templateEl.content.firstElementChild.cloneNode(true));
      const info = getCurrency(code);
      const symbolEl = row.querySelector('[data-bind="symbol"]');
      if (info?.icon) {
        const icon = document.createElement("img");
        icon.className = "currency-icon";
        icon.src = info.icon;
        icon.alt = info.symbol;
        symbolEl.append(icon);
      } else {
        symbolEl.textContent = (info?.symbol ?? "¤").trim();
        if ([...symbolEl.textContent].length > 2) symbolEl.classList.add("is-long");
      }
      row.querySelector('[data-bind="name"]').textContent = describe(code);
      row.querySelector('[data-bind="meta"]').textContent = metaFor(data, code);
      // Tapping the text makes it the active currency.
      row.querySelector(".currencies-text").addEventListener("click", () => void setActiveCurrency(code));
      const toggle = row.querySelector('[data-bind="share"]');
      toggle.setAttribute("aria-label", `Share ${describe(code)} with friends`);
      let ready = false;
      initCheckToggle(toggle, {
        checked: Boolean(data.currencies.sharing[code]),
        onChange: (share) => {
          if (ready) void setCurrencySharing(code, share);
        },
      });
      ready = true;
      return row;
    })
  );

  root.querySelector('[data-action="new-currency"]')?.addEventListener("click", () => {
    openNewCurrency({ candidates: data.currencies.order, usage: (code) => usageText(data, code) });
  });
};
