import assert from 'node:assert/strict';
import {
  createEventBus,
  withFileMutationQueue,
  type ExtensionCommandContext,
} from '@earendil-works/pi-coding-agent';
import { mkdtemp, realpath, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { createUserCommentPublisher } from '../src/comment-publisher.ts';
import { captureTaskSession, loadSessionTasks, runSessionOperation } from '../src/session-store.ts';

async function fixture(t: TestContext, saved = true) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'telos-comment-publisher-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let id = 'comment-session';
  const sessionFile = saved ? join(cwd, 'session.jsonl') : undefined;
  if (sessionFile)
    await writeFile(sessionFile, JSON.stringify({ type: 'session', id, cwd }) + '\n');
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => id, getSessionFile: () => sessionFile },
  } as ExtensionCommandContext;
  const owner = captureTaskSession(ctx);
  const created = await runSessionOperation(owner, { action: 'create', title: 'Original task' });
  const taskId = created.task!.id;
  const bus = createEventBus();
  const publisher = createUserCommentPublisher(bus, ctx, owner);
  const snapshot = async () =>
    owner.filePath ? readFile(owner.filePath, 'utf8') : (await loadSessionTasks(owner)).artifact;
  return {
    ctx,
    owner,
    taskId,
    bus,
    publisher,
    snapshot,
    switchSession: () => {
      id = 'replacement-session';
    },
  };
}

it('uses the enabled input translator on submit, posts its result once, and leaves original text exact when absent or off', async (t) => {
  const f = await fixture(t);
  const source = '  Перевірено `code` 😀\nДругий рядок  ';
  const english = '  Verified `code` 😀\nSecond line  ';
  let enabled = false;
  let calls = 0;
  const discoveries: string[][] = [];
  f.bus.on('pithos.translate.input', (value) => {
    const request = value as { version: number; reply: (provider: unknown) => void };
    discoveries.push(Object.keys(request).sort());
    assert.equal(request.version, 1);
    if (enabled)
      request.reply({
        version: 1,
        translate: async (text: string) => {
          calls++;
          assert.equal(text, source);
          return { ok: true, text: english };
        },
      });
  });
  const controller = new AbortController();
  const progress: string[] = [];
  assert.equal(f.publisher.prepare().notice, undefined);
  await f.publisher
    .prepare()
    .publish(f.taskId, source, controller.signal, (message) => progress.push(message));
  assert.equal(calls, 0);
  enabled = true;
  assert.match(f.publisher.prepare().notice ?? '', /send.*translation provider.*English/i);
  const tasks = await f.publisher
    .prepare()
    .publish(f.taskId, source, controller.signal, (message) => progress.push(message));
  assert.equal(calls, 1);
  assert.deepEqual(
    tasks[0].comments.map(({ text }) => text),
    [source, english],
  );
  assert.deepEqual(
    tasks[0].comments.map(({ author }) => author),
    ['user', 'user'],
  );
  assert.equal(tasks[0].status, 'todo');
  assert.ok(progress.some((text) => /Translating/.test(text)));
  assert.equal(progress.at(-1), 'Saving comment…');
  assert.ok(
    discoveries.every((keys) => JSON.stringify(keys) === JSON.stringify(['reply', 'version'])),
  );
  assert.deepEqual((await loadSessionTasks(f.owner)).artifact.tasks, tasks);
});

it('captures the translation setting at submit before awaited eligibility reads', async (t) => {
  for (const initiallyOn of [true, false]) {
    const f = await fixture(t);
    const fs = (await import('node:fs/promises')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    let enabled = initiallyOn;
    let calls = 0;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalRead = fs.readFile;
    const mock = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
      if (args[0] === f.owner.filePath) {
        entered.resolve();
        await release.promise;
      }
      return originalRead(...args);
    });
    syncBuiltinESMExports();
    f.bus.on('pithos.translate.input', (value) => {
      if (!enabled) return;
      (value as { reply(value: unknown): void }).reply({
        version: 1,
        translate: async () => {
          calls++;
          return enabled ? { ok: true, text: 'English' } : { ok: false, kind: 'cancelled' };
        },
      });
    });
    try {
      const source = 'Перевірка';
      const pending = f.publisher
        .prepare()
        .publish(f.taskId, source, new AbortController().signal, () => {});
      const outcome = initiallyOn ? assert.rejects(pending, /cancelled/) : pending;
      await entered.promise;
      enabled = !initiallyOn;
      release.resolve();
      await outcome;
      const comments = (await loadSessionTasks(f.owner)).artifact.tasks[0].comments;
      assert.equal(comments.length, initiallyOn ? 0 : 1);
      if (!initiallyOn) assert.equal(comments[0].text, source);
      assert.equal(calls, initiallyOn ? 1 : 0);
    } finally {
      release.resolve();
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

it('does not post or leak source on discovery, translation or final-length failures', async (t) => {
  const f = await fixture(t);
  const source = 'PRIVATE_COMMENT_TEXT';
  const before = await f.snapshot();
  const signal = new AbortController().signal;
  const provider = (translate: (text: string, signal: AbortSignal) => Promise<unknown>) => ({
    version: 1,
    translate,
  });
  let respond: (reply: (value: unknown) => void) => void = () => {};
  let manualNotices = 0;
  f.bus.on('pithos.telos.plan-review', () => manualNotices++);
  f.bus.on('pithos.translate.input', (value) =>
    respond((value as { reply(value: unknown): void }).reply),
  );
  const good = provider(async (text) => ({ ok: true, text }));
  for (const scenario of [
    {
      respond: (reply: any) => {
        reply(good);
        reply(good);
      },
      error: /integration/,
    },
    {
      respond: (reply: any) => reply({ version: 2, translate: good.translate }),
      error: /incompatible/,
    },
    { respond: (reply: any) => reply(null), error: /integration/ },
    {
      respond: (reply: any) =>
        reply(
          provider(async () => {
            throw new Error(source);
          }),
        ),
      error: /translation failed/,
    },
    {
      respond: (reply: any) =>
        reply(provider(async () => ({ ok: false, kind: 'request-failed', error: source }))),
      error: /translation failed/,
    },
    {
      respond: (reply: any) =>
        reply(provider(async () => ({ ok: false, kind: 'timeout', error: source }))),
      error: /timed out/,
    },
    { respond: (reply: any) => reply(provider(async () => undefined)), error: /invalid result/ },
    {
      respond: (reply: any) => reply(provider(async () => ({ ok: true, text: ' ' }))),
      error: /invalid result/,
    },
    {
      respond: (reply: any) => reply(provider(async () => ({ ok: true, text: '😀'.repeat(1001) }))),
      error: /1000 Unicode/,
    },
  ]) {
    respond = scenario.respond;
    await assert.rejects(
      () => f.publisher.prepare().publish(f.taskId, source, signal, () => {}),
      (error: Error) => {
        assert.match(error.message, scenario.error);
        assert.doesNotMatch(error.message, /PRIVATE_COMMENT_TEXT/);
        return true;
      },
    );
    assert.deepEqual(await f.snapshot(), before);
  }
  assert.equal(manualNotices, 0, 'failed translations never enter the task mutation queue');
  let calls = 0;
  respond = (reply) =>
    reply(
      provider(async (text) => {
        calls++;
        return { ok: true, text };
      }),
    );
  for (const text of ['', '  ', '😀'.repeat(1001)])
    await assert.rejects(
      () => f.publisher.prepare().publish(f.taskId, text, signal, () => {}),
      /Comment text/,
    );
  assert.equal(calls, 0);
  await runSessionOperation(f.owner, { action: 'archive', id: f.taskId });
  await assert.rejects(
    () => f.publisher.prepare().publish(f.taskId, source, signal, () => {}),
    /Archived tasks/,
  );
  assert.equal(calls, 0);
});

it('rejects late translation after cancellation, session replacement, or an intervening archive', async (t) => {
  for (const change of ['cancel', 'switch', 'archive'] as const) {
    const f = await fixture(t, change !== 'cancel');
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const translation = Promise.withResolvers<unknown>();
    let providerSignal: AbortSignal | undefined;
    f.bus.on('pithos.translate.input', (value) =>
      (value as { reply(value: unknown): void }).reply({
        version: 1,
        translate: (_: string, signal: AbortSignal) => {
          providerSignal = signal;
          entered.resolve();
          return translation.promise;
        },
      }),
    );
    const pending = f.publisher
      .prepare()
      .publish(f.taskId, 'Not yet translated', controller.signal, () => {});
    const rejected = assert.rejects(
      pending,
      change === 'archive'
        ? /Archived tasks/
        : change === 'cancel'
          ? /cancelled/
          : /no longer current/,
    );
    await entered.promise;
    if (change === 'cancel') {
      controller.abort();
      assert.ok(providerSignal?.aborted);
      await rejected; // The composer must recover even if the provider ignores abort.
    } else if (change === 'switch') f.switchSession();
    else await runSessionOperation(f.owner, { action: 'archive', id: f.taskId });
    const before = await f.snapshot();
    translation.resolve({ ok: true, text: 'Late answer' });
    await rejected;
    assert.deepEqual(await f.snapshot(), before);
  }
});

it('does not translate an agent comment even when the provider is available', async (t) => {
  // The actual agent path must not pass through the human comment publisher.
  const f = await fixture(t);
  let tool: any;
  const { default: telos } = await import('../src/telos.ts');
  telos({
    events: f.bus,
    on() {},
    registerCommand() {},
    registerTool(value: unknown) {
      tool = value;
    },
  } as never);
  let translations = 0;
  f.bus.on('pithos.translate.input', () => translations++);
  await tool.execute(
    'agent-comment',
    { action: 'comment', id: f.taskId, text: 'Запис агента' },
    undefined,
    undefined,
    f.ctx,
  );
  assert.equal(translations, 0);
  assert.deepEqual(
    (await loadSessionTasks(f.owner)).artifact.tasks[0].comments.map(({ author, text }) => ({
      author,
      text,
    })),
    [{ author: 'agent', text: 'Запис агента' }],
  );
});

it('cancels a manual append waiting for the task queue and rejects a stale session', async (t) => {
  for (const change of ['cancel', 'switch']) {
    const f = await fixture(t);
    const before = await f.snapshot();
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const notice = Promise.withResolvers<void>();
    const block = withFileMutationQueue(f.owner.filePath!, async () => {
      entered.resolve();
      await release.promise;
    });
    f.bus.on('pithos.telos.plan-review', () => notice.resolve());
    await entered.promise;
    try {
      const pending = f.publisher
        .prepare()
        .publish(f.taskId, 'Never post this', controller.signal, () => {});
      const rejected = assert.rejects(
        pending,
        change === 'cancel' ? /cancelled/ : /no longer current/,
      );
      await notice.promise;
      if (change === 'cancel') controller.abort();
      else f.switchSession();
      release.resolve();
      await rejected;
      assert.deepEqual(await f.snapshot(), before);
      if (change === 'switch')
        assert.equal((await loadSessionTasks(captureTaskSession(f.ctx))).existed, false);
    } finally {
      release.resolve();
      await block;
    }
  }
});

it('rechecks cancellation immediately before a persisted comment commits', async (t) => {
  const f = await fixture(t);
  const filePath = f.owner.filePath!;
  const before = await f.snapshot();
  const controller = new AbortController();
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const originalLstat = fs.lstat;
  let prepared = false;
  const mock = t.mock.method(fs, 'lstat', async (...args: Parameters<typeof fs.lstat>) => {
    const result = await originalLstat(...args);
    if (
      args[0] === filePath &&
      (await readdir(dirname(filePath))).some((name) => name.endsWith('.tmp'))
    ) {
      prepared = true;
      controller.abort();
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () =>
        f.publisher.prepare().publish(f.taskId, 'Cancelled at commit', controller.signal, () => {}),
      /cancelled/,
    );
    assert.ok(prepared);
    assert.deepEqual(await f.snapshot(), before);
    assert.equal((await readdir(dirname(filePath))).length, 1);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
