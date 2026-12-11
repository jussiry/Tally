/*
Unit tests for routed payments (TIP-7) and routing (TIP-15), run against the
built modules in app/dist (the dev server's watcher, or `npm run build`).

Covers what a friend relies on when a routed record reaches them, without
any network: the header's limits, the commit key's commit and cancel, a
leg's signature and derived id, that the ledger keeps only legs with a valid
commit and counts them in the tally, the capacity a friend can carry, and
that the search target is blinded per search.

The full payment, with three browsers, is the `routed-payment` end-to-end
scenario (tests/two-client-e2e).

Usage: node tests/routed-payments/run.mjs   (or: npm run test:routed-payments)
*/

// The crypto modules reach Web Crypto through `window`.
globalThis.window = globalThis;

const core = await import("../../app/dist/js/routed/core.js");
const reservations = await import("../../app/dist/js/routed/reservations.js");
const { blindKey } = await import("../../app/dist/js/routing/flood.js");
const ledger = await import("../../app/dist/js/ledger.js");
const { createLocalKeyProvider } = await import("../../app/dist/js/crypto/key-provider.js");
const { generatePrivateKeyHex, derivePublicKeyHex } = await import("../../app/dist/js/crypto/secp256k1.js");
const { encodeNpubFromPublicKeyHex } = await import("../../app/dist/js/utils/nostr-keys.js");

let failures = 0;
const check = (label, actual, expected = true) => {
  const ok = actual === expected;
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : ` (got ${actual}, want ${expected})`}`);
};

const person = (name) => {
  const privateKeyHex = generatePrivateKeyHex();
  const publicHex = derivePublicKeyHex(privateKeyHex);
  return {
    name,
    id: encodeNpubFromPublicKeyHex(publicHex),
    keyProvider: createLocalKeyProvider({ privateKeyHex }),
    publicHex,
  };
};
const alice = person("alice");
const bob = person("bob");

const commitKey = core.createCommitKey();
const header = {
  id: core.createPaymentId(),
  amount: 3000,
  currency: "EUR",
  ttl_ms: core.ROUTED_TTL_MS,
  commit_key: commitKey.publicHex,
  sealed: "sealed-for-the-payee",
};

// --- Header ------------------------------------------------------------------
check("payment id has its prefix", /^rpay_[0-9a-f]{32}$/.test(header.id));
check("a well-formed header is valid", core.isValidHeader(header));
for (const [label, change] of [
  ["zero amount", { amount: 0 }],
  ["fractional amount", { amount: 12.5 }],
  ["unknown currency", { currency: "ZZZ" }],
  ["time limit under a second", { ttl_ms: 500 }],
  ["time limit over two minutes", { ttl_ms: 121000 }],
  ["short commit key", { commit_key: "abcd" }],
  ["nothing sealed", { sealed: "" }],
  ["foreign id", { id: "tx_123" }],
]) {
  check(`header with ${label} is invalid`, core.isValidHeader({ ...header, ...change }), false);
}

// --- Commit and cancel ----------------------------------------------------------
const commit = await core.signOutcome(header, core.Outcome.COMMIT, commitKey.secretHex);
const cancel = await core.signOutcome(header, core.Outcome.CANCEL, commitKey.secretHex);
check("commit verifies", await core.verifyOutcome(header, commit, core.Outcome.COMMIT));
check("cancel verifies", await core.verifyOutcome(header, cancel, core.Outcome.CANCEL));
check("a cancel is no commit", await core.verifyOutcome(header, { ...cancel, outcome: "commit" }, core.Outcome.COMMIT), false);
check(
  "a commit for another amount fails",
  await core.verifyOutcome({ ...header, amount: 3001 }, commit, core.Outcome.COMMIT),
  false
);
const otherKey = core.createCommitKey();
check(
  "a commit by another key fails",
  await core.verifyOutcome(header, await core.signOutcome(header, "commit", otherKey.secretHex), core.Outcome.COMMIT),
  false
);
check(
  "header digest ignores extra fields",
  (await core.headerDigest({ ...header, extra: 1 })) === (await core.headerDigest(header))
);

// --- Legs ------------------------------------------------------------------------
const leg = await core.signLeg({ header, fromUserId: alice.id, toUserId: bob.id, keyProvider: alice.keyProvider });
check("leg id is derived", leg.id === (await core.legId(header.id, alice.id, bob.id)));
check("leg id is stable", (await core.legId(header.id, alice.id, bob.id)) === leg.id);
check("leg verifies", await core.verifyLeg(leg, { header, fromUserId: alice.id, toUserId: bob.id }));
check("leg from someone else is refused", await core.verifyLeg(leg, { fromUserId: bob.id }), false);
check(
  "leg with a changed amount is refused",
  await core.verifyLeg({ ...leg, payload: { ...leg.payload, amount: 2999 } }),
  false
);
const raisedHeader = { ...leg.payload.header, amount: 9000 };
check(
  "leg re-pointed at a bigger header is refused",
  await core.verifyLeg({ ...leg, payload: { ...leg.payload, header: raisedHeader, amount: 9000 } }),
  false
);
check("leg with another id is refused", await core.verifyLeg({ ...leg, id: "leg_other" }), false);
check("leg against another header is refused", await core.verifyLeg(leg, { header: { ...header, ttl_ms: 30000 } }), false);

// --- Ledger: only binding legs, counted once -----------------------------------
const stored = (entry, extra = {}) => ({
  ...entry,
  originated_at: entry.created_at,
  timestamp: entry.created_at,
  ...extra,
});
check("ledger accepts a leg with its commit", await ledger.verifyLedgerEntryAuthorship(stored(leg, { commit })));
check("ledger refuses a leg without a commit", await ledger.verifyLedgerEntryAuthorship(stored(leg)), false);
check("ledger refuses a leg with a cancel", await ledger.verifyLedgerEntryAuthorship(stored(leg, { commit: cancel })), false);
check("leg values pass the value rules", ledger.hasValidLedgerValues(stored(leg, { commit })));

const balances = ledger.getFriendBalances([stored(leg, { commit })], bob.id);
const bobWithAlice = balances.get(alice.id);
check("a binding leg moves the tally", bobWithAlice?.tallies?.EUR, 3000);
check("its row is marked routed", bobWithAlice?.transactions?.[0]?.routed?.role, "intermediary");
check(
  "a leg without a commit moves nothing",
  ledger.getFriendBalances([stored(leg)], bob.id).get(alice.id)?.tallies?.EUR ?? 0,
  0
);

// --- Capacity ------------------------------------------------------------------
const friendship = (id, limit) => ({
  person_id: id,
  person_name: id,
  friendship_status: "accepted",
  trust_limits: limit === null ? {} : { EUR: limit },
});
const capacityState = {
  user: { id: bob.id, friends: [friendship(alice.id, 10000), friendship("npub_carol", null)] },
  ledger: [stored(leg, { commit })], // Alice owes Bob €30
  routed_payments: [
    {
      id: "rpay_held",
      status: "proposed",
      held: [{ friend_id: alice.id, direction: reservations.Direction.IN, amount: 1000, currency: "EUR" }],
    },
  ],
};
// In from Alice: limit 100 − tally 30 − held 10 = 60. Out to Alice: 100 + 30 = 130.
check("capacity in from a friend", reservations.getCapacityIn(capacityState, alice.id, "EUR"), 6000);
check("capacity out to a friend", reservations.getCapacityOut(capacityState, alice.id, "EUR"), 13000);
check("no trust limit, nothing routes in", reservations.getCapacityIn(capacityState, "npub_carol", "EUR"), 0);
check("no trust limit, nothing routes out", reservations.getCapacityOut(capacityState, "npub_carol", "EUR"), 0);
check("strangers carry nothing", reservations.getCapacityOut(capacityState, "npub_dave", "EUR"), 0);
check("held amount is summed", reservations.getHeld(capacityState, alice.id, "in", "EUR"), 1000);

// --- Blinded search target ---------------------------------------------------
const blindA = await blindKey("salt-1", alice.id);
check("blinded target is a digest", /^[0-9a-f]{64}$/.test(blindA));
check("blinded target is stable for one salt", blindA === (await blindKey("salt-1", alice.id)));
check("another salt blinds differently", blindA !== (await blindKey("salt-2", alice.id)));
check("npub and hex key blind the same", blindA === (await blindKey("salt-1", alice.publicHex)));
check("the key itself is not in the target", !blindA.includes(alice.publicHex));

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exitCode = failures ? 1 : 0;
