/*
The Record page's routed mode (TIP-7): paying someone who isn't a friend,
through a route of friends.

The page enters it when the person paid isn't an accepted friend: scanned
from their QR code, or opened as `#record/<their key>`. "Pay Dave" then
does it all: asks routing (TIP-15) for a route with enough trust for the
amount and, as soon as one is found, pays along it. Waiting for the payer to
confirm the route would only give the route time to fall apart; a step to
confirm may come back with fees, which aren't known before the route is.

Below the button, a list of lines follows the payment: the search, the route
found (how many hops, after asking how many friends), and the result. The
payment itself runs in js/routed/payments.js.

The app redraws the open page on every data change, and a payment changes
data at each step. So what is under way lives here, outside the page
(`current`), and each drawing of the page attaches to it: the payee, amount,
note, lines and payment survive, until the user leaves the page.
@category ui
*/

import { createRoutedPayment, findRoutedPaymentRoute } from "../../js/commands/transaction.js";
import { describeRoutedReason, getRoutedPayment, subscribeRoutedPayments } from "../../js/routed/payments.js";
import { formatAmount, HOME_CURRENCY, toMinor } from "../../js/money.js";

const firstName = (name) => (name || "").split(/\s+/)[0] || name || "them";

/**
 * The routed payment being prepared or made on the open Record page.
 * @type {null | {
 *   payee: { id: string, name: string },
 *   amount: string, note: string,
 *   busy: boolean, paymentId: string, firstHop: string, done: boolean,
 *   label: string, lines: { key: string, text: string, variant: string }[],
 * }}
 */
let current = null;
/** The drawing of the page `current` shows in. */
let view = null;

if (typeof window !== "undefined") {
  window.addEventListener("hashchange", () => {
    current = null;
  });
}

const payLabel = (payee) => `Pay ${firstName(payee.name)}`;

const blank = (payee) => ({
  payee,
  amount: "",
  note: "",
  busy: false,
  paymentId: "",
  firstHop: "",
  done: false,
  label: payLabel(payee),
  lines: [],
});

const paint = () => {
  if (!view || !current) return;
  if (view.submitLabelEl) view.submitLabelEl.textContent = current.label;
  if (view.statusEl) {
    view.statusEl.replaceChildren(
      ...current.lines.map((line) => {
        const item = document.createElement("li");
        item.textContent = line.text;
        if (line.variant) item.dataset.variant = line.variant;
        return item;
      })
    );
    view.statusEl.hidden = current.lines.length === 0;
  }
};

const update = (changes) => {
  if (!current) return;
  Object.assign(current, changes);
  paint();
};

/** Set the line `key` (added at the end the first time), then repaint. */
const say = (key, text, variant = "") => {
  if (!current) return;
  const line = current.lines.find((candidate) => candidate.key === key);
  if (line) Object.assign(line, { text, variant });
  else current.lines.push({ key, text, variant });
  paint();
};

const applyPayment = (payment) => {
  if (!current || payment.id !== current.paymentId) return;
  const payee = firstName(current.payee.name);
  if (payment.status === "proposed") {
    say("result", `Waiting for ${payee} and the friends between…`);
  } else if (payment.status === "committed") {
    say(
      "result",
      payment.received ? `Payment completed. ${payee} has it.` : `Payment completed. Waiting for ${payee} to confirm…`,
      "success"
    );
    update({ done: true, busy: false, label: "Done" });
  } else {
    say("result", `Payment failed: ${describeRoutedReason(payment.reason)}. Nothing was paid.`, "error");
    update({ busy: false, paymentId: "", label: payLabel(current.payee) });
  }
};

subscribeRoutedPayments(applyPayment);

/**
 * The payee the open Record page was paying through friends, with what was
 * typed, if `friendId` (the page's route) doesn't name someone else; else null.
 * @param {string | null} friendId
 */
export const getRoutedPageState = (friendId) =>
  current && (!friendId || friendId === current.payee.id)
    ? { id: current.payee.id, name: current.payee.name, amount: current.amount, note: current.note }
    : null;

/**
 * @param {{
 *   submitEl: HTMLElement | null,
 *   submitLabelEl: Element | null,
 *   statusEl: HTMLElement | null,
 *   amountEl: HTMLInputElement | null,
 *   messageEl: HTMLTextAreaElement | null,
 *   getPayee: () => ({ id: string, name: string } | null),
 *   friendName: (id: string) => string,
 *   currency?: string,
 * }} options `currency`: the page's, which the payment is in.
 */
export const bindRoutedPayment = ({
  submitEl,
  submitLabelEl,
  statusEl,
  amountEl,
  messageEl,
  getPayee,
  friendName,
  currency = HOME_CURRENCY,
}) => {
  const ownView = { submitLabelEl, statusEl };
  view = ownView;

  // The page switched to a routed payee: carry on with what is under way
  // for them, or start afresh.
  const select = () => {
    const payee = getPayee();
    if (!payee) return;
    if (!current || current.payee.id !== payee.id) current = blank(payee);
    current.amount = amountEl?.value || "";
    current.note = messageEl?.value || "";
    paint();
    if (current.paymentId) {
      void getRoutedPayment(current.paymentId).then((payment) => payment && applyPayment(payment));
    }
  };

  amountEl?.addEventListener("input", () => {
    if (!current || !getPayee()) return;
    current.amount = amountEl.value;
  });
  messageEl?.addEventListener("input", () => {
    if (current && getPayee()) current.note = messageEl.value;
  });

  submitEl?.addEventListener("click", async () => {
    const payee = getPayee();
    if (!payee || !current || current.busy) return;
    if (current.done) {
      window.location.hash = current.firstHop ? `friend/${current.firstHop}` : "tally";
      return;
    }
    const amount = parseFloat(current.amount);
    if (!Number.isFinite(amount) || amount <= 0) return;
    const amountText = formatAmount(toMinor(amount, currency), currency);
    const name = firstName(payee.name);
    const session = current;

    // A new attempt starts a fresh list.
    update({ busy: true, paymentId: "", firstHop: "", lines: [] });
    say("search", `Searching for a route to ${name}…`);
    const route = await findRoutedPaymentRoute({ payeeId: payee.id, payeeName: payee.name, amount, currency });
    if (current !== session) return;
    if (!route) {
      say(
        "route",
        `No route found: no chain of online friends has enough trust to carry ${amountText} to ${name} right now. The Logs page says where the search stopped.`,
        "error"
      );
      update({ busy: false });
      return;
    }
    const asked = route.asked || 0;
    say(
      "route",
      `Route of ${route.legs} hops found after asking ${asked} friend${asked === 1 ? "" : "s"}, starting with ${friendName(route.first_hop)}.`
    );

    say("result", `Paying ${amountText}…`);
    update({ firstHop: route.first_hop });
    const result = await createRoutedPayment({
      payeeId: payee.id,
      payeeName: payee.name,
      amount,
      currency,
      note: session.note,
      route,
    });
    if (current !== session) return;
    if (!result || !("id" in result)) {
      say("result", `Payment failed: ${describeRoutedReason(result?.error)}. Nothing was paid.`, "error");
      update({ busy: false });
      return;
    }
    update({ paymentId: result.id });
    // Progress may have come before the id was known here.
    const payment = await getRoutedPayment(result.id);
    if (payment) applyPayment(payment);
  });

  return {
    select,
    destroy: () => {
      if (view === ownView) view = null;
    },
  };
};
