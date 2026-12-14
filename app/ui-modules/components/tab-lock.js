/*
One active Tally tab per browser.

Every tab of the app in one browser shares the same local data, and with it
the same device id. Two tabs running at once fight over that device's single
connection slot (friends and relays keep one connection per device, so the
tabs keep taking it from each other), each writes back its own in-memory copy
of the data over the other's, and both handle the same messages. So only one
tab runs Tally; like WhatsApp Web, any other shows "Tally is open in another
tab" with a "Use here" button.

The active tab holds a Web Lock for as long as it is open. A tab that can't
get it shows the notice and waits in the lock's queue, so it starts by itself
when the active tab closes. "Use here" steals the lock; the tab that loses it
reloads, which stops everything it was doing, and comes back showing the
notice. Browsers without Web Locks run every tab, as before.
@category ui
*/

const LOCK_NAME = "tally-active-tab";

// Held until the page goes away, or until another tab steals the lock.
const holdForever = () => new Promise(() => {});

const createNotice = () => {
  const backdrop = document.createElement("div");
  backdrop.className = "tab-lock";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-labelledby", "tab-lock-title");

  const panel = document.createElement("div");
  panel.className = "tab-lock-panel";

  const title = document.createElement("h2");
  title.id = "tab-lock-title";
  title.className = "tab-lock-title";
  title.textContent = "Tally is open in another tab";

  const body = document.createElement("p");
  body.className = "tab-lock-body";
  body.textContent =
    "Tally runs in one tab at a time, so your data and messages stay in one place. Close this tab, or use Tally here instead.";

  const button = document.createElement("button");
  button.type = "button";
  button.className = "tab-lock-use-here";
  button.textContent = "Use here";

  panel.append(title, body, button);
  backdrop.append(panel);
  return { backdrop, button };
};

// The lock request failed after it was granted: another tab took it.
const onLockLost = (error) => {
  if (error?.name !== "AbortError") return;
  window.location.reload();
};

/**
 * Resolves once this tab is the active Tally tab: at once when no other tab
 * runs Tally, otherwise after the user taps "Use here" or the other tab closes.
 * Until then a notice covers the page; start nothing before this resolves.
 * @returns {Promise<void>}
 */
export const waitForActiveTab = () =>
  new Promise((resolve) => {
    const locks = globalThis.navigator?.locks;
    if (!locks?.request) {
      resolve();
      return;
    }

    let started = false;
    const start = () => {
      if (started) return false;
      started = true;
      resolve();
      return true;
    };

    locks
      .request(LOCK_NAME, { ifAvailable: true }, (lock) => {
        if (!lock) return null;
        start();
        return holdForever();
      })
      .then((result) => {
        if (started || result !== null) return;
        // Another tab is active: show the notice and queue for the lock.
        const { backdrop, button } = createNotice();
        document.body.append(backdrop);
        const queued = new AbortController();
        const take = () => {
          backdrop.remove();
          start();
          return holdForever();
        };
        locks.request(LOCK_NAME, { signal: queued.signal }, take).catch((error) => {
          // Our own abort (for "Use here", before the queue granted it) isn't
          // a lost lock; once granted, the button is gone and can't abort.
          if (!queued.signal.aborted) onLockLost(error);
        });
        button.addEventListener("click", () => {
          queued.abort();
          locks.request(LOCK_NAME, { steal: true }, take).catch(onLockLost);
        });
        button.focus();
      })
      .catch(onLockLost);
  });
