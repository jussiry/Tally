/*
Money units and formatting (TIP-11 Part 1).

Every amount the app holds is a whole number of a currency's smallest unit
(€60.00 is 6000 with decimals 2) together with the currency it is in. Floats
added in a different order can disagree in the last digit; whole numbers
can't, which is what lets two devices compute the same tally.

Standard currencies are built in and named by their ISO 4217 code. Defined
currencies (`cur_<sha256>`, Part 2) are recognised as ids but not known yet,
so records in them are kept and counted nowhere.

Writers still produce version 1 records in euros (`amount_eur`); readers
upcast them (ledger.ts upcastPayload). `moneyPayload` is the one place a
writer turns an amount back into payload fields.
@category data
*/

export interface CurrencyInfo {
  code: string;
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
}

/** The currency amounts default to, and the one the Part 1 UI shows. */
export const HOME_CURRENCY = "EUR";

const standard = (
  code: string,
  symbol: string,
  decimals = 2,
  symbolAfter = false,
  icon?: string
): CurrencyInfo => ({
  code,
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
      standard("EUR", "€"),
      standard("USD", "$"),
      standard("GBP", "£"),
      standard("CHF", "CHF ", 2),
      standard("SEK", "kr", 2, true),
      standard("NOK", "kr", 2, true),
      standard("DKK", "kr", 2, true),
      standard("PLN", "zł", 2, true),
      standard("JPY", "¥", 0),
      standard("CAD", "CA$"),
      standard("AUD", "A$"),
      standard("CNY", "CN¥"),
      standard("INR", "₹"),
      standard("RUB", "₽", 2, true),
      standard("BRL", "R$"),
      standard("MXN", "MX$"),
      standard("KRW", "₩", 0),
      standard("TRY", "₺"),
      standard("ZAR", "R"),
      standard("NGN", "₦"),
      standard("EGP", "E£"),
      // Metals by the troy ounce. There's no gold or silver coin emoji, so the
      // text symbols are the medals and the app draws its own coins. Records
      // name the code, so symbol and icon can change without touching them.
      standard("XAU", "🥇", 3, true, "icons/currencies/xau.svg"),
      standard("XAG", "🥈", 2, true, "icons/currencies/xag.svg"),
      // Bitcoin, counted in satoshis (100 000 000 to the bitcoin). BTC isn't
      // an ISO code but is the one everyone uses.
      standard("BTC", "₿", 8),
      // A thousand satoshis (0.00001 BTC), a size closer to everyday prices;
      // decimals 3 so the smallest unit is still one satoshi.
      standard("KSAT", "ksat", 3, true),
      // A timebank hour: one hour of anyone's time is worth one hour of anyone
      // else's, whatever the work. Hundredths so a quarter hour is 0.25 h.
      // People who want a different hour define their own currency (Part 2).
      standard("HOUR", "h", 2, true),
    ].map((info) => [info.code, info])
  )
);

const DEFINED_CURRENCY_ID = /^cur_[0-9a-f]{64}$/;
const ISO_CODE = /^[A-Z]{3}$/;
/** Standard currencies outside ISO 4217. */
const NON_ISO_STANDARD = new Set(["HOUR", "KSAT"]);

/** A well-formed currency name: an ISO code, HOUR or KSAT, or a defined currency's id. */
export const isCurrencyCode = (value: unknown): value is string =>
  typeof value === "string" && (ISO_CODE.test(value) || NON_ISO_STANDARD.has(value) || DEFINED_CURRENCY_ID.test(value));

export const getCurrency = (code: string): CurrencyInfo | null => STANDARD_CURRENCIES[code] ?? null;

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
  const body = !info
    ? `${number} ${currency.slice(0, 8)}`
    : info.symbol_after
    ? `${number} ${info.symbol}`
    : `${info.symbol}${number}`;
  if (style === "signed") return `${amount >= 0 ? "+" : "−"}${body}`;
  if (style === "net" && amount < 0) return `−${body}`;
  return body;
};

/**
 * Payload fields for a record's amount. Euros are written as version 1
 * (`amount_eur`), which every app reads; anything else only as version 2,
 * which an app from before TIP-11 drops instead of miscounting. Part 1 only
 * writes other currencies when answering a friend's record in one.
 */
export const moneyPayload = (
  amount: number,
  currency: string = HOME_CURRENCY
): Record<string, unknown> =>
  currency === "EUR"
    ? { amount_eur: fromMinor(amount, currency) }
    : { v: 2, amount, currency };

/**
 * Payload fields for a trust limit, like moneyPayload: euros as the version 1
 * field (`credit_limit_eur`, `trust_credit_limit_eur`, …), anything else as a
 * version 2 Money object under `v2Field`.
 */
export const limitPayload = (
  amount: number,
  currency: string,
  v1Field: string,
  v2Field: string
): Record<string, unknown> =>
  currency === "EUR"
    ? { [v1Field]: fromMinor(amount, currency) }
    : { v: 2, [v2Field]: { amount, currency } };
