/*
Route searches in the routed-payment log (TIP-15 diagnostics).

Routed payments need a lot of testing on real devices, where the console
isn't at hand. So every route search this device takes part in leaves a line
on the Logs page saying what it did and why: the payer's search (whom it
asked, who was offline, whether a route came back), and each search a friend
passes through this device (answered, passed on, or stopped, with the trust
numbers that stopped it). A failed search can then be followed node by node
by reading each device's Logs.

Routing (js/routing) reports bare facts through subscribeRoutingEvents; this
file puts them into words with this device's names and trust numbers.
@category data
*/

import { loadState } from "../app-state.js";
import { hasUser } from "../state-utils.js";
import { formatAmount } from "../money.js";
import { subscribeRoutingEvents } from "../routing/index.js";
import { createKeyProviderFromState } from "../crypto/key-provider.js";
import { SignerType } from "../models/data-model.js";
import { getTrustLimit } from "../utils/trust-limits.js";
import { getCapacityIn, getCapacityOut } from "./reservations.js";
import { logRoutedEvent } from "./log.js";

const nameOf = (state, userId) => {
  const friend = (state.user.friends || []).find((candidate) => candidate.person_id === userId);
  return friend?.person_name || state.contacts?.[userId]?.name || "someone";
};

const names = (state, ids) => ids.map((id) => nameOf(state, id)).join(", ");

const friendOf = (state, userId) =>
  (state.user.friends || []).find((candidate) => candidate.person_id === userId) || null;

// Why a search from `from` couldn't come in: this app can't sign by itself,
// or the friend can't come to owe this user the amount.
const whyNotIn = (state, from, amount, currency) => {
  if (createKeyProviderFromState(state)?.type !== SignerType.LOCAL) {
    return "this app can't sign without asking (external signer)";
  }
  const name = nameOf(state, from);
  const limit = getTrustLimit(friendOf(state, from), currency);
  if (!(limit > 0)) return `you have no agreed trust limit with ${name}`;
  const room = Math.max(getCapacityIn(state, from, currency), 0);
  return `${name} can come to owe you only ${formatAmount(room, currency)} more (trust limit ${formatAmount(limit, currency)})`;
};

// Why this user can't come to owe `to` the amount.
const whyNotOut = (state, to, currency) => {
  const name = nameOf(state, to);
  const limit = getTrustLimit(friendOf(state, to), currency);
  if (!(limit > 0)) return `you have no agreed trust limit with ${name}`;
  const room = Math.max(getCapacityOut(state, to, currency), 0);
  return `you can come to owe ${name} only ${formatAmount(room, currency)} more (trust limit ${formatAmount(limit, currency)})`;
};

/**
 * The payer's search, in words. `event` is routing's "searched" event.
 * @param {any} state
 * @param {any} event
 * @param {string} payeeName
 */
export const describeSearch = (state, event, payeeName) => {
  const amount = formatAmount(event.amount, event.currency);
  const who = payeeName || "the payee";
  const offline = event.offline.length ? ` Offline: ${names(state, event.offline)}.` : "";
  const failed = event.failed.length ? ` Couldn't reach: ${names(state, event.failed)}.` : "";
  if (event.routes > 0) {
    const after = event.first_reply_ms != null ? ` First reply after ${(event.first_reply_ms / 1000).toFixed(1)} s.` : "";
    return `Route search to ${who} for ${amount}: ${event.routes} route(s) found. Asked ${names(state, event.asked)}.${after}${offline}`;
  }
  if (event.asked.length === 0) {
    return `No route to ${who} for ${amount}: no friend online to ask.${offline}${failed}`;
  }
  return `No route to ${who} for ${amount}: asked ${names(
    state,
    event.asked
  )}, but no route came back within 5 s. Their Logs say where it stopped.${offline}${failed}`;
};

/**
 * A search that came through this device from a friend, in words.
 * @param {any} state
 * @param {any} event routing's "handled" event
 */
export const describeHandled = (state, event) => {
  const amount = formatAmount(event.amount, event.currency);
  const lead = `Route search from ${nameOf(state, event.from)} for ${amount}`;
  const targetName = event.target ? nameOf(state, event.target) : "";
  const aboutTarget = event.target
    ? event.target_online === false
      ? ` The payee is your friend ${targetName}, but ${targetName} is offline.`
      : ` The payee is your friend ${targetName}, but ${whyNotOut(state, event.target, event.currency)}.`
    : "";
  switch (event.outcome) {
    case "cant_enter":
      return `${lead}: stopped here, ${whyNotIn(state, event.from, event.amount, event.currency)}.`;
    case "answered":
      return `${lead}: the payee is your friend ${targetName}; answered with a route through you.`;
    case "route_back":
      return `${lead}: a route came back from ${nameOf(state, event.via)}; passed it back.`;
    case "rate_limited":
      return `${lead}: ignored, too many searches from them in the last 10 s.`;
    case "not_friend":
      return `${lead}: ignored, they aren't an accepted friend on this device.`;
    case "unknown_purpose":
      return `${lead}: ignored, this app version doesn't know its purpose.`;
    case "no_legs_left":
      return `${lead}: not passed on, the search had gone as far as it may.${aboutTarget}`;
    case "passed_on": {
      const passed = event.passed_to.length
        ? `passed on to ${names(state, event.passed_to)}`
        : "not passed on, no other friend online with room";
      const offline = event.offline.length ? ` Offline: ${names(state, event.offline)}.` : "";
      const noRoom = event.no_room.length
        ? ` Not enough trust: ${event.no_room.map((id) => whyNotOut(state, id, event.currency)).join("; ")}.`
        : "";
      return `${lead}: ${passed}.${aboutTarget}${offline}${noRoom}`;
    }
    default:
      return `${lead}: ${event.outcome}.`;
  }
};

/**
 * A route reply that found no search waiting for it, in words.
 * @param {any} state
 * @param {any} event routing's "late_found" or "found_unknown" event
 */
export const describeStrayRoute = (state, event) => {
  const from = nameOf(state, event.from);
  if (event.kind === "late_found") {
    const amount = formatAmount(event.amount, event.currency);
    return `A route for ${amount} came back from ${from} ${(event.after_ms / 1000).toFixed(1)} s after the search began: too late, the search had stopped waiting.`;
  }
  return `A route reply came from ${from} for a search this device doesn't know (forgotten after a reload, or meant for another of your devices).`;
};

// Searches from friends, and route replies that came too late, are logged
// here; the payer's own search is logged by findPaymentRoute, which knows
// the payee's name.
subscribeRoutingEvents((event) => {
  if (event?.kind === "late_found" || event?.kind === "found_unknown") {
    void loadState().then((state) => {
      if (!hasUser(state)) return;
      logRoutedEvent({
        paymentId: "",
        role: event.kind === "late_found" ? "payer" : "intermediary",
        stage: "route",
        reason: event.kind,
        text: describeStrayRoute(state, event),
      });
    });
    return;
  }
  if (event?.kind !== "handled" || event.purpose !== "pay") return;
  void loadState().then((state) => {
    if (!hasUser(state)) return;
    logRoutedEvent({
      paymentId: "",
      role: "intermediary",
      stage: "route",
      reason: event.outcome,
      text: describeHandled(state, event),
    });
  });
});
