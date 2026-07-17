/**
 * Token pricing. Tokens are the ground truth recorded at the gateway; USD is
 * a derived view computed from this table, and every receipt stamps the table
 * version so historical runs stay re-derivable after price changes.
 */

export interface ModelPrice {
  /** USD per million tokens. */
  inputPerM: number;
  outputPerM: number;
  /** Cache reads are billed at a deep discount; wrong handling corrupts parity. */
  cacheReadPerM: number;
  /** 5-minute-TTL cache write premium. (1h-TTL pricing can come later.) */
  cacheWritePerM: number;
  /** Max output tokens the model accepts; rewrites clamp to this. */
  maxOutput?: number;
}

export interface PricingTable {
  version: string;
  models: Record<string, ModelPrice>;
}

/** Matches "claude-opus-*"-style prefixes or exact names. */
export function findPrice(table: PricingTable, model: string): ModelPrice | null {
  const exact = table.models[model];
  if (exact) return exact;
  for (const [pattern, price] of Object.entries(table.models)) {
    if (pattern.endsWith("*") && model.startsWith(pattern.slice(0, -1))) return price;
  }
  return null;
}

export interface UsageCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** null when the model is unpriced; callers must surface that, never zero it. */
export function priceUsage(table: PricingTable, model: string, u: UsageCounts): number | null {
  const p = findPrice(table, model);
  if (!p) return null;
  return (
    (u.inputTokens * p.inputPerM +
      u.outputTokens * p.outputPerM +
      u.cacheReadTokens * p.cacheReadPerM +
      u.cacheWriteTokens * p.cacheWritePerM) /
    1_000_000
  );
}

/**
 * Bundled defaults. Prices move; runs can pass their own table, and the
 * version travels in the receipt either way.
 */
export const DEFAULT_PRICING: PricingTable = {
  version: "2026-07-17",
  models: {
    "claude-opus-*": { inputPerM: 15, outputPerM: 75, cacheReadPerM: 1.5, cacheWritePerM: 18.75, maxOutput: 32000 },
    "claude-sonnet-*": { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75, maxOutput: 64000 },
    "claude-haiku-*": { inputPerM: 1, outputPerM: 5, cacheReadPerM: 0.1, cacheWritePerM: 1.25, maxOutput: 64000 },
    "gpt-5*": { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125, cacheWritePerM: 0, maxOutput: 128000 },
    "mock-*": { inputPerM: 10, outputPerM: 20, cacheReadPerM: 1, cacheWritePerM: 12.5, maxOutput: 1000 },
  },
};
