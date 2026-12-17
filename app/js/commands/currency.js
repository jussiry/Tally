/*
The active currency (TIP-11 §In the UI): the one the Tally, Friends, friend
and trust pages show and new amounts start in. Every currency chooser sets
it, so the last currency picked anywhere is the one shown everywhere.

Kept per device in root state (`active_currency`); nothing is sent to friends.
@category command
*/

import { loadData, loadState, persistAndBuildView } from "../app-state.js";
import { isKnownCurrency } from "../money.js";

export const setActiveCurrency = async (currency) => {
  if (!isKnownCurrency(currency)) return loadData();
  const state = await loadState();
  if (!state) return null;
  if (state.active_currency === currency) return loadData();
  state.active_currency = currency;
  return persistAndBuildView(state);
};
