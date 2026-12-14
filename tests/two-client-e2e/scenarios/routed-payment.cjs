/*
Routed payments (TIP-7 version 1, routing TIP-15), with three real clients.

Setup: Alice and Carol are not friends; Bob is friends with both. Every
friendship has a €100 trust limit, so Bob can carry a payment from Alice to
Carol: Alice comes to owe Bob, and Bob comes to owe Carol.

Phases, each building on the tallies the last one left:
  1. Alice pays Carol €30 via Bob. Every tally moves by 30, the payee gets
     the endpoint record with the note, Alice sees "received", no holds stay.
  2. A search for €200 finds no route: Bob's trust with Alice can't carry it.
  3. Two €40 payments compete for Bob's €70 of room: one commits, Bob
     declines the other for capacity, and Alice's cancel releases its hold.
  4. Bob goes offline after passing a €20 proposal on (Carol holds her
     reply until he is gone). Alice and Carol still commit: the ready and
     the commit go straight between them. While Bob is
     away his payment is marked as released (as if his status check had found
     nothing), so the commit he finds on return is a late one: applied, with
     his legs, and flagged.
  5. Carol goes offline after a route to her was found: Bob declines with
     peer_offline, and Alice's payment fails with that reason.
*/

const { ALICE, BOB, CAROL } = require("../fixtures/paired-friends.cjs");

const LIMIT = 10000; // €100 in cents

// Saved at the current data version (5): from an older one, the migration
// rebuilds trust limits from the old euro field and these would be lost.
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

// --- Page-side helpers ------------------------------------------------------

const isOnline = (client, userId) =>
  client.page.evaluate(async (id) => {
    const routing = await import("/dist/js/routing/index.js");
    return Boolean(routing.getRoutingTransport()?.isOnline(id));
  }, userId);

const findRoute = (client, payeeId, amount) =>
  client.page.evaluate(
    async ({ payeeId: id, amount: value }) => {
      const routed = await import("/dist/js/routed/payments.js");
      return routed.findPaymentRoute({ payeeId: id, payeeName: "payee", amount: value, currency: "EUR" });
    },
    { payeeId, amount }
  );

const startPayment = (client, { payeeId, amount, note, route }) =>
  client.page.evaluate(
    async (args) => {
      const routed = await import("/dist/js/routed/payments.js");
      return routed.startRoutedPayment({ ...args, payeeName: "Carol", currency: "EUR" });
    },
    { payeeId, amount, note, route }
  );

// Payments, tallies (cents, + = the friend owes this user), holds and the
// routed log, as this client sees them.
const snapshot = (client) =>
  client.page.evaluate(async () => {
    const { loadState } = await import("/dist/js/app-state.js");
    const { getFriendBalances } = await import("/dist/js/ledger.js");
    const { getHolds } = await import("/dist/js/routed/reservations.js");
    const { getRoutedLog } = await import("/dist/js/routed/log.js");
    const state = await loadState();
    const balances = getFriendBalances(state.ledger, state.user.id);
    const tallies = {};
    const routedRows = {};
    balances.forEach((balance, friendId) => {
      tallies[friendId] = balance.tallies.EUR ?? 0;
      routedRows[friendId] = balance.transactions.filter((tx) => tx.routed).map((tx) => tx.routed);
    });
    return {
      payments: (state.routed_payments || []).map((payment) => ({
        id: payment.id,
        role: payment.role,
        status: payment.status,
        reason: payment.reason || "",
        amount: payment.header.amount,
        received: Boolean(payment.received),
        late: Boolean(payment.late),
        held: payment.held || [],
      })),
      tallies,
      routedRows,
      holds: getHolds(state),
      endpoints: state.ledger
        .filter((entry) => entry.type === "routed_payment")
        .map((entry) => ({ from: entry.from_user_id, to: entry.to_user_id, ...entry.payload })),
      log: getRoutedLog().map((entry) => ({ reason: entry.reason, role: entry.role, stage: entry.stage, text: entry.text })),
    };
  });

// How messages travelled: data channels opened, and envelopes that came
// through the relay instead, per client.
const transportOf = (clients) =>
  Object.fromEntries(
    clients.map((client) => {
      const count = (pattern) => client.consoleEntries.filter((entry) => pattern.test(entry.text)).length;
      return [client.label, { channels_opened: count(/\[WebRTC\] Channel open/), via_relay: count(/Peer envelope received from server/) }];
    })
  );

const paymentOf = (snap, id) => snap.payments.find((payment) => payment.id === id);

// On failure, the clients' routing-related console lines say where it stopped.
const dumpConsoles = (clients) => {
  clients.forEach((client) => {
    const lines = client.consoleEntries
      .filter((entry) => /rout|error|Peer envelope|Sent control|pageerror/i.test(entry.text))
      .slice(-40);
    console.error(`--- ${client.label} console ---`);
    lines.forEach((entry) => console.error(`[${entry.type}] ${entry.text}`));
  });
};

module.exports = {
  name: "routed-payment",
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

const runPhases = async ({ assert, createSeededClient, harness }, clients) => {
  {
    const alice = await createSeededClient({ label: "alice", seed: buildState(ALICE, [BOB]) });
    const bob = await createSeededClient({ label: "bob", seed: buildState(BOB, [ALICE, CAROL]) });
    const carol = await createSeededClient({ label: "carol", seed: buildState(CAROL, [BOB]) });
    clients.push(alice, bob, carol);
    const A = ALICE.publicKeyNpub;
    const B = BOB.publicKeyNpub;
    const C = CAROL.publicKeyNpub;

    await waitFor(
      async () =>
        (await isOnline(alice, B)) &&
        (await isOnline(bob, A)) &&
        (await isOnline(bob, C)) &&
        (await isOnline(carol, B)),
      { label: "everyone online with their friends" }
    );

    // --- 1. Alice pays Carol €30 via Bob ---------------------------------
    const route1 = await findRoute(alice, C, 3000);
    assert.ok(route1, "a route to Carol is found");
    assert.equal(route1.first_hop, B, "the route starts at Bob");
    assert.equal(route1.legs, 2, "Alice → Bob → Carol is two legs");

    const pay1 = await startPayment(alice, { payeeId: C, amount: 3000, note: "lamp", route: route1 });
    assert.ok(pay1?.id, `payment started (${JSON.stringify(pay1)})`);

    await waitFor(
      async () => {
        const snap = await snapshot(alice);
        const payment = paymentOf(snap, pay1.id);
        return payment?.status === "committed" && payment.received ? snap : null;
      },
      { label: "Alice's payment committed and received" }
    );
    const [a1, b1, c1] = await Promise.all([
      waitFor(async () => {
        const snap = await snapshot(alice);
        return snap.tallies[B] === -3000 ? snap : null;
      }, { label: "Alice's tally with Bob" }),
      waitFor(async () => {
        const snap = await snapshot(bob);
        return snap.tallies[A] === 3000 && snap.tallies[C] === -3000 ? snap : null;
      }, { label: "Bob's tallies" }),
      waitFor(async () => {
        const snap = await snapshot(carol);
        return snap.tallies[B] === 3000 ? snap : null;
      }, { label: "Carol's tally with Bob" }),
    ]);
    assert.equal(paymentOf(b1, pay1.id)?.status, "committed", "Bob committed");
    assert.equal(paymentOf(c1, pay1.id)?.status, "committed", "Carol committed");
    for (const [name, snap] of [["Alice", a1], ["Bob", b1], ["Carol", c1]]) {
      assert.equal(snap.holds.length, 0, `${name} holds nothing after the commit`);
    }
    assert.equal(c1.endpoints.length, 1, "Carol has the endpoint record");
    assert.equal(c1.endpoints[0].note, "lamp", "…with the note");
    assert.equal(c1.endpoints[0].payer_name, "Alice", "…naming Alice");
    assert.equal(a1.endpoints.length, 1, "Alice has the endpoint record");
    assert.equal(b1.endpoints.length, 0, "Bob never sees the endpoint record");
    const bobRowWithAlice = b1.routedRows[A]?.[0];
    assert.equal(bobRowWithAlice?.role, "intermediary", "Bob's leg with Alice is an intermediary's");
    assert.equal(bobRowWithAlice?.other_friend_id, C, "…linked to his leg with Carol");
    assert.equal(a1.routedRows[B]?.[0]?.role, "payer", "Alice's leg with Bob shows her payment");
    assert.equal(c1.routedRows[B]?.[0]?.role, "payee", "Carol's leg with Bob shows the payment to her");

    // The friend pages: muted rows, Bob's linking the friend on the other side.
    const rowsOn = async (client, friendId, friendName) => {
      await client.page.evaluate((id) => {
        window.location.hash = `friend/${id}`;
      }, friendId);
      await waitFor(() => client.page.evaluate((name) => document.title === `Tally — ${name}`, friendName), {
        label: `${friendName}'s page`,
      });
      await harness.delay(800); // the previous page slides away
      return waitFor(
        () =>
          client.page.evaluate(() =>
            Array.from(document.querySelectorAll('[data-list="friend-transactions"] li.tx-item--routed')).map(
              (row) => row.innerText.replace(/\s+/g, " ")
            )
          ).then((rows) => (rows.length ? rows : null)),
        { label: "routed rows on the friend page" }
      );
    };
    const bobRows = await rowsOn(bob, A, "Alice");
    assert.match(bobRows[0], /Passed on to Carol/, `Bob's row with Alice links Carol (${bobRows[0]})`);
    const bobLink = await bob.page.getAttribute('[data-list="friend-transactions"] .tx-routed-link', "href");
    assert.equal(bobLink, `#friend/${C}`, "…to Carol's page");
    const bobRowsCarol = await rowsOn(bob, C, "Carol");
    assert.match(bobRowsCarol[0], /Passed on from Alice/, `Bob's row with Carol links Alice (${bobRowsCarol[0]})`);
    const carolRows = await rowsOn(carol, B, "Bob");
    assert.match(carolRows[0], /Paid by Alice via friends — lamp/, `Carol's row names Alice and the note (${carolRows[0]})`);

    // --- 2. No route for €200 --------------------------------------------
    const noRoute = await findRoute(alice, C, 20000);
    assert.equal(noRoute, null, "no route can carry €200");
    const a2 = await snapshot(alice);
    const noRouteEntry = a2.log.find((entry) => entry.reason === "no_route");
    assert.ok(noRouteEntry, "Alice's log records the missing route");
    assert.match(noRouteEntry.text, /asked Bob/, "…and whom she asked");
    assert.ok(a1.log.some((entry) => entry.reason === "route_found"), "Alice's log records the route found");
    // Bob's Logs say why each search stopped or went on.
    const b2 = await waitFor(async () => {
      const snap = await snapshot(bob);
      return snap.log.some((entry) => entry.reason === "cant_enter") ? snap : null;
    }, { label: "Bob's log explains the stopped search" });
    assert.match(
      b2.log.find((entry) => entry.reason === "cant_enter").text,
      /Alice can come to owe you only €70\.00 more \(trust limit €100\.00\)/,
      "…with the trust numbers"
    );
    assert.ok(
      b2.log.some((entry) => entry.reason === "answered" && /friend Carol/.test(entry.text)),
      "Bob's log records answering for Carol"
    );
    // Each device's Logs trace the payment's steps, so a failure on real
    // devices can be followed from one to the next.
    assert.ok(a1.log.some((entry) => entry.reason === "proposed"), "Alice's log: proposal sent");
    assert.ok(a1.log.some((entry) => entry.reason === "ready" && / s after the proposal/.test(entry.text)), "Alice's log: Carol accepted");
    assert.ok(b2.log.some((entry) => entry.reason === "passed_on" && /passed on to Carol/.test(entry.text)), "Bob's log: proposal passed on");
    const c2 = await snapshot(carol);
    const readyEntry = c2.log.find((entry) => entry.reason === "ready_sent");
    assert.ok(readyEntry, "Carol's log: accepted");
    assert.match(readyEntry.text, /Answer sent back via Bob, sent straight to Alice/, "…and both answers went out");

    // --- 3. Two €40 payments compete for Bob's €70 of room -----------------
    const routeA = await findRoute(alice, C, 4000);
    const routeB = await findRoute(alice, C, 4000);
    assert.ok(routeA && routeB, "both searches find a route (searches reserve nothing)");
    const [payA, payB] = await Promise.all([
      startPayment(alice, { payeeId: C, amount: 4000, note: "first", route: routeA }),
      startPayment(alice, { payeeId: C, amount: 4000, note: "second", route: routeB }),
    ]);
    const a3 = await waitFor(
      async () => {
        const snap = await snapshot(alice);
        const statuses = [paymentOf(snap, payA.id)?.status, paymentOf(snap, payB.id)?.status].sort();
        return statuses[0] === "committed" && statuses[1] === "declined" ? snap : null;
      },
      { label: "one payment committed, the other declined" }
    );
    const declined = [paymentOf(a3, payA.id), paymentOf(a3, payB.id)].find((p) => p.status === "declined");
    assert.equal(declined.reason, "insufficient_capacity", "the loser was declined for capacity");
    await waitFor(
      async () => {
        const [sa, sb, sc] = await Promise.all([snapshot(alice), snapshot(bob), snapshot(carol)]);
        return sa.tallies[B] === -7000 &&
          sb.tallies[A] === 7000 &&
          sb.tallies[C] === -7000 &&
          sc.tallies[B] === 7000 &&
          sa.holds.length === 0 &&
          sb.holds.length === 0
          ? true
          : null;
      },
      { label: "tallies moved by one €40 payment, no holds left" }
    );

    // --- 4. Bob offline mid-payment; his commit arrives late --------------
    // Carol holds back her "ready" until Bob is offline, so Bob surely has
    // passed the proposal on, and surely misses the commit.
    await carol.page.evaluate(async () => {
      const routing = await import("/dist/js/routing/index.js");
      const real = routing.getRoutingTransport();
      window.__heldReady = [];
      window.__realTransport = real;
      routing.setRoutingTransport({
        ...real,
        send: async (to, type, payload) => {
          if (type !== "routed_ready") return real.send(to, type, payload);
          window.__heldReady.push(() => real.send(to, type, payload));
          return true;
        },
      });
    });
    const route4 = await findRoute(alice, C, 2000);
    assert.ok(route4, "a route for €20 is found");
    const pay4 = await startPayment(alice, { payeeId: C, amount: 2000, note: "offline", route: route4 });
    await waitFor(
      () => carol.page.evaluate(() => window.__heldReady.length >= 2),
      { label: "Carol has the proposal and holds her ready" }
    );
    await bob.page.evaluate(async () => {
      const { getRealtimeClient } = await import("/dist/js/peer/client.js");
      getRealtimeClient()?.destroy();
    });
    await waitFor(async () => !(await isOnline(alice, B)) && !(await isOnline(carol, B)), {
      label: "Alice and Carol see Bob offline",
    });
    await carol.page.evaluate(async () => {
      const routing = await import("/dist/js/routing/index.js");
      routing.setRoutingTransport(window.__realTransport);
      for (const send of window.__heldReady.splice(0)) await send();
    });
    await waitFor(
      async () => paymentOf(await snapshot(alice), pay4.id)?.status === "committed",
      { label: "Alice commits while Bob is offline" }
    );
    await waitFor(
      async () => paymentOf(await snapshot(carol), pay4.id)?.status === "committed",
      { label: "Carol gets the commit straight from Alice" }
    );
    const b4Before = await snapshot(bob);
    assert.equal(paymentOf(b4Before, pay4.id)?.status, "proposed", "Bob, offline, still holds the payment");
    assert.equal(b4Before.holds.length, 2, "…on both of his edges");

    // As if Bob's status check had found nothing: release what he passed on.
    await bob.page.evaluate(async (paymentId) => {
      const { loadState, persistAndBuildView } = await import("/dist/js/app-state.js");
      const state = await loadState();
      const payment = state.routed_payments.find((candidate) => candidate.id === paymentId);
      payment.status = "expired";
      payment.held = payment.held.filter((hold) => hold.direction === "in");
      await persistAndBuildView(state);
    }, pay4.id);

    await bob.page.evaluate(async () => {
      const { createRealtimeClient } = await import("/dist/js/peer/client.js");
      createRealtimeClient();
    });
    const b4 = await waitFor(
      async () => {
        const snap = await snapshot(bob);
        return paymentOf(snap, pay4.id)?.status === "committed" ? snap : null;
      },
      { label: "Bob applies the commit on his return" }
    );
    assert.equal(paymentOf(b4, pay4.id).late, true, "the commit is flagged late");
    assert.ok(b4.log.some((entry) => entry.reason === "late"), "Bob's log records the late commit");
    assert.equal(b4.tallies[A], 9000, "Bob is owed €90 by Alice");
    assert.equal(b4.tallies[C], -9000, "Bob owes Carol €90");
    assert.equal(b4.holds.length, 0, "Bob holds nothing");

    // --- 5. Carol offline after the route was found ----------------------
    await waitFor(async () => (await isOnline(alice, B)) && (await isOnline(bob, C)), {
      label: "Bob back online with both friends",
    });
    const route5 = await findRoute(alice, C, 500);
    assert.ok(route5, "a route for €5 is found");
    await carol.page.evaluate(async () => {
      const { getRealtimeClient } = await import("/dist/js/peer/client.js");
      getRealtimeClient()?.destroy();
    });
    await waitFor(async () => !(await isOnline(bob, C)), { label: "Bob sees Carol offline" });
    const pay5 = await startPayment(alice, { payeeId: C, amount: 500, note: "gone", route: route5 });
    const a5 = await waitFor(
      async () => {
        const snap = await snapshot(alice);
        return paymentOf(snap, pay5.id)?.status === "declined" ? snap : null;
      },
      { label: "Alice's payment declined" }
    );
    assert.equal(paymentOf(a5, pay5.id).reason, "peer_offline", "declined because Carol was offline");
    assert.ok(
      a5.log.some((entry) => entry.reason === "peer_offline" && entry.role === "payer"),
      "Alice's log says why"
    );
    await harness.delay(500);
    const b5 = await snapshot(bob);
    assert.equal(b5.holds.length, 0, "Bob holds nothing after the decline");
    assert.equal(b5.tallies[A], 9000, "a declined payment moves no tally");

    return {
      payments: a5.payments.map((payment) => `${payment.amount} ${payment.status} ${payment.reason}`),
      transport: transportOf([alice, bob, carol]),
    };
  }
};
