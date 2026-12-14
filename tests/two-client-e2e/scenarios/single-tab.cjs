/*
One active Tally tab per browser (ui-modules/components/tab-lock.js).

Two tabs in one browser share the data and the device id, so only one may
run Tally. This scenario opens a second tab next to a running one and checks:
  1. The second tab shows "Tally is open in another tab" and starts nothing.
  2. "Use here" makes it the active tab; the first tab reloads into the notice.
  3. Closing the active tab lets the waiting tab start by itself.
*/

const { ALICE, BOB } = require("../fixtures/paired-friends.cjs");

const seed = {
  model_version: 5,
  user: {
    id: ALICE.publicKeyNpub,
    name: ALICE.name,
    public_key: ALICE.publicKeyNpub,
    public_key_hex: ALICE.publicKeyHex,
    private_key: ALICE.privateKeyNsec,
    private_key_hex: ALICE.privateKeyHex,
    friends: [
      { person_id: BOB.publicKeyNpub, person_name: BOB.name, friendship_status: "accepted", last_synced_at: "" },
    ],
  },
  contacts: {},
  ledger: [],
  outbox: [],
  processed_peer_message_ids: [],
};

const NOTICE = ".tab-lock";
const NAV = 'nav [data-page="friends"]';

// Whether the app started in this tab: its realtime client set the routing
// transport, which nothing does before the tab is active.
const isRunning = (page) =>
  page.evaluate(async () => {
    const routing = await import("/dist/js/routing/index.js");
    return Boolean(routing.getRoutingTransport());
  });

module.exports = {
  name: "single-tab",
  run: async ({ assert, createSeededClient, harness }) => {
    const first = await createSeededClient({ label: "alice", seed, hash: "friends" });
    const firstPage = first.page;
    assert.equal(await firstPage.locator(NOTICE).count(), 0, "the first tab runs Tally");

    // 1. A second tab in the same browser waits.
    const second = await first.context.newPage();
    await second.goto(`${harness.baseUrl}/#friends`, { waitUntil: "domcontentloaded" });
    await second.waitForSelector(NOTICE, { timeout: harness.waitMs });
    assert.match(await second.locator(NOTICE).innerText(), /Tally is open in another tab/);
    await harness.delay(1000);
    assert.equal(await isRunning(second), false, "the second tab starts nothing");

    // 2. "Use here" moves Tally to the second tab; the first shows the notice.
    await second.click(".tab-lock-use-here");
    await second.waitForSelector(NOTICE, { state: "detached", timeout: harness.waitMs });
    await second.waitForFunction(
      async () => Boolean((await import("/dist/js/routing/index.js")).getRoutingTransport()),
      null,
      { timeout: harness.waitMs }
    );
    await firstPage.waitForSelector(NOTICE, { timeout: harness.waitMs });
    assert.equal(await isRunning(firstPage), false, "the first tab stopped (reloaded into the notice)");

    // 3. Closing the active tab lets the waiting one start by itself.
    await second.close();
    await firstPage.waitForSelector(NOTICE, { state: "detached", timeout: harness.waitMs });
    await firstPage.waitForSelector(NAV, { timeout: harness.waitMs });
    await firstPage.waitForFunction(
      async () => Boolean((await import("/dist/js/routing/index.js")).getRoutingTransport()),
      null,
      { timeout: harness.waitMs }
    );

    return { notice: "shown", useHere: "moved", closeActive: "waiting tab started" };
  },
};
