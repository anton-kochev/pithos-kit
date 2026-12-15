import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  correctWithModel,
  DEFAULT_CORRECTION_TIMEOUT_MS,
  MAX_CORRECTION_TIMEOUT_MS,
  MIN_CORRECTION_TIMEOUT_MS,
  isSafeCorrection,
  normalizeTimeoutMs,
  type SquiggleConfig,
} from '../extensions/index.ts';

const model = { provider: 'openai-codex', id: 'gpt-5.4-mini', api: 'openai-codex-responses' };
const usage = {
  input: 10,
  output: 2,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 12,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const config: SquiggleConfig = {
  mode: 'on',
  model: 'openai-codex/gpt-5.4-mini',
  maxInputChars: 500,
  timeoutMs: DEFAULT_CORRECTION_TIMEOUT_MS,
};

function assistant(text: string, stopReason = 'stop') {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    stopReason,
    provider: model.provider,
    model: model.id,
    api: model.api,
    usage,
    timestamp: Date.now(),
  };
}

function createLogger() {
  const entries: Array<{ level: string; event: string; metadata?: Record<string, unknown> }> = [];
  const write = (level: string) => (event: string, metadata?: Record<string, unknown>) => {
    entries.push({ level, event, metadata });
  };
  return {
    entries,
    logger: {
      enabled: true,
      level: 'debug',
      file: '/tmp/squiggle-test.log',
      debug: write('debug'),
      info: write('info'),
      warn: write('warn'),
      error: write('error'),
    },
  };
}

function createContext(
  getApiKeyAndHeaders = async (): Promise<unknown> => ({ ok: true, apiKey: 'secret' }),
  notifications: string[] = [],
) {
  return {
    model: undefined,
    hasUI: true,
    ui: { notify: (message: string, level: string) => notifications.push(`${level}: ${message}`) },
    sessionManager: { getSessionId: () => 'session-1' },
    modelRegistry: {
      find: () => model,
      getApiKeyAndHeaders,
    },
  };
}

describe('Squiggle correction deadline and cancellation', () => {
  it('never substitutes the coding model when the exact correction model is unavailable', async () => {
    const context = {
      ...createContext(),
      model,
      modelRegistry: {
        find: () => undefined,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'secret' }),
      },
    };
    let calls = 0;
    const result = await correctWithModel(
      'text',
      context as never,
      config,
      createLogger().logger as never,
      undefined,
      (async () => {
        calls++;
        return assistant('Changed');
      }) as never,
    );
    assert.equal(calls, 0);
    assert.equal(result, null);
  });
  it('accepts only bounded timeout configuration', () => {
    assert.equal(normalizeTimeoutMs(MIN_CORRECTION_TIMEOUT_MS), MIN_CORRECTION_TIMEOUT_MS);
    assert.equal(
      normalizeTimeoutMs(String(DEFAULT_CORRECTION_TIMEOUT_MS)),
      DEFAULT_CORRECTION_TIMEOUT_MS,
    );
    assert.equal(normalizeTimeoutMs(MAX_CORRECTION_TIMEOUT_MS), MAX_CORRECTION_TIMEOUT_MS);
    for (const invalid of [
      undefined,
      0,
      MIN_CORRECTION_TIMEOUT_MS - 1,
      MAX_CORRECTION_TIMEOUT_MS + 1,
      1.5,
      '10s',
    ]) {
      assert.equal(normalizeTimeoutMs(invalid), undefined);
    }
  });

  it('uses the configured model and auth, forwards a request signal, and completes normally', async () => {
    let receivedModel: unknown;
    let receivedOptions: { apiKey?: string; headers?: unknown; signal: AbortSignal } | undefined;
    const context = createContext(async () => ({
      ok: true,
      apiKey: 'secret',
      headers: { 'x-test': 'header' },
    }));
    const completePrompt = async (
      selectedModel: unknown,
      _context: unknown,
      options: { apiKey?: string; headers?: unknown; signal: AbortSignal },
    ) => {
      receivedModel = selectedModel;
      receivedOptions = options;
      return assistant('Corrected prompt');
    };
    const { logger, entries } = createLogger();

    const result = await correctWithModel(
      'Corected prompt',
      context as never,
      config,
      logger as never,
      undefined,
      completePrompt as never,
    );

    assert.equal(result, 'Corrected prompt');
    assert.equal(receivedModel, model);
    assert.equal(receivedOptions?.apiKey, 'secret');
    assert.deepEqual(receivedOptions?.headers, { 'x-test': 'header' });
    assert.equal(receivedOptions?.signal.aborted, false);
    assert.equal(entries.at(-1)?.event, 'model.correct.complete');
  });

  it('times out promptly when authentication or the provider ignores cancellation', async () => {
    for (const stage of ['authentication', 'completion'] as const) {
      let receivedSignal: AbortSignal | undefined;
      const context = createContext(
        stage === 'authentication' ? async () => new Promise(() => undefined) : undefined,
      );
      const completePrompt = async (
        _model: unknown,
        _context: unknown,
        options: { signal: AbortSignal },
      ) => {
        receivedSignal = options.signal;
        return new Promise(() => undefined);
      };
      const { logger, entries } = createLogger();

      const result = await correctWithModel(
        'Corected prompt',
        context as never,
        { ...config, timeoutMs: 5 },
        logger as never,
        undefined,
        completePrompt as never,
      );

      assert.equal(result, null, stage);
      assert.equal(entries.at(-1)?.event, 'model.correct.timeout', stage);
      if (stage === 'completion') assert.equal(receivedSignal?.aborted, true);
    }
  });

  it('reports timeout when the provider honors the deadline abort', async () => {
    for (const outcome of ['resolve-aborted', 'reject-aborted'] as const) {
      const context = createContext();
      const completePrompt = async (
        _model: unknown,
        _context: unknown,
        options: { signal: AbortSignal },
      ) =>
        new Promise((resolve, reject) => {
          options.signal.addEventListener(
            'abort',
            () =>
              outcome === 'resolve-aborted'
                ? resolve(assistant('Partial', 'aborted'))
                : reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        });
      const { logger, entries } = createLogger();

      assert.equal(
        await correctWithModel(
          'Corected prompt',
          context as never,
          { ...config, timeoutMs: 5 },
          logger as never,
          undefined,
          completePrompt as never,
        ),
        null,
        outcome,
      );
      assert.equal(entries.at(-1)?.event, 'model.correct.timeout', outcome);
    }
  });

  it('handles pre-existing and in-flight external cancellation without waiting for the deadline', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let authenticated = false;
    let logged = createLogger();
    assert.equal(
      await correctWithModel(
        'Corected prompt',
        createContext(async () => {
          authenticated = true;
          return { ok: true, apiKey: 'secret' };
        }) as never,
        config,
        logged.logger as never,
        preAborted.signal,
      ),
      null,
    );
    assert.equal(authenticated, false);
    assert.equal(logged.entries.at(-1)?.event, 'model.correct.cancelled');

    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    let markCompletionStarted!: () => void;
    const completionStarted = new Promise<void>((resolve) => {
      markCompletionStarted = resolve;
    });
    logged = createLogger();
    const completePrompt = async (
      _model: unknown,
      _context: unknown,
      options: { signal: AbortSignal },
    ) => {
      receivedSignal = options.signal;
      markCompletionStarted();
      return new Promise(() => undefined);
    };
    const pending = correctWithModel(
      'Corected prompt',
      createContext() as never,
      config,
      logged.logger as never,
      controller.signal,
      completePrompt as never,
    );
    await completionStarted;
    controller.abort();

    assert.equal(await pending, null);
    assert.equal(receivedSignal?.aborted, true);
    assert.equal(logged.entries.at(-1)?.event, 'model.correct.cancelled');
  });

  it('logs genuine request errors separately from cancellation and timeout', async () => {
    const { logger, entries } = createLogger();
    const result = await correctWithModel(
      'Corected prompt',
      createContext() as never,
      config,
      logger as never,
      undefined,
      (async () => {
        throw new Error('network down');
      }) as never,
    );

    assert.equal(result, null);
    assert.equal(entries.at(-1)?.event, 'model.correct.error');
    assert.deepEqual(entries.at(-1)?.metadata?.error, { name: 'Error', message: 'network down' });
  });

  it('preserves usage when the model returns an aborted response', async () => {
    const { logger, entries } = createLogger();
    const result = await correctWithModel(
      'Corected prompt',
      createContext() as never,
      config,
      logger as never,
      undefined,
      (async () => assistant('Partial', 'aborted')) as never,
    );

    assert.equal(result, null);
    assert.equal(entries.at(-1)?.event, 'model.correct.aborted');
    assert.deepEqual(entries.at(-1)?.metadata?.usage, {
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 12,
      costUsd: 0,
    });
  });

  it('never uses text from a cut-off or failed reply, so a partial correction cannot replace the prompt', async () => {
    for (const stopReason of ['length', 'error']) {
      const { logger, entries } = createLogger();
      const result = await correctWithModel(
        'Corected prompt that is longer',
        createContext() as never,
        config,
        logger as never,
        undefined,
        (async () => assistant('Corrected prompt', stopReason)) as never,
      );

      assert.equal(result, null, stopReason);
      assert.equal(entries.at(-1)?.event, 'model.correct.incomplete', stopReason);
      assert.equal(entries.at(-1)?.metadata?.stopReason, stopReason);
      assert.equal(entries.at(-1)?.metadata?.usage !== undefined, true);
    }
  });

  it('returns only the text of a Gemini-shaped reply, without its thought summary', async () => {
    const result = await correctWithModel(
      'Corected prompt',
      createContext() as never,
      config,
      createLogger().logger as never,
      undefined,
      (async () => ({
        ...assistant('Corrected prompt'),
        provider: 'google',
        model: 'gemini-3.5-flash',
        api: 'google-generative-ai',
        content: [
          {
            type: 'thinking',
            thinking: '**Fixing the typo**',
            thinkingSignature: 'CiQBjz1rX3Ag==',
          },
          { type: 'text', text: 'Corrected prompt\n', textSignature: 'EpQCCpECAdHtim9Tq0Jx==' },
        ],
      })) as never,
    );

    assert.equal(result, 'Corrected prompt');
  });

  it('works with OAuth logins that authenticate by header and env, without an API key (e.g. google-ai-ultra)', async () => {
    let receivedOptions: Record<string, unknown> | undefined;
    const context = createContext(async () => ({
      ok: true,
      headers: { Authorization: 'Bearer token' },
      env: { GOOGLE_CLOUD_PROJECT: 'p' },
    }));
    const result = await correctWithModel(
      'Corected prompt',
      context as never,
      config,
      createLogger().logger as never,
      undefined,
      (async (_model: unknown, _context: unknown, options: Record<string, unknown>) => {
        receivedOptions = options;
        return assistant('Corrected prompt');
      }) as never,
    );

    assert.equal(result, 'Corrected prompt');
    assert.equal(receivedOptions?.apiKey, undefined);
    assert.deepEqual(receivedOptions?.headers, { Authorization: 'Bearer token' });
    assert.deepEqual(receivedOptions?.env, { GOOGLE_CLOUD_PROJECT: 'p' });
  });

  it('still skips correction when the registry reports no usable auth', async () => {
    const { logger, entries } = createLogger();
    let calls = 0;
    const result = await correctWithModel(
      'Corected prompt',
      createContext(async () => ({ ok: false, error: 'no auth' })) as never,
      config,
      logger as never,
      undefined,
      (async () => {
        calls++;
        return assistant('Changed');
      }) as never,
    );
    assert.equal(result, null);
    assert.equal(calls, 0);
    assert.equal(entries.at(-1)?.event, 'model.correct.unavailable');
  });
});

const screenshotInput = '```\nThen restart Pithos.\n```\nWhat should I do exactly?';

function promptSentTo(requests: unknown[]): string {
  const request = requests.at(-1) as { messages: Array<{ content: Array<{ text: string }> }> };
  return request.messages[0]!.content[0]!.text;
}

async function correct(
  input: string,
  reply: string | ((sent: string) => string),
  notifications: string[] = [],
) {
  const requests: unknown[] = [];
  const { logger, entries } = createLogger();
  const result = await correctWithModel(
    input,
    createContext(undefined, notifications) as never,
    config,
    logger as never,
    undefined,
    (async (_model: unknown, request: unknown) => {
      requests.push(request);
      return assistant(typeof reply === 'function' ? reply(promptSentTo(requests)) : reply);
    }) as never,
  );
  return { result, requests, entries, notifications };
}

describe('Squiggle never drops content or touches code', () => {
  it('sends code as placeholders inside a data frame and restores it exactly', async () => {
    const { result, requests } = await correct(
      screenshotInput,
      '⟦SQUIGGLE_0000⟧\nWhat should I do exactly?',
    );

    assert.equal(
      promptSentTo(requests),
      '<prompt>\n⟦SQUIGGLE_0000⟧\nWhat should I do exactly?\n</prompt>',
    );
    assert.equal(result, screenshotInput);
  });

  it('strips an echoed data frame from the reply', async () => {
    const { result } = await correct('Fix teh typo.', '<prompt>\nFix the typo.\n</prompt>');

    assert.equal(result, 'Fix the typo.');
  });

  it('keeps the original prompt when the model returns what the screenshot showed', async () => {
    const notifications: string[] = [];
    const { result, entries } = await correct(
      screenshotInput,
      'Then restart Pithos.',
      notifications,
    );

    assert.equal(result, null);
    assert.equal(entries.at(-1)?.event, 'model.correct.rejected');
    assert.equal(entries.at(-1)?.metadata?.reason, 'protected');
    assert.match(notifications.at(-1) ?? '', /^warning: Squiggle skipped/);
  });

  it('keeps the original prompt when the model drops a sentence', async () => {
    const { result, entries } = await correct(screenshotInput, '⟦SQUIGGLE_0000⟧');

    assert.equal(result, null);
    assert.equal(entries.at(-1)?.metadata?.reason, 'content-loss');
  });

  it('keeps the original prompt when the model answers instead of correcting', async () => {
    const { result } = await correct(
      'How do I restart pithos?',
      'How do I restart Pithos?\nRun /quit, then start pithos again with the same session id from the Mac.',
    );

    assert.equal(result, null);
  });

  it('does not call the model when there is no prose to correct', async () => {
    const { result, requests } = await correct('```\nconst teh = 1;\n```', 'changed');

    assert.equal(result, null);
    assert.equal(requests.length, 0);
  });

  it('still applies ordinary spelling fixes', async () => {
    const { result, notifications } = await correct(
      'Fix teh typo in `src/aap.ts`, see https://example.com/x',
      (sent) => sent.replace('<prompt>\n', '').replace('\n</prompt>', '').replace('teh', 'the'),
    );

    assert.equal(result, 'Fix the typo in `src/aap.ts`, see https://example.com/x');
    assert.equal(notifications.length, 0);
  });

  it('judges content loss by lines, questions, and size of the change', () => {
    assert.equal(isSafeCorrection('teh', 'the'), true);
    assert.equal(isSafeCorrection('Is it ok? Fix it.', 'Is it OK? Fix it.'), true);
    assert.equal(isSafeCorrection('A.\nB.', 'A. B.'), false);
    assert.equal(isSafeCorrection('Why? Do it.', 'Do it.'), false);
    assert.equal(
      isSafeCorrection('Please refactor the payment module carefully.', 'Refactor it.'),
      false,
    );
  });
});
