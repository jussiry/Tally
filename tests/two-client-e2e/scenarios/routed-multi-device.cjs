/*
Routed payments (TIP-7, routing TIP-15) when users run several devices at
once: Alice, Bob and Carol each have two devices online.

A search or a payment lives on the one device that started or signed it,
while a friend's message used to reach just one device of the user (the
first open WebRTC channel). A reply then landed on the wrong device: a
search from Alice's second device found no route, and a device that didn't
know the route declined the payment. This scenario proves every role works
from any device:
  1. Alice pays Carol €2 four times, from each of her devices in turn, with
     Bob in between on two devices and Carol receiving on two.
  2. Carol pays Alice €1 four times, from each of her devices in turn.
Every payment commits, and each user's two devices end with the same tallies
(Alice owes Bob €4, Bob owes Carol €4).
*/

const { ALICE, BOB, CAROL } = require("../fixtures/paired-friends.cjs");

const LIMIT = 10000;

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
      trust_limits: { EUR: LIMIT },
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate, { timeoutMs = 30000, intervalMs = 250, label = "condition" } = {}) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}; last value: ${JSON.stringify(last)}`);
};

const isOnline = (client, userId) =>
  client.page.evaluate(async (id) => {
    const routing = await import("/dist/js/routing/index.js");
    return Boolean(routing.getRoutingTransport()?.isOnline(id));
  }, userId);

const hasOtherDevice = (client) =>
  client.page.evaluate(async () => {
    const routing = await import("/dist/js/routing/index.js");
    return Boolean(routing.getRoutingTransport()?.hasOtherOwnDevice?.());
  });

// Search and pay in one go, as the Record page does; resolves to the outcome.
const payVia = async (client, payeeId, amount) => {
  const result = await client.page.evaluate(
    async ({ payeeId: id, amount: value }) => {
      const routed = await import("/dist/js/routed/payments.js");
      const route = await routed.findPaymentRoute({ payeeId: id, payeeName: "payee", amount: value, currency: "EUR" });
      if (!route) return { id: "", status: "no route" };
      return routed.startRoutedPayment({ payeeId: id, payeeName: "payee", amount: value, currency: "EUR", note: "multi", route });
    },
    { payeeId, amount }
  );
  if (!result?.id) return result?.status || "not started";
  const payment = await waitFor(
    async () => {
      const view = await client.page.evaluate(async (id) => {
        const routed = await import("/dist/js/routed/payments.js");
        return routed.getRoutedPayment(id);
      }, result.id);
      return view && view.status !== "proposed" ? view : null;
    },
    { label: `payment ${result.id} settled` }
  );
  return `${payment.status}${payment.reason ? ` ${payment.reason}` : ""}`;
};

const talliesOf = (client) =>
  client.page.evaluate(async () => {
    const { loadState } = await import("/dist/js/app-state.js");
    const { getFriendBalances } = await import("/dist/js/ledger.js");
    const state = await loadState();
    const tallies = {};
    getFriendBalances(state.ledger, state.user.id).forEach((balance, friendId) => {
      tallies[friendId] = balance.tallies.EUR ?? 0;
    });
    return tallies;
  });

module.exports = {
  name: "routed-multi-device",
  run: async ({ assert, createSeededClient }) => {
    const A = ALICE.publicKeyNpub;
    const B = BOB.publicKeyNpub;
    const C = CAROL.publicKeyNpub;
    const alice = [
      await createSeededClient({ label: "alice", seed: buildState(ALICE, [BOB]) }),
      await createSeededClient({ label: "alice2", seed: buildState(ALICE, [BOB]) }),
    ];
    const bob = [
      await createSeededClient({ label: "bob", seed: buildState(BOB, [ALICE, CAROL]) }),
      await createSeededClient({ label: "bob2", seed: buildState(BOB, [ALICE, CAROL]) }),
    ];
    const carol = [
      await createSeededClient({ label: "carol", seed: buildState(CAROL, [BOB]) }),
      await createSeededClient({ label: "carol2", seed: buildState(CAROL, [BOB]) }),
    ];
    const everyone = [...alice, ...bob, ...carol];

    await waitFor(
      async () => {
        for (const client of everyone) if (!(await hasOtherDevice(client))) return false;
        for (const client of [...alice, ...carol]) if (!(await isOnline(client, B))) return false;
        for (const client of bob) if (!(await isOnline(client, A)) || !(await isOnline(client, C))) return false;
        return true;
      },
      { label: "every device online, with its twin and its friends" }
    );
    // Let the friend channels settle, so each device's messages can go
    // through a channel to just one of a friend's devices, as on real devices.
    await sleep(3000);

    const aliceToCarol = [];
    for (let round = 0; round < 4; round += 1) {
      const payer = alice[round % 2];
      aliceToCarol.push(`${payer.label}: ${await payVia(payer, C, 200)}`);
    }
    const carolToAlice = [];
    for (let round = 0; round < 4; round += 1) {
      const payer = carol[round % 2];
      carolToAlice.push(`${payer.label}: ${await payVia(payer, A, 100)}`);
    }
    for (const line of [...aliceToCarol, ...carolToAlice]) {
      assert.match(line, /: committed$/, `every payment commits from any device (${line})`);
    }

    // Each user's devices agree, once their own sync has caught up.
    const expect = [
      [alice, { [B]: -400 }],
      [bob, { [A]: 400, [C]: -400 }],
      [carol, { [B]: 400 }],
    ];
    for (const [devices, tallies] of expect) {
      for (const device of devices) {
        await waitFor(
          async () => {
            const actual = await talliesOf(device);
            return Object.entries(tallies).every(([friend, value]) => actual[friend] === value) ? actual : null;
          },
          { label: `${device.label}'s tallies` }
        );
      }
    }

    return { aliceToCarol, carolToAlice };
  },
};
