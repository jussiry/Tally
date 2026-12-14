/*
Routing (TIP-15): finds a route of friends from this user to a target, where
every hop has enough trust for the amount, without anyone publishing their
friendships.

Routing only finds the route. It signs nothing, reserves nothing and moves no
money. What it leaves behind is route state: on every node of a found route,
route_id → { previous, next }. The feature that asked for the route (a routed
payment, TIP-7) then sends its own messages along it with sendAlongRoute.

Features plug in two ways:
  - purposes ("pay", later "cancel", "trade") say which edges can carry a
    search: canEnter(fromFriend, query, state) and canLeave(toFriend, query,
    state, { isOrigin }). Every node runs them on its own edges.
  - algorithms say how a search travels. Version 1 has "flood-1" (flood.js).

The transport (send an ephemeral message to a friend now, and who is online)
is set by the realtime client (peer/client.js), so this module knows nothing
about WebRTC or relays. A message goes to every device of the recipient,
since the search or route it concerns lives on only one of them. Route state lives in memory only: a reload forgets it,
which only means searching again.
@category network
*/

import { loadState } from "../app-state.js";
import { hasUser } from "../state-utils.js";
import { isAcceptedFriendshipStatus } from "../utils/friendships.js";
import { normalizePublicKeyHex } from "../utils/nostr-keys.js";
import { MessageType } from "../peer/messages.js";
import * as flood from "./flood.js";

/** Routes of at most this many legs (payer → B → C → payee). */
export const DEFAULT_MAX_LEGS = 3;
/** How long a node remembers a route it is on. */
export const ROUTE_TTL_MS = 60 * 1000;

const ROUTING_MESSAGE_TYPES = new Set([MessageType.ROUTE_SEARCH, MessageType.ROUTE_FOUND]);
export const isRoutingMessageType = (type) => ROUTING_MESSAGE_TYPES.has(type);

const purposes = new Map();
const algorithms = new Map([[flood.ALGORITHM, flood]]);
const routes = new Map();
const listeners = new Set();
let transport = null;

/**
 * Hear how searches went on this node: `{ kind: "searched", … }` when this
 * node's own search ends (whom it asked, who was offline, how many routes),
 * and `{ kind: "handled", outcome, … }` for each search from a friend
 * (cant_enter, answered, no_legs_left, passed_on). For diagnostics: the
 * routed-payment log shows them. Returns an unsubscribe function.
 */
export const subscribeRoutingEvents = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const report = (event) => {
  listeners.forEach((listener) => {
    try {
      listener(event);
    } catch {
      // A listener's failure never stops a search.
    }
  });
};

/**
 * @param {string} name e.g. "pay"
 * @param {{ canEnter: Function, canLeave: Function }} rules
 */
export const registerPurpose = (name, rules) => {
  purposes.set(name, rules);
};

/** @param {{ send: (toUserId: string, type: string, payload: object) => Promise<boolean>|boolean, isOnline: (userId: string) => boolean, hasOtherOwnDevice?: () => boolean } | null} next */
export const setRoutingTransport = (next) => {
  transport = next;
};

export const getRoutingTransport = () => transport;

const pruneRoutes = () => {
  const now = Date.now();
  routes.forEach((route, routeId) => {
    if (route.expires_at <= now) routes.delete(routeId);
  });
};

const rememberRoute = (routeId, route) => {
  pruneRoutes();
  routes.set(routeId, { ...route, expires_at: Date.now() + ROUTE_TTL_MS });
};

/** `{ previous, next, purpose, amount, currency }`, or null once forgotten. previous is null on the searcher. */
export const getRoute = (routeId) => {
  const route = routes.get(routeId);
  if (!route || route.expires_at <= Date.now()) return null;
  return route;
};

export const forgetRoute = (routeId) => {
  routes.delete(routeId);
};

// What the algorithm needs from this node: who it is, its accepted friends
// (those with a usable key, so the blinded target can be tested), and the
// state the purposes read. Loaded once per message.
const loadNode = async () => {
  const state = await loadState();
  if (!hasUser(state)) return null;
  const friends = (state.user.friends || [])
    .filter((friend) => isAcceptedFriendshipStatus(friend.friendship_status) && friend.person_id)
    .filter((friend) => {
      try {
        return Boolean(normalizePublicKeyHex(friend.person_id));
      } catch {
        return false;
      }
    })
    .map((friend) => ({ id: friend.person_id }));
  return { myId: state.user.id, friends, state };
};

const context = () => ({
  purposes,
  loadNode,
  rememberRoute,
  report,
  isOnline: (userId) => Boolean(transport?.isOnline(userId)),
  hasOtherOwnDevice: () => Boolean(transport?.hasOtherOwnDevice?.()),
  send: async (toUserId, type, payload) => {
    if (!transport) return false;
    try {
      return Boolean(await transport.send(toUserId, type, payload));
    } catch {
      return false;
    }
  },
});

/**
 * Search for routes to `target` (a user id) that can carry `amount`.
 * Resolves to `[{ route_id, first_hop, legs }]`, best first (fewest legs,
 * then earliest); empty when none was found.
 */
export const findRoutes = async ({
  purpose,
  target,
  amount,
  currency,
  maxLegs = DEFAULT_MAX_LEGS,
  algorithm = flood.ALGORITHM,
}) => {
  const impl = algorithms.get(algorithm);
  if (!impl || !purposes.has(purpose) || !transport) return [];
  return impl.search(context(), { purpose, target, amount, currency, maxLegs });
};

/** Hands a route_search / route_found from a friend to its algorithm. */
export const handleRoutingMessage = async (message) => {
  if (!message?.from_user_id || !isRoutingMessageType(message.type)) return;
  const impl = algorithms.get(message.payload?.algorithm || flood.ALGORITHM);
  if (!impl) return;
  await impl.handleMessage(context(), message);
};

/**
 * Send a feature's message to the next hop ("forward") or the previous one
 * ("back") on a route this node is on. False when the route is forgotten or
 * has no hop that way.
 */
export const sendAlongRoute = async (routeId, direction, type, payload) => {
  const route = getRoute(routeId);
  const to = direction === "back" ? route?.previous : route?.next;
  if (!to) return false;
  return context().send(to, type, payload);
};
