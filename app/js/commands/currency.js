/*
Currency commands (TIP-11).

The active currency (§In the UI) is the one the Tally, Friends, friend and
trust pages show and new amounts start in. Every currency chooser sets it,
so the last currency picked anywhere is the one shown everywhere. Kept per
device in root state (`active_currency`); nothing is sent to friends.

Defining a currency stores its definition, writes a `currency_defined` self
entry carrying it (so the user's other devices learn it) and makes it the
active currency. Whether it's private is part of the definition, fixed for
good (js/currency-sharing.js).
@category command
*/

import { loadData, loadState, persistAndBuildView } from "../app-state.js";
import { isKnownCurrency } from "../money.js";
import { currencyIdOf, definitionProblem, normalizeDefinition } from "../currency-definitions.js";
import { appendSelfLedgerEntry } from "../peer/self-entry.js";
import { MessageType } from "../peer/messages.js";
import { hasUser } from "../state-utils.js";

export const setActiveCurrency = async (currency) => {
  if (!isKnownCurrency(currency)) return loadData();
  const state = await loadState();
  if (!state) return null;
  if (state.active_currency === currency) return loadData();
  state.active_currency = currency;
  return persistAndBuildView(state);
};

/**
 * Define a currency and make it the active one. Resolves `{ id, existed }`,
 * or `{ error }` with a sentence for the form when the definition can't be
 * used. A definition identical to a known one is that currency: it is
 * chosen, and nothing new is written.
 * @param {{ symbol: string, decimals: number, meaning: string, private?: boolean }} input
 */
export const defineCurrency = async ({ symbol, decimals, meaning, private: isPrivate = false }) => {
  const definition = normalizeDefinition({ symbol, decimals, meaning, private: isPrivate === true });
  const problem = definitionProblem(definition);
  if (problem) return { error: problem };
  const id = await currencyIdOf(definition);
  const state = await loadState();
  if (!hasUser(state)) return { error: "No account on this device." };
  const existed = Boolean(state.currency_definitions?.[id]);
  if (!existed) {
    state.currency_definitions = { ...(state.currency_definitions || {}), [id]: definition };
    await appendSelfLedgerEntry(state, MessageType.CURRENCY_DEFINED, { currency: id, definition });
  }
  state.active_currency = id;
  await persistAndBuildView(state);
  return { id, existed };
};
