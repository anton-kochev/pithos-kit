import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GEMINI_USAGE_ENDPOINT,
  GeminiUsageAuthError,
  GeminiUsageError,
  fetchGeminiUsage,
  formatGeminiUsageDetails,
  formatGeminiUsageFooter,
  parseGeminiUsage,
  resolveGeminiUsageAuth,
} from '../src/gemini-usage.ts';

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const HOUR_MS = 3_600_000;

function usagePayload(remainingPercentage = 84.3, resetTime = '2027-01-01T08:00:00Z') {
  return {
    remainingPercentage,
    resetTime,
    modelUsages: [
      { modelId: 'gemini-4-hydrogen', usedPercentage: 6.3 },
      { modelId: 'gemini-4-neon', usedPercentage: 93.7 },
    ],
  };
}

describe('Gemini Ultra usage parsing and formatting', () => {
  it('parses remaining percentage into used percentage with reset time and sorted model breakdown', () => {
    const usage = parseGeminiUsage(usagePayload(), NOW);

    assert.equal(usage.fetchedAt, NOW);
    assert.equal(Math.round(usage.usedPercent * 10) / 10, 15.7);
    assert.equal(usage.resetAt, Date.parse('2027-01-01T08:00:00Z'));
    assert.deepEqual(usage.modelUsages, [
      { modelId: 'gemini-4-neon', usedPercent: 93.7 },
      { modelId: 'gemini-4-hydrogen', usedPercent: 6.3 },
    ]);
  });

  it('omits model breakdown when overall usage is zero', () => {
    const usage = parseGeminiUsage(usagePayload(100), NOW);

    assert.equal(usage.usedPercent, 0);
    assert.deepEqual(usage.modelUsages, []);
  });

  it('accepts zero remaining percentage as 100% used', () => {
    const usage = parseGeminiUsage(usagePayload(0), NOW);

    assert.equal(usage.usedPercent, 100);
    assert.equal(formatGeminiUsageFooter(usage, false, NOW), 'Gemini Ultra · mo 100% ▲ (↻ 16d)');
  });

  it('formats footer countdowns across day, hour, sub-hour, due, stale, and missing reset states', () => {
    for (const [milliseconds, expected] of [
      [24 * HOUR_MS, '1d'],
      [24 * HOUR_MS - 1, '23h'],
      [HOUR_MS, '1h'],
      [HOUR_MS - 1, '<1h'],
      [1, '<1h'],
    ] as const) {
      assert.equal(
        formatGeminiUsageFooter(
          { fetchedAt: NOW, usedPercent: 15.7, resetAt: NOW + milliseconds, modelUsages: [] },
          false,
          NOW,
        ),
        `Gemini Ultra · mo 16% ▼ (↻ ${expected})`,
      );
    }

    assert.equal(
      formatGeminiUsageFooter(
        { fetchedAt: NOW, usedPercent: 42, resetAt: NOW, modelUsages: [] },
        true,
        NOW,
      ),
      'Gemini Ultra · mo 42% (↻ due) · stale',
    );
    assert.equal(
      formatGeminiUsageFooter({ fetchedAt: NOW, usedPercent: 42, modelUsages: [] }, false, NOW),
      'Gemini Ultra · mo 42%',
    );
  });

  it('colors the monthly pace indicator across under, on-track, warning, and danger bands', () => {
    const theme = { fg: (color: string, text: string) => `[${color}:${text}]` };
    const resetAt = Date.parse('2027-01-01T08:00:00Z'); // ~45.7% elapsed at NOW

    assert.equal(
      formatGeminiUsageFooter(
        { fetchedAt: NOW, usedPercent: 40, resetAt, modelUsages: [] },
        false,
        NOW,
        theme,
      ),
      'Gemini Ultra · mo 40% [success:▼] (↻ 16d)',
    );
    assert.equal(
      formatGeminiUsageFooter(
        { fetchedAt: NOW, usedPercent: 46, resetAt, modelUsages: [] },
        false,
        NOW,
        theme,
      ),
      'Gemini Ultra · mo 46% [success:●] (↻ 16d)',
    );
    assert.equal(
      formatGeminiUsageFooter(
        { fetchedAt: NOW, usedPercent: 55, resetAt, modelUsages: [] },
        false,
        NOW,
        theme,
      ),
      'Gemini Ultra · mo 55% [warning:▲] (↻ 16d)',
    );
    assert.equal(
      formatGeminiUsageFooter(
        { fetchedAt: NOW, usedPercent: 65, resetAt, modelUsages: [] },
        false,
        NOW,
        theme,
      ),
      'Gemini Ultra · mo 65% [error:▲] (↻ 16d)',
    );
  });

  it('clamps end-of-month reset dates cleanly when computing monthly pace', () => {
    const resetAt = Date.parse('2027-03-31T00:00:00Z'); // 1 month before clamps to 2027-02-28T00:00:00Z (31 days)
    const halfway = Date.parse('2027-03-15T12:00:00Z'); // exactly 50% elapsed
    const theme = { fg: (color: string, text: string) => `[${color}:${text}]` };

    assert.equal(
      formatGeminiUsageFooter(
        { fetchedAt: halfway, usedPercent: 50, resetAt, modelUsages: [] },
        false,
        halfway,
        theme,
      ),
      'Gemini Ultra · mo 50% [success:●] (↻ 15d)',
    );
  });

  it('drops invalid or timezone-less reset timestamps and ignores malformed model entries', () => {
    const usage = parseGeminiUsage(
      {
        remainingPercentage: 50,
        resetTime: '2027-01-01T08:00:00',
        modelUsages: [
          { modelId: 'gemini-4-neon', usedPercentage: 75 },
          { modelId: 'bad model id!', usedPercentage: 25 },
          { modelId: 'gemini-4-carbon', usedPercentage: 0 },
          { modelId: 'gemini-4-hydrogen', usedPercentage: 150 },
          null,
        ],
      },
      NOW,
    );

    assert.equal(usage.resetAt, undefined);
    assert.deepEqual(usage.modelUsages, [{ modelId: 'gemini-4-neon', usedPercent: 75 }]);
  });

  it('rejects empty objects, invalid percentages, invalid JSON, and oversized payloads', () => {
    assert.throws(() => parseGeminiUsage({}, NOW), GeminiUsageError);
    assert.throws(
      () => parseGeminiUsage({ resetTime: '2027-01-01T08:00:00Z' }, NOW),
      GeminiUsageError,
    );
    assert.throws(() => parseGeminiUsage({ remainingPercentage: -1 }, NOW), GeminiUsageError);
    assert.throws(() => parseGeminiUsage({ remainingPercentage: 101 }, NOW), GeminiUsageError);
    assert.throws(() => parseGeminiUsage({ remainingPercentage: '50' }, NOW), GeminiUsageError);
    assert.throws(() => parseGeminiUsage('not-json', NOW), GeminiUsageError);
    assert.throws(
      () =>
        parseGeminiUsage(JSON.stringify({ remainingPercentage: 50, pad: 'x'.repeat(70_000) }), NOW),
      GeminiUsageError,
    );
  });

  it('formats plan, reset, model breakdown, freshness, and stale details', () => {
    const usage = parseGeminiUsage(usagePayload(84.3, '2026-12-18T14:00:00Z'), NOW);

    assert.equal(
      formatGeminiUsageDetails(usage, NOW + 120_000, true),
      [
        'Gemini Ultra usage · Google AI Ultra plan · stale',
        'month: 16% used · resets in 3d 1h',
        'Models: gemini-4-neon 94%, gemini-4-hydrogen 6%',
        'Updated 2m ago',
      ].join('\n'),
    );

    assert.equal(
      formatGeminiUsageDetails({ fetchedAt: NOW, usedPercent: 0, modelUsages: [] }, NOW),
      [
        'Gemini Ultra usage · Google AI Ultra plan',
        'month: 0% used · reset unavailable',
        'Updated 0m ago',
      ].join('\n'),
    );
  });
});

describe('Gemini Ultra usage request', () => {
  it('resolves OAuth bearer headers case-insensitively and derives an opaque account id', async () => {
    const a = await resolveGeminiUsageAuth({
      getProviderAuth: async () => ({
        source: 'OAuth',
        auth: { headers: { authorization: 'Bearer ya29.token-a' } },
      }),
    });
    const b = await resolveGeminiUsageAuth({
      getProviderAuth: async () => ({
        source: 'OAuth',
        auth: { headers: { Authorization: 'Bearer ya29.token-b' } },
      }),
    });

    assert.equal(a.authorization, 'Bearer ya29.token-a');
    assert.notEqual(a.accountId, b.accountId);
    assert.doesNotMatch(a.accountId, /ya29\.token-a/);
  });

  it('uses resolved OAuth auth and the fixed endpoint without redirects or DPoP', async () => {
    const calls: Array<{ input: unknown; init: RequestInit | undefined }> = [];
    const usage = await fetchGeminiUsage({
      getProviderAuth: async () => ({
        source: 'OAuth',
        auth: { headers: { Authorization: 'Bearer ya29.secret-token' } },
      }),
      fetch: async (input, init) => {
        calls.push({ input, init });
        return new Response(JSON.stringify(usagePayload()), { status: 200 });
      },
      now: () => NOW,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.input, GEMINI_USAGE_ENDPOINT);
    assert.equal(calls[0]!.init?.method, 'GET');
    assert.equal(calls[0]!.init?.redirect, 'error');
    const headers = new Headers(calls[0]!.init?.headers);
    assert.equal(headers.get('accept'), 'application/json');
    assert.equal(headers.get('authorization'), 'Bearer ya29.secret-token');
    assert.equal(headers.get('dpop'), null);
    assert.equal(Math.round(usage.usedPercent), 16);
  });

  it('bounds OAuth resolution and HTTP requests with the same timeout', async () => {
    await assert.rejects(
      resolveGeminiUsageAuth({
        getProviderAuth: () => new Promise(() => {}),
        timeoutMs: 10,
      }),
      /timed out/i,
    );

    await assert.rejects(
      fetchGeminiUsage({
        getProviderAuth: async () => ({
          source: 'OAuth',
          auth: { headers: { Authorization: 'Bearer ya29.secret-token' } },
        }),
        fetch: (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
        timeoutMs: 10,
      }),
      /timed out/i,
    );
  });

  it('cancels bodies rejected by content-length or HTTP errors without leaking secrets', async () => {
    let oversizedCancelled = false;
    await assert.rejects(
      fetchGeminiUsage({
        getProviderAuth: async () => ({
          source: 'OAuth',
          auth: { headers: { Authorization: 'Bearer ya29.secret-token' } },
        }),
        fetch: async () =>
          new Response(
            new ReadableStream({
              cancel() {
                oversizedCancelled = true;
              },
            }),
            { status: 200, headers: { 'content-length': String(70 * 1024) } },
          ),
      }),
      /too large/i,
    );
    assert.equal(oversizedCancelled, true);

    let errorCancelled = false;
    await assert.rejects(
      fetchGeminiUsage({
        getProviderAuth: async () => ({
          source: 'OAuth',
          auth: { headers: { Authorization: 'Bearer ya29.secret-token' } },
        }),
        fetch: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('upstream secret body'));
              },
              cancel() {
                errorCancelled = true;
              },
            }),
            { status: 503 },
          ),
      }),
      (error: unknown) => {
        assert.ok(error instanceof GeminiUsageError);
        assert.match(error.message, /HTTP 503/);
        assert.doesNotMatch(error.message, /upstream secret/);
        return true;
      },
    );
    assert.equal(errorCancelled, true);
  });

  it('rejects non-OAuth or missing Bearer credentials with GeminiUsageAuthError', async () => {
    for (const badAuth of [
      undefined,
      { source: 'API key', auth: { headers: { Authorization: 'Bearer ya29.token' } } },
      { source: 'OAuth', auth: { apiKey: 'ya29.token' } },
      { source: 'OAuth', auth: { headers: { Authorization: 'Basic abc' } } },
      { source: 'OAuth', auth: { headers: { Authorization: 'Bearer ' } } },
    ]) {
      await assert.rejects(
        resolveGeminiUsageAuth({ getProviderAuth: async () => badAuth }),
        GeminiUsageAuthError,
      );
    }
  });
});
