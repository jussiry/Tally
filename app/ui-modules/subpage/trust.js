/*
This module binds the trust-agreement subpage. It initializes form defaults from the selected friend connection and updates copy for create vs change flows.

It returns key form elements to the caller so submit behavior can be handled by higher-level routing logic.
@category ui
*/

import { fromMinor, getCurrency } from "../../js/money.js";

export const bindTrust = (root, data, friendId) => {
  const titleEl = root.querySelector('[data-bind="page-title"]');
  const limitInput = root.querySelector('[data-bind="trust-limit"]');
  const submitEl = root.querySelector('[data-bind="trust-submit"]');
  const submitLabelEl = root.querySelector('[data-bind="trust-submit-label"]');

  const friend = data.friends.find((entry) => entry.person_id === friendId);
  const friendName = friend?.person_name || "Friend";
  const trustLimit = friend?.trust_limit ?? 0;
  const hasAgreement = trustLimit > 0;

  // The active currency's limit (TIP-11: limits are per currency), so the
  // currency leads the title and names the field.
  const currency = data.totals.currency;
  const symbol = getCurrency(currency)?.symbol.trim() ?? currency;
  if (titleEl) {
    titleEl.textContent = `${symbol} trust agreement with ${friendName}`;
  }

  const labelEl = limitInput?.closest("label")?.querySelector(".form-label");
  if (labelEl) labelEl.textContent = `Trust limit in ${symbol}`;
  if (limitInput) {
    limitInput.value = trustLimit
      ? fromMinor(trustLimit, currency).toFixed(getCurrency(currency)?.decimals ?? 2)
      : "";
  }

  if (submitLabelEl) {
    submitLabelEl.textContent = hasAgreement ? "Change" : "Suggest";
  }

  return { submitEl, limitInput };
};
