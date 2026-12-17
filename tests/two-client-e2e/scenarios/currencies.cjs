/*
Currencies (TIP-11 Part 2), with three real clients.

Setup: Alice and Carol are friends of Bob, not of each other. Bob has a
trust limit of 10 hours (HOUR) with each, and none in euros.

  1. Alice records $5 to Bob (createTransaction with a currency). Both see a
     $5 tally, written as a version 2 record, and nothing in euros.
  2. Sharing: each app tells its friends what it holds balances in. Bob
     learns Alice holds dollars with one friend, Alice learns the same of Bob,
     and Carol, with no balance yet, is told nothing of Bob's.
  3. Alice pays Carol 1.5 h through Bob (routing and payment in HOUR): every
     tally moves by 1.5 h, and no euros or dollars move.
  4. A search in euros finds no route: nobody agreed a euro trust limit.
  5. After the payment Carol holds hours with Bob, and Bob's announcement
     (now hours with two friends) reaches her.
*/

const { ALICE, BOB, CAROL } = require("../fixtures/paired-friends.cjs");

const HOURS = 1000; // 10.00 h

const buildState = (self, peers) => ({
  model_version: 5,
  user: {
    id: self.publicKeyNpub,
    name: self.name,
    public_key: self.publicKeyNpub,
    public_key_hex: self.publicKeyHex,
    private_key: self.privateKeyNsec,
    private_key_hex: self.privateKeyHex,
    friends: peers.map((peer) => ({
      person_id: peer.publicKeyNpub,
      person_name: peer.name,
      friendship_status: "accepted",
      trust_limits: { HOUR: HOURS },
      last_synced_at: "",
    })),
  },
  contacts: Object.fromEntries(
    peers.map((peer) => [
      peer.publicKeyNpub,
      { id: peer.publicKeyNpub, public_key: peer.publicKeyNpub, public_key_hex: peer.publicKeyHex, name: peer.name },
    ])
  ),
  ledger: [],
  outbox: [],
  processed_peer_message_ids: [],
});

const waitFor = async (predicate, { timeoutMs = 20000, intervalMs = 250, label = "condition" } = {}) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}; last value: ${JSON.stringify(last)}`);
};

const isOnline = (client, userId) =>
  client.page.evaluate(async (id) => {
    const routing = await import("/dist/js/routing/index.js");
    return Boolean(routing.getRoutingTransport()?.isOnline(id));
  }, userId);

// Per friend, the tallies in every currency (+ = the friend owes this user),
// what each friend shares, and the transactions' payload versions.
const snapshot = (client) =>
  client.page.evaluate(async () => {
    const { loadState } = await import("/dist/js/app-state.js");
    const { getFriendBalances } = await import("/dist/js/ledger.js");
    const state = await loadState();
    const tallies = {};
    getFriendBalances(state.ledger, state.user.id).forEach((balance, friendId) => {
      tallies[friendId] = balance.tallies;
    });
    return {
      tallies,
      shared: state.friend_currencies || {},
      txPayloads: state.ledger
        .filter((entry) => entry.type === "transaction_created")
        .map((entry) => entry.payload),
      payments: (state.routed_payments || []).map((payment) => ({
        id: payment.id,
        status: payment.status,
        received: Boolean(payment.received),
      })),
    };
  });

const dumpConsoles = (clients) => {
  clients.forEach((client) => {
    const lines = client.consoleEntries
      .filter((entry) => /rout|currenc|error|pageerror/i.test(entry.text))
      .slice(-30);
    console.error(`--- ${client.label} console ---`);
    lines.forEach((entry) => console.error(`[${entry.type}] ${entry.text}`));
  });
};

module.exports = {
  name: "currencies",
  run: async (context) => {
    const clients = [];
    try {
      return await runPhases(context, clients);
    } catch (error) {
      dumpConsoles(clients);
      throw error;
    }
  },
};

const runPhases = async ({ assert, createSeededClient }, clients) => {
  const alice = await createSeededClient({ label: "alice", seed: buildState(ALICE, [BOB]) });
  const bob = await createSeededClient({ label: "bob", seed: buildState(BOB, [ALICE, CAROL]) });
  const carol = await createSeededClient({ label: "carol", seed: buildState(CAROL, [BOB]) });
  clients.push(alice, bob, carol);
  const A = ALICE.publicKeyNpub;
  const B = BOB.publicKeyNpub;
  const C = CAROL.publicKeyNpub;

  await waitFor(
    async () =>
      (await isOnline(alice, B)) && (await isOnline(bob, A)) && (await isOnline(bob, C)) && (await isOnline(carol, B)),
    { label: "everyone online with their friends" }
  );

  // --- 1. Alice records $5 to Bob ----------------------------------------
  await alice.page.evaluate(async (friendId) => {
    const { createTransaction } = await import("/dist/js/commands/transaction.js");
    await createTransaction({ friendId, amount: 5, message: "coffee", currency: "USD" });
  }, B);
  const bobAfterUsd = await waitFor(
    async () => {
      const snap = await snapshot(bob);
      return snap.tallies[A]?.USD === 500 ? snap : null;
    },
    { label: "Bob sees Alice owe him $5" }
  );
  const aliceAfterUsd = await snapshot(alice);
  assert.equal(aliceAfterUsd.tallies[B].USD, -500, "Alice owes Bob $5");
  assert.equal(aliceAfterUsd.tallies[B].EUR, undefined, "and nothing in euros");
  const usdPayload = bobAfterUsd.txPayloads.find((payload) => payload.note === "coffee");
  assert.equal(usdPayload.v, 2, "written as version 2");
  assert.equal(usdPayload.currency, "USD");
  assert.equal(usdPayload.amount, 500);
  assert.equal("amount_eur" in usdPayload, false, "with no euro field for older apps to misread");

  // --- 2. Sharing --------------------------------------------------------
  const bobShared = await waitFor(
    async () => {
      const snap = await snapshot(bob);
      return snap.shared[A]?.USD === 1 ? snap.shared : null;
    },
    { label: "Bob learns Alice shares USD" }
  );
  const aliceShared = await waitFor(
    async () => {
      const snap = await snapshot(alice);
      return snap.shared[B]?.USD === 1 ? snap.shared : null;
    },
    { label: "Alice learns Bob shares USD" }
  );
  assert.deepEqual(bobShared[A], { USD: 1 }, "Alice shares only what she holds");
  const carolBefore = await waitFor(
    async () => {
      const snap = await snapshot(carol);
      return snap.shared[B] ? snap : null;
    },
    { label: "Bob's list reaches Carol" }
  );
  assert.deepEqual(carolBefore.shared[B], { USD: 1 }, "Bob's list reaches Carol too: dollars, with one friend");

  // --- 3. Alice pays Carol 1.5 h via Bob -----------------------------------
  const route = await alice.page.evaluate(async (payeeId) => {
    const { findRoutedPaymentRoute } = await import("/dist/js/commands/transaction.js");
    return findRoutedPaymentRoute({ payeeId, payeeName: "Carol", amount: 1.5, currency: "HOUR" });
  }, C);
  assert.ok(route, "a route in hours is found");
  assert.equal(route.first_hop, B);
  const started = await alice.page.evaluate(
    async ({ payeeId, route: found }) => {
      const { createRoutedPayment } = await import("/dist/js/commands/transaction.js");
      return createRoutedPayment({ payeeId, payeeName: "Carol", amount: 1.5, note: "help", route: found, currency: "HOUR" });
    },
    { payeeId: C, route }
  );
  assert.ok(started?.id, `payment started (${JSON.stringify(started)})`);
  await waitFor(
    async () => {
      const snap = await snapshot(alice);
      const payment = snap.payments.find((entry) => entry.id === started.id);
      return payment?.status === "committed" && payment.received ? snap : null;
    },
    { label: "the hour payment commits and Carol confirms" }
  );
  const [aliceAfter, bobAfter, carolAfter] = await Promise.all([snapshot(alice), snapshot(bob), waitFor(
    async () => {
      const snap = await snapshot(carol);
      return snap.tallies[B]?.HOUR === 150 ? snap : null;
    },
    { label: "Carol sees Bob owe her 1.5 h" }
  )]);
  assert.deepEqual(aliceAfter.tallies[B], { USD: -500, HOUR: -150 }, "Alice owes Bob $5 and 1.5 h");
  assert.deepEqual(bobAfter.tallies[A], { USD: 500, HOUR: 150 }, "Bob: Alice owes him $5 and 1.5 h");
  assert.deepEqual(bobAfter.tallies[C], { HOUR: -150 }, "Bob owes Carol 1.5 h");
  assert.deepEqual(carolAfter.tallies[B], { HOUR: 150 }, "Carol: Bob owes her 1.5 h");

  // --- 4. No euro route --------------------------------------------------
  const euroRoute = await alice.page.evaluate(async (payeeId) => {
    const { findRoutedPaymentRoute } = await import("/dist/js/commands/transaction.js");
    return findRoutedPaymentRoute({ payeeId, payeeName: "Carol", amount: 1, currency: "EUR" });
  }, C);
  assert.equal(euroRoute, null, "no euro trust limits, no euro route");

  // --- 5. Bob's updated list reaches Carol ---------------------------------
  const carolShared = await waitFor(
    async () => {
      const snap = await snapshot(carol);
      return snap.shared[B]?.HOUR === 2 ? snap.shared[B] : null;
    },
    { label: "Carol learns Bob holds hours with two friends" }
  );
  assert.deepEqual(carolShared, { USD: 1, HOUR: 2 });

  return {
    route_legs: route.legs,
    shared: { bob_from_alice: bobShared[A], alice_from_bob: aliceShared[B], carol_from_bob: carolShared },
    tallies: { alice: aliceAfter.tallies, bob: bobAfter.tallies, carol: carolAfter.tallies },
  };
};
