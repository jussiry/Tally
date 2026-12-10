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
check("euros written as version 1", moneyPayload(1250, "EUR"), { amount_eur: 12.5 });
check("other currencies only as version 2", moneyPayload(1250, "USD"), { v: 2, amount: 1250, currency: "USD" });
check("euro limit as version 1", limitPayload(5000, "EUR", "credit_limit_eur", "trust_limit"), { credit_limit_eur: 50 });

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

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
