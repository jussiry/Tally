/*
This module provides a reusable two-client browser test harness for the IOU app. It starts a dedicated local server, launches isolated Playwright browser contexts, and exposes helper actions for driving the app through realistic multi-user flows.

The harness stays intentionally generic: scenarios receive low-level client handles plus a set of higher-level navigation and query helpers, so we can reuse the same command to test different behaviors between two peers without rewriting the server or browser setup each time.
*/

const assert = require("node:assert/strict");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { chromium, firefox, webkit } = require("playwright");

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3001;
const DEFAULT_WAIT_MS = 15000;
const DEFAULT_VIEWPORT = {
  width: 430,
  height: 932,
};

const BROWSER_TYPES = {
  chromium,
  firefox,
  webkit,
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const createConsoleCollector = (label, sink) => async (message) => {
  const parts = [];
  for (const arg of message.args()) {
    try {
      const value = await arg.jsonValue();
      parts.push(typeof value === "string" ? value : JSON.stringify(value));
    } catch {
      parts.push(arg.toString());
    }
  }

  sink.push({
    label,
    type: message.type(),
    text: parts.length ? parts.join(" ") : message.text(),
  });
};

const waitForServerReady = async (baseUrl, timeoutMs = DEFAULT_WAIT_MS) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(baseUrl, {
        method: "HEAD",
      });
      if (response.ok) {
        return;
      }
    } catch {
      // keep polling until timeout
    }
    await delay(250);
  }

  throw new Error(`Timed out waiting for server at ${baseUrl}`);
};

// Whether something already accepts connections on host:port.
const isPortInUse = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const createTwoClientHarness = ({
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  browserName = "chromium",
  headless = true,
  waitMs = DEFAULT_WAIT_MS,
} = {}) => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const serverEntry = path.join(repoRoot, "server", "server.js");
  const baseUrl = `http://${host}:${port}`;

  // One browser per engine. TEST_BROWSERS="alice=firefox,bob=chromium" runs
  // the named clients (by label) in another engine than browserName, so
  // mixed-browser setups (two browsers on one phone) can be reproduced.
  const browsers = new Map();
  const perLabel = new Map(
    String(process.env.TEST_BROWSERS || "")
      .split(",")
      .map((pair) => pair.split("=").map((part) => part.trim().toLowerCase()))
      .filter(([label, name]) => label && name)
  );
  let serverProcess = null;
  let serverStartedByHarness = false;
  const serverLogs = [];
  const clients = new Map();

  const startServer = async () => {
    if (serverProcess) {
      return;
    }

    // A server already on the port would answer the readiness check while ours
    // dies with EADDRINUSE, and the run would quietly test someone else's
    // server: another worktree's build, shared with another run whose clients
    // use the same fixed identities, so the two runs cross-talk.
    if (await isPortInUse(host, port)) {
      throw new Error(
        `Port ${port} is already in use (another e2e run, or devAll's landing site). ` +
          "Stop it, or run on a free port with --port <n> or TEST_PORT=<n>."
      );
    }

    serverProcess = spawn(process.execPath, [serverEntry], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOST: host,
        PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverStartedByHarness = true;

    serverProcess.stdout.on("data", (chunk) => {
      serverLogs.push(String(chunk));
    });
    serverProcess.stderr.on("data", (chunk) => {
      serverLogs.push(String(chunk));
    });

    const exitedEarly = new Promise((_, reject) => {
      serverProcess.once("exit", (code, signal) => {
        reject(new Error(`Test server exited (${signal || `code ${code}`}) before it was ready:\n${serverLogs.join("")}`));
      });
    });
    exitedEarly.catch(() => {});
    await Promise.race([waitForServerReady(baseUrl, waitMs), exitedEarly]);
  };

  const ensureBrowser = async (label = "") => {
    const name = perLabel.get(String(label).toLowerCase()) || browserName;
    if (!browsers.has(name)) {
      const browserType = BROWSER_TYPES[name];
      if (!browserType) {
        throw new Error(`Unsupported browser: ${name}`);
      }
      browsers.set(name, await browserType.launch({ headless }));
    }

    return browsers.get(name);
  };

  // TEST_CPU_THROTTLE="alice=6,bob=6" slows the named clients' CPU that many
  // times (Chromium only), to act like a phone running two browsers at once.
  const cpuThrottle = new Map(
    String(process.env.TEST_CPU_THROTTLE || "")
      .split(",")
      .map((pair) => pair.split("=").map((part) => part.trim().toLowerCase()))
      .filter(([label, rate]) => label && Number(rate) > 1)
      .map(([label, rate]) => [label, Number(rate)])
  );
  const applyThrottle = async (label, context, page) => {
    const rate = cpuThrottle.get(String(label).toLowerCase());
    if (!rate) return;
    const session = await context.newCDPSession(page);
    await session.send("Emulation.setCPUThrottlingRate", { rate });
  };

  const getClient = (label) => {
    return clients.get(label) || null;
  };

  const clearClientEvents = (client) => {
    if (!client) {
      return;
    }

    client.consoleEntries.length = 0;
  };

  const attachPageListeners = (client) => {
    client.page.on("console", createConsoleCollector(client.label, client.consoleEntries));
    client.page.on("pageerror", (error) => {
      client.consoleEntries.push({
        label: client.label,
        type: "pageerror",
        text: String(error?.stack || error),
      });
    });
  };

  const createClient = async ({ label, userName = "", initScripts = [] } = {}) => {
    assert(label, "Client label is required");
    const browser = await ensureBrowser(label);

    const context = await browser.newContext({
      viewport: DEFAULT_VIEWPORT,
    });
    const page = await context.newPage();
    await applyThrottle(label, context, page);
    const consoleEntries = [];

    const client = {
      label,
      userName,
      context,
      page,
      consoleEntries,
    };
    attachPageListeners(client);
    clients.set(label, client);

    for (const script of initScripts) {
      await page.addInitScript(script);
    }

    await page.goto(`${baseUrl}/#welcome`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-bind="welcome-name"]', {
      timeout: waitMs,
    });

    if (userName) {
      await bootstrapUser(client, userName);
    }

    return client;
  };

  const createSeededClient = async ({ label, seed, hash = "balance", initScripts = [] } = {}) => {
    assert(label, "Client label is required");
    assert(seed && typeof seed === "object", "Seed state is required");
    const browser = await ensureBrowser(label);

    const context = await browser.newContext({
      viewport: DEFAULT_VIEWPORT,
    });
    const page = await context.newPage();
    await applyThrottle(label, context, page);
    const consoleEntries = [];

    const client = {
      label,
      userName: seed?.user?.name || "",
      context,
      page,
      consoleEntries,
    };
    attachPageListeners(client);
    clients.set(label, client);

    // addInitScript runs at document_start on every navigation in this
    // context. It sets window.__IOU_SEED_STATE before any app module loads;
    // client/js/dev/seed.js awaits on this blob inside initApp (before
    // loadData), so the state is in IndexedDB by the time the first route
    // renders.
    await context.addInitScript((state) => {
      window.__IOU_SEED_STATE = state;
    }, seed);

    for (const script of initScripts) {
      await page.addInitScript(script);
    }

    await page.goto(`${baseUrl}/#${hash}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('nav [data-page="friends"]', {
      timeout: waitMs,
    });
    await page.waitForFunction(() => window.location.hash !== "#welcome", {
      timeout: waitMs,
    });
    await delay(750);

    return client;
  };

  const reopenClient = async (client, { hash = "friends" } = {}) => {
    await client.page.close();
    const page = await client.context.newPage();
    await applyThrottle(client.label, client.context, page);
    client.page = page;
    attachPageListeners(client);
    await page.goto(`${baseUrl}/#${hash}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('nav [data-page="friends"]', {
      timeout: waitMs,
    });
    await delay(1000);
  };

  const bootstrapUser = async (client, userName) => {
    client.userName = userName;
    await client.page.fill('[data-bind="welcome-name"]', userName);
    // Call .click() inside the page to trigger form submission. Going through
    // page.click() hangs on Playwright's auto-wait-for-navigation because the
    // form handler preventDefaults and routes via hash change instead.
    await client.page.evaluate(() => {
      document.querySelector('[data-action="create-user"]').click();
    });
    await client.page.waitForSelector('nav [data-page="friends"]', {
      timeout: waitMs,
    });
    await client.page.waitForFunction(() => window.location.hash !== "#welcome", {
      timeout: waitMs,
    });
    await delay(750);
  };

  const navigateHash = async (client, hash, waitSelector) => {
    await client.page.evaluate((nextHash) => {
      window.location.hash = nextHash;
    }, hash);
    if (waitSelector) {
      await client.page.waitForSelector(waitSelector, {
        timeout: waitMs,
      });
    }
    await delay(600);
  };

  const clickNav = async (client, pageName, waitSelector) => {
    await client.page.click(`nav [data-page="${pageName}"]`);
    if (waitSelector) {
      await client.page.waitForSelector(waitSelector, {
        timeout: waitMs,
      });
    }
    await delay(600);
  };

  const reloadClient = async (client, waitSelector = 'nav [data-page="friends"]') => {
    await client.page.reload({
      waitUntil: "domcontentloaded",
    });
    if (waitSelector) {
      await client.page.waitForSelector(waitSelector, {
        timeout: waitMs,
      });
    }
    await delay(1000);
  };

  // Runs an export of /dist/js/commands/index.js in the page, fire-and-poll.
  // Awaiting the command's promise inside page.evaluate fails now and then in
  // Chromium with a protocol error that Playwright reports as "Execution
  // context was destroyed, most likely because of a navigation." although no
  // navigation happens and the command still completes. Keeping the promise
  // on window and polling a flag avoids that.
  let commandSeq = 0;
  const runCommand = async (client, name, ...args) => {
    const key = `__e2eCommand${++commandSeq}`;
    await client.page.evaluate(
      ({ key, name, args }) => {
        const slot = { done: false, error: null };
        window[key] = slot;
        slot.promise = import("/dist/js/commands/index.js")
          .then((commands) => {
            if (typeof commands[name] !== "function") {
              throw new Error(`commands/index.js has no export '${name}'`);
            }
            return commands[name](...args);
          })
          .then(
            () => { slot.done = true; },
            (error) => { slot.error = String(error?.stack || error); }
          );
      },
      { key, name, args }
    );
    await client.page.waitForFunction((key) => window[key] && (window[key].done || window[key].error), key, {
      timeout: waitMs,
    });
    const error = await client.page.evaluate((key) => {
      const { error } = window[key];
      delete window[key];
      return error;
    }, key);
    if (error) throw new Error(`${client.label} ${name} failed: ${error}`);
  };

  const readMyKey = async (client) => {
    await navigateHash(client, "add-friend", '[data-bind="my-key"]');
    return client.page.inputValue('[data-bind="my-key"]');
  };

  const submitFriendRequest = async (client, friendKey) => {
    await navigateHash(client, "add-friend", '[data-bind="friend-key"]');
    await client.page.fill('[data-bind="friend-key"]', friendKey);
    await client.page.click('[data-bind="add-friend-submit"]');
    await client.page.waitForFunction(() => window.location.hash.startsWith("#friend/"), {
      timeout: waitMs,
    });
    await delay(1000);
  };

  const waitForFriendRows = async (client, expectedCount = 1) => {
    await clickNav(client, "friends", "#page-content");
    await client.page.waitForFunction(
      (count) => document.querySelectorAll(".friend-row").length >= count,
      expectedCount,
      {
        timeout: waitMs,
      }
    );
    await delay(750);
  };

  const openFirstFriend = async (client) => {
    await waitForFriendRows(client, 1);
    await client.page.locator(".friend-row").first().click();
    await client.page.waitForSelector('.friend-content', {
      timeout: waitMs,
    });
    await delay(600);
  };

  const acceptFirstFriend = async (client) => {
    await openFirstFriend(client);
    await client.page.waitForSelector('[data-action="accept-friend"]', {
      timeout: waitMs,
    });
    await client.page.click('[data-action="accept-friend"]');
    await delay(1000);
  };

  const rejectFirstFriend = async (client) => {
    await openFirstFriend(client);
    await client.page.waitForSelector('[data-action="reject-friend"]', {
      timeout: waitMs,
    });
    await client.page.click('[data-action="reject-friend"]');
    await delay(1000);
  };

  const removeFirstRequest = async (client) => {
    await openFirstFriend(client);
    await client.page.waitForSelector('[data-action="remove-request"]', {
      timeout: waitMs,
    });
    await client.page.click('[data-action="remove-request"]');
    await delay(1000);
  };

  const getPeerConnectionCount = async (client) => {
    await clickNav(client, "logs", '[data-bind="peer-connections"]');
    const text = await client.page.locator('[data-bind="peer-connections"]').textContent();
    return text ? text.trim() : "";
  };

  const waitForPeerConnectionCount = async (client, expectedCount) => {
    await clickNav(client, "logs", '[data-bind="peer-connections"]');
    await client.page.waitForFunction(
      (expectedValue) => {
        const valueElement = document.querySelector('[data-bind="peer-connections"]');
        return valueElement?.textContent?.trim() === String(expectedValue);
      },
      expectedCount,
      {
        timeout: waitMs,
      }
    );
    return String(expectedCount);
  };

  const getFriendIconClass = async (client, index = 0) => {
    await waitForFriendRows(client, index + 1);
    return client.page
      .locator('[data-bind="friend-icon"]')
      .nth(index)
      .evaluate((element) => element.getAttribute("class"));
  };

  const getFriendRowText = async (client, index = 0) => {
    await waitForFriendRows(client, index + 1);
    return client.page.locator(".friend-row").nth(index).innerText();
  };

  const getPageText = async (client) => {
    return client.page.locator("#page-content").innerText();
  };

  const getHash = async (client) => {
    return client.page.evaluate(() => window.location.hash);
  };

  const getTransportLogs = (client, pattern = /(Realtime|WebRTC|Peer)/) => {
    return client.consoleEntries.filter((entry) => pattern.test(entry.text));
  };

  const getClientErrors = (client, pattern = /.*/) => {
    return client.consoleEntries.filter((entry) => {
      const isErrorType =
        entry.type === "pageerror" ||
        entry.type === "error" ||
        entry.type === "warning";
      return isErrorType && pattern.test(entry.text);
    });
  };

  const close = async () => {
    for (const client of clients.values()) {
      await client.context.close();
    }
    clients.clear();

    for (const browser of browsers.values()) {
      await browser.close();
    }
    if (browsers.size) {
      browsers.clear();
    }

    const running = serverProcess && serverProcess.exitCode === null && serverProcess.signalCode === null;
    if (running && serverStartedByHarness) {
      const exited = new Promise((resolve) => {
        serverProcess.once("exit", resolve);
      });
      serverProcess.kill("SIGTERM");
      await exited;
    }

    serverProcess = null;
    serverStartedByHarness = false;
  };

  return {
    assert,
    baseUrl,
    host,
    port,
    browserName,
    waitMs,
    delay,
    startServer,
    createClient,
    createSeededClient,
    getClient,
    getServerLogs: () => [...serverLogs],
    helpers: {
      bootstrapUser,
      clearClientEvents,
      navigateHash,
      clickNav,
      reloadClient,
      reopenClient,
      runCommand,
      readMyKey,
      submitFriendRequest,
      waitForFriendRows,
      openFirstFriend,
      acceptFirstFriend,
      rejectFirstFriend,
      removeFirstRequest,
      getPeerConnectionCount,
      waitForPeerConnectionCount,
      getFriendIconClass,
      getFriendRowText,
      getPageText,
      getHash,
      getTransportLogs,
      getClientErrors,
    },
    close,
  };
};

module.exports = {
  createTwoClientHarness,
};
