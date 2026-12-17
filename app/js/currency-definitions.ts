/*
Defined currencies (TIP-11 §Identity, §How definitions travel).

A definition is what people read: a short symbol, the smallest step
(`decimals`) and what one unit means. Its id is `cur_` + the SHA-256 of its
canonical form, so the same text written anywhere is the same currency, and
anyone can check a definition they were handed against its id. Nothing is
signed: the hash is the proof.

This module normalises, validates and hashes definitions. Verified ones are
kept in `state.currency_definitions` (id → definition) and registered with
money.ts so every formatter knows them.
@category data
*/

/** A currency anyone can define: what one unit is, and how it's shown. */
export interface CurrencyDefinition {
  symbol: string;
  decimals: number;
  meaning: string;
}

export const MAX_SYMBOL_GRAPHEMES = 4;
export const MAX_SYMBOL_BYTES = 32;
export const MAX_MEANING_LENGTH = 500;
export const MAX_DECIMALS = 8;
/** The most definitions one message may carry. */
export const MAX_DEFINITIONS_PER_MESSAGE = 64;

const DEFINED_ID = /^cur_[0-9a-f]{64}$/;

export const isDefinedCurrencyId = (value: unknown): value is string =>
  typeof value === "string" && DEFINED_ID.test(value);

// Trimmed, runs of whitespace collapsed, Unicode in NFC: otherwise a stray
// space or a differently composed letter would make a different currency.
const normalizeText = (value: unknown): string =>
  typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").trim() : "";

/** What a reader sees as characters: an emoji or a flag counts as one. */
export const countGraphemes = (text: string): number => {
  const Segmenter = (Intl as any).Segmenter;
  if (typeof Segmenter === "function") {
    return Array.from(new Segmenter(undefined, { granularity: "grapheme" }).segment(text)).length;
  }
  return Array.from(text).length;
};

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** The definition with its text normalised; fields of the wrong type become empty. */
export const normalizeDefinition = (raw: unknown): CurrencyDefinition => {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    symbol: normalizeText(source.symbol),
    decimals: Number.isInteger(source.decimals) ? (source.decimals as number) : NaN,
    meaning: normalizeText(source.meaning),
  };
};

/**
 * Why a definition can't be used, in words for the New currency form, or
 * null when it's fine. Runs on a normalised definition.
 */
export const definitionProblem = (definition: CurrencyDefinition): string | null => {
  const { symbol, decimals, meaning } = definition;
  if (!symbol) return "Give the currency a symbol.";
  if (countGraphemes(symbol) > MAX_SYMBOL_GRAPHEMES || byteLength(symbol) > MAX_SYMBOL_BYTES) {
    return `The symbol can be at most ${MAX_SYMBOL_GRAPHEMES} characters.`;
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) return "Choose the smallest step.";
  if (!meaning) return "Say what one unit is.";
  if (Array.from(meaning).length > MAX_MEANING_LENGTH) {
    return `What one unit is can be at most ${MAX_MEANING_LENGTH} characters.`;
  }
  return null;
};

export const isValidDefinition = (definition: CurrencyDefinition): boolean => definitionProblem(definition) === null;

/** The bytes that are hashed: fixed key order, normalised text. */
export const canonicalDefinition = (definition: CurrencyDefinition): string => {
  const { symbol, decimals, meaning } = normalizeDefinition(definition);
  return JSON.stringify({ decimals, meaning, symbol });
};

/** `cur_` + the SHA-256 of the canonical definition, in hex. */
export const currencyIdOf = async (definition: CurrencyDefinition): Promise<string> => {
  const bytes = new TextEncoder().encode(canonicalDefinition(definition));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `cur_${hex}`;
};

/**
 * Check definitions someone handed over: each valid one becomes an entry
 * under its own computed id, so a definition can't claim someone else's id.
 */
export const verifyDefinitions = async (
  list: unknown,
  { max = MAX_DEFINITIONS_PER_MESSAGE }: { max?: number } = {}
): Promise<Record<string, CurrencyDefinition>> => {
  const out: Record<string, CurrencyDefinition> = {};
  if (!Array.isArray(list)) return out;
  for (const raw of list.slice(0, max)) {
    const definition = normalizeDefinition(raw);
    if (!isValidDefinition(definition)) continue;
    out[await currencyIdOf(definition)] = definition;
  }
  return out;
};

/** One definition checked against the id it came with; null when it doesn't match. */
export const verifyDefinition = async (id: unknown, raw: unknown): Promise<CurrencyDefinition | null> => {
  if (!isDefinedCurrencyId(id)) return null;
  const definition = normalizeDefinition(raw);
  if (!isValidDefinition(definition)) return null;
  return (await currencyIdOf(definition)) === id ? definition : null;
};

/**
 * The stored map, keeping well-formed entries only. Ids were checked when
 * each definition was added; this only guards the shape of what's stored.
 */
export const normalizeDefinitionStore = (value: unknown): Record<string, CurrencyDefinition> => {
  const out: Record<string, CurrencyDefinition> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!isDefinedCurrencyId(id)) continue;
    const definition = normalizeDefinition(raw);
    if (isValidDefinition(definition)) out[id] = definition;
  }
  return out;
};

/** The first sentence or line of the meaning, as a short name for lists. */
export const shortMeaning = (meaning: string, max = 60): string => {
  const first = meaning.split(/(?<=[.!?])\s/)[0] || meaning;
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first;
};

const words = (text: string): Set<string> =>
  new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length >= 3)
  );

/**
 * How alike two meanings read, 0 to 1: shared words over all words. Used by
 * the New currency form to suggest an existing currency instead.
 */
export const meaningSimilarity = (left: string, right: string): number => {
  const a = words(left);
  const b = words(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  a.forEach((word) => {
    if (b.has(word)) shared += 1;
  });
  return shared / (a.size + b.size - shared);
};
