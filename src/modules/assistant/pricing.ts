/** USD per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  /** Cache write, 5-minute TTL (1.25 x input). */
  cacheWrite: number;
  cacheRead: number;
}

/**
 * Claude prices by model id. Update this table when prices change; a model
 * missing from it is reported as unpriced (tokens counted, cost not).
 */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-sonnet-5-5': {
    input: 2.0,
    output: 10.0,
    cacheWrite: 2.5,
    cacheRead: 0.1,
  },
  // The other models offered in the assistant settings.
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-haiku-4-5': {
    input: 1,
    output: 5,
    cacheWrite: 1.25,
    cacheRead: 0.1,
  },
  // Models the server-side refusal fallback may run instead.
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  'claude-opus-4-8': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
};

/** Models that may answer instead of the requested one (`fallbacks: "default"`). */
export const FALLBACK_MODELS: Readonly<Record<string, readonly string[]>> = {
  'claude-sonnet-5-5': ['claude-sonnet-5'],
  'claude-opus-5-5': ['claude-opus-4-8'],
};

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/**
 * Estimated cost in USD, or null when the model has no price. The API's
 * `input_tokens` excludes cached tokens, so the four buckets are disjoint.
 */
export function estimateCostUsd(
  model: string,
  tokens: TokenCounts,
  prices: Readonly<Record<string, ModelPrice>> = MODEL_PRICES,
): number | null {
  const price = prices[model];
  if (!price) return null;
  return (
    (tokens.inputTokens * price.input +
      tokens.cacheCreationInputTokens * price.cacheWrite +
      tokens.cacheReadInputTokens * price.cacheRead +
      tokens.outputTokens * price.output) /
    1_000_000
  );
}
