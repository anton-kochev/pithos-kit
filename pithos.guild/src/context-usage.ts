import type { Usage } from '@earendil-works/pi-ai';

export interface GuildContextUsage {
  readonly tokens: number;
  readonly contextWindow?: number;
}

export const GUILD_CONTEXT_WINDOW_ENTRY = 'guild-context-window';

export function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveTokenCount(value: unknown): value is number {
  return isTokenCount(value) && value > 0;
}

export function reportedContextTokens({
  usage,
  stopReason,
}: {
  usage?: Partial<Usage>;
  stopReason?: string;
}): number | undefined {
  if (!usage || stopReason === 'aborted' || stopReason === 'error') return undefined;
  if (isPositiveTokenCount(usage.totalTokens)) return usage.totalTokens;
  // Pi falls back to the breakdown when totalTokens is absent or zero. An
  // all-zero provider placeholder is not a measurement of an empty context.
  const parts = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  if (!parts.every(isTokenCount)) return undefined;
  const sum = parts.reduce((a, b) => a + b, 0);
  return isPositiveTokenCount(sum) ? sum : undefined;
}

export function makeContextUsage(tokens: unknown, window: unknown): GuildContextUsage | undefined {
  if (!isTokenCount(tokens)) return undefined;
  return Object.freeze(
    isPositiveTokenCount(window) ? { tokens, contextWindow: window } : { tokens },
  );
}
