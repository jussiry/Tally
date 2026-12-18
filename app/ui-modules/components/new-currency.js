/*
The New currency dialog (TIP-11 §Identity, §Duplicates, §Sharing).

Opened from the currency chooser's "New currency". It asks for what a
definition holds: a short symbol, what one unit is (the meaning), the
smallest step, and whether it is private. Privacy is part of the currency,
the same for everyone and fixed for good; when on, the dialog explains who
will still learn the currency exists.

While the user types the symbol or what one unit is, currencies this device
already knows that match are listed below, with their full description so
the user can judge whether it really is the same thing, and "Use this", which
closes the dialog and makes that currency the active one. Two currencies for
the same thing split the routes between friends. Creating one defines it
(commands/currency.js defineCurrency) and makes it the active currency.
@category ui
*/

import { defineCurrency, setActiveCurrency } from "../../js/commands/index.js";
import { getCurrency, isDefinedCurrency } from "../../js/money.js";
import {
  MAX_MEANING_LENGTH,
  MAX_SYMBOL_GRAPHEMES,
  countGraphemes,
  meaningSimilarity,
  normalizeDefinition,
} from "../../js/currency-definitions.js";
import { showNotification } from "../../js/ui/notifications.js";

/** Descriptions at least this alike are offered (currency-definitions.ts meaningSimilarity). */
const SIMILAR_MEANING = 0.5;
const MAX_SUGGESTIONS = 4;

const STEPS = [
  { decimals: 0, label: "1" },
  { decimals: 1, label: "0.1" },
  { decimals: 2, label: "0.01" },
  { decimals: 3, label: "0.001" },
  { decimals: 4, label: "0.0001" },
  { decimals: 6, label: "0.000001" },
  { decimals: 8, label: "0.00000001" },
];

const PRIVATE_HELP =
  "A private currency is never announced to friends, by you or anyone else. Only the people you send it to learn that it exists, and the people they in turn send it to. It has no trust limits, so it isn't routed through friends. Good for something only a few people share, such as turns cleaning the house in a shared flat. This can't be changed later.";

let open = false;

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/**
 * How well a typed symbol matches a known currency, 0 to 1: the same symbol
 * or code (typing "usd" finds the US dollar), or one symbol inside the other
 * ("$" finds CA$ and A$ too). A lone letter is too common to count as part of
 * another symbol ("h" isn't the Swiss franc's "CHF"); a lone sign like "$" is not.
 * @param {string} typed
 * @param {string} code
 * @param {{ symbol: string }} info
 */
const symbolMatch = (typed, code, info) => {
  const mine = typed.trim().toLowerCase();
  if (!mine) return 0;
  const theirs = info.symbol.trim().toLowerCase();
  if (mine === theirs || mine === code.toLowerCase()) return 1;
  const distinctive = (text) => Array.from(text).length >= 2 || !/\p{L}/u.test(text);
  const inside =
    (distinctive(mine) && theirs.includes(mine)) || (distinctive(theirs) && mine.includes(theirs));
  return inside ? 0.6 : 0;
};

/** What a known currency is, in full: a defined one's meaning, a standard one's name and code. */
const describe = (code, info) => (isDefinedCurrency(code) ? info.meaning ?? info.name : `${info.name} · ${code}`);

/**
 * Known currencies that match the one being defined, by symbol or by what one
 * unit is, best first.
 * @param {{ symbol: string, meaning: string }} draft
 * @param {string[]} candidates
 */
const findSimilar = (draft, candidates) =>
  candidates
    .map((code) => {
      const info = getCurrency(code);
      if (!info) return null;
      const bySymbol = symbolMatch(draft.symbol, code, info);
      const byMeaning = draft.meaning ? meaningSimilarity(draft.meaning, info.meaning ?? info.name) : 0;
      const matches = bySymbol > 0 || byMeaning >= SIMILAR_MEANING;
      return matches ? { code, info, rank: bySymbol + byMeaning } : null;
    })
    .filter(Boolean)
    .sort((left, right) => right.rank - left.rank)
    .slice(0, MAX_SUGGESTIONS);

/**
 * Show the dialog. `candidates` are the currencies to check against (the
 * chooser's order), `usage(code)` an optional line such as "with 3 friends".
 * @param {{ candidates?: string[], usage?: (code: string) => string }} [options]
 */
export const openNewCurrency = ({ candidates = [], usage = () => "" } = {}) => {
  if (open) return;
  open = true;

  const backdrop = el("div", "confirm-modal-backdrop new-currency-backdrop");
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-labelledby", "new-currency-title");
  const form = el("form", "confirm-modal new-currency");
  form.noValidate = true;
  backdrop.append(form);

  const title = el("h3", "confirm-modal-title", "New currency");
  title.id = "new-currency-title";

  const symbolField = el("label", "new-currency-field new-currency-symbol-field");
  const symbolInput = el("input", "confirm-modal-input new-currency-symbol");
  symbolInput.name = "symbol";
  symbolInput.autocomplete = "off";
  symbolInput.placeholder = "e.g. h, kWh, 🍺";
  symbolField.append(el("span", "confirm-modal-field-label", "Symbol"), symbolInput);

  const stepField = el("label", "new-currency-field");
  const stepSelect = el("select", "confirm-modal-input new-currency-step");
  stepSelect.name = "decimals";
  STEPS.forEach(({ decimals, label }) => {
    const option = el("option", "", label);
    option.value = String(decimals);
    option.selected = decimals === 2;
    stepSelect.append(option);
  });
  stepField.append(el("span", "confirm-modal-field-label", "Smallest step"), stepSelect);

  const row = el("div", "new-currency-row");
  row.append(symbolField, stepField);

  const meaningField = el("label", "new-currency-field");
  const meaningInput = el("textarea", "confirm-modal-input new-currency-meaning");
  meaningInput.name = "meaning";
  meaningInput.rows = 3;
  meaningInput.maxLength = MAX_MEANING_LENGTH;
  meaningInput.placeholder = "e.g. One hour of any work. All hours are equal.";
  const counter = el("span", "new-currency-counter");
  meaningField.append(el("span", "confirm-modal-field-label", "What is one unit?"), meaningInput, counter);

  const preview = el("p", "new-currency-preview");

  const privateRow = el("div", "new-currency-private");
  const toggle = el("button", "check-toggle new-currency-private-toggle");
  toggle.type = "button";
  toggle.setAttribute("aria-pressed", "false");
  toggle.setAttribute("aria-label", "Private currency");
  const track = el("span", "check-toggle-track");
  track.append(el("span", "check-toggle-thumb"));
  toggle.append(track);
  privateRow.append(el("span", "new-currency-private-label", "Private currency"), toggle);
  const privateHelp = el("p", "new-currency-help", PRIVATE_HELP);
  privateHelp.hidden = true;

  const similar = el("div", "new-currency-similar");
  similar.hidden = true;

  const error = el("p", "new-currency-error");
  error.setAttribute("role", "alert");

  const actions = el("div", "confirm-modal-actions");
  const cancel = el("button", "confirm-modal-cancel", "Cancel");
  cancel.type = "button";
  const create = el("button", "confirm-modal-confirm new-currency-create", "Create");
  create.type = "submit";
  actions.append(cancel, create);

  form.append(title, row, meaningField, preview, privateRow, privateHelp, similar, error, actions);

  let isPrivate = false;
  const setPrivate = (next) => {
    isPrivate = next;
    toggle.classList.toggle("is-active", next);
    toggle.setAttribute("aria-pressed", String(next));
    privateHelp.hidden = !next;
  };
  toggle.addEventListener("click", () => setPrivate(!isPrivate));

  const close = () => {
    open = false;
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
  };
  const onKey = (event) => {
    if (event.key === "Escape") close();
  };
  document.addEventListener("keydown", onKey);
  cancel.addEventListener("click", close);
  backdrop.addEventListener("pointerdown", (event) => {
    if (event.target === backdrop) close();
  });

  const draft = () =>
    normalizeDefinition({
      symbol: symbolInput.value,
      decimals: Number(stepSelect.value),
      meaning: meaningInput.value,
      private: isPrivate,
    });

  const choose = async (code) => {
    close();
    await setActiveCurrency(code);
  };

  const refresh = () => {
    const current = draft();
    counter.textContent = `${Array.from(meaningInput.value).length}/${MAX_MEANING_LENGTH}`;
    const symbolTooLong = countGraphemes(current.symbol) > MAX_SYMBOL_GRAPHEMES;
    symbolInput.classList.toggle("is-invalid", symbolTooLong);
    error.textContent = symbolTooLong ? `The symbol can be at most ${MAX_SYMBOL_GRAPHEMES} characters.` : "";
    // The preview formats like the finished currency would.
    const decimals = Number(stepSelect.value);
    const sample = decimals === 0 ? 12 : 12.5;
    preview.textContent = current.symbol ? `Shown as ${sample.toFixed(decimals)} ${current.symbol}` : "";

    const matches = findSimilar(current, candidates);
    similar.replaceChildren();
    similar.hidden = matches.length === 0;
    if (!matches.length) return;
    similar.append(
      el("p", "new-currency-similar-title", "These currencies you already know may be the same. Use one instead?")
    );
    matches.forEach(({ code, info }) => {
      const item = el("div", "new-currency-similar-item");
      const symbol = el("span", "currency-menu-symbol", info.symbol.trim());
      const text = el("span", "new-currency-similar-text");
      text.append(el("span", "new-currency-similar-name", describe(code, info)));
      const used = usage(code);
      if (used) text.append(el("small", "", used));
      const use = el("button", "new-currency-use", "Use this");
      use.type = "button";
      use.addEventListener("click", () => void choose(code));
      item.append(symbol, text, use);
      similar.append(item);
    });
  };
  [symbolInput, meaningInput].forEach((input) => input.addEventListener("input", refresh));
  stepSelect.addEventListener("change", refresh);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    create.disabled = true;
    const current = draft();
    const result = await defineCurrency({ ...current, private: isPrivate });
    create.disabled = false;
    if (result?.error) {
      error.textContent = result.error;
      return;
    }
    close();
    showNotification({
      text: result?.existed
        ? "You already know this currency, so it's chosen."
        : `${current.symbol} is your new currency.`,
    });
  });

  refresh();
  document.body.append(backdrop);
  symbolInput.focus();
};
