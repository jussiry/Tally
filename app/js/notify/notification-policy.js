/*
Notification policy — the single place that describes Tally's notification
layers and decides which peer events deserve an OS-level notification.

The app surfaces "something happened" through four distinct layers, each with a
different audience, lifetime, and trigger:

  1. Logs (the logs page, derived from the ledger)
     Every ledger event. Rows whose event type the user routes to the OS are
     highlighted there.

  2. In-app toasts (js/ui/notifications.js)
     Every inbound event in OS_NOTIFY_SETTINGS, shown while the app is open.
     Transient acknowledgement that the UI just changed.

  3. Actionable boxes (the friend page, derived from app state)
     Persistent, state-derived prompts that need a decision — pending friend
     requests, pending payment requests, trust-limit suggestions. They live as
     long as the state that produced them.

  4. OS notifications (Web Push -> service worker -> showNotification, or a
     local showNotification while the app is open but hidden)
     The only layer that reaches the user when the app is closed. Each event
     type is opt-in per user (Settings → Notifications); OS_NOTIFY_SETTINGS
     lists them, grouped into settings, with their defaults.

Per-type choice and delivery. Browsers forbid silent pushes (every push must
show a notification), so the recipient can't filter in its service worker.
Instead the recipient publishes its choice as a `notification_prefs` ledger
message to every friend (and a self-addressed copy for its own devices); the
*sender* reads the latest one from its ledger and attaches the encrypted
`push_hint` only for enabled types. The relay pushes only envelopes with a
hint, so it still never learns the event type. A peer with no prefs entry
(new friend, stranger's friend request, older app) gets the defaults.

The choice is kept per type, and only for types whose setting the user has
actually set (`payload.choices`, type → on/off). Every other type follows its
default, so a notification added later starts at its default even for users
who saved their settings before it existed. The entry also carries the
resolved `enabled` list, which is all that clients older than per-type
choices read.
See design/tip-5-os-notifications.html.

Keeping this mapping separate from the state-mutation handlers (peer/handlers.js)
means the "what shows where" question has one answer, and adding a new
OS-notifiable event is a type in OS_NOTIFY_SETTINGS plus a HINT_BUILDERS
function here.
@category ui
*/

import { formatAmount } from "../money.js";
import { readAmount, readLimit, readTallies, upcastEntry } from "../record-versions.js";
import { MessageType } from "../peer/messages.js";
import { describeSchedule, normalizeSchedule } from "../recurring.js";

const APP_NAME = "Tally";

// Notifications about the user's own activity rather than a friend's message.
// They sit in the settings like message types, but no friend ever builds a
// hint for them. The recurring-payment reminder comes from the relay, which
// the user's own app asks for (peer/client.js), and only while it is on.
export const SelfNotifyType = Object.freeze({
  RECURRING_PAYMENT_REMINDER: "recurring_payment_reminder",
});

// Every inbound event that shows an in-app toast, as the settings the user
// sees (settings-page order). A setting may cover several message types — e.g.
// both answers to a payment request — and switches them together; the
// published choice is still a plain list of types, so regrouping settings
// never changes the wire format. The three settings that were OS-notifiable
// before per-type choice existed stay on by default, as does a friendship
// being deactivated or reactivated (rare, and it matters); the rest are opt-in.
export const OS_NOTIFY_SETTINGS = [
  { label: "payment received", types: [MessageType.TRANSACTION_CREATED], defaultEnabled: true },
  { label: "Payment requested", types: [MessageType.PAYMENT_REQUEST], defaultEnabled: true },
  {
    label: "Payment request response",
    types: [MessageType.PAYMENT_REQUEST_RESPONSE, MessageType.PAYMENT_REQUEST_CANCEL],
    defaultEnabled: false,
  },
  { label: "Friend request", types: [MessageType.FRIEND_REQUEST], defaultEnabled: true },
  {
    label: "Friend request response",
    types: [MessageType.FRIEND_ACCEPT, MessageType.FRIEND_REJECT],
    defaultEnabled: false,
  },
  {
    label: "Friendship deactivated or reactivated",
    types: [
      MessageType.FRIENDSHIP_DEFAULT,
      MessageType.REACTIVATION_REQUEST,
      MessageType.REACTIVATION_RESPONSE,
    ],
    defaultEnabled: true,
  },
  { label: "Trust limit changes", types: [MessageType.TRUST_LIMIT_SUGGESTION], defaultEnabled: false },
  { label: "Friend changed name", types: [MessageType.NAME_CHANGED], defaultEnabled: false },
  {
    label: "Remind to send recurring payments",
    types: [SelfNotifyType.RECURRING_PAYMENT_REMINDER],
    defaultEnabled: true,
  },
];

const ALL_TYPES = OS_NOTIFY_SETTINGS.flatMap((setting) => setting.types);

export const getDefaultOsNotifyTypes = () =>
  OS_NOTIFY_SETTINGS.filter((setting) => setting.defaultEnabled).flatMap((setting) => setting.types);

// Keep only known types, deduped, in catalogue order — so two lists with the
// same members compare equal and unknown types from newer peers are ignored.
export const normalizeOsNotifyTypes = (types) => {
  const wanted = new Set(Array.isArray(types) ? types : []);
  return ALL_TYPES.filter((type) => wanted.has(type));
};

const DEFAULT_TYPES = new Set(getDefaultOsNotifyTypes());

// The types that existed before choices were stored per type. An older entry
// holds only an `enabled` list, which set every one of these; newer types are
// left at their defaults.
const TYPES_BEFORE_PER_TYPE_CHOICES = ALL_TYPES.filter(
  (type) =>
    type !== MessageType.FRIENDSHIP_DEFAULT &&
    type !== MessageType.REACTIVATION_REQUEST &&
    type !== MessageType.REACTIVATION_RESPONSE &&
    type !== SelfNotifyType.RECURRING_PAYMENT_REMINDER
);

// Keep only known types with a boolean choice; unknown types from newer peers
// are ignored.
export const normalizeOsNotifyChoices = (choices) => {
  const normalized = {};
  if (!choices || typeof choices !== "object" || Array.isArray(choices)) return normalized;
  ALL_TYPES.forEach((type) => {
    if (typeof choices[type] === "boolean") normalized[type] = choices[type];
  });
  return normalized;
};

// The enabled types for a set of choices: each type as chosen, else its default.
export const resolveOsNotifyTypes = (choices) => {
  const normalized = normalizeOsNotifyChoices(choices);
  return ALL_TYPES.filter((type) =>
    type in normalized ? normalized[type] : DEFAULT_TYPES.has(type)
  );
};

const choicesOfEntry = (entry) => {
  if (entry.payload?.choices && typeof entry.payload.choices === "object") {
    return normalizeOsNotifyChoices(entry.payload.choices);
  }
  const enabled = new Set(entry.payload.enabled);
  return Object.fromEntries(
    TYPES_BEFORE_PER_TYPE_CHOICES.map((type) => [type, enabled.has(type)])
  );
};

const entryTime = (entry) => entry?.originated_at || entry?.timestamp || "";

// Latest notification_prefs choices per author, from a ledger. Authors with no
// entry are absent; callers fall back to the defaults. In a user's own ledger
// the only entries by a friend are ones addressed to this user, and entries
// by the user itself (to friends or self-addressed) all carry the same choice.
export const collectOsNotifyChoicesByAuthor = (ledger) => {
  const latest = new Map();
  (Array.isArray(ledger) ? ledger : []).forEach((entry) => {
    if (entry?.type !== MessageType.NOTIFICATION_PREFS) return;
    if (!Array.isArray(entry.payload?.enabled)) return;
    const previous = latest.get(entry.from_user_id);
    if (!previous || entryTime(entry) > entryTime(previous)) {
      latest.set(entry.from_user_id, entry);
    }
  });
  const byAuthor = {};
  latest.forEach((entry, authorId) => {
    byAuthor[authorId] = choicesOfEntry(entry);
  });
  return byAuthor;
};

// The enabled types per author, resolved against this client's defaults.
export const collectOsNotifyTypesByAuthor = (ledger) =>
  Object.fromEntries(
    Object.entries(collectOsNotifyChoicesByAuthor(ledger)).map(([authorId, choices]) => [
      authorId,
      resolveOsNotifyTypes(choices),
    ])
  );

// The settings `authorId` has set ({} when none).
export const getOsNotifyChoices = (ledger, authorId) =>
  collectOsNotifyChoicesByAuthor(ledger)[authorId] || {};

// The OS-notified event types chosen by `authorId`, defaults filling the rest.
export const getOsNotifyTypes = (ledger, authorId) =>
  resolveOsNotifyTypes(getOsNotifyChoices(ledger, authorId));

const hint = (body) => ({ title: APP_NAME, body });

// Builders are keyed by message type. Each receives the outgoing peer message
// and the sender's display name (the recipient sees the sender's name, e.g.
// "Bob sent you €25.00"). Returning null means "no OS notification". Texts
// follow the recipient's in-app toast (peer/handlers.js) where the sender can
// know it; trust-limit wording stays neutral because only the recipient knows
// whether a suggestion raised, lowered or agreed a limit.
const HINT_BUILDERS = {
  [MessageType.TRANSACTION_CREATED]: (message, senderName) => {
    const money = readAmount(message.payload);
    return money ? hint(`${senderName} sent you ${formatAmount(money.amount, money.currency)}`) : null;
  },
  [MessageType.PAYMENT_REQUEST]: (message, senderName) => {
    const money = readAmount(message.payload);
    if (!money) return null;
    const note = typeof message.payload?.note === "string" ? message.payload.note.trim() : "";
    const schedule = normalizeSchedule(message.payload?.schedule);
    const recurrence = schedule ? ` ${describeSchedule(schedule)}` : "";
    const base = `${senderName} requested ${formatAmount(money.amount, money.currency)}${recurrence}`;
    return hint(note ? `${base} — ${note}` : base);
  },
  [MessageType.FRIEND_REQUEST]: (message, senderName) =>
    hint(`${senderName} sent you a friend request`),
  [MessageType.PAYMENT_REQUEST_RESPONSE]: (message, senderName) =>
    hint(
      message.payload?.accepted === true
        ? `${senderName} accepted your payment request`
        : `${senderName} declined your payment request`
    ),
  [MessageType.PAYMENT_REQUEST_CANCEL]: (message, senderName) =>
    hint(`${senderName} cancelled their payment request`),
  [MessageType.FRIEND_ACCEPT]: (message, senderName) =>
    hint(`${senderName} accepted your friend request`),
  [MessageType.FRIEND_REJECT]: (message, senderName) =>
    hint(`${senderName} rejected your friend request`),
  [MessageType.TRUST_LIMIT_SUGGESTION]: (message, senderName) => {
    const limit = readLimit(message.payload?.trust_limit);
    if (!limit) return null;
    return hint(`${senderName}: trust limit ${formatAmount(limit.amount, limit.currency)}`);
  },
  // The tally is worded from the sender's side here; the recipient's toast
  // words it from theirs.
  [MessageType.FRIENDSHIP_DEFAULT]: (message, senderName) => {
    // One tally is named; with several (or none) the text stays neutral.
    const tallies = readTallies(message.payload?.tallies).filter((money) => money.amount !== 0);
    const only = tallies.length === 1 ? tallies[0] : null;
    return hint(
      only && only.amount < 0
        ? `${senderName} defaulted on ${formatAmount(-only.amount, only.currency)}`
        : only && only.amount > 0
        ? `${senderName} absolved your tally of ${formatAmount(only.amount, only.currency)}`
        : `${senderName} deactivated your friend connection`
    );
  },
  [MessageType.REACTIVATION_REQUEST]: (message, senderName) =>
    hint(`${senderName} suggests reactivating your friendship`),
  [MessageType.REACTIVATION_RESPONSE]: (message, senderName) =>
    hint(
      message.payload?.accepted === true
        ? `${senderName} reactivated your friendship`
        : `${senderName} declined reactivating your friendship`
    ),
  [MessageType.NAME_CHANGED]: (message) => {
    const name = typeof message.payload?.name === "string" ? message.payload.name.trim() : "";
    return name ? hint(`A friend is now called ${name}`) : null;
  },
};

// Kinds that wait for the recipient's answer. Their hint carries
// `waiting: true`, so the service worker adds one to the app icon's number
// (sw.js; the open app recounts exactly, js/ui/app-badge.js).
const WAITING_TYPES = new Set([
  MessageType.FRIEND_REQUEST,
  MessageType.PAYMENT_REQUEST,
  MessageType.TRUST_LIMIT_SUGGESTION,
  MessageType.NAME_CHANGED,
  MessageType.REACTIVATION_REQUEST,
]);

// True when a message type can raise an OS notification on the recipient.
export const isOsNotifiableType = (type) => Boolean(HINT_BUILDERS[type]);

// Build the OS-notification hint a recipient should see for an outgoing peer
// message, or null when this type/payload warrants none or the recipient
// turned the type off. `recipientTypes` is the recipient's latest choice
// (undefined → defaults). `senderName` falls back to a generic label so a
// missing name never produces "undefined". The message id becomes the
// notification tag, so a push and a local notification for the same message
// replace each other instead of stacking.
/**
 * @param {object} message
 * @param {{ senderName?: string, recipientTypes?: string[] }} [options]
 */
export const buildOsNotificationHint = (message, { senderName, recipientTypes } = {}) => {
  if (!message || typeof message !== "object") return null;
  const builder = HINT_BUILDERS[message.type];
  if (!builder) return null;
  const enabled = recipientTypes ? normalizeOsNotifyTypes(recipientTypes) : getDefaultOsNotifyTypes();
  if (!enabled.includes(message.type)) return null;
  const name = (typeof senderName === "string" && senderName.trim()) || "A friend";
  // Builders read version 2 payloads only (record-versions.ts).
  const readable = upcastEntry(message);
  if (!readable) return null;
  const built = builder(readable, name);
  if (!built) return null;
  return { ...built, tag: message.id, ...(WAITING_TYPES.has(message.type) ? { waiting: true } : {}) };
};

// Shown when the service worker receives a push but cannot decrypt the hint
// (e.g. no local key yet, or the user signed out). Generic on purpose.
export const GENERIC_OS_NOTIFICATION = {
  title: APP_NAME,
  body: "You have new Tally activity",
};
