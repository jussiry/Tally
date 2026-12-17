/*
Money units and formatting (TIP-11 Part 1).

Every amount the app holds is a whole number of a currency's smallest unit
(€60.00 is 6000 with decimals 2) together with the currency it is in. Floats
added in a different order can disagree in the last digit; whole numbers
can't, which is what lets two devices compute the same tally.

Standard currencies are built in and named by their ISO 4217 code. Defined
currencies (`cur_<sha256>`, currency-definitions.ts) are known once their
definition is: app-state.js registers the stored ones here
(`registerDefinedCurrencies`). Records in a currency not known yet are kept
and counted nowhere.

Writers produce every currency, euros included, as version 2 records;
readers upcast the version 1 records already signed (`amount_eur`,
record-versions.ts upcastPayload). `moneyPayload` and `limitPayload` are the
only places a writer turns an amount back into payload fields.
@category data
*/

export interface CurrencyInfo {
  code: string;
  /** What the currency chooser calls it, e.g. "US dollar". */
  name: string;
  symbol: string;
  decimals: number;
  /** Whether the symbol goes after the number ("12.00 kr"). */
  symbol_after: boolean;
  /**
   * A picture the app draws in its own screens in place of the symbol, path
   * relative to app/. The text symbol stays the fallback for notifications,
   * copied text and anywhere else an image can't go.
   */
  icon?: string;
  /** A defined currency's full text of what one unit is (TIP-11). */
  meaning?: string;
}

/** The currency amounts default to, and the active currency until one is chosen. */
export const HOME_CURRENCY = "EUR";

const standard = (
  code: string,
  name: string,
  symbol: string,
  decimals = 2,
  symbolAfter = false,
  icon?: string
): CurrencyInfo => ({
  code,
  name,
  symbol,
  decimals,
  symbol_after: symbolAfter,
  ...(icon ? { icon } : {}),
});

// A short list for now; which standard currencies to include is an open
// question in TIP-11.
export const STANDARD_CURRENCIES: Readonly<Record<string, CurrencyInfo>> = Object.freeze(
  Object.fromEntries(
    [
      standard("EUR", "Euro", "€"),
      standard("USD", "US dollar", "$"),
      standard("GBP", "British pound", "£"),
      standard("CHF", "Swiss franc", "CHF ", 2),
      standard("SEK", "Swedish krona", "kr", 2, true),
      standard("NOK", "Norwegian krone", "kr", 2, true),
      standard("DKK", "Danish krone", "kr", 2, true),
      standard("PLN", "Polish złoty", "zł", 2, true),
      standard("JPY", "Japanese yen", "¥", 0),
      standard("CAD", "Canadian dollar", "CA$"),
      standard("AUD", "Australian dollar", "A$"),
      standard("CNY", "Chinese yuan", "CN¥"),
      standard("INR", "Indian rupee", "₹"),
      standard("RUB", "Russian ruble", "₽", 2, true),
      standard("BRL", "Brazilian real", "R$"),
      standard("MXN", "Mexican peso", "MX$"),
      standard("KRW", "South Korean won", "₩", 0),
      standard("TRY", "Turkish lira", "₺"),
      standard("ZAR", "South African rand", "R"),
      standard("NGN", "Nigerian naira", "₦"),
      standard("EGP", "Egyptian pound", "E£"),
      // Metals by the troy ounce. There's no gold or silver coin emoji, so the
      // text symbols are the medals and the app draws its own coins. Records
      // name the code, so symbol and icon can change without touching them.
      standard("XAU", "Gold, troy ounce", "🥇", 3, true, "icons/currencies/xau.svg"),
      standard("XAG", "Silver, troy ounce", "🥈", 2, true, "icons/currencies/xag.svg"),
      // Bitcoin, counted in satoshis (100 000 000 to the bitcoin). BTC isn't
      // an ISO code but is the one everyone uses.
      standard("BTC", "Bitcoin", "₿", 8),
      // A thousand satoshis (0.00001 BTC), a size closer to everyday prices;
      // decimals 3 so the smallest unit is still one satoshi.
      standard("KSAT", "Kilo satoshi", "ksat", 3, true),
      // A timebank hour: one hour of anyone's time is worth one hour of anyone
      // else's, whatever the work. Hundredths so a quarter hour is 0.25 h.
      // People who want a different hour define their own currency (Part 2).
      standard("HOUR", "Timebank hour", "h", 2, true),
    ].map((info) => [info.code, info])
  )
);

/**
 * The order standard currencies are offered in where nothing else decides it
 * (js/utils/currency-order.js): these first, then every other fiat currency
 * by code. Change it here.
 */
export const CURRENCY_PRESET_ORDER: readonly string[] = Object.freeze([
  "EUR",
  "USD",
  "HOUR",
  "KSAT",
  "BTC",
  "XAU",
  "XAG",
]);

const DEFINED_CURRENCY_ID = /^cur_[0-9a-f]{64}$/;
const ISO_CODE = /^[A-Z]{3}$/;
/** Standard currencies outside ISO 4217. */
const NON_ISO_STANDARD = new Set(["HOUR", "KSAT"]);

/** A well-formed currency name: an ISO code, HOUR or KSAT, or a defined currency's id. */
export const isCurrencyCode = (value: unknown): value is string =>
  typeof value === "string" && (ISO_CODE.test(value) || NON_ISO_STANDARD.has(value) || DEFINED_CURRENCY_ID.test(value));

// Defined currencies whose definition this device holds, by id.
let definedCurrencies: Record<string, CurrencyInfo> = {};

/**
 * Make defined currencies known to every formatter: their symbol goes after
 * the number ("2.50 h"), and their name is the start of the meaning.
 */
export const registerDefinedCurrencies = (
  definitions: Record<string, { symbol: string; decimals: number; meaning: string }> | null | undefined
): void => {
  const next: Record<string, CurrencyInfo> = {};
  Object.entries(definitions || {}).forEach(([id, { symbol, decimals, meaning }]) => {
    if (!DEFINED_CURRENCY_ID.test(id)) return;
    const first = meaning.split(/(?<=[.!?])\s/)[0] || meaning;
    next[id] = {
      code: id,
      name: first.length > 60 ? `${first.slice(0, 59).trimEnd()}…` : first,
      symbol,
      decimals,
      symbol_after: true,
      meaning,
    };
  });
  definedCurrencies = next;
};

/** Add definitions to those known, e.g. one a record link carries before it is saved. */
export const addDefinedCurrencies = (
  definitions: Record<string, { symbol: string; decimals: number; meaning: string }>
): void => {
  const kept = Object.fromEntries(
    Object.entries(definedCurrencies).map(([id, info]) => [
      id,
      { symbol: info.symbol, decimals: info.decimals, meaning: info.meaning ?? info.name },
    ])
  );
  registerDefinedCurrencies({ ...kept, ...definitions });
};

/** Whether this is a currency someone defined, as opposed to a standard one. */
export const isDefinedCurrency = (code: string): boolean => DEFINED_CURRENCY_ID.test(code);

export const getCurrency = (code: string): CurrencyInfo | null =>
  STANDARD_CURRENCIES[code] ?? definedCurrencies[code] ?? null;

/** Whether amounts in this currency can be counted and shown. */
export const isKnownCurrency = (code: string): boolean => Boolean(getCurrency(code));

const decimalsOf = (currency: string): number => getCurrency(currency)?.decimals ?? 2;

/**
 * A decimal amount (as typed, or a version 1 `amount_eur`) in whole smallest
 * units, rounded. NaN when the value isn't a finite number.
 */
export const toMinor = (major: unknown, currency: string = HOME_CURRENCY): number => {
  const value = typeof major === "string" && major.trim() !== "" ? Number(major) : major;
  if (typeof value !== "number" || !Number.isFinite(value)) return NaN;
  // toPrecision drops float noise first, so 12.345 € is 1235 cents, not 1234.
  const scaled = Number((value * 10 ** decimalsOf(currency)).toPrecision(15));
  return Math.round(scaled) || 0;
};

/** Whole smallest units back to a decimal amount, e.g. for a version 1 payload. */
export const fromMinor = (minor: number, currency: string = HOME_CURRENCY): number =>
  minor / 10 ** decimalsOf(currency);

export type AmountStyle = "plain" | "signed" | "net";

/**
 * The one amount formatter. `plain` shows the size only ("€12.00"), `signed`
 * always shows a sign ("+€12.00", "−€12.00"), and `net` only a minus.
 */
export const formatAmount = (
  amount: number,
  currency: string = HOME_CURRENCY,
  style: AmountStyle = "plain"
): string => {
  const info = getCurrency(currency);
  const decimals = info?.decimals ?? 2;
  const number = (Math.abs(amount) / 10 ** decimals).toFixed(decimals);
  // A currency whose definition hasn't arrived yet: the generic currency sign.
  const body = !info
    ? `${number} ${isDefinedCurrency(currency) ? "¤" : currency.slice(0, 8)}`
    : info.symbol_after
    ? `${number} ${info.symbol}`
    : `${info.symbol}${number}`;
  if (style === "signed") return `${amount >= 0 ? "+" : "−"}${body}`;
  if (style === "net" && amount < 0) return `−${body}`;
  return body;
};

/**
 * Payload fields for a record's amount, as version 2 in every currency. An
 * app from before TIP-11 finds no `amount_eur` and drops the record instead
 * of miscounting it.
 */
export const moneyPayload = (
  amount: number,
  currency: string = HOME_CURRENCY
): Record<string, unknown> => ({ v: 2, amount, currency });

/** Payload fields for a trust limit: a version 2 Money object under `field`. */
export const limitPayload = (
  amount: number,
  currency: string,
  field: string
): Record<string, unknown> => ({ v: 2, [field]: { amount, currency } });
