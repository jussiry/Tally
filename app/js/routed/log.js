/*
The routed-payment log (TIP-7 §Failure log): one entry for every routed
payment this device took part in that didn't commit, with its reason, and a
note for late commits.

Routed payments need a lot of testing, and a payment that fails must say why.
The log is this device's own observations, not an agreement between friends,
so it is not part of the ledger and never shared. Like the error log
(js/ui/error-report.js) it lives in localStorage, and the Logs page shows
both among the ledger events.
@category data
*/

const STORAGE_KEY = "tally.routedLog";
const MAX_ENTRIES = 100;

let memoryLog = [];

const readLog = () => {
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(stored) ? stored : memoryLog;
  } catch {
    return memoryLog;
  }
};

const writeLog = (log) => {
  memoryLog = log;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(log));
  } catch {
    // Storage unavailable: the in-memory list still serves this session.
  }
};

/** Newest first: `{ id, timestamp, payment_id, role, stage, reason, text }`. */
export const getRoutedLog = () => readLog();

/**
 * @param {{ paymentId: string, role: string, stage: string, reason: string, text: string }} entry
 */
export const logRoutedEvent = ({ paymentId, role, stage, reason, text }) => {
  const timestamp = new Date().toISOString();
  const entry = {
    id: `routed_${timestamp}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp,
    payment_id: paymentId,
    role,
    stage,
    reason,
    text,
  };
  console.info(`[Routed] ${text} (${paymentId}, ${role}, ${stage}, ${reason})`);
  writeLog([entry, ...readLog()].slice(0, MAX_ENTRIES));
  return entry;
};
