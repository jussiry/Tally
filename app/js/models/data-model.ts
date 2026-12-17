/*
This module defines the core persisted data model for the IOU client. It provides factory helpers for users, contacts, connections, and log entries so IndexedDB state stays structurally consistent.

The same helpers are used for normalization when loading persisted state. Keeping model defaults in one place makes storage migrations safer and prevents repeated shape checks across UI modules.

Factory inputs are intentionally typed loosely (`any`) because these helpers
are defensive normalizers — they accept whatever shape IndexedDB, seed data,
or network payloads hand over and coerce it into a known good structure. The
*output* types are the contract callers rely on.
@category data
*/

import {
  FriendshipStatus,
  PENDING_CREDIT_LIMIT_LOWERED,
} from "../utils/friendships.js";
import { DEFAULT_STUN_SERVERS, normalizeStunList } from "../utils/stun-url.js";
import { HOME_CURRENCY, isCurrencyCode, isKnownCurrency } from "../money.js";
import { type CurrencyDefinition, normalizeDefinitionStore } from "../currency-definitions.js";

export const DATA_MODEL_VERSION = 5;

// ---------------------------------------------------------------------------
// Model types — the canonical shapes the rest of the app consumes.
// ---------------------------------------------------------------------------

/** A record on a friend's page, derived from the ledger (ledger.ts getFriendBalances). */
export interface TransactionModel {
  id: string;
  date: string;
  /** Whole smallest units of `currency`; + = the friend owes this user more. */
  amount: number;
  currency: string;
  note: string;
  /** Set for a leg of a routed payment (TIP-7): how it relates to the payment. */
  routed?: RoutedLegInfo | null;
}

/** A routed leg on a friend page (TIP-7 §In the UI). */
export interface RoutedLegInfo {
  payment_id: string;
  /** This user's part: paid, received, or passed it on. */
  role: "payer" | "payee" | "intermediary";
  /** An intermediary's other friend on the payment, when its other leg is here. */
  other_friend_id: string;
  /** The payer's or payee's name, from the endpoint record. */
  name: string;
  /** The payer's note, from the endpoint record. */
  note: string;
}

/** A routed payment's commit or cancel, signed by its commit key (TIP-7). */
export interface OutcomeProof {
  outcome: "commit" | "cancel";
  sig: string;
}

export interface PendingNameChange {
  oldName: string;
  newName: string;
}

/** `true` = incoming proposal, `false` = outgoing, `"lowered"` = auto-applied lower limit. */
export type PendingCreditLimitDirection = boolean | typeof PENDING_CREDIT_LIMIT_LOWERED | null;

/** A trust limit waiting on one side, in whole smallest units of its currency. */
export interface PendingTrustLimit {
  amount: number;
  is_incoming: Exclude<PendingCreditLimitDirection, null>;
}

export interface FriendModel {
  person_id: string;
  person_name: string;
  friendship_status: string;
  // The tally and its records are deliberately absent: they are derived from
  // the ledger (getFriendBalances in ledger.ts) and attached by buildView.
  /** Per currency, in whole smallest units. A currency with no limit has none. */
  trust_limits: Record<string, number>;
  /** Per currency: a limit suggested by either side and not yet agreed. */
  pending_trust_limits: Record<string, PendingTrustLimit>;
  last_viewed_transaction_ids: string[];
  last_synced_at: string;
  // Open payment requests are deliberately absent: they are derived from the
  // ledger (getOpenPaymentRequests in ledger.ts) and attached by buildView.
  pending_name_change: PendingNameChange | null;
  /**
   * Relay-server URLs this friend has told us they use, to suggest
   * popular-among-friends relays in the add-relay UI. The `my_relays` exchange
   * that would populate this is TIP-3 phase 2 and is NOT implemented, so in
   * practice this is always empty today; the field exists so the schema is
   * ready and `share_my_relays` has something to gate.
   */
  relays: string[];
}

/** Backwards compatibility alias for FriendModel */
export type ConnectionModel = FriendModel;

export interface PersonModel {
  id: string;
  name: string;
  public_key: string;
  public_key_hex: string;
  /** Always `""` when produced by `createPublicPersonModel`. */
  private_key: string;
  /** Always `""` when produced by `createPublicPersonModel`. */
  private_key_hex: string;
  /**
   * Where this user's signing key lives. `"local"` (default) means the private
   * key is held in `private_key_hex`; `"nip07"` means the key lives in a browser
   * extension (window.nostr) and the private-key fields are empty. Not secret,
   * so it survives `createPublicPersonModel`.
   */
  signer_type: SignerType;
  friends: FriendModel[];
  /** @deprecated Use friends instead */
  connections?: FriendModel[];
}

export const SignerType = Object.freeze({
  LOCAL: "local",
  NIP07: "nip07",
});

export type SignerType = (typeof SignerType)[keyof typeof SignerType];

/** A signed Nostr event (NIP-01) used as a Tally authorship proof. */
export interface SignedNostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

/**
 * Authorship proof attached to durable messages and ledger entries (TIP-6).
 * `tally-nostr-event-v1` carries `event`; the legacy `tally-canonical-schnorr-v1`
 * carries `signature`. One field shape, discriminated by `scheme`.
 */
export interface AuthorshipProof {
  scheme: string;
  event?: SignedNostrEvent;
  signature?: string;
}

export interface LedgerEntryModel {
  id: string;
  timestamp: string;
  type: string;
  from_user_id: string;
  to_user_id: string;
  /** Sender's asserted `created_at` — part of the signed digest. */
  originated_at: string;
  /**
   * Legacy Schnorr (BIP-340) signature hex over the canonical digest. May be
   * `""`. Retained for one release alongside `authorship` for rollback; new
   * code reads `authorship`.
   */
  signature: string;
  /** Authorship proof (TIP-6). `null` for legacy entries not yet migrated. */
  authorship: AuthorshipProof | null;
  payload: Record<string, unknown>;
  /**
   * A routed leg's commit, kept beside it (TIP-7): the leg binds only with
   * it. Not part of the author's signed digest; it verifies against the
   * commit key in the leg's header. Absent on every other entry.
   */
  commit?: OutcomeProof;
}

export interface PeerMessageModel {
  id: string;
  type: string;
  from_user_id: string;
  to_user_id: string;
  created_at: string;
  /** Legacy raw signature; retained transitionally. New code reads `authorship`. */
  signature: string;
  /** Authorship proof (TIP-6). `null` for transport/non-durable messages. */
  authorship: AuthorshipProof | null;
  payload: Record<string, unknown>;
}

export type ContactsMap = Record<string, PersonModel>;

export interface RootState {
  model_version: number;
  /** Stable per-device identifier generated client-side on first app start. Persists across reconnects and across relay servers. */
  device_id: string;
  /**
   * Secondary relay-server URLs the user has added in settings. The "main"
   * relay (the WebSocket on the host that served the app bundle) is not
   * stored here — it is always available implicitly and prepended at view
   * build time. See `utils/relay-url.js`.
   */
  relays: string[];
  /**
   * Whether to tell friends which relay servers we use, via a `my_relays`
   * peer message exchanged when both sides come online. Defaults to true.
   * The flag is persisted and surfaced in settings, but the exchange itself is
   * not implemented yet — see TIP-3 §10 for the rationale and drawbacks.
   */
  share_my_relays: boolean;
  /**
   * STUN server URLs used during WebRTC ICE gathering to discover each peer's
   * public (reflexive) address. User-editable in settings; defaults to
   * `DEFAULT_STUN_SERVERS` when absent. Unlike relays these hold no persistent
   * connection. See `utils/stun-url.js`. (Tally ships no TURN server — the
   * encrypted-envelope relay covers the fallback when P2P can't form.)
   */
  stun_servers: string[];
  user: PersonModel;
  contacts: ContactsMap;
  ledger: LedgerEntryModel[];
  outbox: PeerMessageModel[];
  processed_peer_message_ids: string[];
  /**
   * Routed payments this device has taken part in (TIP-7), in flight or
   * recently finished: their legs, holds on trust and outcome. Kept so a
   * reload keeps the holds. Shape and lifecycle: js/routed/payments.js.
   */
  routed_payments: Record<string, any>[];
  /**
   * The currency the UI shows and amounts start in (TIP-11): the one chosen
   * last in any currency chooser. Per device; HOME_CURRENCY until one is chosen.
   */
  active_currency: string;
  /**
   * What each friend shares (TIP-11 §Sharing): friend id → currency → how
   * many of that friend's friends they hold a balance in it with. Replaced
   * whole by each `currencies_shared` message; orders the currency chooser.
   */
  friend_currencies: Record<string, Record<string, number>>;
  /**
   * Definitions of currencies someone defined (TIP-11), by id, each checked
   * against its id when it was added. Per device; definitions travel in
   * `currency_definitions` messages and in `currency_settings` self entries.
   */
  currency_definitions: Record<string, CurrencyDefinition>;
}

// ---------------------------------------------------------------------------
// Internal coercion helpers — kept `any` so legacy JS call sites pass through.
// ---------------------------------------------------------------------------

const asNumberOrDefault = (value: any, defaultValue: number = 0): number => {
  const parsedValue = Number(value);
  return Number.isFinite(parsedValue) ? parsedValue : defaultValue;
};

export const normalizeCurrencyAmount = (value: any, defaultValue: number = 0): number => {
  return asNumberOrDefault(value, defaultValue);
};

const asStringOrDefault = (value: any, defaultValue: string = ""): string => {
  return typeof value === "string" ? value : defaultValue;
};

const asTrimmedStringOrDefault = (value: any, defaultValue: string = ""): string => {
  return asStringOrDefault(value, defaultValue).trim();
};

const clonePlainObject = (value: any): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return {};
  }
};

// Defensive normalizer for an embedded signed Nostr event. Coerces the NIP-01
// fields into known types; callers verify cryptographically before trusting.
const normalizeSignedEvent = (input: any): SignedNostrEvent | undefined => {
  if (!input || typeof input !== "object") return undefined;
  return {
    id: asTrimmedStringOrDefault(input.id),
    pubkey: asTrimmedStringOrDefault(input.pubkey),
    created_at: asNumberOrDefault(input.created_at, 0),
    kind: asNumberOrDefault(input.kind, 0),
    tags: Array.isArray(input.tags)
      ? input.tags
          .filter((tag: any) => Array.isArray(tag))
          .map((tag: any) => tag.map((part: any) => asStringOrDefault(part)))
      : [],
    content: asStringOrDefault(input.content),
    sig: asTrimmedStringOrDefault(input.sig),
  };
};

// Normalize an authorship proof. Keeps whichever discriminated payload the
// scheme uses (`event` for signed-event proofs, `signature` for legacy). Returns
// null when there is no usable proof so the field has one absent representation.
const normalizeAuthorship = (input: any): AuthorshipProof | null => {
  if (!input || typeof input !== "object") return null;
  const scheme = asTrimmedStringOrDefault(input.scheme);
  if (!scheme) return null;
  const proof: AuthorshipProof = { scheme };
  const event = normalizeSignedEvent(input.event);
  if (event) proof.event = event;
  const signature = asTrimmedStringOrDefault(input.signature);
  if (signature) proof.signature = signature;
  return proof;
};

const normalizeStringList = (values: any): string[] => {
  if (!Array.isArray(values)) return [];

  const normalizedValues = new Set<string>();
  values.forEach((value) => {
    const normalizedValue = asTrimmedStringOrDefault(value);
    if (!normalizedValue) return;
    normalizedValues.add(normalizedValue);
  });

  return Array.from(normalizedValues);
};

const normalizeFriendList = (friends: any): FriendModel[] => {
  if (!Array.isArray(friends)) return [];

  const normalizedFriends = new Map<string, FriendModel>();
  friends.forEach((friend) => {
    const normalizedFriend = createFriendModel(friend);
    if (!normalizedFriend.person_id) return;
    normalizedFriends.set(normalizedFriend.person_id, normalizedFriend);
  });

  return Array.from(normalizedFriends.values());
};

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

export const createTransactionModel = (input: any = {}): TransactionModel => {
  return {
    id: asTrimmedStringOrDefault(input.id),
    date: asTrimmedStringOrDefault(input.date),
    amount: Number.isSafeInteger(input.amount) ? input.amount : 0,
    currency: asTrimmedStringOrDefault(input.currency, "EUR"),
    note: asTrimmedStringOrDefault(input.note),
    ...(input.routed && typeof input.routed === "object" ? { routed: { ...input.routed } } : {}),
  };
};

const normalizeOutcomeProof = (input: any): OutcomeProof | null =>
  input &&
  typeof input === "object" &&
  (input.outcome === "commit" || input.outcome === "cancel") &&
  typeof input.sig === "string"
    ? { outcome: input.outcome, sig: input.sig }
    : null;

const isNonNegativeWhole = (value: any): value is number =>
  Number.isSafeInteger(value) && value >= 0;

const normalizeTrustLimits = (input: any): Record<string, number> => {
  const limits: Record<string, number> = {};
  if (!input || typeof input !== "object") return limits;
  Object.entries(input).forEach(([currency, amount]) => {
    if (currency && isNonNegativeWhole(amount)) limits[currency] = amount;
  });
  return limits;
};

const normalizePendingTrustLimits = (input: any): Record<string, PendingTrustLimit> => {
  const pending: Record<string, PendingTrustLimit> = {};
  if (!input || typeof input !== "object") return pending;
  Object.entries(input).forEach(([currency, value]: [string, any]) => {
    const direction = value?.is_incoming;
    const isDirection =
      direction === true || direction === false || direction === PENDING_CREDIT_LIMIT_LOWERED;
    if (currency && isNonNegativeWhole(value?.amount) && isDirection) {
      pending[currency] = { amount: value.amount, is_incoming: direction };
    }
  });
  return pending;
};

export const createFriendModel = (input: any = {}): FriendModel => {
  const lastViewedTransactionIds = normalizeStringList(input.last_viewed_transaction_ids);

  return {
    person_id: asTrimmedStringOrDefault(input.person_id),
    person_name: asTrimmedStringOrDefault(input.person_name),
    friendship_status: asTrimmedStringOrDefault(
      input.friendship_status,
      FriendshipStatus.ACCEPTED
    ),
    trust_limits: normalizeTrustLimits(input.trust_limits),
    pending_trust_limits: normalizePendingTrustLimits(input.pending_trust_limits),
    last_viewed_transaction_ids: lastViewedTransactionIds,
    last_synced_at: asTrimmedStringOrDefault(input.last_synced_at),
    pending_name_change:
      input.pending_name_change &&
      typeof input.pending_name_change.oldName === "string" &&
      typeof input.pending_name_change.newName === "string"
        ? { oldName: input.pending_name_change.oldName, newName: input.pending_name_change.newName }
        : null,
    relays: normalizeStringList(input.relays),
  };
};

/** Backwards compatibility alias for createFriendModel */
export const createConnectionModel = createFriendModel;

export interface CreatePersonModelOptions {
  includePrivateKeys?: boolean;
}

export const createPersonModel = (
  input: any = {},
  options: CreatePersonModelOptions = {}
): PersonModel => {
  const { includePrivateKeys = true } = options;
  const normalizedName = asTrimmedStringOrDefault(input.name);
  const normalizedId = asTrimmedStringOrDefault(input.id);
  const normalizedPublicKey = asTrimmedStringOrDefault(input.public_key);
  const personId = normalizedPublicKey || normalizedId;
  const friends = normalizeFriendList(input.friends || input.connections);

  return {
    id: personId,
    name: normalizedName || "Anonymous",
    public_key: personId,
    public_key_hex: asTrimmedStringOrDefault(input.public_key_hex),
    private_key: includePrivateKeys ? asTrimmedStringOrDefault(input.private_key) : "",
    private_key_hex: includePrivateKeys ? asTrimmedStringOrDefault(input.private_key_hex) : "",
    signer_type: input.signer_type === SignerType.NIP07 ? SignerType.NIP07 : SignerType.LOCAL,
    friends,
  };
};

export const createPublicPersonModel = (input: any = {}): PersonModel => {
  return createPersonModel(input, { includePrivateKeys: false });
};

export const createLedgerEntryModel = (input: any = {}): LedgerEntryModel => {
  return {
    id: asTrimmedStringOrDefault(input.id),
    timestamp: asTrimmedStringOrDefault(input.timestamp),
    type: asTrimmedStringOrDefault(input.type),
    from_user_id: asTrimmedStringOrDefault(input.from_user_id),
    to_user_id: asTrimmedStringOrDefault(input.to_user_id),
    // Sender's asserted timestamp from the peer message's created_at. Kept
    // alongside the locally-authoritative `timestamp` so the signed digest can
    // be reconstructed and verified after the fact.
    originated_at: asTrimmedStringOrDefault(input.originated_at),
    // Legacy Schnorr signature (hex) over the canonical inner-message digest.
    // Retained transitionally; `authorship` is the field new code reads.
    signature: asTrimmedStringOrDefault(input.signature),
    authorship: normalizeAuthorship(input.authorship),
    payload: clonePlainObject(input.payload),
    ...(normalizeOutcomeProof(input.commit) ? { commit: normalizeOutcomeProof(input.commit)! } : {}),
  };
};

export const createPeerMessageModel = (input: any = {}): PeerMessageModel => {
  return {
    id: asTrimmedStringOrDefault(input.id),
    type: asTrimmedStringOrDefault(input.type),
    from_user_id: asTrimmedStringOrDefault(input.from_user_id),
    to_user_id: asTrimmedStringOrDefault(input.to_user_id),
    created_at: asTrimmedStringOrDefault(input.created_at),
    signature: asTrimmedStringOrDefault(input.signature),
    authorship: normalizeAuthorship(input.authorship),
    payload: clonePlainObject(input.payload),
  };
};

export const createEmptyAppState = (userPerson: any): RootState => {
  return {
    model_version: DATA_MODEL_VERSION,
    device_id: "",
    relays: [],
    share_my_relays: true,
    stun_servers: [...DEFAULT_STUN_SERVERS],
    user: createPersonModel(userPerson),
    contacts: {},
    ledger: [],
    outbox: [],
    processed_peer_message_ids: [],
    routed_payments: [],
    active_currency: HOME_CURRENCY,
    friend_currencies: {},
    currency_definitions: {},
  };
};

export const normalizeContactsMap = (contacts: any): ContactsMap => {
  if (!contacts || typeof contacts !== "object") return {};

  return Object.entries(contacts).reduce<ContactsMap>(
    (normalizedContacts, [contactKey, contactValue]: [string, any]) => {
      const normalizedContact = createPublicPersonModel({
        ...contactValue,
        id: contactValue?.id || contactKey,
        public_key: contactValue?.public_key || contactKey,
      });
      if (!normalizedContact.id) return normalizedContacts;
      normalizedContacts[normalizedContact.id] = normalizedContact;
      return normalizedContacts;
    },
    {}
  );
};

export const normalizeAppState = (state: any): RootState | null => {
  if (!state || typeof state !== "object") return null;
  if (!state.user) return null;

  return {
    model_version: DATA_MODEL_VERSION,
    device_id: asTrimmedStringOrDefault(state.device_id),
    relays: normalizeStringList(state.relays),
    // Default-on for new state; preserved when explicitly stored as boolean.
    share_my_relays: typeof state.share_my_relays === "boolean" ? state.share_my_relays : true,
    // Seed the Cloudflare default only when the field is entirely absent
    // (pre-existing users); an explicit empty array is the user's choice and
    // is preserved.
    stun_servers:
      state.stun_servers === undefined
        ? [...DEFAULT_STUN_SERVERS]
        : normalizeStunList(state.stun_servers),
    user: createPersonModel(state.user),
    contacts: normalizeContactsMap(state.contacts),
    ledger: Array.isArray(state.ledger)
      ? state.ledger.map((entry: any) => createLedgerEntryModel(entry))
      : [],
    outbox: Array.isArray(state.outbox)
      ? state.outbox.map((entry: any) => createPeerMessageModel(entry))
      : [],
    processed_peer_message_ids: normalizeStringList(state.processed_peer_message_ids),
    routed_payments: Array.isArray(state.routed_payments)
      ? state.routed_payments
          .filter((payment: any) => payment && typeof payment === "object" && typeof payment.id === "string")
          .map((payment: any) => clonePlainObject(payment))
      : [],
    ...normalizeCurrencyFields(state),
    friend_currencies: normalizeFriendCurrencies(state.friend_currencies),
  };
};

// The active currency stays when it is standard or its definition is stored.
const normalizeCurrencyFields = (state: any) => {
  const currency_definitions = normalizeDefinitionStore(state.currency_definitions);
  const active = state.active_currency;
  const active_currency =
    isKnownCurrency(active) || (typeof active === "string" && currency_definitions[active]) ? active : HOME_CURRENCY;
  return { active_currency, currency_definitions };
};

/** At most this many currencies kept from one friend's announcement. */
export const MAX_SHARED_CURRENCIES = 64;

/**
 * One friend's shared currencies, cleaned: well-formed codes only, each with
 * a whole count of at least 1, at most MAX_SHARED_CURRENCIES of them.
 */
export const normalizeSharedCurrencies = (input: any): Record<string, number> => {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out: Record<string, number> = {};
  for (const [code, count] of Object.entries(input)) {
    if (Object.keys(out).length >= MAX_SHARED_CURRENCIES) break;
    const n = Number(count);
    if (!isCurrencyCode(code) || !Number.isInteger(n) || n < 1) continue;
    out[code] = Math.min(n, 1_000_000);
  }
  return out;
};

const normalizeFriendCurrencies = (input: any): Record<string, Record<string, number>> => {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const out: Record<string, Record<string, number>> = {};
  for (const [friendId, shared] of Object.entries(input)) {
    const cleaned = normalizeSharedCurrencies(shared);
    if (friendId && Object.keys(cleaned).length) out[friendId] = cleaned;
  }
  return out;
};
