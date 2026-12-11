/*
The Record page's routed mode (TIP-7): paying someone who isn't a friend,
through a route of friends.

The page enters it when the person paid isn't an accepted friend: scanned
from their QR code, or opened as `#record/<their key>`. The submit button then
works in two steps, because the payer confirms the route by hand:

  1. "Find a route to Dave" asks routing (TIP-15) for a route with enough
     trust for the amount. The button becomes "Pay Dave €5.00 via 1 friend".
  2. That button pays along the route. The status line below follows the
     payment until Dave has it, or says why it failed.

Changing the amount forgets a found route, since it was checked for the old
amount. The payment itself runs in js/routed/payments.js.

The app redraws the open page on every data change, and a payment changes
data at each step. So what is under way lives here, outside the page
(`current`), and each drawing of the page attaches to it: the payee, amount,
note, route and payment survive, until the user leaves the page.
@category ui
*/

import { createRoutedPayment, findRoutedPaymentRoute } from "../../js/commands/transaction.js";
import { describeRoutedReason, getRoutedPayment, subscribeRoutedPayments } from "../../js/routed/payments.js";
import { formatAmount, HOME_CURRENCY, toMinor } from "../../js/money.js";

const firstName = (name) => (name || "").split(/\s+/)[0] || name || "them";

const viaText = (legs) => {
  const friends = Math.max(legs - 1, 1);
  return `via ${friends} friend${friends === 1 ? "" : "s"}`;
};

/**
 * The routed payment being prepared or made on the open Record page.
 * @type {null | {
 *   payee: { id: string, name: string },
 *   amount: string, note: string,
 *   route: any, busy: boolean, paymentId: string, firstHop: string, done: boolean,
 *   label: string, status: string, variant: string,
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

const findLabel = (payee) => `Find a route to ${firstName(payee.name)}`;

const blank = (payee) => ({
  payee,
  amount: "",
  note: "",
  route: null,
  busy: false,
  paymentId: "",
  firstHop: "",
  done: false,
  label: findLabel(payee),
  status: "",
  variant: "",
});

const paint = () => {
  if (!view || !current) return;
  if (view.submitLabelEl) view.submitLabelEl.textContent = current.label;
  if (view.statusEl) {
    view.statusEl.textContent = current.status;
    view.statusEl.hidden = !current.status;
    view.statusEl.dataset.variant = current.variant;
  }
};

const update = (changes) => {
  if (!current) return;
  Object.assign(current, changes);
  paint();
};

const applyPayment = (payment) => {
  if (!current || payment.id !== current.paymentId) return;
  const payee = firstName(current.payee.name);
  if (payment.status === "proposed") {
    update({ status: `Waiting for ${payee}…`, variant: "" });
  } else if (payment.status === "committed") {
    update({
      done: true,
      busy: false,
      label: "Done",
      status: payment.received ? `Paid — ${payee} has it.` : `Paid. Waiting for ${payee} to confirm…`,
      variant: "success",
    });
  } else {
    update({
      busy: false,
      route: null,
      paymentId: "",
      label: findLabel(current.payee),
      status: `Payment failed: ${describeRoutedReason(payment.reason)}. Nothing was paid.`,
      variant: "error",
    });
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
 * }} options
 */
export const bindRoutedPayment = ({ submitEl, submitLabelEl, statusEl, amountEl, messageEl, getPayee, friendName }) => {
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
    if (!current.busy && !current.paymentId && !current.done) {
      update({ route: null, label: findLabel(current.payee), status: "", variant: "" });
    }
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
    const amountText = formatAmount(toMinor(amount, HOME_CURRENCY), HOME_CURRENCY);
    const session = current;

    if (!session.route) {
      update({ busy: true, status: `Finding a route to ${firstName(payee.name)}…`, variant: "" });
      const found = await findRoutedPaymentRoute({ payeeId: payee.id, payeeName: payee.name, amount });
      if (current !== session) return;
      if (!found) {
        update({
          busy: false,
          status: `No route found: no chain of online friends has enough trust to carry ${amountText} to ${firstName(payee.name)} right now.`,
          variant: "error",
        });
        return;
      }
      update({
        busy: false,
        route: found,
        label: `Pay ${firstName(payee.name)} ${amountText} ${viaText(found.legs)}`,
        status: `Route found ${viaText(found.legs)}, starting with ${friendName(found.first_hop)}.`,
        variant: "",
      });
      return;
    }

    update({ busy: true, firstHop: session.route.first_hop, status: "Paying…", variant: "" });
    const result = await createRoutedPayment({
      payeeId: payee.id,
      payeeName: payee.name,
      amount,
      note: session.note,
      route: session.route,
    });
    if (current !== session) return;
    if (!result || !("id" in result)) {
      update({
        busy: false,
        route: null,
        label: findLabel(payee),
        status: `Payment failed: ${describeRoutedReason(result?.error)}. Nothing was paid.`,
        variant: "error",
      });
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
