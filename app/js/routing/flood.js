/*
The "flood-1" routing algorithm (TIP-15 §Version 1: flooding).

A search goes from friend to friend for at most a few legs. Each node checks
its own edges with the search's purpose before passing it on, so a found
route can carry the amount on every hop. The target is blinded: the search
carries SHA-256(salt ‖ target key), which only people who already hold the
target's key can recognise. The searcher's own key is not in the search.

No list of visited nodes travels with the search (it would hand strangers a
slice of the searcher's friendship graph). Each node handles a search_id
once, which already stops loops.

Legs: `legs_left` is how many legs are still allowed after the one the search
just travelled. A node answers when the target is its friend and one more leg
is allowed, and forwards only when two more are (one to the next node, one
from there to the target), so no route is longer than the searcher asked.
@category network
*/

import { MessageType } from "../peer/messages.js";
import { normalizePublicKeyHex } from "../utils/nostr-keys.js";
import { sha256HexOfString } from "../crypto/secp256k1.js";

export const ALGORITHM = "flood-1";

/** How long a node remembers a search it has handled. */
const SEARCH_CACHE_MS = 60 * 1000;
/** A node passes on at most this many routes per search. */
const MAX_ROUTES_PER_SEARCH = 3;
/** The searcher waits this long after the first reply, … */
const WINDOW_AFTER_FIRST_MS = 1000;
/** … and this long in all. */
const WINDOW_TOTAL_MS = 5000;
/** Searches accepted per friend per window: probing trust limits costs time. */
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 10 * 1000;

const searches = new Map();
const rateBuckets = new Map();

const short = (value) => (typeof value === "string" ? `${value.slice(0, 12)}…` : String(value));
const log = (text) => console.log(`[Routing] ${text}`);

const randomHex = (bytes) => {
  const values = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(values);
  return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");
};

const keyHexOf = (userId) => {
  try {
    return normalizePublicKeyHex(userId);
  } catch {
    return "";
  }
};

/** SHA-256(salt ‖ key hex): the target as a search carries it. */
export const blindKey = (salt, userId) => {
  const keyHex = keyHexOf(userId);
  return keyHex ? sha256HexOfString(`${salt}${keyHex}`) : Promise.resolve("");
};

const pruneSearches = () => {
  const now = Date.now();
  searches.forEach((search, searchId) => {
    if (search.expires_at <= now) searches.delete(searchId);
  });
};

const withinRateLimit = (friendId) => {
  const now = Date.now();
  const recent = (rateBuckets.get(friendId) || []).filter((at) => now - at < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(friendId, recent);
    return false;
  }
  recent.push(now);
  rateBuckets.set(friendId, recent);
  return true;
};

const isWholePositive = (value) => Number.isSafeInteger(value) && value > 0;

const queryOf = (search) => ({
  purpose: search.purpose,
  amount: search.amount,
  currency: search.currency,
});

/** Start a search as the searcher. Resolves to the routes found, best first. */
export const search = async (ctx, { purpose, target, amount, currency, maxLegs }) => {
  const node = await ctx.loadNode();
  const rules = ctx.purposes.get(purpose);
  if (!node || !rules || !isWholePositive(amount) || !(maxLegs >= 2)) return [];

  pruneSearches();
  const salt = randomHex(16);
  const blindedTarget = await blindKey(salt, target);
  if (!blindedTarget) return [];
  const searchId = `search_${randomHex(12)}`;
  const query = { purpose, amount, currency };

  const found = [];
  const startedAt = Date.now();
  let firstReplyMs = null;
  /** @type {(value?: unknown) => void} */
  let finish = () => {};
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  let firstReplyTimer = null;
  const totalTimer = setTimeout(() => finish(), WINDOW_TOTAL_MS);

  searches.set(searchId, {
    previous: null,
    ...query,
    passed: 0,
    started_at: startedAt,
    expires_at: Date.now() + SEARCH_CACHE_MS,
    onFound: (route) => {
      found.push(route);
      if (firstReplyMs === null) firstReplyMs = Date.now() - startedAt;
      if (!firstReplyTimer) firstReplyTimer = setTimeout(() => finish(), WINDOW_AFTER_FIRST_MS);
    },
  });

  // The searcher sends to every online friend its purpose lets the search
  // leave through, except the target itself: paying a friend needs no route.
  const payload = {
    search_id: searchId,
    algorithm: ALGORITHM,
    purpose,
    amount,
    currency,
    target: blindedTarget,
    salt,
    legs_left: maxLegs - 1,
  };
  const asked = [];
  const offline = [];
  const failed = [];
  for (const friend of node.friends) {
    if (friend.id === target) continue;
    if (!ctx.isOnline(friend.id)) {
      offline.push(friend.id);
      continue;
    }
    if (!rules.canLeave(friend.id, query, node.state, { isOrigin: true })) continue;
    if (await ctx.send(friend.id, MessageType.ROUTE_SEARCH, payload)) asked.push(friend.id);
    else failed.push(friend.id);
  }
  log(`Search ${short(searchId)} for ${amount} ${currency} sent to ${asked.length} friend(s)`);
  if (asked.length === 0) finish();

  await done;
  clearTimeout(totalTimer);
  if (firstReplyTimer) clearTimeout(firstReplyTimer);
  const search = searches.get(searchId);
  if (search) search.onFound = null;
  // Fewest legs first; among equals, the earliest reply (stable sort).
  const routes = found.slice().sort((a, b) => a.legs - b.legs);
  ctx.report({
    kind: "searched",
    search_id: searchId,
    ...query,
    target,
    asked,
    offline,
    failed,
    routes: routes.length,
    first_reply_ms: firstReplyMs,
  });
  return routes;
};

const handleSearch = async (ctx, from, payload) => {
  const { search_id: searchId, purpose, amount, currency, target, salt, legs_left: legsLeft } = payload;
  if (typeof searchId !== "string" || !searchId) return;
  if (typeof target !== "string" || typeof salt !== "string" || !target || !salt) return;
  if (!isWholePositive(amount) || typeof currency !== "string" || !Number.isSafeInteger(legsLeft)) return;

  pruneSearches();
  if (searches.has(searchId)) return;
  const query = { purpose, amount, currency };
  const report = (outcome, extra = {}) =>
    ctx.report({ kind: "handled", search_id: searchId, ...query, from, legs_left: legsLeft, outcome, ...extra });
  if (!withinRateLimit(from)) {
    report("rate_limited");
    return;
  }

  // Remembered before anything awaits, so a second copy is dropped.
  searches.set(searchId, {
    previous: from,
    ...query,
    passed: 0,
    expires_at: Date.now() + SEARCH_CACHE_MS,
  });

  const node = await ctx.loadNode();
  const rules = ctx.purposes.get(purpose);
  if (!node) return;
  if (!rules) {
    report("unknown_purpose");
    return;
  }
  if (!node.friends.some((friend) => friend.id === from)) {
    report("not_friend");
    return;
  }
  log(`Search ${short(searchId)} from ${short(from)}, ${legsLeft} leg(s) left`);

  if (!rules.canEnter(from, query, node.state)) {
    log(`Search ${short(searchId)} can't enter from ${short(from)}`);
    report("cant_enter");
    return;
  }

  // Is the target one of this node's friends?
  let targetFriend = null;
  for (const friend of node.friends) {
    if (friend.id === from) continue;
    if ((await blindKey(salt, friend.id)) === target) {
      targetFriend = friend;
      break;
    }
  }
  if (
    targetFriend &&
    legsLeft >= 1 &&
    ctx.isOnline(targetFriend.id) &&
    rules.canLeave(targetFriend.id, query, node.state, { isOrigin: false })
  ) {
    const routeId = `route_${randomHex(12)}`;
    ctx.rememberRoute(routeId, { previous: from, next: targetFriend.id, ...query });
    log(`Search ${short(searchId)}: the target is a friend; route ${short(routeId)}`);
    await ctx.send(from, MessageType.ROUTE_FOUND, {
      search_id: searchId,
      algorithm: ALGORITHM,
      route_id: routeId,
      legs: 1,
    });
    report("answered", { target: targetFriend.id });
    return;
  }

  // The target is a friend but this edge can't carry the amount: say so,
  // and still pass the search on, since another friend may reach the target.
  const targetInfo = targetFriend
    ? { target: targetFriend.id, target_online: ctx.isOnline(targetFriend.id) }
    : {};
  if (targetFriend) log(`Search ${short(searchId)}: the target is a friend but can't be reached for this amount`);
  if (legsLeft < 2) {
    report("no_legs_left", targetInfo);
    return;
  }
  const forwarded = { ...payload, legs_left: legsLeft - 1 };
  const passedTo = [];
  const offline = [];
  const noRoom = [];
  for (const friend of node.friends) {
    if (friend.id === from || friend.id === targetFriend?.id) continue;
    if (!ctx.isOnline(friend.id)) {
      offline.push(friend.id);
      continue;
    }
    if (!rules.canLeave(friend.id, query, node.state, { isOrigin: false })) {
      noRoom.push(friend.id);
      continue;
    }
    if (await ctx.send(friend.id, MessageType.ROUTE_SEARCH, forwarded)) passedTo.push(friend.id);
  }
  log(`Search ${short(searchId)} passed on to ${passedTo.length} friend(s)`);
  report("passed_on", { passed_to: passedTo, offline, no_room: noRoom, ...targetInfo });
};

const handleFound = async (ctx, from, payload) => {
  const { search_id: searchId, route_id: routeId, legs } = payload;
  if (typeof routeId !== "string" || !routeId || !Number.isSafeInteger(legs) || legs < 1) return;
  const search = searches.get(searchId);
  if (!search) {
    // Every device of this user gets the reply; the search lives on one.
    if (!ctx.hasOtherOwnDevice()) ctx.report({ kind: "found_unknown", search_id: searchId, from, legs });
    return;
  }
  if (search.previous === null && !search.onFound) {
    // The searcher already stopped waiting: this reply came too late.
    ctx.report({
      kind: "late_found",
      search_id: searchId,
      ...queryOf(search),
      from,
      legs: legs + 1,
      after_ms: Date.now() - (search.started_at || Date.now()),
    });
    return;
  }
  if (search.passed >= MAX_ROUTES_PER_SEARCH) return;
  search.passed += 1;

  const query = queryOf(search);
  ctx.rememberRoute(routeId, { previous: search.previous, next: from, ...query });
  if (search.previous === null) {
    search.onFound?.({ route_id: routeId, first_hop: from, legs: legs + 1 });
    return;
  }
  ctx.report({ kind: "handled", search_id: searchId, ...query, from: search.previous, via: from, outcome: "route_back" });
  await ctx.send(search.previous, MessageType.ROUTE_FOUND, {
    search_id: searchId,
    algorithm: ALGORITHM,
    route_id: routeId,
    legs: legs + 1,
  });
};

export const handleMessage = async (ctx, message) => {
  const payload = message.payload || {};
  if (message.type === MessageType.ROUTE_SEARCH) {
    await handleSearch(ctx, message.from_user_id, payload);
  } else if (message.type === MessageType.ROUTE_FOUND) {
    await handleFound(ctx, message.from_user_id, payload);
  }
};

/** For tests: forget every search and rate-limit bucket. */
export const resetFloodState = () => {
  searches.clear();
  rateBuckets.clear();
};
