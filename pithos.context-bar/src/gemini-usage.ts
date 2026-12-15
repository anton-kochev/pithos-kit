import { createHash } from 'node:crypto';

const MAX_USAGE_RESPONSE_BYTES = 64 * 1024;
const MONTHLY_PACE_BAND_PERCENT = 5;
const MONTHLY_PACE_DANGER_PERCENT = 15;
const ISO_TIMESTAMP_WITH_ZONE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
const MODEL_ID_PATTERN = /^[A-Za-z0-9._/-]{1,160}$/;
const BEARER_HEADER_PATTERN = /^Bearer\s+(\S+)$/i;

export const GEMINI_USAGE_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota';

export class GeminiUsageError extends Error {
  override readonly name: string = 'GeminiUsageError';
}

export class GeminiUsageAuthError extends GeminiUsageError {
  override readonly name = 'GeminiUsageAuthError';
}

export interface GeminiModelUsage {
  modelId: string;
  usedPercent: number;
}

export interface GeminiUsage {
  fetchedAt: number;
  usedPercent: number;
  resetAt?: number;
  modelUsages: GeminiModelUsage[];
}

interface ProviderAuthLike {
  auth?: { headers?: Record<string, string | null | undefined> };
  source?: string;
}

export interface ResolvedGeminiUsageAuth {
  readonly authorization: string;
  readonly accountId: string;
}

interface GeminiUsageBoundaryOptions {
  getProviderAuth(): Promise<ProviderAuthLike | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface FetchGeminiUsageOptions extends GeminiUsageBoundaryOptions {
  resolvedAuth?: ResolvedGeminiUsageAuth;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function boundedJsonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (Buffer.byteLength(value, 'utf8') > MAX_USAGE_RESPONSE_BYTES) {
      throw new GeminiUsageError('Gemini Ultra usage response is too large');
    }
    try {
      return JSON.parse(value);
    } catch {
      throw new GeminiUsageError('Gemini Ultra usage response is not valid JSON');
    }
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? '';
  } catch {
    throw new GeminiUsageError('Gemini Ultra usage response is not serializable');
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_USAGE_RESPONSE_BYTES) {
    throw new GeminiUsageError('Gemini Ultra usage response is too large');
  }
  return value;
}

function parseResetTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!ISO_TIMESTAMP_WITH_ZONE.test(trimmed)) return undefined;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseModelUsages(value: unknown): GeminiModelUsage[] {
  if (!Array.isArray(value)) return [];
  const usages: GeminiModelUsage[] = [];
  for (const entry of value) {
    const item = record(entry);
    const modelId = item?.modelId;
    const usedPercent = finiteNumber(item?.usedPercentage);
    if (
      typeof modelId !== 'string' ||
      !MODEL_ID_PATTERN.test(modelId) ||
      usedPercent === undefined ||
      usedPercent <= 0 ||
      usedPercent > 100
    ) {
      continue;
    }
    usages.push({ modelId, usedPercent });
  }
  return usages.sort(
    (left, right) =>
      right.usedPercent - left.usedPercent || left.modelId.localeCompare(right.modelId),
  );
}

export function parseGeminiUsage(value: unknown, fetchedAt = Date.now()): GeminiUsage {
  const payload = record(boundedJsonValue(value));
  const remainingPercent = finiteNumber(payload?.remainingPercentage);
  if (remainingPercent === undefined || remainingPercent < 0 || remainingPercent > 100) {
    throw new GeminiUsageError('Gemini Ultra usage response has an invalid remaining percentage');
  }

  const usedPercent = Math.min(100, Math.max(0, 100 - remainingPercent));
  const resetAt = parseResetTime(payload?.resetTime);
  const modelUsages = usedPercent > 0 ? parseModelUsages(payload?.modelUsages) : [];

  return {
    fetchedAt,
    usedPercent,
    ...(resetAt !== undefined ? { resetAt } : {}),
    modelUsages,
  };
}

export interface GeminiUsageFooterTheme {
  fg(color: 'success' | 'warning' | 'error', text: string): string;
}

function roundedPercent(value: number): string {
  return `${Math.round(value)}%`;
}

function oneMonthEarlierUtc(timestampMs: number): number {
  const date = new Date(timestampMs);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const targetYear = month === 0 ? year - 1 : year;
  const targetMonth = month === 0 ? 11 : month - 1;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = Math.min(date.getUTCDate(), maxDay);
  return Date.UTC(
    targetYear,
    targetMonth,
    day,
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
    date.getUTCMilliseconds(),
  );
}

function formatMonthlyPaceIndicator(
  usedPercent: number,
  resetAt: number,
  now: number,
  theme?: GeminiUsageFooterTheme,
): string | undefined {
  if (resetAt <= now) return undefined;
  const cycleStart = oneMonthEarlierUtc(resetAt);
  const cycleDuration = resetAt - cycleStart;
  if (cycleDuration <= 0) return undefined;
  const elapsedPercent = Math.min(100, Math.max(0, ((now - cycleStart) / cycleDuration) * 100));
  const delta = usedPercent - elapsedPercent;
  const [symbol, color] =
    delta < -MONTHLY_PACE_BAND_PERCENT
      ? (['▼', 'success'] as const)
      : delta <= MONTHLY_PACE_BAND_PERCENT
        ? (['●', 'success'] as const)
        : delta <= MONTHLY_PACE_DANGER_PERCENT
          ? (['▲', 'warning'] as const)
          : (['▲', 'error'] as const);
  return theme ? theme.fg(color, symbol) : symbol;
}

function formatWindowFooter(
  usedPercent: number,
  resetAt: number | undefined,
  now: number,
  theme?: GeminiUsageFooterTheme,
): string {
  const summary = `mo ${roundedPercent(usedPercent)}`;
  if (resetAt === undefined) return summary;
  if (resetAt <= now) return `${summary} (↻ due)`;

  const hours = Math.floor((resetAt - now) / 3_600_000);
  const remaining = hours >= 24 ? `${Math.floor(hours / 24)}d` : hours >= 1 ? `${hours}h` : '<1h';
  const pace = formatMonthlyPaceIndicator(usedPercent, resetAt, now, theme);
  return pace ? `${summary} ${pace} (↻ ${remaining})` : `${summary} (↻ ${remaining})`;
}

export function formatGeminiUsageFooter(
  usage: GeminiUsage,
  stale = false,
  now = Date.now(),
  theme?: GeminiUsageFooterTheme,
): string {
  return [
    'Gemini Ultra',
    formatWindowFooter(usage.usedPercent, usage.resetAt, now, theme),
    ...(stale ? ['stale'] : []),
  ].join(' · ');
}

function formatDuration(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000));
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const remainderMinutes = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return remainderMinutes > 0 ? `${hours}h ${remainderMinutes}m` : `${hours}h`;
  return `${minutes}m`;
}

export function formatGeminiUsageDetails(
  usage: GeminiUsage,
  now = Date.now(),
  stale = false,
): string {
  const reset =
    usage.resetAt === undefined
      ? 'reset unavailable'
      : `resets in ${formatDuration(usage.resetAt - now)}`;
  const lines = [
    `Gemini Ultra usage · Google AI Ultra plan${stale ? ' · stale' : ''}`,
    `month: ${roundedPercent(usage.usedPercent)} used · ${reset}`,
  ];
  if (usage.modelUsages.length > 0) {
    lines.push(
      `Models: ${usage.modelUsages.map((entry) => `${entry.modelId} ${roundedPercent(entry.usedPercent)}`).join(', ')}`,
    );
  }
  lines.push(`Updated ${formatDuration(now - usage.fetchedAt)} ago`);
  return lines.join('\n');
}

function readAuthorizationHeader(
  headers: Record<string, string | null | undefined> | undefined,
): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'authorization' && typeof value === 'string') return value.trim();
  }
  return undefined;
}

function parseGeminiUsageAuth(auth: ProviderAuthLike | undefined): ResolvedGeminiUsageAuth {
  if (auth?.source?.toLowerCase() !== 'oauth') {
    throw new GeminiUsageAuthError(
      'Sign in to google-ai-ultra with Google (OAuth) to read Google AI Ultra usage.',
    );
  }
  const header = readAuthorizationHeader(auth.auth?.headers);
  const match = header ? BEARER_HEADER_PATTERN.exec(header) : null;
  const token = match?.[1];
  if (!token || /[\x00-\x1f\x7f]/.test(token)) {
    throw new GeminiUsageAuthError(
      'Sign in to google-ai-ultra with Google (OAuth) to read Google AI Ultra usage.',
    );
  }
  const accountId = createHash('sha256').update(token).digest('hex');
  return { authorization: `Bearer ${token}`, accountId };
}

function createBoundary(options: { signal?: AbortSignal; timeoutMs?: number }) {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', abortFromParent, { once: true });
  if (options.signal?.aborted) abortFromParent();
  const timeoutMs = options.timeoutMs ?? 5_000;
  const timeout = setTimeout(
    () =>
      controller.abort(
        new GeminiUsageError(`Gemini Ultra usage request timed out after ${timeoutMs}ms`),
      ),
    timeoutMs,
  );
  timeout.unref?.();
  let rejectForAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectForAbort = () =>
      reject(
        controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error('Gemini Ultra usage request was aborted'),
      );
    controller.signal.addEventListener('abort', rejectForAbort, { once: true });
    if (controller.signal.aborted) rejectForAbort();
  });

  return {
    signal: controller.signal,
    aborted,
    cleanup() {
      clearTimeout(timeout);
      controller.signal.removeEventListener('abort', rejectForAbort);
      options.signal?.removeEventListener('abort', abortFromParent);
    },
  };
}

export async function resolveGeminiUsageAuth(
  options: GeminiUsageBoundaryOptions,
): Promise<ResolvedGeminiUsageAuth> {
  const boundary = createBoundary(options);
  try {
    return parseGeminiUsageAuth(await Promise.race([options.getProviderAuth(), boundary.aborted]));
  } finally {
    boundary.cleanup();
  }
}

async function readBoundedBody(response: Response): Promise<string> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_USAGE_RESPONSE_BYTES) {
    try {
      await response.body?.cancel();
    } catch {
      // The bounded-size failure remains authoritative when cancellation fails.
    }
    throw new GeminiUsageError('Gemini Ultra usage response is too large');
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_USAGE_RESPONSE_BYTES) {
        await reader.cancel();
        throw new GeminiUsageError('Gemini Ultra usage response is too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

export async function fetchGeminiUsage(options: FetchGeminiUsageOptions): Promise<GeminiUsage> {
  const boundary = createBoundary(options);
  try {
    const { authorization } =
      options.resolvedAuth ??
      parseGeminiUsageAuth(await Promise.race([options.getProviderAuth(), boundary.aborted]));
    const response = await Promise.race([
      (options.fetch ?? globalThis.fetch)(GEMINI_USAGE_ENDPOINT, {
        method: 'GET',
        redirect: 'error',
        signal: boundary.signal,
        headers: {
          accept: 'application/json',
          authorization,
        },
      }),
      boundary.aborted,
    ]);
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // The sanitized HTTP failure remains authoritative when cancellation fails.
      }
      throw new GeminiUsageError(`Gemini Ultra usage request failed with HTTP ${response.status}`);
    }
    const body = await Promise.race([readBoundedBody(response), boundary.aborted]);
    return parseGeminiUsage(body, (options.now ?? Date.now)());
  } finally {
    boundary.cleanup();
  }
}
