/*
The order the currency chooser offers currencies in (TIP-11 §In the UI).

1. Currencies this user has a tally in, the largest first. Sizes are compared
   in whole units (€50 before 0.001 ₿), since there is no rate between
   currencies to compare them by.
2. Currencies friends use and share, the one shared by most friends first.
3. Currencies this user defined, not yet in use.
4. The rest of the standard currencies: money.ts CURRENCY_PRESET_ORDER, then
   every other one by code.

On the Record and Request pages the currencies of the people in the sentence
come before all of these (`first`): what the user already has with that
friend, then what the friend shares.

Pure functions over plain data, so tests/currencies can check them without a
browser.
@category util
*/

import { CURRENCY_PRESET_ORDER, STANDARD_CURRENCIES, fromMinor, isKnownCurrency } from "../money.js";

const presetRank = (code) => {
  const at = CURRENCY_PRESET_ORDER.indexOf(code);
  return at === -1 ? CURRENCY_PRESET_ORDER.length : at;
};

// Preset currencies in their set order, everything else by code after them.
const byPreset = (left, right) => presetRank(left) - presetRank(right) || left.localeCompare(right);

/** A tally's size in whole units, for comparing across currencies. */
const size = (amount, code) => Math.abs(fromMinor(amount || 0, code));

/**
 * @typedef {{ total: number, gross: number }} CurrencyTally
 * `total`: the net tally over all friends; `gross`: the sum of each friend's
 * tally's size. Both in whole smallest units.
 */

/**
 * Currencies with a tally, the largest net tally first (then the largest
 * gross, so a currency whose friends' tallies cancel out still comes before
 * none at all).
 * @param {Record<string, CurrencyTally>} tallies
 * @returns {string[]}
 */
export const currenciesWithTally = (tallies = {}) =>
  Object.entries(tallies)
    .filter(([code, tally]) => isKnownCurrency(code) && (tally?.gross || tally?.total))
    .sort(
      ([leftCode, left], [rightCode, right]) =>
        size(right.total, rightCode) - size(left.total, leftCode) ||
        size(right.gross, rightCode) - size(left.gross, leftCode) ||
        byPreset(leftCode, rightCode)
    )
    .map(([code]) => code);

/**
 * Currencies friends share, the most shared first.
 * @param {Record<string, number>} shared How many friends share each currency.
 * @returns {string[]}
 */
export const currenciesShared = (shared = {}) =>
  Object.entries(shared)
    .filter(([code, count]) => isKnownCurrency(code) && count > 0)
    .sort(([leftCode, left], [rightCode, right]) => right - left || byPreset(leftCode, rightCode))
    .map(([code]) => code);

/** Every standard currency, in the preset order. */
export const standardCurrencyOrder = () => Object.keys(STANDARD_CURRENCIES).sort(byPreset);

/**
 * The chooser's full list, each currency once.
 * @param {{
 *   tallies?: Record<string, CurrencyTally>,
 *   shared?: Record<string, number>,
 *   defined?: string[],
 *   first?: string[],
 * }} input
 * @returns {string[]}
 */
export const orderCurrencies = ({ tallies = {}, shared = {}, defined = [], first = [] } = {}) => {
  const seen = new Set();
  const out = [];
  const add = (code) => {
    if (seen.has(code) || !isKnownCurrency(code)) return;
    seen.add(code);
    out.push(code);
  };
  first.forEach(add);
  currenciesWithTally(tallies).forEach(add);
  currenciesShared(shared).forEach(add);
  defined.forEach(add);
  standardCurrencyOrder().forEach(add);
  return out;
};

/**
 * The currencies of one friend in the sentence on the Record and Request
 * pages: those with a tally between the two of you, the largest first, then
 * those the friend shares.
 * @param {Record<string, number> | undefined} friendTallies Per currency, whole smallest units.
 * @param {Record<string, number> | undefined} friendShares What the friend shares: per currency, how many of their friends use it.
 * @returns {string[]}
 */
export const friendCurrencies = (friendTallies = {}, friendShares = {}) => {
  const withTally = Object.entries(friendTallies)
    .filter(([code, amount]) => amount && isKnownCurrency(code))
    .sort(([leftCode, left], [rightCode, right]) => size(right, rightCode) - size(left, leftCode) || byPreset(leftCode, rightCode))
    .map(([code]) => code);
  return [...withTally, ...currenciesShared(friendShares).filter((code) => !withTally.includes(code))];
};
