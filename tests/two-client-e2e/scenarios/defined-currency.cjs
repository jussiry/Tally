/*
Defined currencies (TIP-11 §Identity, §How definitions travel, §Sharing),
with three real clients.

Setup: Alice and Carol are friends of Bob, not of each other.

  1. Alice defines a private currency, 🧹 "cleaning the flat once".
  2. She records 2 🧹 to Bob. Bob's app gets the definition from hers and
     counts the record: Alice owes him 2 🧹.
  3. Bob records 1 🧹 to Carol. Carol never talked to Alice, yet gets the
     definition from Bob: definitions travel with the records.
  4. Private: nobody announces 🧹 to friends, neither Alice nor Bob, who holds
     tallies in it with both. Privacy is part of the definition.
  5. A public currency defined the same way is announced: Alice defines ☕,
     pays Bob in it, and Bob learns she shares it.
*/

const { ALICE, BOB, CAROL } = require("../fixtures/paired-friends.cjs");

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
      trust_limits: {},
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
      definitions: state.currency_definitions || {},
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
  name: "defined-currency",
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

const BROOM = { symbol: "🧹", decimals: 0, meaning: "Cleaning the whole flat once: kitchen, bathroom and floors.", private: true };
const COFFEE = { symbol: "☕", decimals: 0, meaning: "One cup of coffee." };

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

  // --- 1. Alice defines a private currency ---------------------------------
  const defined = await alice.page.evaluate(async (definition) => {
    const { defineCurrency } = await import("/dist/js/commands/currency.js");
    return defineCurrency(definition);
  }, BROOM);
  assert.ok(/^cur_[0-9a-f]{64}$/.test(defined?.id || ""), `defined (${JSON.stringify(defined)})`);
  const id = defined.id;
  const aliceDefined = await snapshot(alice);
  assert.deepEqual(aliceDefined.definitions[id], BROOM, "Alice's app holds the definition");

  // --- 2. Alice records 2 🧹 to Bob -----------------------------------------
  await alice.page.evaluate(async ({ friendId, currency }) => {
    const { createTransaction } = await import("/dist/js/commands/transaction.js");
    await createTransaction({ friendId, amount: 2, message: "January", currency });
  }, { friendId: B, currency: id });
  const bobAfter = await waitFor(
    async () => {
      const snap = await snapshot(bob);
      return snap.tallies[A]?.[id] === 2 ? snap : null;
    },
    { label: "Bob counts Alice's 2 🧹" }
  );
  assert.deepEqual(bobAfter.definitions[id], BROOM, "Bob got the definition from Alice");
  const record = bobAfter.txPayloads.find((payload) => payload.note === "January");
  assert.equal(record.currency, id, "the record names the currency by its id");

  // --- 3. Bob records 1 🧹 to Carol ----------------------------------------
  await bob.page.evaluate(async ({ friendId, currency }) => {
    const { createTransaction } = await import("/dist/js/commands/transaction.js");
    await createTransaction({ friendId, amount: 1, message: "February", currency });
  }, { friendId: C, currency: id });
  const carolAfter = await waitFor(
    async () => {
      const snap = await snapshot(carol);
      return snap.tallies[B]?.[id] === 1 ? snap : null;
    },
    { label: "Carol counts Bob's 1 🧹" }
  );
  assert.deepEqual(carolAfter.definitions[id], BROOM, "Carol got the definition from Bob, never having met Alice");

  // --- 4. Nobody announces a private currency ------------------------------
  await delay(3000);
  const [bobQuiet, carolQuiet] = await Promise.all([snapshot(bob), snapshot(carol)]);
  assert.equal(bobQuiet.shared[A]?.[id], undefined, "Alice doesn't announce her private currency");
  assert.equal(carolQuiet.shared[B]?.[id], undefined, "Bob doesn't announce a currency nobody shares with him");

  // --- 5. A public defined currency is announced -------------------------
  const coffee = await alice.page.evaluate(async ({ definition, friendId }) => {
    const { defineCurrency } = await import("/dist/js/commands/currency.js");
    const { createTransaction } = await import("/dist/js/commands/transaction.js");
    const result = await defineCurrency(definition);
    await createTransaction({ friendId, amount: 1, message: "Monday", currency: result.id });
    return result;
  }, { definition: COFFEE, friendId: B });
  await waitFor(
    async () => ((await snapshot(bob)).shared[A]?.[coffee.id] === 1 ? true : null),
    { label: "Bob learns Alice shares ☕" }
  );
  const bobFinal = await snapshot(bob);
  assert.equal(bobFinal.shared[A]?.[id], undefined, "while 🧹 stays unannounced");
  return { id };
};
