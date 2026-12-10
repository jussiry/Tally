/*
Versioned migrations for the single persisted RootState blob stored in
IndexedDB. These migrations run before model normalization, so they can reshape
old records while fields that newer factories do not yet know about are still
available.
@category data
*/

import { DATA_MODEL_VERSION } from "../models/data-model.js";
import { AUTHORSHIP_SCHEME_LEGACY_SCHNORR } from "../peer/authorship.js";
import { getFriendBalances } from "../ledger.js";
import { formatAmount } from "../money.js";

type PersistedState = Record<string, unknown>;

interface AppStateMigration {
  version: number;
  /** `notes` collects what the user should be told about (see app-state.js). */
  migrate: (state: PersistedState, notes: string[]) => PersistedState;
}

export interface AppStateMigrationResult {
  state: unknown;
  migrated: boolean;
  /** Things a migration couldn't carry over exactly, worded for the user. */
  notes: string[];
  fromVersion: number;
  toVersion: number;
}

const toStoredVersion = (state: unknown): number => {
  if (!state || typeof state !== "object") return 0;
  const version = (state as { model_version?: unknown }).model_version;
  return Number.isSafeInteger(version) && (version as number) >= 0
    ? (version as number)
    : 0;
};

const cloneState = (state: PersistedState): PersistedState => {
  if (typeof structuredClone === "function") {
    return structuredClone(state) as PersistedState;
  }
  return JSON.parse(JSON.stringify(state)) as PersistedState;
};

// v4 (TIP-6): wrap each pre-existing bare top-level `signature` in a
// `tally-canonical-schnorr-v1` authorship proof so the new verification path
// (`verifyTallyAuthorship`) accepts already-stored ledger entries and queued
// outbox messages — that path reads `authorship.signature`, never the top-level
// field, once a proof exists.
//
// We intentionally leave the raw top-level `signature` in place rather than
// deleting it. Nothing in the current code reads it anymore, but two older
// readers still verify via it: (1) a rolled-back app build that predates
// `authorship` (it loads a v4 blob but can't run this migration), and (2) an
// un-upgraded peer that receives our pre-migration entries during sync. Note
// this is only partial back-compat — entries we author *after* upgrading carry
// no top-level signature at all, so old readers already can't verify those. A
// later (v5) migration can drop the field once the pre-authorship build and any
// un-upgraded peers are fully retired.
const wrapLegacySignature = (record: unknown): void => {
  if (!record || typeof record !== "object") return;
  const entry = record as {
    signature?: unknown;
    authorship?: unknown;
  };
  if (entry.authorship && typeof entry.authorship === "object") return;
  if (typeof entry.signature !== "string" || !entry.signature) return;
  entry.authorship = {
    scheme: AUTHORSHIP_SCHEME_LEGACY_SCHNORR,
    signature: entry.signature,
  };
};

// v5 (TIP-11 Part 1): amounts in state become whole cents, per currency.
// A friend's tally and records are derived from the ledger from now on, so
// the stored copies (`debt_eur`, `recent_transactions`) are dropped; the
// euro trust limit and any pending one move under `EUR`. Covers the
// friend records in contacts too (back links), which share the shape.
const toCents = (value: unknown): number | null => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0
    ? Math.round(Number((number * 100).toPrecision(15)))
    : null;
};

const migrateFriendAmounts = (record: unknown): void => {
  if (!record || typeof record !== "object") return;
  const friend = record as Record<string, unknown>;
  const limit = toCents(friend.trust_credit_limit_eur);
  friend.trust_limits = limit ? { EUR: limit } : {};
  const pending = friend.pending_credit_limit_eur === null ? null : toCents(friend.pending_credit_limit_eur);
  const direction = friend.pending_credit_limit_is_incoming;
  friend.pending_trust_limits =
    pending !== null && direction !== null && direction !== undefined
      ? { EUR: { amount: pending, is_incoming: direction } }
      : {};
  for (const key of [
    "debt_eur",
    "recent_transactions",
    "trust_credit_limit_eur",
    "pending_credit_limit_eur",
    "pending_credit_limit_is_incoming",
  ]) {
    delete friend[key];
  }
};

// The stored tally should equal what the ledger adds up to. Where it doesn't
// (records missing from this device's ledger), the tally changes with this
// update; the old figure is kept in the note so nothing is lost silently.
const noteTallyChanges = (state: PersistedState, notes: string[]): void => {
  const user = state.user as { id?: unknown; friends?: unknown } | undefined;
  if (typeof user?.id !== "string" || !Array.isArray(user.friends)) return;
  const balances = getFriendBalances(Array.isArray(state.ledger) ? state.ledger : [], user.id);
  (user.friends as Record<string, unknown>[]).forEach((friend) => {
    const stored = Number(friend.debt_eur);
    if (!Number.isFinite(stored)) return;
    const storedCents = Math.round(Number((stored * 100).toPrecision(15)));
    const derived = balances.get(String(friend.person_id))?.tallies.EUR ?? 0;
    if (storedCents === derived) return;
    const name = String(friend.person_name || friend.person_id);
    notes.push(
      `${name}: the tally was ${formatAmount(storedCents, "EUR", "net")}, the records on this device add up to ${formatAmount(derived, "EUR", "net")}`
    );
  });
};

const friendListsOf = (state: PersistedState): unknown[][] => {
  const lists: unknown[][] = [];
  const user = state.user as { friends?: unknown } | undefined;
  if (Array.isArray(user?.friends)) lists.push(user!.friends as unknown[]);
  const contacts = state.contacts;
  if (contacts && typeof contacts === "object") {
    Object.values(contacts).forEach((contact) => {
      const friends = (contact as { friends?: unknown } | null)?.friends;
      if (Array.isArray(friends)) lists.push(friends);
    });
  }
  return lists;
};

// Add future migrations here. Each migration's `version` is the DATA_MODEL_VERSION
// it upgrades *to* and must be larger than the stored state's model_version.
const APP_STATE_MIGRATIONS: AppStateMigration[] = [
  {
    version: 4,
    migrate: (state) => {
      for (const key of ["ledger", "outbox"]) {
        const list = (state as Record<string, unknown>)[key];
        if (Array.isArray(list)) {
          list.forEach(wrapLegacySignature);
        }
      }
      return state;
    },
  },
  {
    version: 5,
    migrate: (state, notes) => {
      noteTallyChanges(state, notes);
      friendListsOf(state).forEach((friends) => friends.forEach(migrateFriendAmounts));
      return state;
    },
  },
];

export const migrateAppState = (state: unknown): AppStateMigrationResult => {
  const fromVersion = toStoredVersion(state);
  if (!state || typeof state !== "object") {
    return {
      state,
      migrated: false,
      notes: [],
      fromVersion,
      toVersion: DATA_MODEL_VERSION,
    };
  }

  const migrationsToRun = APP_STATE_MIGRATIONS
    .filter((migration) => migration.version > fromVersion)
    .filter((migration) => migration.version <= DATA_MODEL_VERSION)
    .sort((left, right) => left.version - right.version);

  if (migrationsToRun.length === 0) {
    return {
      state,
      migrated: false,
      notes: [],
      fromVersion,
      toVersion: DATA_MODEL_VERSION,
    };
  }

  let workingState = cloneState(state as PersistedState);
  const notes: string[] = [];
  for (const migration of migrationsToRun) {
    workingState = migration.migrate(workingState, notes);
    workingState.model_version = migration.version;
  }

  return {
    state: workingState,
    migrated: true,
    notes,
    fromVersion,
    toVersion: DATA_MODEL_VERSION,
  };
};
