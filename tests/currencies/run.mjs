/*
TIP-11 Part 1: money units, record versions, balances from the ledger, and the
v5 storage migration (run against the built app/dist — run `npm run build`
first if sources changed).

Amounts are whole smallest units with a currency. Version 1 records (euro
decimals in `*_eur` fields) are upcast on read; version 2 records are read as
they are, and carry no `*_eur` field so an app from before TIP-11 drops them.
A friend's tally is a function of the set of records: the same whatever order
they arrived in, each transaction counted once, unknown currencies nowhere.

Usage: node tests/currencies/run.mjs   (or: npm run test:currencies)
*/

const { formatAmount, fromMinor, moneyPayload, limitPayload, toMinor } = await import(
  "../../app/dist/js/money.js"
);
const { upcastPayload } = await import("../../app/dist/js/record-versions.js");
const { getFriendBalances, getOpenPaymentRequests, hasValidLedgerValues } = await import(
  "../../app/dist/js/ledger.js"
);
const { migrateAppState } = await import("../../app/dist/js/storage/migrations.js");

let failures = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : ` (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
};

// --- Units and formatting -------------------------------------------------

check("12.5 € is 1250 cents", toMinor(12.5, "EUR"), 1250);
check("12.345 € rounds to 1235, not 1234", toMinor(12.345, "EUR"), 1235);
check("1.005 € rounds to 101", toMinor(1.005, "EUR"), 101);
check("string amount", toMinor("7.10", "EUR"), 710);
check("yen have no decimals", toMinor(150, "JPY"), 150);
check("not a number is NaN", Number.isNaN(toMinor("abc", "EUR")), true);
check("null is NaN", Number.isNaN(toMinor(null, "EUR")), true);
check("cents back to euros", fromMinor(1250, "EUR"), 12.5);
// The euro output is the same as the euro-only helpers it replaced.
check("plain", formatAmount(-1250, "EUR"), "€12.50");
check("signed +", formatAmount(1250, "EUR", "signed"), "+€12.50");
check("signed 0", formatAmount(0, "EUR", "signed"), "+€0.00");
check("signed −", formatAmount(-1250, "EUR", "signed"), "−€12.50");
check("net +", formatAmount(1250, "EUR", "net"), "€12.50");
check("net −", formatAmount(-1250, "EUR", "net"), "−€12.50");
check("symbol after", formatAmount(4200, "SEK"), "42.00 kr");
check("gold ounces", formatAmount(500, "XAU"), "0.500 🥇");
check("bitcoin in satoshis", formatAmount(150000, "BTC"), "₿0.00150000");
check("one satoshi in ksat", formatAmount(1, "KSAT"), "0.001 ksat");
check("ksat typed", toMinor("12.5", "KSAT"), 12500);
check("timebank hour", formatAmount(150, "HOUR"), "1.50 h");
check("HOUR as version 2", moneyPayload(25, "HOUR"), { v: 2, amount: 25, currency: "HOUR" });
check("won have no decimals", formatAmount(5000, "KRW"), "₩5000");
check("euros written as version 2", moneyPayload(1250, "EUR"), { v: 2, amount: 1250, currency: "EUR" });
check("other currencies as version 2", moneyPayload(1250, "USD"), { v: 2, amount: 1250, currency: "USD" });
check("euro limit as version 2", limitPayload(5000, "EUR", "trust_limit"), { v: 2, trust_limit: { amount: 5000, currency: "EUR" } });

// --- Upcasting ------------------------------------------------------------

check(
  "v1 transaction",
  upcastPayload("transaction_created", { transaction_id: "t", amount_eur: 12.5, note: "x" }),
  { transaction_id: "t", note: "x", v: 2, amount: 1250, currency: "EUR" }
);
check(
  "v1 limit suggestion",
  upcastPayload("credit_limit_suggestion", { credit_limit_eur: 50 }),
  { v: 2, trust_limit: { amount: 5000, currency: "EUR" } }
);
check(
  "v1 friend request without a limit",
  upcastPayload("friend_request", { requester_name: "Bob" }),
  { requester_name: "Bob", v: 2 }
);
check(
  "v1 default",
  upcastPayload("friendship_default", { tally_eur: -20, note: "" }),
  { note: "", v: 2, tallies: [{ amount: -2000, currency: "EUR" }] }
);
const v2 = { v: 2, amount: 200, currency: "cur_" + "a".repeat(64) };
check("v2 read as it is", upcastPayload("transaction_created", v2), v2);
check("unknown version unreadable", upcastPayload("transaction_created", { v: 3, amount: 1 }), null);

// --- Value rules on both versions -------------------------------------------

const valid = (type, payload) => hasValidLedgerValues({ type, payload });
check("v1 transaction accepted", valid("transaction_created", { amount_eur: 5 }), true);
check("v2 transaction accepted", valid("transaction_created", { v: 2, amount: 500, currency: "EUR" }), true);
check("v2 zero rejected", valid("transaction_created", { v: 2, amount: 0, currency: "EUR" }), false);
check("v2 fraction rejected", valid("transaction_created", { v: 2, amount: 1.5, currency: "EUR" }), false);
check("v2 without currency rejected", valid("transaction_created", { v: 2, amount: 500 }), false);
check("v2 bad currency rejected", valid("transaction_created", { v: 2, amount: 500, currency: "euro" }), false);
check("v2 KSAT accepted", valid("transaction_created", { v: 2, amount: 1, currency: "KSAT" }), true);
check("v2 HOUR accepted", valid("transaction_created", { v: 2, amount: 25, currency: "HOUR" }), true);
check("v2 defined currency accepted", valid("payment_request", v2), true);
check("v2 limit accepted", valid("credit_limit_suggestion", { v: 2, trust_limit: { amount: 0, currency: "EUR" } }), true);
check("v2 negative limit rejected", valid("credit_limit_suggestion", { v: 2, trust_limit: { amount: -1, currency: "EUR" } }), false);
check("v2 default with no tallies accepted", valid("friendship_default", { v: 2, tallies: [] }), true);
check("unknown version rejected", valid("name_changed", { v: 3, name: "x" }), false);
// What an app from before TIP-11 sees in a version 2 record: no amount_eur,
// so its own value rule fails and it drops the record.
check("v2 carries no amount_eur", "amount_eur" in moneyPayload(200, "USD"), false);
check("v2 euros carry no amount_eur", "amount_eur" in moneyPayload(200, "EUR"), false);
check("v2 euro transaction accepted", valid("transaction_created", { transaction_id: "t", ...moneyPayload(500, "EUR") }), true);
check("v2 euro limit accepted", valid("credit_limit_suggestion", limitPayload(5000, "EUR", "trust_limit")), true);
check("v2 zero accept limit accepted", valid("friend_accept", { accepter_name: "B", ...limitPayload(0, "EUR", "trust_limit") }), true);

// --- Balances ---------------------------------------------------------------

const ME = "npub_me";
const BOB = "npub_bob";
const CAROL = "npub_carol";
let n = 0;
const tx = (from, to, payload, day = 1) => ({
  id: `m${++n}`,
  type: "transaction_created",
  from_user_id: from,
  to_user_id: to,
  timestamp: `2026-11-${String(day).padStart(2, "0")}T12:00:00.000Z`,
  originated_at: `2026-11-${String(day).padStart(2, "0")}T12:00:00.000Z`,
  payload,
});

const ledger = [
  tx(BOB, ME, { transaction_id: "a", amount_eur: 0.1 }, 1),
  tx(BOB, ME, { transaction_id: "b", amount_eur: 0.2 }, 2),
  tx(ME, BOB, { transaction_id: "c", amount_eur: 0.3 }, 3),
  // The same transaction again under another message id: counted once.
  tx(BOB, ME, { transaction_id: "b", amount_eur: 0.2 }, 4),
  tx(ME, CAROL, { transaction_id: "d", v: 2, amount: 300, currency: "USD" }, 5),
  tx(CAROL, ME, { transaction_id: "e", amount_eur: 12 }, 6),
  // A currency this app doesn't know: kept, counted nowhere.
  tx(CAROL, ME, { transaction_id: "f", ...v2 }, 7),
];

const summary = (balances) =>
  [...balances.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([friend, balance]) => [friend, sorted(balance.tallies), balance.transactions.map((t) => t.id)]);

const balances = getFriendBalances(ledger, ME);
check("0.1 + 0.2 − 0.3 is exactly zero", balances.get(BOB).tallies, { EUR: 0 });
check("Bob's records, newest first, once each", balances.get(BOB).transactions.map((t) => [t.id, t.amount]), [
  ["c", -30],
  ["b", 20],
  ["a", 10],
]);
const sorted = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)));
check("per currency, unknown left out", sorted(balances.get(CAROL).tallies), { EUR: 1200, USD: -300 });

const shuffled = [...ledger].reverse();
shuffled.push(shuffled.shift());
check("order of arrival doesn't matter", summary(getFriendBalances(shuffled, ME)), summary(balances));

// --- Readers see version 2 ---------------------------------------------------

const requests = getOpenPaymentRequests(
  [{ ...tx(BOB, ME, {}), type: "payment_request", payload: { request_id: "r", amount_eur: 12, note: "" } }],
  ME
);
check("open request in cents", requests.get(BOB).map((r) => [r.amount, r.currency]), [[1200, "EUR"]]);

// --- Storage migration v5 ----------------------------------------------------

const migrated = migrateAppState({
  model_version: 4,
  user: {
    id: ME,
    friends: [
      {
        person_id: BOB,
        debt_eur: 42,
        trust_credit_limit_eur: 200,
        pending_credit_limit_eur: 250.5,
        pending_credit_limit_is_incoming: true,
        recent_transactions: [{ id: "x", amount_eur: 42 }],
      },
      { person_id: CAROL, debt_eur: 0, trust_credit_limit_eur: 0, pending_credit_limit_eur: null },
    ],
  },
  contacts: { [BOB]: { friends: [{ person_id: ME, trust_credit_limit_eur: 10 }] } },
  ledger: [],
});
const [bob, carol] = migrated.state.user.friends;
check("migrated to v5", migrated.state.model_version, 5);
check("limit in cents under EUR", bob.trust_limits, { EUR: 20000 });
check("pending limit kept", bob.pending_trust_limits, { EUR: { amount: 25050, is_incoming: true } });
check("stored tally and records dropped", ["debt_eur", "recent_transactions", "trust_credit_limit_eur"].filter((k) => k in bob), []);
check("no limit is none", [carol.trust_limits, carol.pending_trust_limits], [{}, {}]);
check("contact back links too", migrated.state.contacts[BOB].friends[0].trust_limits, { EUR: 1000 });
// Bob's stored €42 has no records behind it in this ledger: the tally
// changes, and the user is told with both figures. Carol's 0 matches.
check("a changed tally is noted", migrated.notes, [
  "npub_bob: the tally was €42.00, the records on this device add up to €0.00",
]);

// --- The currency chooser's order (Part 2) -----------------------------------

const { orderCurrencies, friendCurrencies, currenciesWithTally } = await import(
  "../../app/dist/js/utils/currency-order.js"
);
const { getMySharedCurrencies, applySharedCurrencies, countSharedCurrencies } = await import(
  "../../app/dist/js/currency-sharing.js"
);
const { encodePayUri, parseIouUri } = await import("../../app/dist/js/utils/qr-uri.js");

const presets = orderCurrencies();
check("presets first, in their set order", presets.slice(0, 7), ["EUR", "USD", "HOUR", "KSAT", "BTC", "XAU", "XAG"]);
check("then the other fiat currencies by code", presets.slice(7, 10), ["AUD", "BRL", "CAD"]);
check("every standard currency once", new Set(presets).size, presets.length);
check(
  "tallies first, largest in whole units (€50 before ₿0.001 = 100 000 sat)",
  currenciesWithTally({ BTC: { total: 100000, gross: 100000 }, EUR: { total: -5000, gross: 5000 } }),
  ["EUR", "BTC"]
);
check(
  "a tally that nets to zero still counts, after net ones",
  currenciesWithTally({ USD: { total: 0, gross: 2000 }, SEK: { total: 100, gross: 100 } }),
  ["SEK", "USD"]
);
check(
  "then currencies friends share, most shared first",
  orderCurrencies({ tallies: { USD: { total: 100, gross: 100 } }, shared: { HOUR: 1, KSAT: 3, USD: 5 } }).slice(0, 4),
  ["USD", "KSAT", "HOUR", "EUR"]
);
check(
  "the sentence's currencies come before everything",
  orderCurrencies({ tallies: { USD: { total: 100, gross: 100 } }, first: ["XAU"] }).slice(0, 3),
  ["XAU", "USD", "EUR"]
);
check("unknown currencies are left out", orderCurrencies({ first: ["ZZZ"] })[0], "EUR");
check(
  "a friend's currencies: tallies by size, then what they share",
  friendCurrencies({ EUR: -200, HOUR: 300, USD: 0 }, { USD: 2, EUR: 1 }),
  ["HOUR", "EUR", "USD"]
);

const shareState = {
  user: {
    id: "me",
    friends: [
      { person_id: "bob", friendship_status: "accepted" },
      { person_id: "carol", friendship_status: "accepted" },
      { person_id: "dave", friendship_status: "pending_incoming" },
    ],
  },
  friend_currencies: {},
};
const shareLedger = [
  tx("bob", "me", { transaction_id: "t1", amount_eur: 10 }),
  // Carol's euros net to zero: nothing to share.
  tx("carol", "me", { transaction_id: "t2", amount_eur: 5 }),
  tx("me", "carol", { transaction_id: "t3", amount_eur: 5 }),
  tx("bob", "me", { transaction_id: "t4", v: 2, amount: 300, currency: "HOUR" }),
  // Dave isn't an accepted friend.
  tx("dave", "me", { transaction_id: "t5", amount_eur: 9 }),
];
check(
  "shared: currencies with a non-zero balance, counted per accepted friend",
  Object.fromEntries(Object.entries(getMySharedCurrencies(shareLedger, "me", shareState.user.friends)).sort()),
  { EUR: 1, HOUR: 1 }
);
check("a friend's list is stored", applySharedCurrencies(shareState, "bob", { currencies: { EUR: 3, HOUR: 1 } }), true);
check("the same list again changes nothing", applySharedCurrencies(shareState, "bob", { currencies: { HOUR: 1, EUR: 3 } }), false);
check("bad codes and counts are dropped", (applySharedCurrencies(shareState, "carol", { currencies: { usd: 2, KSAT: -1, BTC: 1.5, SEK: 2 } }), shareState.friend_currencies.carol), { SEK: 2 });
check("a pending friend's list is ignored", applySharedCurrencies(shareState, "dave", { currencies: { EUR: 1 } }), false);
check(
  "how many friends share each",
  countSharedCurrencies(shareState.friend_currencies, new Set(["bob", "carol"])),
  { EUR: 1, HOUR: 1, SEK: 1 }
);
check("an empty list forgets the friend's", (applySharedCurrencies(shareState, "carol", { currencies: {} }), "carol" in shareState.friend_currencies), false);

check("a pay code in euros has no currency", encodePayUri("npub1x", 5, "tea").includes("currency"), false);
check("a pay code in hours names it", parseIouUri(encodePayUri("npub1x", 1.5, "help", { currency: "HOUR" })).currency, "HOUR");
check("an old pay code reads as euros", parseIouUri("iou://pay?key=npub1x&amount=5").currency, "EUR");
check("a malformed currency reads as euros", parseIouUri("iou://pay?key=npub1x&amount=5&currency=<b>").currency, "EUR");

// --- Defined currencies (TIP-11 §Identity) --------------------------------

const defs = await import("../../app/dist/js/currency-definitions.js");
const money = await import("../../app/dist/js/money.js");
const sharing = await import("../../app/dist/js/currency-sharing.js");

const { encodeClaimLink, parseClaimHash } = await import("../../app/dist/js/utils/claim-link.js");

const hour = { symbol: "h", decimals: 2, meaning: "One hour of any work. All hours are equal." };
const hourId = await defs.currencyIdOf(hour);
check("an id is cur_ and a sha-256", /^cur_[0-9a-f]{64}$/.test(hourId), true);
check(
  "spacing and Unicode composition don't change the id",
  await defs.currencyIdOf({ symbol: " h ", decimals: 2, meaning: "One  hour of any work.\nAll hours are equal. " }),
  hourId
);
check("é composed or not is one currency", await defs.currencyIdOf({ ...hour, meaning: "Caf\u00e9" }), await defs.currencyIdOf({ ...hour, meaning: "Cafe\u0301" }));
check("decimals are part of the id", (await defs.currencyIdOf({ ...hour, decimals: 0 })) === hourId, false);
check("an emoji is one character", defs.countGraphemes("👨‍👩‍👧"), 1);
check("a family emoji fits the symbol", defs.definitionProblem(defs.normalizeDefinition({ ...hour, symbol: "👨‍👩‍👧" })), null);
check("five characters is too long", defs.definitionProblem(defs.normalizeDefinition({ ...hour, symbol: "hours" })) !== null, true);
check("no symbol", defs.definitionProblem(defs.normalizeDefinition({ ...hour, symbol: "  " })), "Give the currency a symbol.");
check("no meaning", defs.definitionProblem(defs.normalizeDefinition({ ...hour, meaning: "" })), "Say what one unit is.");
check("nine decimals", defs.definitionProblem(defs.normalizeDefinition({ ...hour, decimals: 9 })), "Choose the smallest step.");
check("501 characters", defs.definitionProblem(defs.normalizeDefinition({ ...hour, meaning: "x".repeat(501) })) !== null, true);
check("a definition verifies against its id", await defs.verifyDefinition(hourId, hour), defs.normalizeDefinition(hour));
check("a changed meaning doesn't", await defs.verifyDefinition(hourId, { ...hour, meaning: "One hour of my work." }), null);
check(
  "handed-over definitions are keyed by their own hash, bad ones dropped",
  Object.keys(await defs.verifyDefinitions([hour, { symbol: "", decimals: 2, meaning: "x" }, "junk"])),
  [hourId]
);
check("similar meanings", defs.meaningSimilarity("One hour of any work", "an hour of any work, all equal") > 0.4, true);
check("different meanings", defs.meaningSimilarity("One hour of any work", "a litre of milk") < 0.2, true);
check("a short name matches a long meaning", defs.meaningSimilarity("One hour of work.", "Timebank hour"), 0.5);
check("plurals count as the same word", defs.meaningSimilarity("Cookies", "One home-baked cookie."), 1);
check("filler words don't match", defs.meaningSimilarity("One unit of the thing", "One unit of something else"), 0);

money.registerDefinedCurrencies({ [hourId]: defs.normalizeDefinition(hour) });
check("a defined currency is known once registered", money.isKnownCurrency(hourId), true);
check("its symbol goes after the number", money.formatAmount(250, hourId), "2.50 h");
check("its name is the first sentence", money.getCurrency(hourId).name, "One hour of any work.");
check("an unknown defined currency shows the currency sign", money.formatAmount(250, `cur_${"0".repeat(64)}`), "2.50 ¤");
check("v2 records in it are valid", valid("transaction_created", { transaction_id: "t", ...moneyPayload(250, hourId) }), true);
check("your own unused defined currencies come after shared, before the presets", orderCurrencies({ shared: { USD: 2 }, defined: [hourId] }).slice(0, 3), ["USD", hourId, "EUR"]);

check("private is part of the id", (await defs.currencyIdOf({ ...hour, private: true })) === hourId, false);
check("private: false is the same as leaving it out", await defs.currencyIdOf({ ...hour, private: false }), hourId);
check("a private definition keeps the flag", defs.normalizeDefinition({ ...hour, private: true }).private, true);
check("a public one has no flag at all", "private" in defs.normalizeDefinition({ ...hour, private: "yes" }), false);

// --- Privacy and self entries (TIP-11 §Sharing) -----------------------------

const defined = (id, currency, definition, from = "me") => ({
  id, type: "currency_defined", from_user_id: from, to_user_id: from, payload: { currency, definition },
});
const selfLedger = [defined("s1", hourId, hour), defined("s2", hourId, hour, "bob")];
check("a currency_defined entry carries the definition", sharing.getSelfDefinitions(selfLedger, "me").map(({ id }) => id), [hourId]);
check("currency_defined passes the value rules", valid("currency_defined", { currency: hourId, definition: hour }), true);
check("…only for a defined currency", valid("currency_defined", { currency: "EUR", definition: hour }), false);
const broom = { symbol: "🧹", decimals: 0, meaning: "Cleaning the flat once.", private: true };
const otherId = await defs.currencyIdOf(broom);
// Known here, so its records count in tallies.
money.addDefinedCurrencies({ [otherId]: defs.normalizeDefinition(broom) });
const known = { [hourId]: defs.normalizeDefinition(hour), [otherId]: defs.normalizeDefinition(broom) };
check("a standard currency is shared", sharing.isCurrencyShared("EUR", known), true);
check("a public defined one is shared", sharing.isCurrencyShared(hourId, known), true);
check("a private one never is", sharing.isCurrencyShared(otherId, known), false);
check("nor one whose definition hasn't arrived", sharing.isCurrencyShared(`cur_${"1".repeat(64)}`, known), false);
const privacyLedger = [
  tx("bob", "me", { transaction_id: "p1", ...moneyPayload(3, otherId) }),
  tx("bob", "me", { transaction_id: "p2", ...moneyPayload(500, "USD") }),
  tx("bob", "me", { transaction_id: "p3", ...moneyPayload(200, hourId) }),
];
check(
  "a private currency isn't announced, a public defined one is",
  sharing.getMySharedCurrencies(privacyLedger, "me", shareState.user.friends, known),
  { USD: 1, [hourId]: 1 }
);
check("defined currencies named in records", [...sharing.definedCurrenciesIn(privacyLedger)].sort(), [otherId, hourId].sort());
check(
  "a friend is given the definitions in your records with them",
  Object.keys(sharing.definitionsFor({ scope: "friend", entries: privacyLedger.slice(0, 2), definitions: { [otherId]: {}, [hourId]: {} } })),
  [otherId]
);
check(
  "your own device is given all of them",
  Object.keys(sharing.definitionsFor({ scope: "self", entries: [], definitions: { [otherId]: {}, [hourId]: {} } })).length,
  2
);

// --- Links in a currency (TIP-4) --------------------------------------------

const linkBase = { direction: "request", claimId: "c1", key: "npub1abc", secret: "s".repeat(43) };
const euroLink = parseClaimHash(new URL(encodeClaimLink("https://t", { ...linkBase, amount: 5 })).hash);
check("a euro link names no currency and reads as euros", euroLink.currency, "EUR");
const hourLink = parseClaimHash(
  new URL(encodeClaimLink("https://t", { ...linkBase, amount: 1.5, currency: hourId, definition: hour })).hash
);
check("a link in a defined currency names it", hourLink.currency, hourId);
check("…and carries its definition", hourLink.definition, hour);

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
