import assert from 'node:assert/strict';
import {
  readFileSync,
  promises as fsPromises,
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runGuildRole } from '../src/runner';
import { describe, it } from 'node:test';
import { createEventBus, initTheme } from '@earendil-works/pi-coding-agent';
import { Value } from 'typebox/value';
import { Check } from 'typebox/value';
import {
  GUILD_MEMBER_ALIASES,
  GUILD_PROFILES,
  GUILD_ROLE_DEFINITIONS,
  GUILD_ROLES,
  GUILD_TARGETS,
} from '../src/agents';
import { registerGuild, type GuildDependencies } from '../src/guild';
import type { GuildRoleRunResult, RunGuildRoleOptions } from '../src/runner';
import { LiveTranscriptStore } from '../src/live-transcript.ts';
import {
  createGuildBackgroundRuntime,
  type GuildExecutionRuntime,
} from '../src/background-runtime.ts';
import type { GuildOwner } from '../src/execution-authority.ts';
import type { RunBackgroundGuildRoleOptions } from '../src/background-runner.ts';
import { EventEmitter, getEventListeners } from 'node:events';
import {
  buildTask as buildHostTask,
  renderReport,
  validateResult,
  type TddCheck,
  type TddObservation,
} from '../src/protocol.ts';
import { buildTask, report } from './protocol-fixtures.ts';

function backgroundResult(options: RunBackgroundGuildRoleOptions) {
  const task = buildHostTask({
    role: options.role,
    profile: options.profile,
    task: options.task,
    practices: options.practices,
    runId: options.runId!,
    taskId: options.taskId!,
  });
  return resultFor(options, {
    runId: task.runId,
    taskId: task.taskId,
    report: validateResult(report(task), task),
  });
}

function runtimeFixture(
  runner: (options: RunBackgroundGuildRoleOptions) => Promise<GuildRoleRunResult>,
) {
  const actual = createGuildBackgroundRuntime({
    bus: { emit() {} },
    parentEnvironment: { PITHOS_GUILD_PLAN_MODE: 'standalone' },
    runner,
  });
  let owner!: GuildOwner;
  let activations = 0;
  const runtime: GuildExecutionRuntime = {
    ...actual,
    activate() {
      activations++;
      owner = actual.activate();
      return owner;
    },
  };
  return {
    runtime,
    get owner() {
      return owner;
    },
    get activations() {
      return activations;
    },
  };
}
const backgroundContext = () => ({
  cwd: process.cwd(),
  projectTrusted: false,
  getBranch: () => [],
});

initTheme();

it('shares one runtime participant Plan lease across blocking handovers', async (t) => {
  const fixture = runtimeFixture(() =>
    assert.fail('blocking handovers must not start background runs'),
  );
  const pi = fakePi();
  const ctx = context();
  const calls: string[] = [];
  let factories = 0;
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => {
      factories++;
      return fixture.runtime;
    },
    run: async (options) => {
      calls.push(options.task);
      return resultFor(options);
    },
  });
  t.after(async () => {
    await pi.handlers.get('session_shutdown')({}, ctx);
    await fixture.runtime.shutdown();
  });
  const hold = fixture.runtime.planParticipant.tryAcquire({});
  assert.equal(hold.kind, 'held');
  if (hold.kind !== 'held') return;
  const tool = () =>
    pi.tool.execute(
      'held-tool',
      { role: 'explorer', profile: 'general', task: 'tool' },
      undefined,
      undefined,
      ctx,
    );
  const refused = await tool();
  assert.deepEqual(calls, [], 'a real registry lease must prevent blocking admission');
  assert.equal(refused.details.status, 'failed');
  assert.match(refused.details.error, /Plan hold/i);
  hold.lease.release();
  assert.equal((await tool()).details.status, 'completed');
  assert.deepEqual(calls, ['tool']);
  assert.equal(factories, 1);
  assert.equal(fixture.activations, 1);
  assert.deepEqual(
    fixture.runtime.list(fixture.owner),
    [],
    'blocking reports do not become background records',
  );
});

it('refuses blocking handovers for every nonterminal background state and resumes after cleanup', async () => {
  for (const state of ['queued', 'running', 'waiting', 'stopping'] as const) {
    const gate = deferred<void>();
    const cleanup = deferred<void>();
    const fixture = runtimeFixture(async (options) => {
      const question = new AbortController();
      try {
        if (state === 'waiting') await options.onQuestion('Continue?', question.signal);
      } finally {
        await cleanup.promise;
      }
      return backgroundResult(options);
    });
    const pi = fakePi();
    const ctx = context();
    const calls: string[] = [];
    registerGuild(pi.api as never, {
      createExecutionRuntime: () => fixture.runtime,
      run: async (options) => {
        calls.push(options.task);
        return resultFor(options);
      },
    });
    let barrier: Promise<void> | undefined;
    try {
      if (state === 'queued')
        barrier = fixture.runtime.runExclusive(fixture.owner, () => gate.promise);
      const background = fixture.runtime.start(
        fixture.owner,
        { role: 'reviewer', profile: 'general', task: 'Background fixture' },
        backgroundContext(),
      );
      if (state === 'stopping') void fixture.runtime.cancel(fixture.owner, background.id);
      assert.equal(fixture.runtime.status(fixture.owner, background.id).status, state);
      const tool = () =>
        pi.tool.execute(
          `background-${state}`,
          { role: 'coder', profile: 'general', task: 'tool' },
          undefined,
          undefined,
          ctx,
        );
      const refused = await tool();
      assert.deepEqual(calls, [], `${state} background ownership must veto blocking handovers`);
      assert.equal(refused.details.status, 'failed');
      assert.match(refused.details.error, /Background work is still active/);
      const cancelled = fixture.runtime.cancel(fixture.owner, background.id);
      gate.resolve();
      cleanup.resolve();
      await Promise.all([cancelled, barrier]);
      assert.equal(fixture.runtime.status(fixture.owner, background.id).status, 'cancelled');
      assert.equal((await tool()).details.status, 'completed');
      assert.deepEqual(calls, ['tool']);
      assert.equal(
        fixture.runtime.list(fixture.owner).length,
        1,
        'retained terminal background records do not veto blocking work',
      );
    } finally {
      gate.resolve();
      cleanup.resolve();
      await pi.handlers.get('session_shutdown')({}, ctx);
      await fixture.runtime.shutdown();
      await barrier;
    }
  }
});

it('drains more than eight blocking handovers FIFO before background work', async (t) => {
  const pi = fakePi();
  const ctx = context();
  const gates = Array.from({ length: 12 }, () => deferred<void>());
  const backgroundGate = deferred<void>();
  const starts: string[] = [];
  const runs: Promise<any>[] = [];
  let active = 0;
  let maximum = 0;
  let factories = 0;
  const fixture = runtimeFixture(async (options) => {
    starts.push('background');
    maximum = Math.max(maximum, ++active);
    try {
      await backgroundGate.promise;
      return backgroundResult(options);
    } finally {
      active--;
    }
  });
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => {
      factories++;
      return fixture.runtime;
    },
    run: async (options) => {
      starts.push(options.task);
      maximum = Math.max(maximum, ++active);
      try {
        await gates[Number(options.task.slice(5))].promise;
        return resultFor(options);
      } finally {
        active--;
      }
    },
  });
  t.after(async () => {
    gates.forEach((gate) => gate.resolve());
    backgroundGate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    await fixture.runtime.shutdown();
    await Promise.allSettled(runs);
  });
  for (let index = 0; index < gates.length; index++) {
    const role = GUILD_ROLES[index % GUILD_ROLES.length];
    runs.push(
      pi.tool.execute(
        `mixed-${index}`,
        { role, profile: 'general', task: `work-${index}` },
        undefined,
        undefined,
        ctx,
      ),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(starts, ['work-0']);
  assert.deepEqual(fixture.runtime.planParticipant.tryAcquire({}), {
    kind: 'busy',
    outstanding: 12,
  });
  assert.deepEqual(
    fixture.runtime.list(fixture.owner),
    [],
    'all roles use exclusive operations, not background records',
  );
  const background = fixture.runtime.start(
    fixture.owner,
    { role: 'coder', profile: 'general', task: 'Background fixture' },
    backgroundContext(),
  );
  assert.equal(background.status, 'queued');
  assert.deepEqual(fixture.runtime.planParticipant.tryAcquire({}), {
    kind: 'busy',
    outstanding: 13,
  });
  for (let index = 0; index < gates.length; index++) {
    gates[index].resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(
      starts,
      index === 11
        ? [...Array.from({ length: 12 }, (_, i) => `work-${i}`), 'background']
        : Array.from({ length: index + 2 }, (_, i) => `work-${i}`),
    );
  }
  const results = await Promise.all(runs);
  assert.equal(maximum, 1);
  assert.equal(factories, 1);
  assert.equal(fixture.activations, 1);
  for (const result of results) assert.equal(result.details.status, 'completed');
  backgroundGate.resolve();
  assert.equal((await fixture.runtime.wait(fixture.owner, background.id, 1000)).reason, 'terminal');
  assert.equal(
    fixture.runtime.status(fixture.owner, background.id).status,
    'completed',
    fixture.runtime.status(fixture.owner, background.id).error,
  );
  const hold = fixture.runtime.planParticipant.tryAcquire({});
  assert.equal(hold.kind, 'held');
  if (hold.kind === 'held') hold.lease.release();
});

it('exposes a provider-compatible strict practices schema', () => {
  const pi = fakePi();
  registerGuild(pi.api as any);
  const schema = pi.tool.parameters;
  const valid = {
    role: 'coder',
    profile: 'general',
    task: 'Work',
    practices: [{ id: 'tdd', policy: 'required', phase: 'red' }],
  };
  assert.equal(Check(schema, valid), true);
  for (const practices of [
    [{ id: 'other', policy: 'required', phase: 'red' }],
    [{ id: 'tdd', policy: 'optional' }],
    [{ id: 'tdd', policy: 'required', extra: true }],
  ]) {
    assert.equal(Check(schema, { ...valid, practices }), false);
  }
  assert.doesNotMatch(JSON.stringify(schema), /"(?:anyOf|oneOf|const)"\s*:/);
});

it('exposes a provider-compatible phase review schema', () => {
  const pi = fakePi();
  registerGuild(pi.api as any);
  const schema = pi.tools.get('guild_review_phase').parameters;
  assert.doesNotMatch(JSON.stringify(schema), /"(?:anyOf|oneOf|const)"\s*:/);
  assert.ok(
    Check(schema, { runId: 'red', decision: { verdict: 'stop', reason: 'Cannot verify' } }),
  );
  assert.equal(Check(schema, { runId: 'red', decision: { verdict: 'waive' } }), false);
});

async function assertTerminal(run: Promise<any>, status: string, diagnostic?: RegExp) {
  const result = await run;
  assert.equal(result.details.status, status);
  if (diagnostic) assert.match(result.details.error, diagnostic);
}

function successfulResult(overrides: Partial<GuildRoleRunResult> = {}): GuildRoleRunResult {
  const base: GuildRoleRunResult = {
    role: 'coder',
    profile: 'dotnet',
    status: 'completed',
    report: (() => {
      const task = buildTask({ role: 'coder', profile: 'dotnet', task: 'Work' });
      return validateResult(report(task), task);
    })(),
    task: 'Implement validation',
    output: '### Status\nCompleted',
    exitCode: 0,
    stderr: '',
    model: 'gpt-5.6-sol',
    stopReason: 'stop',
    activity: 'Completed',
    usage: {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      contextTokens: 3,
      turns: 1,
    },
  };
  return {
    ...base,
    ...overrides,
    usage: overrides.usage ? { ...overrides.usage } : { ...base.usage },
  };
}

function resultFor(
  options: RunGuildRoleOptions,
  overrides: Partial<GuildRoleRunResult> = {},
): GuildRoleRunResult {
  return successfulResult({
    role: options.role,
    profile: options.profile,
    task: options.task,
    ...overrides,
  });
}

function successfulRunner(options: RunGuildRoleOptions): Promise<GuildRoleRunResult> {
  return Promise.resolve(resultFor(options));
}

function fakePi() {
  const shortcuts = new Map<string, any>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const messageRenderers = new Map<string, any>();
  const events = new EventEmitter();
  const entries: any[] = [];
  let activeTools: string[] = [];
  const listeners = new Map<string, Set<any>>();
  return {
    api: {
      events,
      getThinkingLevel: () => 'xhigh',
      getActiveTools: () => activeTools.filter((name) => tools.get(name)?.exposure !== 'hidden'),
      setActiveTools: (names: string[]) => {
        activeTools = names;
      },
      appendEntry(customType: string, data: unknown) {
        entries.push({
          id: `entry-${entries.length}`,
          parentId: entries.at(-1)?.id ?? null,
          type: 'custom',
          customType,
          data: structuredClone(data),
        });
      },
      registerShortcut(name: string, definition: any) {
        shortcuts.set(name, definition);
      },
      registerTool(definition: any) {
        tools.set(definition.name, definition);
      },
      registerCommand(name: string, definition: any) {
        commands.set(name, definition);
      },
      registerMessageRenderer(customType: string, renderer: any) {
        messageRenderers.set(customType, renderer);
      },
      sendMessage(message: any, options: any) {
        messages.push({ message, options });
      },
      on(name: string, handler: any) {
        let group = listeners.get(name);
        if (!group) {
          group = new Set();
          listeners.set(name, group);
        }
        group.add(handler);
        handlers.set(name, (...args: any[]) => {
          const callbacks = [...listeners.get(name)!];
          if (callbacks.length === 1) return callbacks[0](...args);
          return (async () => {
            let result: any;
            for (const callback of callbacks) {
              const next = await callback(...args);
              result = next ?? result;
              if (result?.action === 'handled' || result?.cancel || result?.block) return result;
              if (result?.action === 'transform')
                args[0] = { ...args[0], text: result.text, images: result.images };
            }
            return result;
          })();
        });
        return () => group!.delete(handler);
      },
    },
    get tool() {
      return tools.get('guild_handover');
    },
    tools,
    entries,
    shortcuts,
    commands,
    handlers,
    registeredHandlers: (name: string) => [...(listeners.get(name) ?? [])],
    messages,
    messageRenderers,
  };
}

async function runCustom<T>(
  factory: (tui: any, theme: any, keybindings: any, done: (value: T) => void) => any,
): Promise<T> {
  let component: any;
  try {
    return await new Promise<T>((resolve) => {
      component = factory(
        { requestRender: () => undefined },
        {
          fg: (_color: string, text: string) => text,
          bg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        },
        { matches: () => false },
        resolve,
      );
    });
  } finally {
    component?.dispose?.();
  }
}

function context(overrides: Record<string, unknown> = {}) {
  return {
    cwd: '/project',
    model: { provider: 'openai-codex', id: 'gpt-5.6-sol' },
    thinkingLevel: 'xhigh',
    hasUI: true,
    mode: 'tui',
    isIdle: () => true,
    waitForIdle: async () => undefined,
    sessionManager: { getBranch: () => [] },
    isProjectTrusted: () => true,
    ui: {
      confirm: async () => true,
      select: async () => undefined,
      editor: async () => undefined,
      custom: runCustom,
      notify: () => undefined,
      setWidget: () => undefined,
      setStatus: () => undefined,
      getEditorText: () => '',
      onTerminalInput: (_handler: any) => () => {},
    },
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function canonicalTargets(): string[] {
  return [...GUILD_TARGETS];
}

function assertCanonicalDetails(
  details: Record<string, unknown>,
  role: string,
  profile: string,
): void {
  assert.equal(details.role, role);
  assert.equal(details.profile, profile);
  assert.equal(details.source, 'package');
  assert.equal(typeof details.model, 'string');
  assert.equal(typeof details.thinkingLevel, 'string');
  assert.equal(typeof details.phase, 'string');
  assert.equal(typeof details.status, 'string');
  assert.equal(Object.hasOwn(details, 'member'), false);
  assert.equal(Object.hasOwn(details, 'memberSource'), false);
  assert.equal(Object.hasOwn(details, 'warnings'), false);
}

describe('guild extension', () => {
  it('routes every Go engineering target through the blocking tool', async () => {
    const pi = fakePi(),
      received: RunGuildRoleOptions[] = [];
    registerGuild(pi.api as never, {
      run: async (options) => {
        received.push(options);
        return resultFor(options);
      },
    });
    const ctx = context();
    for (const role of ['explorer', 'architect', 'coder', 'reviewer'] as const) {
      const task = `Inspect ${role} Go behavior`;
      const result = await pi.tool.execute(
        `go-${role}`,
        { role, profile: 'go', task },
        undefined,
        undefined,
        ctx,
      );
      assertCanonicalDetails(result.details, role, 'go');
      assert.deepEqual(
        received.slice(-1).map(({ role, profile, task }) => ({ role, profile, task })),
        [{ role, profile: 'go', task }],
      );
    }
    assert.equal(received.length, 4);
  });
  it('offers only writer/general and reports writing permissions', async () => {
    const pi = fakePi();
    const received: RunGuildRoleOptions[] = [];
    registerGuild(pi.api as never, {
      run: async (options) => {
        received.push(options);
        const envelope = buildTask({
          role: options.role,
          profile: options.profile,
          task: options.task,
        });
        const writerReport = validateResult(report(envelope), envelope);
        return resultFor(options, { report: writerReport, output: renderReport(writerReport) });
      },
    });
    const ctx = context();
    const toolResult = await pi.tool.execute(
      'writer-tool',
      { role: 'writer', profile: 'general', task: 'Revise stories/music.md' },
      undefined,
      undefined,
      ctx,
    );
    assertCanonicalDetails(toolResult.details, 'writer', 'general');
    assert.equal(toolResult.details.taskOutcome, 'succeeded');
    assert.deepEqual(toolResult.details.tools, [
      'read',
      'grep',
      'find',
      'ls',
      'git_read',
      'edit',
      'write',
      'guild_submit_result',
    ]);
    for (const profile of GUILD_PROFILES.filter((profile) => profile !== 'general')) {
      assert.throws(
        () => pi.tool.prepareArguments({ role: 'writer', profile, task: 'Write' }),
        /unsupported/i,
      );
      await assert.rejects(
        pi.tool.execute(
          'bad-writer',
          { role: 'writer', profile, task: 'Write' },
          undefined,
          undefined,
          ctx,
        ),
        /unsupported/i,
      );
    }
    assert.equal(received.length, 1);
    assert.throws(
      () =>
        pi.tool.prepareArguments({
          role: 'writer',
          profile: 'general',
          task: 'Write',
          practices: [{ id: 'tdd', policy: 'required', phase: 'red' }],
        }),
      /practices/i,
    );
  });
  it('correlates a runner observation with its parent tool call', async () => {
    const pi = fakePi();
    let received: RunGuildRoleOptions | undefined;
    registerGuild(pi.api as never, {
      run: async (options) => {
        received = options;
        return resultFor(options);
      },
    });
    await pi.tool.execute(
      'observed-tool-1',
      { role: 'explorer', profile: 'general', task: 'Inspect' },
      undefined,
      undefined,
      context(),
    );
    assert.equal(received?.runId, 'observed-tool-1');
  });

  it('publishes only the strict canonical role/profile/task schema', () => {
    const pi = fakePi();
    registerGuild(pi.api as never, { run: successfulRunner });

    const schema = pi.tool.parameters;
    assert.deepEqual(Object.keys(schema.properties), [
      'role',
      'profile',
      'taskSummary',
      'task',
      'practices',
    ]);
    assert.deepEqual(schema.required, ['role', 'profile', 'task']);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.properties.role.enum, GUILD_ROLES);
    assert.deepEqual(schema.properties.profile.enum, GUILD_PROFILES);
    assert.doesNotMatch(JSON.stringify(schema), /researcher|member/);

    assert.equal(
      Value.Check(schema, { role: 'coder', profile: 'typescript', task: 'Implement it' }),
      true,
    );
    assert.equal(Value.Check(schema, { role: 'coder', profile: 'go', task: 'Implement it' }), true);
    for (const invalid of [
      { member: 'typescript-coder', task: 'legacy public shape' },
      { role: 'researcher', profile: 'typescript', task: 'invalid role' },
      { role: 'coder', profile: 'researcher', task: 'invalid profile' },
      { role: 'coder', profile: 'typescript', task: 'extra', extra: true },
      { role: 'coder', profile: 'typescript', task: 'mixed', member: 'typescript-coder' },
    ]) {
      assert.equal(Value.Check(schema, invalid), false);
    }
  });

  it('migrates all known legacy member/task aliases and leaves every other raw shape invalid', () => {
    const pi = fakePi();
    registerGuild(pi.api as never, { run: successfulRunner });
    const prepare = pi.tool.prepareArguments;
    assert.equal(typeof prepare, 'function');

    const canonical = { role: 'coder', profile: 'dotnet', task: 'Implement validation' };
    assert.deepEqual(prepare(canonical), { ...canonical, practices: [] });

    for (const [member, target] of Object.entries(GUILD_MEMBER_ALIASES)) {
      const [role, profile] = target.split('/');
      const migrated = prepare({ member, task: `Run ${member}` });
      assert.deepEqual(migrated, { role, profile, task: `Run ${member}`, practices: [] });
      assert.equal(Object.hasOwn(migrated, 'member'), false);
      assert.equal(Value.Check(pi.tool.parameters, migrated), true);
    }

    for (const invalid of [
      { member: 'unknown-member', task: 'Do not guess' },
      { member: 'csharp-coder', role: 'coder', task: 'Mixed input' },
      { member: 'csharp-coder', profile: 'dotnet', task: 'Mixed input' },
      { member: 'csharp-coder', task: 'Extra input', extra: true },
      { member: 'csharp-coder' },
    ]) {
      assert.throws(() => prepare(invalid));
    }
  });

  it('registers agent tools and roster controls without the direct handover command', () => {
    const pi = fakePi();
    registerGuild(pi.api as never, { run: successfulRunner });

    assert.equal(pi.tool.name, 'guild_handover');
    assert.ok(pi.commands.has('guild'));
    assert.equal(pi.commands.has('guild-handover'), false);
  });

  it('registers canonical tools and no native-specialist observers', () => {
    const pi = fakePi();
    registerGuild(pi.api as never, { run: successfulRunner });

    assert.equal(pi.tool.name, 'guild_handover');
    assert.match(pi.tool.description, /role\/profile/i);
    assert.equal(typeof pi.tool.renderCall, 'function');
    assert.equal(typeof pi.tool.renderResult, 'function');
    assert.ok(pi.commands.has('guild'));
    assert.equal(pi.commands.has('specialists'), false);
    assert.equal(pi.handlers.has('tool_execution_start'), false);
    assert.equal(pi.handlers.has('tool_execution_end'), false);
    assert.equal(pi.handlers.has('message_start'), false);
  });

  it('uses shared inactive-Plan admission for blocking runs with inherited options and no override prompt', async () => {
    for (const trusted of [true, false]) {
      const pi = fakePi();
      const received: RunGuildRoleOptions[] = [];
      let confirmations = 0;
      let waits = 0;
      let trustCaptures = 0;
      registerGuild(pi.api as never, {
        run: async (options) => {
          received.push(options);
          return resultFor(options);
        },
      });
      const ctx: any = context({
        waitForIdle: async () => {
          waits += 1;
        },
        isProjectTrusted: () => {
          trustCaptures += 1;
          return trusted;
        },
      });
      ctx.ui.confirm = async () => {
        confirmations += 1;
        return true;
      };

      await pi.tool.execute(
        'tool-admission',
        { role: 'coder', profile: 'dotnet', task: 'Implement validation' },
        undefined,
        undefined,
        ctx,
      );

      assert.equal(received.length, 1);
      for (const options of received) {
        assert.equal(options.role, 'coder');
        assert.equal(options.profile, 'dotnet');
        assert.equal(options.task, 'Implement validation');
        assert.equal(options.cwd, '/project');
        assert.equal(options.model, 'openai-codex/gpt-5.6-sol');
        assert.equal(options.thinkingLevel, 'xhigh');
        assert.equal(options.projectTrusted, trusted);
        assert.ok(options.signal instanceof AbortSignal);
      }
      assert.equal(confirmations, 0);
      assert.equal(trustCaptures, 1);
      assert.equal(waits, 0);
    }
  });

  it('blocks blocking handovers while Plan mode is active or indeterminate before trust or execution', async () => {
    for (const [data, state] of [
      [{ active: true }, 'active'],
      [{}, 'indeterminate'],
    ] as const) {
      const pi = fakePi();
      let runs = 0;
      let trustCaptures = 0;
      let confirmations = 0;
      const notifications: string[] = [];
      registerGuild(pi.api as never, {
        run: async (options) => {
          runs += 1;
          return resultFor(options);
        },
      });
      const ctx: any = context({
        sessionManager: {
          getBranch: () => [{ type: 'custom', customType: 'plan-theme-state', data }],
        },
        isProjectTrusted: () => {
          trustCaptures += 1;
          return true;
        },
      });
      ctx.ui.confirm = async () => {
        confirmations += 1;
        return true;
      };
      ctx.ui.notify = (message: string) => notifications.push(message);

      await assert.rejects(
        () =>
          pi.tool.execute(
            'plan-blocked-tool',
            { role: 'architect', profile: 'typescript', task: 'Inspect boundaries' },
            undefined,
            undefined,
            ctx,
          ),
        new RegExp(`Plan mode.*${state}`, 'i'),
      );

      assert.equal(runs, 0);
      assert.equal(trustCaptures, 0);
      assert.equal(confirmations, 0);
      assert.equal(pi.messages.length, 0);
    }
  });

  it('returns canonical tool updates and result details while feeding queue phase into the compact dashboard', async () => {
    const pi = fakePi();
    const widgetUpdates: Array<string[] | undefined> = [];
    const statusUpdates: Array<string | undefined> = [];
    registerGuild(pi.api as never, {
      run: async (options) => {
        const visible = [...widgetUpdates].reverse().find(Array.isArray)?.join('\n') ?? '';
        assert.match(visible, /coder\/typescript.*running/);
        assert.doesNotMatch(visible, /openai-codex|read, grep|Ctx:/);
        assert.equal(options.task, 'Implement validation');
        options.onUpdate?.(
          resultFor(options, {
            output: 'Working',
            activity: 'Running verification',
            activityTool: 'bash',
            contextUsage: { tokens: 48000, contextWindow: 200000 },
          }),
        );
        return resultFor(options);
      },
    });
    const ctx: any = context();
    let renderedPanel: any;
    ctx.ui.setWidget = (_key: string, value: any) => {
      const rendered =
        typeof value === 'function'
          ? (renderedPanel = value(
              {
                terminal: { rows: 24 },
                requestRender: () => {
                  if (renderedPanel) widgetUpdates.push(renderedPanel.render(120));
                },
              },
              {
                name: 'test-light',
                fg: (_color: string, text: string) => text,
                bg: (_color: string, text: string) => text,
                bold: (text: string) => text,
                getBgAnsi: () => '\u001b[48;2;223;236;243m',
                getColorMode: () => 'truecolor',
              },
            )).render(120)
          : value;
      widgetUpdates.push(rendered);
    };
    ctx.ui.setStatus = (_key: string, value: string | undefined) => statusUpdates.push(value);
    const updates: any[] = [];

    const result = await pi.tool.execute(
      'visible-tool',
      { role: 'coder', profile: 'typescript', task: 'Implement validation' },
      undefined,
      (update: any) => updates.push(update),
      ctx,
    );

    assert.ok(
      widgetUpdates.some((lines) => /running #1.*Ctx: 24%/.test(lines?.join('\n') ?? '')),
      'the live row must include the child reading',
    );
    assert.ok(updates.length >= 3);
    assert.deepEqual(
      updates.slice(0, 2).map(({ details }) => details.phase),
      ['queued', 'running'],
    );
    assert.equal(updates[0].details.status, 'queued');
    assert.equal(updates[1].details.status, 'running');
    assert.equal(updates.at(-1).details.activityTool, 'bash');
    assert.ok(statusUpdates.includes('guild: 1 active'));
    assert.equal(widgetUpdates.at(-1), undefined);
    assert.equal(statusUpdates.at(-1), undefined);

    assert.equal(result.content[0].text, '### Status\nCompleted');
    assertCanonicalDetails(result.details, 'coder', 'typescript');
    assert.equal(result.details.status, 'completed');
    assert.equal(result.details.phase, 'running');
    assert.equal(result.details.task, 'Implement validation');
    assert.equal(result.details.model, 'gpt-5.6-sol');
    assert.equal(result.details.inheritedModel, 'openai-codex/gpt-5.6-sol');
    assert.equal(result.details.thinkingLevel, 'xhigh');
    assert.deepEqual(result.details.tools, [
      ...GUILD_ROLE_DEFINITIONS.coder.tools,
      'guild_submit_result',
    ]);
  });

  it('bounds rendered output and returns detected runner failures', async () => {
    const longOutput = `Report: ${'é'.repeat(40_000)}`;
    const truncatingPi = fakePi();
    registerGuild(truncatingPi.api as never, {
      run: async (options) => resultFor(options, { output: longOutput }),
    });

    const truncated = await truncatingPi.tool.execute(
      'truncate',
      { role: 'reviewer', profile: 'general', task: 'Review output' },
      undefined,
      undefined,
      context(),
    );
    assert.match(truncated.content[0].text, /Output truncated: .* bytes omitted/);
    assert.ok(Buffer.byteLength(truncated.content[0].text, 'utf8') < 53 * 1024);
    assert.equal(truncated.details.output, longOutput);

    const failingPi = fakePi();
    registerGuild(failingPi.api as never, {
      run: async (options) =>
        resultFor(options, {
          exitCode: 1,
          stopReason: 'error',
          errorMessage: 'Provider failed',
        }),
    });
    await assertTerminal(
      failingPi.tool.execute(
        'failure',
        { role: 'architect', profile: 'dotnet', task: 'Inspect architecture' },
        undefined,
        undefined,
        context(),
      ),
      'failed',
      /architect\/dotnet failed: Provider failed/,
    );
  });

  it('serializes tool runs FIFO with at most one injected runner active and captures queued trust', async () => {
    const pi = fakePi();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const releaseSecond = deferred<void>();
    const starts: string[] = [];
    let active = 0;
    let maximumActive = 0;
    let secondTrust = true;
    registerGuild(pi.api as never, {
      run: async (options) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        starts.push(options.task);
        if (options.task === 'first') {
          firstStarted.resolve();
          await releaseFirst.promise;
        } else {
          assert.equal(options.projectTrusted, true);
          assert.equal(options.cwd, '/project');
          assert.equal(options.model, 'openai-codex/gpt-5.6-sol');
          assert.equal(options.thinkingLevel, 'xhigh');
          secondStarted.resolve();
          await releaseSecond.promise;
        }
        active -= 1;
        return resultFor(options);
      },
    });

    const first = pi.tool.execute(
      'fifo-first',
      { role: 'explorer', profile: 'general', task: 'first' },
      undefined,
      undefined,
      context(),
    );
    await firstStarted.promise;
    const secondUpdates: any[] = [];
    const secondContext: any = context({ isProjectTrusted: () => secondTrust });
    const second = pi.tool.execute(
      'fifo-second',
      { role: 'coder', profile: 'angular', task: 'second' },
      undefined,
      (update: any) => secondUpdates.push(update),
      secondContext,
    );
    secondTrust = false;
    secondContext.cwd = '/different-project';
    secondContext.model = { provider: 'changed', id: 'changed-model' };
    secondContext.thinkingLevel = 'off';

    assert.deepEqual(starts, ['first']);
    assert.deepEqual(
      secondUpdates.map(({ details }) => details.phase),
      ['queued'],
    );
    releaseFirst.resolve();
    await secondStarted.promise;
    assert.deepEqual(starts, ['first', 'second']);
    releaseSecond.resolve();

    await Promise.all([first, second]);
    assert.equal(maximumActive, 1);
    assert.deepEqual(
      secondUpdates.slice(0, 2).map(({ details }) => details.phase),
      ['queued', 'running'],
    );
  });

  it('cancels queued tool work without calling the runner', async () => {
    const pi = fakePi();
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const queuedController = new AbortController();
    const reason = new Error('cancel queued handover');
    const calls: string[] = [];
    registerGuild(pi.api as never, {
      run: async (options) => {
        calls.push(options.task);
        firstStarted.resolve();
        await releaseFirst.promise;
        return resultFor(options);
      },
    });

    const first = pi.tool.execute(
      'queued-first',
      { role: 'explorer', profile: 'general', task: 'first' },
      undefined,
      undefined,
      context(),
    );
    await firstStarted.promise;
    const queuedUpdates: any[] = [];
    const queued = pi.tool.execute(
      'queued-cancelled',
      { role: 'reviewer', profile: 'general', task: 'cancelled' },
      queuedController.signal,
      (update: any) => queuedUpdates.push(update),
      context(),
    );
    const rejected = assertTerminal(queued, 'cancelled');

    queuedController.abort(reason);
    assert.deepEqual(calls, ['first']);
    assert.deepEqual(
      queuedUpdates.map(({ details }) => details.phase),
      ['queued'],
    );
    releaseFirst.resolve();

    await first;
    await rejected;
    assert.deepEqual(calls, ['first']);
  });

  it('keeps a follower queued after active abort until the runner settles', async () => {
    const pi = fakePi();
    const activeStarted = deferred<void>();
    const releaseActive = deferred<void>();
    const followerStarted = deferred<void>();
    const controller = new AbortController();
    const reason = new Error('cancel active handover');
    let activeSignal: AbortSignal | undefined;
    let followerRan = false;
    registerGuild(pi.api as never, {
      run: async (options) => {
        if (options.task === 'active') {
          activeSignal = options.signal;
          activeStarted.resolve();
          await releaseActive.promise;
        } else {
          followerRan = true;
          followerStarted.resolve();
        }
        return resultFor(options);
      },
    });

    const active = pi.tool.execute(
      'abort-active',
      { role: 'coder', profile: 'typescript', task: 'active' },
      controller.signal,
      undefined,
      context(),
    );
    const activeRejected = assertTerminal(active, 'cancelled');
    await activeStarted.promise;
    const follower = pi.tool.execute(
      'abort-follower',
      { role: 'reviewer', profile: 'general', task: 'follower' },
      undefined,
      undefined,
      context(),
    );

    controller.abort(reason);
    assert.equal(activeSignal?.aborted, true);
    await Promise.resolve();
    assert.equal(followerRan, false);
    releaseActive.resolve();
    await activeRejected;
    await followerStarted.promise;
    assert.equal((await follower).details.status, 'completed');
  });

  it('releases a queued follower after an active runner failure', async () => {
    const pi = fakePi();
    const failedStarted = deferred<void>();
    const releaseFailure = deferred<void>();
    let followerRan = false;
    registerGuild(pi.api as never, {
      run: async (options) => {
        if (options.task === 'fail') {
          failedStarted.resolve();
          await releaseFailure.promise;
          throw new Error('runner exploded');
        }
        followerRan = true;
        return resultFor(options);
      },
    });

    const failed = pi.tool.execute(
      'failure-first',
      { role: 'coder', profile: 'dotnet', task: 'fail' },
      undefined,
      undefined,
      context(),
    );
    const failedRejection = assertTerminal(failed, 'failed', /runner exploded/);
    await failedStarted.promise;
    const follower = pi.tool.execute(
      'failure-follower',
      { role: 'explorer', profile: 'general', task: 'recover' },
      undefined,
      undefined,
      context(),
    );

    assert.equal(followerRan, false);
    releaseFailure.resolve();
    await failedRejection;
    assert.equal((await follower).content[0].text, '### Status\nCompleted');
    assert.equal(followerRan, true);
  });

  it('session shutdown clears visibility immediately, closes the queue, rejects queued work, aborts active work, and awaits settlement', async () => {
    const pi = fakePi();
    const activeStarted = deferred<void>();
    const releaseActive = deferred<void>();
    let activeSignal: AbortSignal | undefined;
    let calls = 0;
    let shutdownSettled = false;
    const widgetUpdates: unknown[] = [];
    const statusUpdates: Array<string | undefined> = [];
    registerGuild(pi.api as never, {
      run: async (options) => {
        calls += 1;
        activeSignal = options.signal;
        activeStarted.resolve();
        await releaseActive.promise;
        return resultFor(options);
      },
    });
    const ctx: any = context();
    ctx.ui.setWidget = (_key: string, value: unknown) => widgetUpdates.push(value);
    ctx.ui.setStatus = (_key: string, value: string | undefined) => statusUpdates.push(value);

    const active = pi.tool.execute(
      'shutdown-active',
      { role: 'coder', profile: 'dotnet', task: 'active' },
      undefined,
      undefined,
      ctx,
    );
    const activeRejected = assertTerminal(active, 'cancelled', /shut down/i);
    await activeStarted.promise;
    const queued = pi.tool.execute(
      'shutdown-queued',
      { role: 'reviewer', profile: 'general', task: 'queued' },
      undefined,
      undefined,
      ctx,
    );
    const queuedRejected = assertTerminal(queued, 'cancelled', /shut down/i);

    const shutdown = pi.handlers.get('session_shutdown')({}, ctx);
    void shutdown.then(() => {
      shutdownSettled = true;
    });
    assert.equal(activeSignal?.aborted, true);
    assert.equal(calls, 1);
    assert.equal(widgetUpdates.at(-1), undefined);
    assert.equal(statusUpdates.at(-1), undefined);
    await Promise.resolve();
    assert.equal(shutdownSettled, false);

    releaseActive.resolve();
    await Promise.all([activeRejected, queuedRejected, shutdown]);
    assert.equal(shutdownSettled, true);
    await assertTerminal(
      pi.tool.execute(
        'shutdown-late',
        { role: 'explorer', profile: 'general', task: 'late' },
        undefined,
        undefined,
        ctx,
      ),
      'cancelled',
      /shut down/i,
    );
    assert.equal(calls, 1);
  });

  it('lists the fixed canonical roster and explicit aliases without discovery sources or warnings', async () => {
    const pi = fakePi();
    let runs = 0;
    const notifications: Array<{ message: string; level: string }> = [];
    registerGuild(pi.api as never, {
      run: async (options) => {
        runs += 1;
        return resultFor(options);
      },
    });
    const ctx: any = context();
    ctx.ui.notify = (message: string, level: string) => notifications.push({ message, level });

    await pi.commands.get('guild').handler('', ctx);

    assert.equal(runs, 0);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].level, 'info');
    const roster = notifications[0].message;
    assert.deepEqual(
      [...roster.matchAll(/^- (explorer|architect|coder|reviewer|writer) \[(.+?)\]/gm)].map(
        (match) => [match[1], match[2]],
      ),
      [
        ['explorer', 'read-only'],
        ['architect', 'read-only'],
        ['coder', 'write-enabled'],
        ['reviewer', 'read-only review'],
        ['writer', 'write-enabled (no shell)'],
      ],
    );
    assert.deepEqual(
      [...roster.matchAll(new RegExp(`^- (${GUILD_PROFILES.join('|')}) —`, 'gm'))].map(
        (match) => match[1],
      ),
      GUILD_PROFILES,
    );
    for (const [alias, target] of Object.entries(GUILD_MEMBER_ALIASES)) {
      assert.match(roster, new RegExp(`${alias} → ${target.replace('/', '\\/')}`));
    }
    assert.doesNotMatch(
      roster,
      /Warnings:|discovery|override|\[(?:builtin|user|project)\]|\.pi\/agents/i,
    );
  });

  it('shows canonical help before idle waits, prompts, events, or runs', async () => {
    for (const [commandName, usage] of [['guild', 'Usage: /guild']] as const) {
      for (const helpFlag of ['--help', '-h']) {
        const pi = fakePi();
        let runs = 0;
        let waits = 0;
        let prompts = 0;
        const notifications: Array<{ message: string; level: string }> = [];
        registerGuild(pi.api as never, {
          run: async (options) => {
            runs += 1;
            return resultFor(options);
          },
        });
        const ctx: any = context({
          waitForIdle: async () => {
            waits += 1;
          },
        });
        ctx.ui.confirm = async () => {
          prompts += 1;
          return true;
        };
        ctx.ui.select = async () => {
          prompts += 1;
          return undefined;
        };
        ctx.ui.editor = async () => {
          prompts += 1;
          return undefined;
        };
        ctx.ui.notify = (message: string, level: string) => notifications.push({ message, level });

        await pi.commands.get(commandName).handler(helpFlag, ctx);

        assert.equal(notifications.length, 1);
        assert.equal(notifications[0].level, 'info');
        assert.match(
          notifications[0].message,
          new RegExp(usage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        );
        assert.match(notifications[0].message, /--help, -h/);
        assert.equal(runs, 0);
        assert.equal(waits, 0);
        assert.equal(prompts, 0);
        assert.equal(pi.messages.length, 0);
      }
    }
  });

  it("does not register Pithos's confirmed commit command or tool", () => {
    const pi = fakePi();
    registerGuild(pi.api as never, { run: successfulRunner });

    assert.equal(pi.commands.has('commit'), false);
    assert.equal(pi.commands.has('skill:conventional-commit'), false);
    assert.equal(pi.tools.has('create_commit'), false);
    assert.ok(pi.handlers.has('input'));
    assert.ok(pi.handlers.has('tool_call'));
  });

  it('leaves commit workflow help to Pithos', async () => {
    const pi = fakePi();
    registerGuild(pi.api as never, { run: successfulRunner });
    const notifications: string[] = [];
    const ctx: any = context();
    ctx.ui.notify = (message: string) => notifications.push(message);

    for (const command of ['/commit', '/skill:conventional-commit']) {
      for (const flag of ['--help', '-h']) {
        const result = await pi.handlers.get('input')(
          { source: 'interactive', text: `${command} ${flag}` },
          ctx,
        );
        assert.deepEqual(result, { action: 'continue' });
      }
    }
    assert.equal(pi.messages.length, 0);
    assert.deepEqual(notifications, []);
  });

  it('does not install a second direct commit guard alongside Pithos', async () => {
    const pi = fakePi();
    registerGuild(pi.api as never, { run: successfulRunner });

    // Observe only Guild's hook; Pithos owns the confirmation guard.
    const result = await pi.handlers.get('tool_call')(
      { toolName: 'bash', input: { command: 'git commit -m "test: fixture"' } },
      context(),
    );

    assert.equal(result, undefined);
  });
});

it('documents reviewer evidence classifications without imposing coder TDD or shell access', () => {
  const guidance = readFileSync(new URL('../agents/roles/reviewer.md', import.meta.url), 'utf8');
  for (const label of ['corroborated', 'contradicted', 'unverified'])
    assert.match(guidance, new RegExp(label));
  assert.match(guidance, /original requirement/i);
  assert.match(guidance, /no automatic pipeline/i);
  assert.doesNotMatch(guidance, /reviewer must run tests/i);
});

it('validates and copies canonical and legacy tool inputs before queue admission', async () => {
  const pi = fakePi();
  const seen: RunGuildRoleOptions[] = [];
  registerGuild(pi.api as never, {
    run: async (options) => {
      seen.push(options);
      return resultFor(options);
    },
  });
  const input = {
    role: 'coder',
    profile: 'typescript',
    task: '  Work  ',
    practices: [{ id: 'tdd', policy: 'required', phase: 'red' }],
  };
  assert.deepEqual(pi.tool.prepareArguments(input), input);
  assert.equal(Value.Check(pi.tool.parameters, input), true);
  const pending = pi.tool.execute('copy', input, undefined, undefined, context());
  input.practices[0]!.id = 'changed';
  await pending;
  assert.deepEqual(seen[0]?.practices, [{ id: 'tdd', policy: 'required', phase: 'red' }]);
  assert.equal(seen[0]?.task, '  Work  ');
  for (const invalid of [
    {
      role: 'reviewer',
      profile: 'general',
      task: 'Review',
      practices: [{ id: 'tdd', policy: 'required', phase: 'red' }],
    },
    { role: 'coder', profile: 'general', task: 'bad\0task' },
    { role: 'coder', profile: 'general', task: 'é'.repeat(17000) },
    {
      role: 'coder',
      profile: 'general',
      task: 'Work',
      practices: [{ id: 'tdd', policy: 'optional' }],
    },
  ]) {
    await assert.rejects(() =>
      pi.tool.execute('invalid', invalid, undefined, undefined, context()),
    );
  }
  assert.equal(seen.length, 1);
  assert.deepEqual(pi.tool.prepareArguments({ member: 'typescript-coder', task: 'Legacy' }), {
    role: 'coder',
    profile: 'typescript',
    task: 'Legacy',
    practices: [],
  });
});

it('carries blocked outcome, selected receipts and practices through blocking tool completion without error', async () => {
  const pi = fakePi();
  const receipt = {
    id: 'tdd',
    source: 'package',
    path: 'skills/tdd/SKILL.md',
    bytes: 42,
    sha256: 'abc',
  };
  registerGuild(pi.api as never, {
    run: async (options) => {
      const task = buildHostTask({
        role: options.role,
        profile: options.profile,
        task: options.task,
        practices: options.practices,
        runId: options.runId!,
        taskId: options.taskId!,
      });
      const submitted = validateResult(
        {
          ...report(task),
          taskOutcome: 'blocked',
          blockers: ['Missing red'],
          compliance: [
            {
              id: 'tdd',
              policy: 'required',
              phase: 'red',
              status: 'blocked',
              reason: 'No preimplementation red',
              limitations: [],
            },
          ],
        },
        task,
      );
      return resultFor(options, {
        runId: task.runId,
        taskId: task.taskId,
        selectedSkills: [receipt] as any,
        report: submitted,
        output: renderReport(submitted),
      });
    },
  });
  const input = {
    role: 'coder',
    profile: 'general',
    task: 'Work',
    practices: [{ id: 'tdd', policy: 'required', phase: 'red' }],
  };
  const result = await pi.tool.execute('blocked', input, undefined, undefined, context());
  assert.equal(result.details.status, 'completed');
  assert.equal(result.details.taskOutcome, 'blocked');
  assert.match(result.content[0].text, /## compliance\n[\s\S]*No preimplementation red/);
  assert.deepEqual(result.details.selectedSkills, [receipt]);
  assert.deepEqual(result.details.practices, input.practices);
  assert.equal(
    pi.handlers.get('tool_result')({ toolName: 'guild_handover', details: result.details })
      ?.isError,
    undefined,
  );
});

it('carries blocked writer artifacts and content-craft receipts through the blocking tool', async () => {
  const pi = fakePi();
  const receipt = {
    id: 'content-craft',
    source: 'package',
    path: 'skills/content-craft/SKILL.md',
    bytes: 42,
    sha256: 'abc',
  };
  registerGuild(pi.api as never, {
    run: async (options) => {
      const task = buildTask({ role: options.role, profile: options.profile, task: options.task });
      const submitted = validateResult(
        {
          ...report(task),
          taskOutcome: 'blocked',
          blockers: ['Explicit output path missing'],
          payload: { artifacts: [], sources: [], checks: [] },
        },
        task,
      );
      return resultFor(options, {
        selectedSkills: [receipt] as any,
        report: submitted,
        output: renderReport(submitted),
      });
    },
  });
  const input = { role: 'writer', profile: 'general', task: 'Write a story' };
  const result = await pi.tool.execute('writer-blocked', input, undefined, undefined, context());
  assert.equal(result.details.status, 'completed');
  assert.equal(result.details.taskOutcome, 'blocked');
  assert.deepEqual(result.details.report.payload.artifacts, []);
  assert.deepEqual(result.details.selectedSkills, [receipt]);
  assert.deepEqual(result.details.practices, []);
  assert.equal(
    pi.handlers.get('tool_result')({ toolName: 'guild_handover', details: result.details })
      ?.isError,
    undefined,
  );
});

it('returns the same failed terminal details and partial usage to the blocking tool', async () => {
  const pi = fakePi();
  registerGuild(pi.api as never, {
    run: async (options) =>
      resultFor(options, {
        status: 'failed',
        errorMessage: 'protocol missing',
        output: '',
        usageKnown: true,
      }),
  });
  const result = await pi.tool.execute(
    'failed',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    context(),
  );
  assert.equal(result.details.status, 'failed');
  assert.equal(result.details.usage.input, 1);
  assert.equal(result.details.usageKnown, true);
  const patch = pi.handlers.get('tool_result')({
    toolName: 'guild_handover',
    details: result.details,
  });
  assert.equal(patch.isError, true);
});
it('reports complete child provider usage to Pi on completed and failed tool results only', async () => {
  const providerUsage = {
    input: 4,
    output: 2,
    cacheRead: 1,
    cacheWrite: 0,
    totalTokens: 7,
    cost: { input: 0.04, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.061 },
  };
  for (const [overrides, expected] of [
    [{ providerUsage }, providerUsage],
    [
      { providerUsage, status: 'failed', errorMessage: 'protocol missing', output: '' },
      providerUsage,
    ],
    [{ providerUsage: null }, undefined],
    [{}, undefined],
  ] as const) {
    const pi = fakePi();
    registerGuild(pi.api as never, {
      run: async (options) => resultFor(options, overrides as Partial<GuildRoleRunResult>),
    });
    const result = await pi.tool.execute(
      'usage',
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      undefined,
      context(),
    );
    assert.deepEqual(result.usage, expected);
    if (expected) assert.notEqual(result.usage, providerUsage);
    assert.equal('providerUsage' in result.details, false);
  }
});
it('binds each blocking handover to its parent session for trace recording', async () => {
  const events: string[] = [];
  let created = 0;
  const bindings: any[] = [];
  const traceRecorder = {
    bind(runId: string, binding: unknown) {
      bindings.push({ runId, binding });
      events.push(`bind:${runId}`);
      return () => events.push(`unbind:${runId}`);
    },
    dispose: () => events.push('dispose'),
  };
  const pi = fakePi();
  const captures: any[] = [];
  const captureRepoState = async (options: any) => {
    captures.push(options);
    events.push(`capture:${options.directory}`);
    return { state: 'x.state', head: 'abc', dirty: false, complete: true };
  };
  registerGuild(pi.api as never, {
    run: async (options) => {
      events.push(`run:${options.runId}`);
      return resultFor(options);
    },
    createTraceRecorder: () => {
      created++;
      return traceRecorder;
    },
    captureRepoState,
  });
  const sessionManager = {
    getBranch: () => [],
    getSessionDir: () => '/sessions/project',
    getSessionId: () => 'session-7',
    getSessionFile: () => '/sessions/project/s.jsonl',
  };
  assert.equal(created, 0);
  await pi.handlers.get('session_start')({ reason: 'startup' }, context({ sessionManager }));
  await pi.handlers.get('session_start')({ reason: 'reload' }, context({ sessionManager }));
  assert.equal(created, 1);
  await pi.tool.execute(
    'tool-call-1',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    context({ sessionManager }),
  );
  assert.deepEqual(events, [
    'capture:/sessions/project/guild/session-7/tool-call-1.state',
    'bind:tool-call-1',
    'run:tool-call-1',
    'unbind:tool-call-1',
  ]);
  assert.equal(captures[0].cwd, '/project');
  assert.deepEqual(bindings[0].binding, {
    sessionDir: '/sessions/project',
    sessionId: 'session-7',
    sessionFile: '/sessions/project/s.jsonl',
    model: 'openai-codex/gpt-5.6-sol',
    thinkingLevel: 'xhigh',
    repoState: { state: 'x.state', head: 'abc', dirty: false, complete: true },
  });
  await pi.tool.execute(
    'tool-call-2',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    context({ sessionManager }),
  );
  assert.equal(bindings.length, 2);
  assert.equal(bindings[1].binding.sessionId, 'session-7');
  await pi.handlers.get('session_shutdown')({ reason: 'quit' }, context({ sessionManager }));
  assert.equal(events.at(-1), 'dispose');
  await pi.handlers.get('session_start')({ reason: 'new' }, context({ sessionManager }));
  assert.equal(created, 1, 'shutdown registrations cannot revive their recorder');
});
it('captures repository state only for traced runs and uses filesystem-safe run names', async () => {
  const directories: string[] = [];
  const captureRepoState = async (options: any) => {
    directories.push(options.directory);
    return { error: 'not a git repository' };
  };
  const sessionManager = {
    getBranch: () => [],
    getSessionDir: () => '/sessions/project',
    getSessionId: () => 'session-7',
  };
  const untraced = fakePi();
  registerGuild(untraced.api as never, {
    run: async (options) => resultFor(options),
    createTraceRecorder: () => undefined,
    captureRepoState,
  });
  await untraced.handlers.get('session_start')({ reason: 'startup' }, context({ sessionManager }));
  await untraced.tool.execute(
    'plain',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    context({ sessionManager }),
  );
  assert.deepEqual(directories, []);
  const bindings: any[] = [];
  const traced = fakePi();
  registerGuild(traced.api as never, {
    run: async (options) => resultFor(options),
    createTraceRecorder: () => ({
      bind: (_runId: string, binding: unknown) => {
        bindings.push(binding);
        return () => undefined;
      },
      dispose: () => undefined,
    }),
    captureRepoState,
  });
  await traced.handlers.get('session_start')({ reason: 'startup' }, context({ sessionManager }));
  const result = await traced.tool.execute(
    'call_1|fc/../x',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    context({ sessionManager }),
  );
  assert.equal(result.details.status, 'completed');
  assert.deepEqual(directories, ['/sessions/project/guild/session-7/call_1_fc_.._x.state']);
  assert.deepEqual(bindings[0].repoState, { error: 'not a git repository' });
});
it('skips trace binding when the parent session has no directory or id', async () => {
  const bindings: string[] = [];
  const pi = fakePi();
  registerGuild(pi.api as never, {
    run: async (options) => resultFor(options),
    createTraceRecorder: () => ({
      bind: (runId) => {
        bindings.push(runId);
        return () => undefined;
      },
      dispose: () => undefined,
    }),
  });
  await pi.handlers.get('session_start')({ reason: 'startup' }, context());
  await pi.tool.execute(
    'no-session',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    context(),
  );
  assert.deepEqual(bindings, []);
});
it('does not accept legacy prose as a new completed handover', async () => {
  const pi = fakePi();
  registerGuild(pi.api as never, {
    run: async (options) => resultFor(options, { status: undefined }),
  });
  const result = await pi.tool.execute(
    'prose',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    context(),
  );
  assert.equal(result.details.status, 'failed');
});
it('preserves original tool task text in the shared runner input', async () => {
  const pi = fakePi();
  let task: string | undefined;
  registerGuild(pi.api as never, {
    run: async (options) => {
      task = options.task;
      return resultFor(options);
    },
  });
  await pi.tool.execute(
    'original',
    { role: 'coder', profile: 'general', task: '  Work\n ' },
    undefined,
    undefined,
    context(),
  );
  assert.equal(task, '  Work\n ');
});
it('settles exactly once when a phase observer reentrantly shuts down the queue', async () => {
  for (const stopAt of ['queued', 'running']) {
    const pi = fakePi();
    const ctx = context();
    let calls = 0;
    registerGuild(pi.api as never, {
      run: async (options) => {
        calls++;
        assert.equal(options.signal?.aborted, true);
        return resultFor(options);
      },
    });
    let shutdown: Promise<void> | undefined;
    const terminal = await pi.tool.execute(
      `reentrant-${stopAt}`,
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      (update: any) => {
        if (!shutdown && update.details.phase === stopAt)
          shutdown = pi.handlers.get('session_shutdown')({}, ctx);
      },
      ctx,
    );
    await shutdown;
    assert.equal(terminal.details.status, 'cancelled');
    assert.equal(calls, 0, 'phase shutdown must suppress prelaunch runner setup');
  }
});

it('seals one cancelled transcript without launch after reentrant queued or running abort', async () => {
  for (const stopAt of ['queued', 'running']) {
    const pi = fakePi();
    const ctx = context();
    const fixture = runtimeFixture(() => assert.fail('unexpected background start'));
    const store = new LiveTranscriptStore();
    const controller = new AbortController();
    const terminals: string[] = [];
    const phases: string[] = [];
    let launches = 0;
    store.subscribe(() => {
      const phase = store.get('phase-abort')?.phase;
      if (phase === 'cancelled' || phase === 'completed' || phase === 'failed')
        terminals.push(phase);
    });
    registerGuild(pi.api as never, {
      createExecutionRuntime: () => fixture.runtime,
      createTranscriptStore: () => store,
      run: async (options) => {
        launches++;
        return resultFor(options);
      },
    });
    try {
      const result = await pi.tool.execute(
        'phase-abort',
        { role: 'coder', profile: 'general', task: 'Work' },
        controller.signal,
        (update: any) => {
          phases.push(update.details.phase);
          if (update.details.phase === stopAt) controller.abort(new Error('phase abort'));
        },
        ctx,
      );
      assert.equal(result.details.status, 'cancelled');
      assert.match(result.details.error, /phase abort/);
      assert.equal(launches, 0);
      assert.deepEqual(phases, stopAt === 'queued' ? ['queued'] : ['queued', 'running']);
      assert.deepEqual(terminals, ['cancelled']);
      const hold = fixture.runtime.planParticipant.tryAcquire({});
      assert.equal(hold.kind, 'held');
      if (hold.kind === 'held') hold.lease.release();
    } finally {
      await pi.handlers.get('session_shutdown')({}, ctx);
      await fixture.runtime.shutdown();
    }
  }
});

it('tracks admitted queued transcripts and immutable runner events separately from results', async () => {
  const store = new LiveTranscriptStore();
  const pi = fakePi();
  const gate = deferred<void>();
  let calls = 0;
  let notifications = 0;
  store.subscribe(() => {
    notifications++;
  });
  registerGuild(pi.api as any, {
    createTranscriptStore: () => store,
    run: async (options) => {
      calls++;
      assert.equal(store.get(options.runId!)?.phase, 'running');
      options.onEvent?.({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'private live text', contentIndex: 0 },
      });
      options.onEvent?.({
        type: 'tool_execution_end',
        toolCallId: 'read1',
        toolName: 'read',
        result: { content: [{ type: 'text', text: 'private tool result' }] },
      });
      await gate.promise;
      return resultFor(options);
    },
  });
  const task = 'Original\n task';
  const first = pi.tool.execute(
    'live-first',
    { role: 'coder', profile: 'typescript', task, taskSummary: 'Verify display.' },
    undefined,
    undefined,
    context(),
  );
  const snapshot = store.get('live-first')!;
  assert.equal(snapshot.task, task);
  assert.equal(snapshot.taskSummary, 'Verify display.');
  assert.equal(snapshot.entries[0].content, 'private live text');
  assert.equal(snapshot.entries[1].content, 'private tool result');
  assert.ok(Object.isFrozen(snapshot.entries));
  const second = pi.tool.execute(
    'live-second',
    { role: 'reviewer', profile: 'general', task: 'Next' },
    undefined,
    undefined,
    context(),
  );
  assert.equal(store.get('live-second')?.phase, 'queued');
  assert.equal(calls, 1);
  gate.resolve();
  const results = await Promise.all([first, second]);
  assert.deepEqual(
    store.list().recent.map((run) => run.phase),
    ['completed', 'completed'],
  );
  assert.equal(snapshot.phase, 'running');
  assert.equal(results[0].details.task, task);
  assert.doesNotMatch(JSON.stringify(results), /private live text|private tool result/);
  assert.equal(pi.messages.length, 0);
  assert.ok(notifications >= 8);
});

it('seals blocked completion, failures and queued cancellation exactly once', async () => {
  class RecordingStore extends LiveTranscriptStore {
    finishes: string[] = [];
    override finish(...args: Parameters<LiveTranscriptStore['finish']>) {
      this.finishes.push(args[0]);
      super.finish(...args);
    }
  }
  const store = new RecordingStore();
  const pi = fakePi();
  const gate = deferred<void>();
  const spawned: string[] = [];
  registerGuild(pi.api as any, {
    createTranscriptStore: () => store,
    run: async (options) => {
      spawned.push(options.task);
      if (options.task === 'Fail') throw new Error('runner failure');
      if (options.task === 'Hold') await gate.promise;
      const result = resultFor(options);
      if (options.task === 'Blocked')
        result.report = {
          ...result.report!,
          taskOutcome: 'blocked',
          blockers: ['External blocker'],
        };
      return result;
    },
  });
  const blocked = await pi.tool.execute(
    'live-blocked',
    { role: 'coder', profile: 'typescript', task: 'Blocked' },
    undefined,
    undefined,
    context(),
  );
  assert.equal(store.get('live-blocked')?.phase, 'completed');
  assert.equal(blocked.details.taskOutcome, 'blocked');
  assert.equal(store.list().active.length, 0);
  await assertTerminal(
    pi.tool.execute(
      'live-fail',
      { role: 'coder', profile: 'typescript', task: 'Fail' },
      undefined,
      undefined,
      context(),
    ),
    'failed',
  );
  assert.equal(store.get('live-fail')?.phase, 'failed');
  assert.match(store.get('live-fail')!.diagnostic!, /runner failure/);
  const active = pi.tool.execute(
    'live-hold',
    { role: 'coder', profile: 'typescript', task: 'Hold' },
    undefined,
    undefined,
    context(),
  );
  const controller = new AbortController();
  const queued = pi.tool.execute(
    'live-cancel',
    { role: 'reviewer', profile: 'general', task: 'Never spawn' },
    controller.signal,
    undefined,
    context(),
  );
  controller.abort();
  await assertTerminal(queued, 'cancelled');
  assert.equal(store.get('live-cancel')?.phase, 'cancelled');
  assert.ok(!spawned.includes('Never spawn'));
  gate.resolve();
  await active;
  assert.equal(new Set(store.finishes).size, 4);
  assert.equal(store.finishes.length, 4);
});

it('isolates every transcript observation without swallowing runner or update failures', async () => {
  class ThrowingStore extends LiveTranscriptStore {
    observed: string[] = [];
    private fail(name: string): never {
      this.observed.push(name);
      throw new Error(`observer ${name}`);
    }
    override start(): void {
      this.fail('start');
    }
    override updatePhase(): void {
      this.fail('phase');
    }
    override ingest(): void {
      this.fail('ingest');
    }
    override finish(): void {
      this.fail('finish');
    }
    override dispose(): void {
      this.fail('dispose');
    }
  }
  const store = new ThrowingStore();
  const pi = fakePi();
  registerGuild(pi.api as any, {
    createTranscriptStore: () => store,
    run: async (options) => {
      options.onEvent?.({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Live' }] },
      });
      if (options.task === 'Runner fails') throw new Error('execution failed');
      options.onUpdate?.(resultFor(options));
      return resultFor(options);
    },
  });
  await assertTerminal(
    pi.tool.execute(
      'observe-ok',
      { role: 'coder', profile: 'general', task: 'Success' },
      undefined,
      undefined,
      context(),
    ),
    'completed',
  );
  await assertTerminal(
    pi.tool.execute(
      'observe-fail',
      { role: 'coder', profile: 'general', task: 'Runner fails' },
      undefined,
      undefined,
      context(),
    ),
    'failed',
    /execution failed/,
  );
  await assertTerminal(
    pi.tool.execute(
      'update-fail',
      { role: 'coder', profile: 'general', task: 'Update fails' },
      undefined,
      (update: any) => {
        if (update.details.activity === 'Completed') throw new Error('update failed');
      },
      context(),
    ),
    'failed',
    /update failed/,
  );
  await pi.handlers.get('session_shutdown')({}, context());
  for (const name of ['start', 'phase', 'ingest', 'finish', 'dispose'])
    assert.ok(store.observed.includes(name), name);
});

it('disposes session transcripts before awaiting shutdown and rejects late resurrection', async () => {
  const store = new LiveTranscriptStore();
  const pi = fakePi();
  const gate = deferred<void>();
  let options!: RunGuildRoleOptions;
  let factories = 0;
  let calls = 0;
  let notifications = 0;
  store.subscribe(() => {
    throw new Error('subscriber failure');
  });
  store.subscribe(() => {
    notifications++;
  });
  registerGuild(pi.api as any, {
    createTranscriptStore: () => {
      factories++;
      return store;
    },
    run: async (value) => {
      calls++;
      options = value;
      value.onEvent?.({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Secret' },
      });
      await gate.promise;
      return resultFor(value);
    },
  });
  assert.equal(factories, 1);
  assert.equal(calls, 0);
  assert.deepEqual(store.list().active, []);
  assert.equal(pi.handlers.has('session_before_switch'), false);
  const active = pi.tool.execute(
    'dispose-active',
    { role: 'coder', profile: 'typescript', task: 'Active' },
    undefined,
    undefined,
    context(),
  );
  const queued = pi.tool.execute(
    'dispose-queued',
    { role: 'coder', profile: 'typescript', task: 'Queued' },
    undefined,
    undefined,
    context(),
  );
  assert.equal(store.list().active.length, 2);
  let settled = false;
  const shutdown = pi.handlers.get('session_shutdown')({ reason: 'reload' }, context());
  void shutdown.then(() => {
    settled = true;
  });
  assert.equal(store.get('dispose-active'), undefined);
  assert.equal(store.list().retainedBytes, 0);
  assert.equal(settled, false);
  const changes = notifications;
  options.onEvent?.({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'Late secret' },
  });
  store.start({
    id: 'late-resurrection',
    role: 'coder',
    profile: 'typescript',
    task: 'Late',
    phase: 'queued',
    startedAt: 0,
  });
  await assertTerminal(queued, 'cancelled');
  gate.resolve();
  await assertTerminal(active, 'cancelled');
  await shutdown;
  await assertTerminal(
    pi.tool.execute(
      'dispose-late',
      { role: 'coder', profile: 'typescript', task: 'Late' },
      undefined,
      undefined,
      context(),
    ),
    'cancelled',
  );
  assert.equal(calls, 1);
  assert.equal(notifications, changes);
  assert.equal(store.list().active.length + store.list().recent.length, 0);
});

const inlineTheme = {
  fg: (_: string, text: string) => text,
  inverse: (text: string) => `\x1b[7m${text}\x1b[27m`,
};

// Inline dashboard contract: no custom screen and no editor replacement.
it('focuses and expands the stable inline widget while busy, preserving draft and releasing capture', async () => {
  const pi = fakePi();
  const store = new LiveTranscriptStore();
  const gate = deferred<void>();
  registerGuild(pi.api as any, {
    createTranscriptStore: () => store,
    run: async (options) => {
      await gate.promise;
      return resultFor(options);
    },
  });
  const commands = [...pi.commands.keys()];
  let panel: any;
  let factories = 0;
  let capture: any;
  let listeners = 0;
  const ctx = context({
    isIdle: () => false,
    waitForIdle: () => {
      throw new Error('must not wait');
    },
  });
  ctx.ui.custom = (() => {
    throw new Error('no dashboard modal');
  }) as any;
  let draft = 'draft 中文';
  (ctx.ui as any).getEditorText = () => draft;
  (ctx.ui as any).setEditorText = () => {
    throw new Error('must not replace draft');
  };
  (ctx.ui as any).setEditorComponent = () => {
    throw new Error('must not replace editor');
  };
  (ctx.ui as any).onTerminalInput = (listener: any) => {
    capture = listener;
    listeners++;
    return () => {
      capture = undefined;
      listeners--;
    };
  };
  ctx.ui.setWidget = ((_key: string, value: any) => {
    if (typeof value === 'function') {
      factories++;
      panel = value(
        {
          requestRender() {},
          terminal: { rows: 24 },
          hasOverlay: () => false,
          getFocusedComponent: () => ({
            getText: () => (ctx.ui as any).getEditorText(),
            onAction() {},
            onExtensionShortcut() {},
          }),
        },
        inlineTheme,
      );
    } else if (!value) panel = undefined;
  }) as any;
  const child = pi.tool.execute(
    'inline-busy',
    { role: 'coder', profile: 'typescript', task: 'Busy task' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(pi.shortcuts.has('f6'), false);
  assert.equal(pi.shortcuts.has('alt+i'), false);
  assert.equal(listeners, 1);
  assert.match(panel.render(80).join('\n'), /↑ select/);
  assert.equal(capture('\x1b[A'), undefined);
  draft = '';
  assert.deepEqual(capture('\x1b[A'), { consume: true });
  assert.equal(listeners, 1);
  assert.deepEqual(capture('\r'), { consume: true });
  assert.match(panel.render(80).join('\n'), /Task: Busy task[^\n]*\n[^\n]*\n[^\n]*Activity ─/);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(factories, 1);
  assert.deepEqual(capture('\x1b'), { consume: true });
  assert.doesNotMatch(
    panel.render(80).join('\n'),
    /Task: Busy task[^\n]*\n[^\n]*\n[^\n]*Activity ─/,
  );
  const oldCapture = capture;
  assert.equal(capture('x'), undefined);
  assert.equal(listeners, 1);
  assert.equal(oldCapture('\r'), undefined);
  assert.equal((ctx.ui as any).getEditorText(), '');
  assert.deepEqual([...pi.commands.keys()], commands);
  capture('\x1b[A');
  capture('\r');
  gate.resolve();
  await child;
  assert.equal(panel, undefined);
  assert.equal(listeners, 0);
  assert.equal(oldCapture('\x1b'), undefined);
  await pi.handlers.get('session_shutdown')({}, ctx);
});
it('leaves overlays and custom dialog owners alone, including transitions from panel navigation', async () => {
  const pi = fakePi();
  const gate = deferred<void>();
  registerGuild(pi.api as any, {
    run: async (options) => {
      await gate.promise;
      return resultFor(options);
    },
  });
  const ctx = context();
  let capture: any;
  let overlay = false;
  let owner: any;
  const editor = { getText: () => '', onAction() {}, onExtensionShortcut: undefined };
  owner = editor;
  (ctx.ui as any).getEditorText = () => '';
  (ctx.ui as any).onTerminalInput = (handler: any) => {
    capture = handler;
    return () => {};
  };
  ctx.ui.setWidget = ((_key: string, value: any) => {
    if (typeof value === 'function')
      value(
        {
          requestRender() {},
          terminal: { rows: 24 },
          hasOverlay: () => overlay,
          getFocusedComponent: () => owner,
        },
        { fg: (_: string, text: string) => text },
      );
  }) as any;
  const child = pi.tool.execute(
    'owner-guard',
    { role: 'coder', profile: 'typescript', task: 'Work' },
    undefined,
    undefined,
    ctx,
  );
  overlay = true;
  assert.equal(capture('\x1b[A'), undefined);
  overlay = false;
  owner = { handleInput() {} };
  assert.equal(capture('\x1b[A'), undefined);
  owner = { getText: () => '' };
  assert.equal(capture('\x1b[A'), undefined); // dialog input is not main editor
  owner = editor;
  assert.deepEqual(capture('\x1b[A'), { consume: true });
  owner = { handleInput() {} };
  assert.equal(capture('\x1b'), undefined);
  assert.equal(capture('\x1b[B'), undefined);
  owner = editor;
  assert.equal(capture('\r'), undefined);
  capture('\x1b[A');
  overlay = true;
  assert.equal(capture('\x1b'), undefined);
  gate.resolve();
  await child;
  await pi.handlers.get('session_shutdown')({}, ctx);
});
it('cleans compact final runs and closes inline capture before shutdown; late callbacks are inert', async () => {
  const pi = fakePi();
  const store = new LiveTranscriptStore();
  const gate = deferred<void>();
  registerGuild(pi.api as any, {
    createTranscriptStore: () => store,
    run: async (options) => {
      await gate.promise;
      return resultFor(options);
    },
  });
  let panel: any;
  let capture: any;
  let off = 0;
  const ctx = context();
  (ctx.ui as any).onTerminalInput = (listener: any) => {
    capture = listener;
    return () => {
      off++;
    };
  };
  ctx.ui.setWidget = ((_key: string, value: any) => {
    panel =
      typeof value === 'function'
        ? value(
            {
              requestRender() {},
              terminal: { rows: 24 },
              hasOverlay: () => false,
              getFocusedComponent: () => ({
                getText: () => (ctx.ui as any).getEditorText(),
                onAction() {},
                onExtensionShortcut() {},
              }),
            },
            { fg: (_: string, text: string) => text },
          )
        : value;
  }) as any;
  assert.equal(pi.shortcuts.has('alt+i'), false);
  assert.equal(capture, undefined);
  (ctx.ui as any).getEditorText = () => '';
  const child = pi.tool.execute(
    'inline-shutdown',
    { role: 'coder', profile: 'typescript', task: 'Work' },
    undefined,
    undefined,
    ctx,
  );
  (capture as any)('\x1b[A');
  const oldPanel = panel;
  const shutdown = pi.handlers.get('session_shutdown')({}, ctx);
  assert.equal(off, 1);
  assert.equal((capture as any)('\r'), undefined);
  assert.deepEqual(oldPanel.render(80), []);
  assert.equal(panel, undefined);
  gate.resolve();
  await child;
  await shutdown;
  assert.equal(store.list().active.length + store.list().recent.length, 0);
  const other = fakePi();
  registerGuild(other.api as any, { run: successfulRunner });
  await other.tool.execute(
    'compact-final',
    { role: 'coder', profile: 'typescript', task: 'Work' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(panel, undefined);
});
it('disposes observers on rebuild and makes cleared widget factories inert', async () => {
  const pi = fakePi();
  const gate = deferred<void>();
  let factory: any;
  let capture: any;
  let listeners = 0;
  const ctx = context();
  const tui = {
    requestRender() {},
    terminal: { rows: 24 },
    hasOverlay: () => false,
    getFocusedComponent: () => ({ getText: () => '', onAction() {}, onExtensionShortcut() {} }),
  };
  const theme = { fg: (_: string, text: string) => text };
  (ctx.ui as any).onTerminalInput = (handler: any) => {
    capture = handler;
    listeners++;
    return () => {
      listeners--;
    };
  };
  ctx.ui.setWidget = ((_key: string, value: any) => {
    if (typeof value === 'function') {
      factory = value;
      value(tui, theme);
    }
  }) as any;
  registerGuild(pi.api as any, {
    run: async (options) => {
      await gate.promise;
      return resultFor(options);
    },
  });
  const child = pi.tool.execute(
    'rebuild',
    { role: 'coder', profile: 'typescript', task: 'Work' },
    undefined,
    undefined,
    ctx,
  );
  const staleCapture = capture;
  const oldPanel = factory(tui, theme);
  assert.equal(listeners, 1);
  assert.equal(staleCapture('\x1b[A'), undefined);
  gate.resolve();
  await child;
  assert.equal(listeners, 0);
  const late = factory(tui, theme);
  assert.deepEqual(late.render(80), []);
  assert.equal(listeners, 0);
  await pi.handlers.get('session_shutdown')({}, ctx);
  assert.deepEqual(factory(tui, theme).render(80), []);
  assert.deepEqual(oldPanel.render(80), []);
});
it('fullscreen rows expand exact IDs beneath the panel with detail-aware click coordinates', async () => {
  const pi = fakePi();
  const store = new LiveTranscriptStore();
  const gate = deferred<void>();
  const secondGate = deferred<void>();
  registerGuild(pi.api as any, {
    createTranscriptStore: () => store,
    run: async (options) => {
      await (options.runId === 'row-first' ? gate.promise : secondGate.promise);
      return resultFor(options);
    },
  });
  let panel: any;
  let factories = 0;
  const ctx = context();
  (ctx.ui as any).onTerminalInput = () => () => {};
  ctx.ui.setWidget = ((_key: string, value: any) => {
    if (typeof value === 'function') {
      factories++;
      panel = value({ requestRender() {}, terminal: { rows: 35 } }, inlineTheme);
    } else if (!value) panel = undefined;
  }) as any;
  ctx.ui.custom = (() => {
    throw new Error('no modal');
  }) as any;
  const first = pi.tool.execute(
    'row-first',
    { role: 'coder', profile: 'typescript', task: 'First' },
    undefined,
    undefined,
    ctx,
  );
  const second = pi.tool.execute(
    'row-second',
    { role: 'coder', profile: 'typescript', task: 'Second' },
    undefined,
    undefined,
    ctx,
  );
  let lines = panel.render(100);
  let row = lines.findIndex((line: string) => /running #1/.test(line));
  assert.deepEqual(panel.handleMouse({ type: 'click', button: 'left', y: row }), {
    handled: true,
    render: false,
  });
  lines = panel.render(100);
  assert.match(lines.join('\n'), /Task: First[^\n]*\n[^\n]*\n[^\n]*Activity ─/);
  row = lines.findIndex((line: string) => /queued #2/.test(line));
  assert.ok(row > 3);
  panel.handleMouse({ type: 'click', button: 'left', y: row });
  assert.match(panel.render(100).join('\n'), /Task: Second[^\n]*\n[^\n]*\n[^\n]*Activity ─/);
  gate.resolve();
  await first;
  assert.equal(factories, 1);
  assert.match(panel.render(100).join('\n'), /Task: Second[^\n]*\n[^\n]*\n[^\n]*Activity ─/);
  secondGate.resolve();
  await second;
  assert.equal(panel, undefined);
  await pi.handlers.get('session_shutdown')({}, ctx);
});

// Final-run behavior list: every terminal outcome, focus/draft changes, stale
// input/render/factory callbacks, ticker removal and repeated shutdown.
for (const terminal of ['completed', 'failed', 'cancelled', 'queued-cancelled'] as const) {
  for (const ownership of ['editor', 'draft', 'dialog'] as const)
    it(`auto-clears expanded final ${terminal} with ${ownership} ownership`, async () => {
      const pi = fakePi();
      const store = new LiveTranscriptStore();
      const gate = deferred<void>();
      const ready = deferred<void>();
      let calls = 0;
      registerGuild(pi.api as any, {
        createTranscriptStore: () => store,
        run: async (options) => {
          calls++;
          ready.resolve();
          await gate.promise;
          if (terminal === 'failed') throw new Error('terminal fixture failure');
          return resultFor(options);
        },
      });
      const ctx = context();
      let panel: any;
      let factory: any;
      let capture: any;
      let listeners = 0;
      let subscriptions = 0;
      let draft = '';
      let editorOwns = true;
      let status: string | undefined;
      let clears = 0;
      const subscribe = store.subscribe.bind(store);
      store.subscribe = (listener) => {
        subscriptions++;
        const off = subscribe(listener);
        return () => {
          subscriptions--;
          off();
        };
      };
      const editor = { getText: () => draft, onAction() {}, onExtensionShortcut() {} };
      const tui = {
        requestRender() {},
        terminal: { rows: 40 },
        hasOverlay: () => false,
        getFocusedComponent: () => (editorOwns ? editor : { handleInput() {} }),
      };
      const theme = { fg: (_: string, text: string) => text };
      (ctx.ui as any).getEditorText = () => draft;
      (ctx.ui as any).onTerminalInput = (handler: any) => {
        capture = handler;
        listeners++;
        return () => {
          listeners--;
        };
      };
      ctx.ui.setWidget = ((_key: string, value: any) => {
        if (typeof value === 'function') {
          factory = value;
          panel = value(tui, theme);
        } else {
          panel = value;
          clears++;
        }
      }) as any;
      ctx.ui.setStatus = ((_key: string, value: string | undefined) => {
        status = value;
      }) as any;
      const controller = new AbortController();
      // Cancel queued work reentrantly before RunQueue can launch a child.
      const child = pi.tool.execute(
        `final-${terminal}-${ownership}`,
        { role: 'coder', profile: 'typescript', task: 'Final task' },
        controller.signal,
        (update: any) => {
          if (terminal === 'queued-cancelled' && update.details.phase === 'queued') {
            capture('\x1b[A');
            capture('\x1b[C');
            controller.abort();
          }
        },
        ctx,
      );
      if (terminal !== 'queued-cancelled') {
        await ready.promise;
        capture('\x1b[A');
        capture('\x1b[C');
      }
      const stalePanel = panel;
      const staleCapture = capture;
      const staleFactory = factory;
      assert.equal(subscriptions, 1);
      if (ownership === 'draft') draft = 'nonempty 中文';
      if (ownership === 'dialog') editorOwns = false;
      if (terminal === 'cancelled') controller.abort();
      gate.resolve();
      const result = await child;
      assert.equal(result.details.status, terminal === 'queued-cancelled' ? 'cancelled' : terminal);
      assert.equal(calls, terminal === 'queued-cancelled' ? 0 : 1);
      assert.equal(panel, undefined);
      assert.equal(status, undefined);
      assert.equal(listeners, 0);
      assert.equal(subscriptions, 0);
      assert.deepEqual(stalePanel.render(100), []);
      for (const key of ['\x1b', '\x1b[D', '\x1b[A', 'x'])
        assert.equal(staleCapture(key), undefined);
      assert.deepEqual(staleFactory(tui, theme).render(100), []);
      assert.equal(listeners, 0);
      const before = clears;
      await new Promise((resolve) => setTimeout(resolve, 1050));
      assert.equal(clears, before, 'no orphan ticker');
      await pi.handlers.get('session_shutdown')({}, ctx);
      await pi.handlers.get('session_shutdown')({}, ctx);
      assert.equal(listeners, 0);
      assert.equal(staleCapture('\x1b'), undefined);
    });
}

for (const terminal of ['completed', 'failed', 'cancelled', 'queued-cancelled'] as const)
  it(`removes expanded ${terminal} while another queued/run survives; close across queue switch`, async () => {
    const pi = fakePi();
    const store = new LiveTranscriptStore();
    const firstGate = deferred<void>();
    const secondGate = deferred<void>();
    const ready = deferred<void>();
    const controller = new AbortController();
    registerGuild(pi.api as any, {
      createTranscriptStore: () => store,
      run: async (options) => {
        await (options.runId === 'queue-first' ? firstGate.promise : secondGate.promise);
        if (terminal === 'failed' && options.runId === 'queue-first')
          throw new Error('selected failed');
        return resultFor(options);
      },
    });
    const ctx = context();
    let panel: any;
    let capture: any;
    let subscriptions = 0;
    let listeners = 0;
    const subscribe = store.subscribe.bind(store);
    store.subscribe = (listener) => {
      subscriptions++;
      const off = subscribe(listener);
      return () => {
        subscriptions--;
        off();
      };
    };
    (ctx.ui as any).getEditorText = () => '';
    (ctx.ui as any).onTerminalInput = (handler: any) => {
      capture = handler;
      listeners++;
      return () => {
        listeners--;
      };
    };
    ctx.ui.setWidget = ((_key: string, value: any) => {
      panel =
        typeof value === 'function'
          ? value(
              {
                requestRender() {},
                terminal: { rows: 48 },
                hasOverlay: () => false,
                getFocusedComponent: () => ({
                  getText: () => '',
                  onAction() {},
                  onExtensionShortcut() {},
                }),
              },
              inlineTheme,
            )
          : value;
    }) as any;
    const first = pi.tool.execute(
      'queue-first',
      { role: 'coder', profile: 'typescript', task: 'First' },
      terminal === 'cancelled' ? controller.signal : undefined,
      (update: any) => {
        if (update.details.phase === 'running') ready.resolve();
      },
      ctx,
    );
    await ready.promise;
    const second = pi.tool.execute(
      'queue-second',
      { role: 'coder', profile: 'typescript', task: 'Second' },
      terminal === 'queued-cancelled' ? controller.signal : undefined,
      undefined,
      ctx,
    );
    capture('\x1b[A');
    if (terminal !== 'queued-cancelled') capture('\x1b[A');
    capture('\x1b[C');
    assert.equal(subscriptions, 1);
    if (terminal === 'cancelled' || terminal === 'queued-cancelled') controller.abort();
    if (terminal === 'queued-cancelled') await second;
    else {
      firstGate.resolve();
      await first;
    }
    assert.equal(subscriptions, 0);
    assert.equal(listeners, 1);
    const removed = terminal === 'queued-cancelled' ? 'Second' : 'First';
    const survivor = terminal === 'queued-cancelled' ? 'First' : 'Second';
    const output = panel.render(100).join('\n');
    assert.doesNotMatch(output, new RegExp(removed + '|Activity ─'));
    assert.match(output, new RegExp(survivor));
    // Closing selected compact navigation during a queue phase transition is harmless.
    assert.deepEqual(capture('\x1b'), { consume: true });
    assert.equal(capture('\x1b'), undefined);
    assert.equal(
      controller.signal.aborted,
      terminal === 'cancelled' || terminal === 'queued-cancelled',
    );
    firstGate.resolve();
    secondGate.resolve();
    await first;
    await second;
    assert.equal(panel, undefined);
    assert.equal(listeners, 0);
    assert.equal(subscriptions, 0);
    assert.equal(capture('\x1b'), undefined);
    await pi.handlers.get('session_shutdown')({}, ctx);
  });

it('owns a runtime for one registration and rejects transfer to a second registration', async (t) => {
  const fixture = runtimeFixture(() => assert.fail('unexpected background start'));
  const pi = fakePi();
  const ctx = context();
  let factories = 0;
  const dependencies = {
    createExecutionRuntime: () => {
      factories++;
      return fixture.runtime;
    },
    run: async (options: RunGuildRoleOptions) => resultFor(options),
  };
  registerGuild(pi.api as never, dependencies);
  t.after(() => pi.handlers.get('session_shutdown')({}, ctx));
  assert.throws(() => registerGuild(fakePi().api as never, dependencies), /active|activation/i);
  await pi.handlers.get('session_start')({}, ctx);
  await pi.handlers.get('session_start')({}, ctx);
  assert.equal(factories, 2, 'one explicit activation per registration, no session-start rotation');
  const result = await pi.tool.execute(
    'registered',
    { role: 'explorer', profile: 'general', task: 'Inspect' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(
    result.details.status,
    'completed',
    'rejected transfer must not close the first owner',
  );
});

it('keeps blocking admission independent of the captured background Plan setting', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  try {
    for (const mode of [undefined, 'required', 'standalone', 'invalid']) {
      if (mode === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
      else process.env.PITHOS_GUILD_PLAN_MODE = mode;
      const pi = fakePi();
      const ctx = context();
      const calls: string[] = [];
      registerGuild(pi.api as never, {
        run: async (options) => {
          calls.push(options.task);
          return resultFor(options);
        },
      });
      try {
        const tool = await pi.tool.execute(
          'background-policy-compat',
          { role: 'coder', profile: 'general', task: 'tool' },
          undefined,
          undefined,
          ctx,
        );
        assert.equal(tool.details.status, 'completed', String(mode));
        assert.deepEqual(calls, ['tool'], String(mode));
      } finally {
        await pi.handlers.get('session_shutdown')({}, ctx);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('registration captures a lazy receiver-preserving bus and immutable parent-only policy', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  try {
    for (const mode of [undefined, 'standalone', 'invalid']) {
      if (mode === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
      else process.env.PITHOS_GUILD_PLAN_MODE = mode;
      const pi = fakePi();
      const ctx = context();
      let captured!: Parameters<NonNullable<GuildDependencies['createExecutionRuntime']>>[0];
      let runtime!: GuildExecutionRuntime;
      let owner!: GuildOwner;
      let emissions = 0;
      let launches = 0;
      let factories = 0;
      let activations = 0;
      const events = pi.api.events;
      const emit = events.emit;
      events.emit = function (channel, request) {
        assert.equal(this, events);
        emissions++;
        return emit.call(this, channel, request);
      };
      registerGuild(pi.api as never, {
        createExecutionRuntime(options) {
          factories++;
          captured = options;
          const actual = createGuildBackgroundRuntime({
            ...options,
            runner: async (options) => {
              launches++;
              return backgroundResult(options);
            },
          });
          runtime = {
            ...actual,
            activate() {
              activations++;
              owner = actual.activate();
              return owner;
            },
          };
          return runtime;
        },
        run: successfulRunner,
      });
      try {
        assert.equal(factories, 1);
        assert.equal(activations, 1);
        assert.deepEqual(captured.parentEnvironment, { PITHOS_GUILD_PLAN_MODE: mode });
        assert.equal(Object.isFrozen(captured.parentEnvironment), true);
        process.env.PITHOS_GUILD_PLAN_MODE = mode === 'standalone' ? 'required' : 'standalone';
        pi.api.events = new EventEmitter();
        assert.equal(emissions, 0);
        assert.equal(launches, 0);
        assert.deepEqual([...pi.tools.keys()].sort(), ['guild_handover', 'guild_review_phase']);
        assert.deepEqual([...pi.commands.keys()].sort(), ['guild']);
        assert.equal(
          (
            await pi.tool.execute(
              'lazy',
              { role: 'explorer', profile: 'general', task: 'tool' },
              undefined,
              undefined,
              ctx,
            )
          ).details.status,
          'completed',
        );
        assert.ok(emissions > 0, 'blocking work discovers on the captured bus');
        assert.equal(launches, 0);
        const blockingEmissions = emissions;
        const input = { role: 'reviewer', profile: 'general', task: 'background' };
        if (mode === 'standalone') {
          const run = runtime.start(owner, input, backgroundContext());
          await runtime.wait(owner, run.id, 1000);
          assert.equal(runtime.status(owner, run.id).status, 'completed');
          assert.equal(launches, 1);
          // An on-stack reply conflicts with explicit standalone even on the captured bus.
          events.on('pithos.plan.coordination', (request) => request.reply({}));
          assert.throws(
            () => runtime.start(owner, input, backgroundContext()),
            /standalone|provider|Plan/i,
          );
          assert.equal(launches, 1);
        } else {
          assert.throws(
            () => runtime.start(owner, input, backgroundContext()),
            /Plan|configuration|mode|provider/i,
          );
          assert.equal(launches, 0);
          assert.equal(emissions - blockingEmissions, mode === undefined ? 1 : 0);
        }
        const beforeShutdown = emissions;
        await pi.handlers.get('session_shutdown')({}, ctx);
        assert.equal(emissions, beforeShutdown);
      } finally {
        await pi.handlers.get('session_shutdown')({}, ctx);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('registration shutdown aborts background immediately and joins cleanup without queued launch', async () => {
  const cleanup = deferred<void>();
  const signals: AbortSignal[] = [];
  const fixture = runtimeFixture(async (options) => {
    signals.push(options.signal!);
    await cleanup.promise;
    return backgroundResult(options);
  });
  const pi = fakePi();
  const ctx = context();
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => fixture.runtime,
    run: successfulRunner,
  });
  const input = { role: 'coder', profile: 'general', task: 'background' };
  for (let index = 0; index < 4; index++)
    fixture.runtime.start(fixture.owner, input, backgroundContext());
  assert.equal(signals.length, 3);
  let joined = false;
  const shutdown = pi.handlers
    .get('session_shutdown')({}, ctx)
    .then(() => {
      joined = true;
    });
  try {
    assert.ok(signals.every((signal) => signal.aborted));
    await Promise.resolve();
    assert.equal(joined, false);
    assert.throws(
      () => fixture.runtime.start(fixture.owner, input, backgroundContext()),
      /stale|owner/i,
    );
    await assert.rejects(
      fixture.runtime.runExclusive(fixture.owner, () => assert.fail('closed operation')),
      /stale|owner/i,
    );
  } finally {
    cleanup.resolve();
    await shutdown;
    await fixture.runtime.shutdown();
  }
  assert.equal(signals.length, 3);
});

// Registration lifetime: saved callbacks, capture/bind reentry, cleanup failure,
// terminal session_start and execution-tail joining.
it('terminal execution ignores saved runner callbacks before inspecting their arguments', async () => {
  const pi = fakePi();
  const ctx = context();
  let saved!: RunGuildRoleOptions;
  let updates = 0;
  registerGuild(pi.api as never, {
    run: async (options) => {
      saved = options;
      return resultFor(options);
    },
  });
  await pi.tool.execute(
    'terminal',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    () => updates++,
    ctx,
  );
  const count = updates;
  const poison = new Proxy(
    {},
    {
      get() {
        throw new Error('late argument read');
      },
    },
  );
  assert.doesNotThrow(() => saved.onUpdate?.(poison as never));
  assert.doesNotThrow(() => saved.onEvent?.(poison as never));
  assert.equal(updates, count);
  await pi.handlers.get('session_shutdown')({}, ctx);
});

for (const mode of ['capture', 'bind', 'unbind', 'ui'] as const)
  it(`terminal shutdown owns ${mode} cleanup and never revives`, async () => {
    const pi = fakePi();
    const ctx = context({
      sessionManager: {
        getBranch: () => [],
        getSessionDir: () => '/sessions',
        getSessionId: () => 'one',
      },
    });
    const gate = deferred<void>();
    const entered = deferred<void>();
    let saved: RunGuildRoleOptions | undefined;
    let binds = 0;
    let unbinds = 0;
    let creates = 0;
    let runs = 0;
    let joined = false;
    let shutdown: Promise<void> | undefined;
    let reentrant: Promise<void> | undefined;
    const stop = () => pi.handlers.get('session_shutdown')({}, ctx) as Promise<void>;
    const deps: GuildDependencies = {
      createTraceRecorder: () => {
        creates++;
        return {
          bind() {
            binds++;
            if (mode === 'bind') shutdown = stop();
            return () => {
              unbinds++;
              if (mode === 'unbind') throw new Error('unbind failed');
            };
          },
          dispose() {
            reentrant = stop();
          },
        };
      },
      captureRepoState: async () => {
        if (mode === 'capture') {
          entered.resolve();
          await gate.promise;
        }
        return { state: 'x', head: 'a', dirty: false, complete: true };
      },
      run: async (options) => {
        runs++;
        saved = options;
        entered.resolve();
        await gate.promise;
        return resultFor(options);
      },
    };
    registerGuild(pi.api as never, deps);
    await pi.handlers.get('session_start')({}, ctx);
    const execution = pi.tool.execute(
      'owned',
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      undefined,
      ctx,
    );
    const outcome = Promise.allSettled([execution]);
    if (mode === 'bind') {
      await new Promise((resolve) => setImmediate(resolve));
    } else await entered.promise;
    if (mode === 'ui')
      ctx.ui.setWidget = () => {
        throw new Error('UI cleanup failed');
      };
    shutdown ??= stop();
    const joinOutcome = shutdown.then(
      () => {
        joined = true;
      },
      (error) => {
        joined = true;
        return error;
      },
    );
    if (saved) assert.equal(saved.signal?.aborted, true);
    if (mode !== 'bind') {
      await Promise.resolve();
      assert.equal(joined, false);
    }
    const poison = new Proxy(
      {},
      {
        get() {
          throw new Error('stale context read');
        },
      },
    );
    const late = await pi.tool.execute(
      'late',
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      undefined,
      poison,
    );
    assert.equal(late.details.status, 'cancelled');
    if (saved) {
      assert.doesNotThrow(() => saved!.onUpdate?.(poison as never));
      assert.doesNotThrow(() => saved!.onEvent?.(poison as never));
    }
    gate.resolve();
    await outcome;
    const error = await joinOutcome;
    assert.equal(reentrant, shutdown, 'reentrant shutdown returns the installed join after drain');
    if (mode === 'ui' || mode === 'unbind') assert.ok(error instanceof Error);
    assert.equal(runs, mode === 'capture' || mode === 'bind' ? 0 : 1);
    assert.equal(binds, mode === 'capture' ? 0 : 1);
    assert.equal(unbinds, binds);
    await pi.handlers.get('session_start')({}, poison);
    assert.equal(creates, 1);
    const replacement = fakePi();
    registerGuild(replacement.api as never, deps);
    await replacement.handlers.get('session_start')({}, ctx);
    assert.equal(creates, 2);
  });

it('captures metadata before reentrant transcript publication closes the registration', async () => {
  const pi = fakePi();
  const ctx = context();
  let closed = false;
  let shutdown!: Promise<void>;
  let readsAfterClose = 0;
  const session = {
    getBranch: () => [],
    getSessionId: () => 'one',
    getSessionDir: () => '/sessions',
  };
  Object.defineProperty(ctx, 'sessionManager', {
    get() {
      if (closed) readsAfterClose++;
      return session;
    },
  });
  class ClosingStore extends LiveTranscriptStore {
    override start(input: Parameters<LiveTranscriptStore['start']>[0]) {
      super.start(input);
      shutdown = pi.handlers.get('session_shutdown')({}, context());
      closed = true;
    }
  }
  registerGuild(pi.api as never, {
    createTranscriptStore: () => new ClosingStore(),
    run: async () => assert.fail('closed publication cannot launch'),
  });
  const result = await pi.tool.execute(
    'reenter-store',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    ctx,
  );
  await shutdown;
  assert.equal(result.details.status, 'cancelled');
  assert.equal(readsAfterClose, 0);
});

it('does not clear replacement visibility after reentrant terminal widget cleanup', async () => {
  const pi = fakePi();
  const ctx = context();
  let armed = false;
  let replaced = false;
  let lateWrites = 0;
  let shutdown!: Promise<void>;
  ctx.ui.setWidget = ((_key: string, value: unknown) => {
    if (armed && value === undefined && !replaced) {
      armed = false;
      shutdown = pi.handlers.get('session_shutdown')({}, ctx);
      replaced = true;
    }
  }) as never;
  ctx.ui.setStatus = (() => {
    if (replaced) lateWrites++;
  }) as never;
  registerGuild(pi.api as never, {
    run: async (options) => {
      armed = true;
      return resultFor(options);
    },
  });
  await pi.tool.execute(
    'replacement',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    ctx,
  );
  await shutdown;
  assert.equal(lateWrites, 0);
});

// Tool admission/capture must stop at the first lifecycle boundary, without
// consulting the retired context or turning cancellation into a failed join.
for (const boundary of [
  'getBranch',
  'isProjectTrusted',
  'cwd',
  'model',
  'provider',
  'id',
  'thinkingLevel',
  'sessionManager',
  'getSessionId',
  'getSessionDir',
  'getSessionFile',
] as const)
  it(`tool preparation stops reentrant ${boundary}`, async () => {
    const pi = fakePi();
    let closed = false;
    let late = 0;
    let captures = 0;
    let runs = 0;
    let shutdown: Promise<void> | undefined;
    const stop = () => {
      closed = true;
      shutdown = pi.handlers.get('session_shutdown')({}, context());
      void shutdown?.catch(() => {});
    };
    const access = (key: string) => {
      if (closed) {
        late++;
        throw new Error(`stale host access: ${key}`);
      }
      if (key === boundary) stop();
    };
    const sessionManager = {
      getBranch() {
        access('getBranch');
        return [];
      },
      getSessionId() {
        access('getSessionId');
        return 'one';
      },
      getSessionDir() {
        access('getSessionDir');
        return '/sessions';
      },
      getSessionFile() {
        access('getSessionFile');
        return '/sessions/one.jsonl';
      },
    };
    const model = {
      get provider() {
        access('provider');
        return 'openai';
      },
      get id() {
        access('id');
        return 'test';
      },
    };
    const ctx = context({
      sessionManager,
      model,
      isProjectTrusted() {
        access('isProjectTrusted');
        return true;
      },
    });
    for (const key of ['cwd', 'model', 'thinkingLevel', 'sessionManager', 'hasUI', 'ui'] as const) {
      const value = ctx[key];
      Object.defineProperty(ctx, key, {
        get() {
          access(key);
          return value;
        },
      });
    }
    registerGuild(pi.api as never, {
      captureRepoState: async () => {
        captures++;
        return { state: 'x', head: 'a', dirty: false, complete: true };
      },
      run: async (options) => {
        runs++;
        return resultFor(options);
      },
    });
    await pi.handlers.get('session_start')({}, context());
    const terminal = await pi.tool.execute(
      `reentry-${boundary}`,
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      undefined,
      ctx,
    );
    assert.ok(shutdown, 'the selected boundary was reached');
    await shutdown;
    assert.equal(terminal.details.status, 'cancelled');
    assert.equal(late, 0);
    assert.equal(captures, 0);
    assert.equal(runs, 0);
    const poison = new Proxy(
      {},
      {
        get() {
          assert.fail('stale tool context read');
        },
      },
    );
    const stale = await pi.tool.execute(
      'stale',
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      undefined,
      poison,
    );
    assert.equal(stale.details.status, 'cancelled');
  });

it('tool preparation preserves frozen host objects and method receivers', async () => {
  const pi = fakePi();
  const ctx = context();
  ctx.sessionManager.getBranch = function () {
    assert.equal(this, ctx.sessionManager);
    return [];
  };
  ctx.isProjectTrusted = function () {
    assert.equal(this, ctx);
    return true;
  };
  Object.freeze(ctx.ui);
  Object.freeze(ctx.sessionManager);
  Object.freeze(ctx.model);
  Object.freeze(ctx);
  registerGuild(pi.api as never, { run: successfulRunner });
  const terminal = await pi.tool.execute(
    'frozen',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(terminal.details.status, 'completed');
  await pi.handlers.get('session_shutdown')({}, ctx);
});

for (const boundary of ['mode', 'ui', 'timer-hasUI'] as const)
  it(`visibility stops reentrant ${boundary}`, async () => {
    const pi = fakePi();
    const ctx = context();
    let closed = false;
    let stopping = false;
    let late = 0;
    let reads = 0;
    let timers = 0;
    let shutdown: Promise<void> | undefined;
    const original = globalThis.setInterval;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      timers++;
      return original(...args);
    }) as typeof setInterval;
    const stop = () => {
      stopping = true;
      shutdown = pi.handlers.get('session_shutdown')({}, ctx);
      closed = true;
      stopping = false;
    };
    const key = boundary === 'timer-hasUI' ? 'hasUI' : boundary;
    const ui = ctx.ui;
    for (const property of ['mode', 'ui', 'hasUI'] as const) {
      const value = ctx[property];
      Object.defineProperty(ctx, property, {
        get() {
          if (closed) {
            late++;
            throw new Error(`retired visibility getter: ${property}`);
          }
          if (!stopping && property === key && ++reads === (boundary === 'timer-hasUI' ? 2 : 1))
            stop();
          return value;
        },
      });
    }
    ui.setWidget = () => {
      if (closed) late++;
    };
    ui.setStatus = () => {
      if (closed) late++;
    };
    registerGuild(pi.api as never, {
      run: async () => assert.fail('visibility reentry launched runner'),
    });
    try {
      const terminal = await pi.tool.execute(
        'visibility',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
      assert.ok(shutdown);
      await shutdown;
      assert.equal(terminal.details.status, 'cancelled');
      assert.equal(late, 0);
      assert.equal(timers, 0);
    } finally {
      globalThis.setInterval = original;
      await pi.handlers.get('session_shutdown')({}, context());
    }
  });

for (const boundary of ['tick', 'factory-ui', 'factory-listener'] as const)
  it(`visibility callback contains reentrant ${boundary}`, async () => {
    const pi = fakePi();
    const ctx = context();
    const ui = ctx.ui;
    const ready = deferred<void>();
    const release = deferred<void>();
    let armed = false;
    let closed = false;
    let stopping = false;
    let late = 0;
    let listeners = 0;
    let shutdown: Promise<void> | undefined;
    let factory: any;
    let tick: (() => void) | undefined;
    const timers = new Set<ReturnType<typeof setInterval>>();
    const originalSet = globalThis.setInterval;
    const originalClear = globalThis.clearInterval;
    globalThis.setInterval = ((callback: any, delay: number, ...args: any[]) => {
      const timer = originalSet(callback, delay, ...args);
      timers.add(timer);
      if (delay === 1000) tick = callback;
      return timer;
    }) as typeof setInterval;
    globalThis.clearInterval = ((timer: any) => {
      timers.delete(timer);
      originalClear(timer);
    }) as typeof clearInterval;
    const stop = () => {
      armed = false;
      stopping = true;
      shutdown = pi.handlers.get('session_shutdown')({}, ctx);
      closed = true;
      stopping = false;
    };
    for (const key of ['mode', 'ui'] as const) {
      const value = ctx[key];
      Object.defineProperty(ctx, key, {
        get() {
          if (closed) {
            late++;
            throw new Error(`retired ${key}`);
          }
          if (
            armed &&
            !stopping &&
            key === (boundary === 'tick' ? 'mode' : 'ui') &&
            boundary !== 'factory-listener'
          )
            stop();
          return value;
        },
      });
    }
    (ui as any).setWidget = (_key: any, value: any) => {
      if (closed) late++;
      if (typeof value === 'function') factory = value;
    };
    ui.setStatus = () => {
      if (closed) late++;
    };
    ui.onTerminalInput = () => {
      listeners++;
      if (armed) stop();
      return () => {
        listeners--;
      };
    };
    registerGuild(pi.api as never, {
      run: async (options) => {
        ready.resolve();
        await release.promise;
        return resultFor(options);
      },
    });
    const tool = pi.tool.execute(
      'visibility-callback',
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      undefined,
      ctx,
    );
    try {
      await ready.promise;
      armed = true;
      if (boundary === 'tick') {
        assert.ok(tick);
        assert.doesNotThrow(() => tick!());
      } else {
        assert.ok(factory);
        assert.doesNotThrow(() => factory({ requestRender() {}, terminal: { rows: 30 } }, {}));
      }
      assert.ok(shutdown);
      release.resolve();
      await shutdown;
      assert.equal((await tool).details.status, 'cancelled');
      assert.equal(late, 0);
      assert.equal(listeners, 0);
      assert.equal(timers.size, 0);
    } finally {
      try {
        release.resolve();
        await tool;
        await pi.handlers.get('session_shutdown')({}, context());
      } finally {
        for (const timer of timers) originalClear(timer);
        globalThis.setInterval = originalSet;
        globalThis.clearInterval = originalClear;
      }
    }
  });

it('visibility disposes ticker returned after shutdown reentry', async () => {
  const pi = fakePi();
  const ctx = context();
  let shutdown: Promise<void> | undefined;
  const timers = new Set<ReturnType<typeof setInterval>>();
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  globalThis.setInterval = ((callback: any, delay: number, ...args: any[]) => {
    const timer = originalSet(callback, delay, ...args);
    timers.add(timer);
    if (delay === 1000) shutdown = pi.handlers.get('session_shutdown')({}, ctx);
    return timer;
  }) as typeof setInterval;
  globalThis.clearInterval = ((timer: any) => {
    timers.delete(timer);
    originalClear(timer);
  }) as typeof clearInterval;
  registerGuild(pi.api as never, { run: async () => assert.fail('retired timer launched runner') });
  try {
    const terminal = await pi.tool.execute(
      'timer-install',
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      undefined,
      ctx,
    );
    assert.ok(shutdown);
    await shutdown;
    assert.equal(terminal.details.status, 'cancelled');
    assert.equal(timers.size, 0);
  } finally {
    try {
      await pi.handlers.get('session_shutdown')({}, context());
    } finally {
      for (const timer of timers) originalClear(timer);
      globalThis.setInterval = originalSet;
      globalThis.clearInterval = originalClear;
    }
  }
});

it('native tree retirement drains active work without launching queued work or disposing session observations', async () => {
  const pi = fakePi();
  const ctx = context();
  const gate = deferred<void>();
  const store = new LiveTranscriptStore();
  let calls = 0;
  let disposed = 0;
  let options!: RunGuildRoleOptions;
  const fixture = runtimeFixture(() => assert.fail('no background route'));
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => fixture.runtime,
    createTranscriptStore: () => store,
    createTraceRecorder: () => ({
      bind: () => () => {},
      dispose: () => {
        disposed++;
      },
    }),
    run: async (value) => {
      calls++;
      options = value;
      await gate.promise;
      return resultFor(value);
    },
  });
  await pi.handlers.get('session_start')({}, ctx);
  const input = { role: 'coder', profile: 'general', task: 'tree drain' };
  const active = pi.tool.execute('tree-active', input, undefined, undefined, ctx);
  const queued = pi.tool.execute('tree-queued', input, undefined, undefined, ctx);
  const before = pi.handlers.get('session_before_tree');
  assert.equal(typeof before, 'function', 'native before-tree handler must own cleanup');
  let settled = false;
  const join = before({}, ctx);
  void join.then(() => {
    settled = true;
  });
  assert.equal(fixture.runtime.isCurrent(fixture.owner), false);
  assert.equal(options.signal?.aborted, true);
  await assertTerminal(queued, 'cancelled');
  assert.equal(settled, false);
  assert.equal(disposed, 0);
  gate.resolve();
  await assertTerminal(active, 'cancelled');
  assert.equal(await join, undefined);
  assert.equal(calls, 1);
  assert.equal(store.list().active.length, 0);
  assert.equal(store.get('tree-active')?.phase, 'cancelled');
  assert.equal(fixture.activations, 1, 'retirement must not auto-activate');
  await pi.handlers.get('session_shutdown')({}, ctx);
  assert.equal(disposed, 1);
});

it('native tree rearm accepts fresh idle interactive/rpc intent independently of background policy', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  try {
    for (const mode of [undefined, 'required', 'standalone', 'invalid']) {
      if (mode === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
      else process.env.PITHOS_GUILD_PLAN_MODE = mode;
      const pi = fakePi();
      const ctx = context();
      let calls = 0;
      let activations = 0;
      registerGuild(pi.api as never, {
        createExecutionRuntime: (options) => {
          const runtime = createGuildBackgroundRuntime(options);
          return {
            ...runtime,
            activate() {
              activations++;
              return runtime.activate();
            },
          };
        },
        run: async (options) => {
          calls++;
          return resultFor(options);
        },
      });
      for (const source of ['interactive', 'rpc']) {
        await pi.handlers.get('session_before_tree')({}, ctx);
        const input = pi.handlers.get('input');
        assert.equal(typeof input, 'function', 'fresh input must have a rearm boundary');
        assert.deepEqual(await input({ source, text: 'continue' }, ctx), { action: 'continue' });
        const result = await pi.tool.execute(
          `rearmed-${source}`,
          { role: 'coder', profile: 'general', task: 'ordinary blocking' },
          undefined,
          undefined,
          ctx,
        );
        assert.equal(result.details.status, 'completed', `${mode}/${source}`);
      }
      assert.equal(calls, 2);
      assert.equal(activations, 3);
      await pi.handlers.get('session_shutdown')({}, ctx);
    }
  } finally {
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('native tree reentrant activation cannot let navigation outrun unpublished-owner cleanup', async () => {
  const pi = fakePi();
  const ctx = context();
  const gate = deferred<void>();
  const entered = deferred<void>();
  const actual = createGuildBackgroundRuntime({
    bus: { emit() {} },
    parentEnvironment: { PITHOS_GUILD_PLAN_MODE: 'standalone' },
  });
  let activations = 0;
  let nested: Promise<unknown> | undefined;
  let owner!: GuildOwner;
  let nestedSettled = false;
  let holdRetire = false;
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => ({
      ...actual,
      activate() {
        owner = actual.activate();
        activations++;
        if (activations === 2) {
          holdRetire = true;
          nested = Promise.resolve(pi.handlers.get('session_before_tree')({}, ctx));
          void nested.then(() => {
            nestedSettled = true;
          });
        }
        return owner;
      },
      retire(token) {
        const retired = actual.retire(token);
        if (!holdRetire) return retired;
        entered.resolve();
        return Promise.all([retired, gate.promise]).then(() => {});
      },
    }),
    run: async (options) => resultFor(options),
  });
  await pi.handlers.get('session_before_tree')({}, ctx);
  await pi.handlers.get('input')({ source: 'interactive', text: 'fresh' }, ctx);
  await entered.promise;
  assert.equal(actual.isCurrent(owner), false);
  assert.equal(
    nestedSettled,
    false,
    "reentrant navigation must join the unpublished token's actual cleanup",
  );
  await pi.handlers.get('input')({ source: 'rpc', text: 'during drain' }, ctx);
  assert.equal(activations, 2);
  gate.resolve();
  await nested;
  assert.equal(activations, 2, 'cleanup completion cannot bank intent');
  await pi.handlers.get('session_shutdown')({}, ctx);
});

for (const fault of ['capture', 'unbind', 'visibility'] as const)
  it(`native tree joins ${fault} cleanup and explicitly vetoes faults without rearming`, async () => {
    const pi = fakePi();
    const gate = deferred<void>();
    const entered = deferred<void>();
    const ctx = context({
      sessionManager: {
        getBranch: () => [],
        getSessionDir: () => '/sessions',
        getSessionId: () => 'tree',
      },
    });
    const fixture = runtimeFixture(() => assert.fail('no background route'));
    let disposed = 0;
    let unbound = 0;
    let runs = 0;
    registerGuild(pi.api as never, {
      createExecutionRuntime: () => fixture.runtime,
      createTraceRecorder: () => ({
        bind() {
          return () => {
            unbound++;
            if (fault === 'unbind') throw new Error('trace unbind fault');
          };
        },
        dispose() {
          disposed++;
        },
      }),
      captureRepoState: async () => {
        if (fault === 'capture') {
          entered.resolve();
          await gate.promise;
        }
        return { state: 'x', head: 'a', dirty: false, complete: true };
      },
      run: async (options) => {
        runs++;
        entered.resolve();
        await gate.promise;
        return resultFor(options);
      },
    });
    await pi.handlers.get('session_start')({}, ctx);
    const execution = pi.tool.execute(
      `tree-${fault}`,
      { role: 'coder', profile: 'general', task: 'work' },
      undefined,
      undefined,
      ctx,
    );
    const result = Promise.allSettled([execution]);
    await entered.promise;
    if (fault === 'visibility')
      ctx.ui.setWidget = () => {
        throw new Error('widget cleanup fault');
      };
    const before = pi.handlers.get('session_before_tree');
    const join = before({}, ctx);
    assert.equal(before({}, ctx), join, 'duplicate handler shares its latched join');
    let settled = false;
    void join.then(() => {
      settled = true;
    });
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(disposed, 0);
    gate.resolve();
    await result;
    assert.deepEqual(await join, fault === 'capture' ? undefined : { cancel: true });
    assert.equal(runs, fault === 'capture' ? 0 : 1);
    assert.equal(unbound, runs);
    await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, context());
    assert.equal(fixture.activations, fault === 'capture' ? 2 : 1);
    await pi.handlers.get('session_shutdown')({}, context());
    assert.equal(disposed, 1);
  });

it('native tree terminal shutdown dominates a pending retirement and late input', async () => {
  const pi = fakePi();
  const gate = deferred<void>();
  const ctx = context();
  const fixture = runtimeFixture(() => assert.fail('no background route'));
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => fixture.runtime,
    run: async (options) => {
      await gate.promise;
      return resultFor(options);
    },
  });
  const active = pi.tool.execute(
    'shutdown-tree',
    { role: 'coder', profile: 'general', task: 'work' },
    undefined,
    undefined,
    ctx,
  );
  const before = pi.handlers.get('session_before_tree')({}, ctx);
  const shutdown = pi.handlers.get('session_shutdown')({}, ctx);
  assert.equal(pi.handlers.get('session_shutdown')({}, ctx), shutdown);
  await pi.handlers.get('input')({ source: 'interactive', text: 'during drain' }, ctx);
  gate.resolve();
  await active;
  await shutdown;
  assert.deepEqual(await before, { cancel: true });
  await pi.handlers.get('session_start')({}, ctx);
  await pi.handlers.get('input')({ source: 'rpc', text: 'after shutdown' }, ctx);
  assert.equal(fixture.activations, 1);
});

it('native tree rejects nonfresh and unsafe activation while preserving frozen context receivers', async () => {
  const pi = fakePi();
  const fixture = runtimeFixture(() => assert.fail('no background route'));
  const ctx = context();
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => fixture.runtime,
    run: successfulRunner,
  });
  const before = pi.handlers.get('session_before_tree');
  const input = pi.handlers.get('input');
  // No-op/earlier veto means no Guild hook dispatch, not a synthetic completion event.
  await input({ source: 'interactive', text: 'same leaf' }, ctx);
  assert.equal(fixture.activations, 1);
  await before({}, ctx);
  for (const source of ['extension', undefined, 'unknown']) {
    assert.deepEqual(await input({ source, text: 'not fresh' }, ctx), { action: 'continue' });
  }
  const accessor = Object.defineProperty({}, 'type', {
    get() {
      assert.fail('persistence accessor executed');
    },
  });
  const active = [{ type: 'custom', customType: 'plan-theme-state', data: { active: true } }];
  const unknown = [{ type: 'custom', customType: 'plan-theme-state', data: { active: 'no' } }];
  const readers = [
    () => active,
    () => unknown,
    () => [accessor],
    () => new Proxy([], {}),
    () => {
      throw new Error('read fault');
    },
  ];
  for (const getBranch of readers)
    await input({ source: 'rpc', text: 'unsafe' }, context({ sessionManager: { getBranch } }));
  for (const isIdle of [
    undefined,
    false,
    () => false,
    () => {
      throw new Error('idle fault');
    },
  ]) {
    await input({ source: 'interactive', text: 'busy' }, context({ isIdle }));
  }
  await pi.handlers.get('session_start')({}, ctx);
  if (pi.handlers.has('session_tree')) await pi.handlers.get('session_tree')({}, ctx);
  await Promise.resolve();
  assert.equal(fixture.activations, 1);
  const frozen = context();
  frozen.isIdle = function () {
    assert.equal(this, frozen);
    return true;
  };
  frozen.sessionManager.getBranch = function () {
    assert.equal(this, frozen.sessionManager);
    return [];
  };
  Object.freeze(frozen.sessionManager);
  Object.freeze(frozen.ui);
  Object.freeze(frozen);
  await input({ source: 'rpc', text: 'fresh' }, frozen);
  assert.equal(fixture.activations, 2);
  await input({ source: 'interactive', text: 'already active' }, frozen);
  assert.equal(fixture.activations, 2);
  await pi.handlers.get('session_shutdown')({}, ctx);
});

for (const boundary of [
  'idle-getter',
  'idle-call',
  'branch-getter',
  'branch-call',
  'shutdown',
  'nested-input',
] as const)
  it(`native tree activation fences reentrant ${boundary}`, async () => {
    const pi = fakePi();
    const ctx = context();
    const fixture = runtimeFixture(() => assert.fail('no background route'));
    registerGuild(pi.api as never, {
      createExecutionRuntime: () => fixture.runtime,
      run: successfulRunner,
    });
    await pi.handlers.get('session_before_tree')({}, ctx);
    let reentered = false;
    let nested: Promise<unknown> | undefined;
    // Dispatch directly to the registered Guild listener for the synchronous reentry.
    // The fake host's composed input dispatcher would await the earlier commit listener.
    const guildInput = pi.registeredHandlers('input').at(-1);
    const transition = () => {
      if (reentered) return;
      reentered = true;
      if (boundary === 'shutdown') nested = pi.handlers.get('session_shutdown')({}, context());
      else if (boundary === 'nested-input')
        nested = Promise.resolve(
          guildInput({ source: 'rpc', text: 'nested eligible intent' }, context()),
        );
      else nested = Promise.resolve(pi.handlers.get('session_before_tree')({}, context()));
    };
    if (boundary === 'idle-getter')
      Object.defineProperty(ctx, 'isIdle', {
        get() {
          transition();
          return () => true;
        },
      });
    else if (['idle-call', 'shutdown', 'nested-input'].includes(boundary))
      ctx.isIdle = () => {
        transition();
        return true;
      };
    else if (boundary === 'branch-getter')
      Object.defineProperty(ctx.sessionManager, 'getBranch', {
        get() {
          transition();
          return () => [];
        },
      });
    else
      ctx.sessionManager.getBranch = () => {
        transition();
        return [];
      };
    try {
      await pi.handlers.get('input')({ source: 'interactive', text: 'fresh' }, ctx);
      const nestedResult = await nested;
      assert.equal(reentered, true);
      assert.equal(fixture.activations, 1);
      if (boundary === 'nested-input') {
        assert.deepEqual(nestedResult, { action: 'continue' });
        await assertTerminal(
          pi.tool.execute(
            'nested-denied',
            { role: 'coder', profile: 'general', task: 'forbidden' },
            undefined,
            undefined,
            ctx,
          ),
          'cancelled',
        );
        await pi.handlers.get('input')({ source: 'rpc', text: 'later fresh intent' }, context());
        assert.equal(fixture.activations, 2);
      }
    } finally {
      await pi.handlers.get('session_shutdown')({}, context());
    }
  });

it('native tree stale runner observers cannot publish into a new scope', async () => {
  const pi = fakePi();
  const gate = deferred<void>();
  const ctx = context();
  const store = new LiveTranscriptStore();
  const calls: string[] = [];
  let saved!: RunGuildRoleOptions;
  registerGuild(pi.api as never, {
    createTranscriptStore: () => store,
    run: async (options) => {
      calls.push(options.task);
      saved = options;
      if (options.task === 'old') await gate.promise;
      return resultFor(options);
    },
  });
  const active = pi.tool.execute(
    'old-observer',
    { role: 'coder', profile: 'general', task: 'old' },
    undefined,
    undefined,
    ctx,
  );
  const old = saved;
  const drain = pi.handlers.get('session_before_tree')({}, ctx);
  await pi.handlers.get('input')({ source: 'interactive', text: 'busy intent' }, ctx);
  gate.resolve();
  await active;
  await drain;
  assert.equal(
    (
      await pi.tool.execute(
        'no-banked-intent',
        { role: 'coder', profile: 'general', task: 'must not run' },
        undefined,
        undefined,
        ctx,
      )
    ).details.status,
    'cancelled',
  );
  await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, ctx);
  await pi.tool.execute(
    'new-observer',
    { role: 'coder', profile: 'general', task: 'new' },
    undefined,
    undefined,
    ctx,
  );
  const snapshot = store.get('new-observer');
  const poison = new Proxy(
    {},
    {
      get() {
        assert.fail('stale observer read');
      },
    },
  );
  old.onEvent?.(poison as never);
  old.onUpdate?.(poison as never);
  assert.deepEqual(calls, ['old', 'new']);
  assert.equal(store.get('new-observer'), snapshot);
  assert.deepEqual(pi.messages, []);
  await pi.handlers.get('session_shutdown')({}, ctx);
});

it('native tree keeps participant holds across generation activation and independent lease release', async () => {
  const pi = fakePi();
  const fixture = runtimeFixture(() => assert.fail('no background route'));
  const ctx = context();
  let calls = 0;
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => fixture.runtime,
    run: async (options) => {
      calls++;
      return resultFor(options);
    },
  });
  const participant = fixture.runtime.planParticipant;
  const first = participant.tryAcquire({});
  const second = participant.tryAcquire({});
  assert.equal(first.kind, 'held');
  assert.equal(second.kind, 'held');
  if (first.kind !== 'held' || second.kind !== 'held') return;
  const old = fixture.owner;
  await pi.handlers.get('session_before_tree')({}, ctx);
  await pi.handlers.get('input')({ source: 'rpc', text: 'activate under hold' }, ctx);
  assert.equal(fixture.activations, 2);
  assert.equal(fixture.runtime.planParticipant, participant);
  assert.throws(() => fixture.runtime.list(old), /stale|owner/i);
  const tool = () =>
    pi.tool.execute(
      'held-new',
      { role: 'coder', profile: 'general', task: 'work' },
      undefined,
      undefined,
      ctx,
    );
  assert.equal((await tool()).details.status, 'failed');
  first.lease.release();
  assert.equal((await tool()).details.status, 'failed');
  assert.equal(calls, 0);
  second.lease.release();
  assert.equal((await tool()).details.status, 'completed');
  assert.equal(calls, 1);
  await pi.handlers.get('session_shutdown')({}, ctx);
});

it('native tree retains bounded terminal history and a single trace recorder until shutdown', async () => {
  const pi = fakePi();
  const store = new LiveTranscriptStore({ maxRecentRuns: 2 });
  let creates = 0;
  let disposes = 0;
  let binds = 0;
  let unbinds = 0;
  const ctx = context({
    sessionManager: {
      getBranch: () => [],
      getSessionDir: () => '/sessions',
      getSessionId: () => 'one',
    },
  });
  registerGuild(pi.api as never, {
    createTranscriptStore: () => store,
    createTraceRecorder: () => {
      creates++;
      return {
        bind() {
          binds++;
          return () => {
            unbinds++;
          };
        },
        dispose() {
          disposes++;
        },
      };
    },
    captureRepoState: async () => ({ state: 'x', head: 'a', dirty: false, complete: true }),
    run: successfulRunner,
  });
  for (let index = 0; index < 4; index++) {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.tool.execute(
      `history-${index}`,
      { role: 'coder', profile: 'general', task: 'work' },
      undefined,
      undefined,
      ctx,
    );
    await pi.handlers.get('session_before_tree')({}, ctx);
    assert.equal(store.list().active.length, 0);
    assert.ok(store.list().recent.length <= 2);
    assert.equal(store.get(`history-${index}`)?.phase, 'completed');
    await pi.handlers.get('input')({ source: 'interactive', text: 'fresh' }, ctx);
  }
  assert.equal(creates, 1);
  assert.equal(disposes, 0);
  assert.equal(binds, 4);
  assert.equal(unbinds, 4);
  await pi.handlers.get('session_shutdown')({}, ctx);
  assert.equal(disposes, 1);
  assert.equal(store.list().retainedBytes, 0);
});

it('native tree retains disposed Plan coordinator protection across activation without rediscovery', async () => {
  const { createPlanCoordinator } =
    await import('../../pithos.plan/extensions/plan-coordination.ts');
  const coordinator = createPlanCoordinator();
  assert.equal(coordinator.confirmInactive(coordinator.provider.inspect().generation).kind, 'ok');
  const pi = fakePi();
  const fixture = runtimeFixture(() => assert.fail('no background route'));
  const ctx = context();
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => fixture.runtime,
    run: successfulRunner,
  });
  assert.equal(
    coordinator.provider.attachParticipant(fixture.runtime.planParticipant).kind,
    'attached',
  );
  assert.equal(
    coordinator.transition(coordinator.provider.inspect().generation, 'entering').kind,
    'ok',
  );
  coordinator.dispose();
  await pi.handlers.get('session_before_tree')({}, ctx);
  await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, ctx);
  assert.equal(fixture.activations, 2);
  const result = await pi.tool.execute(
    'disposed-plan',
    { role: 'coder', profile: 'general', task: 'work' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.details.status, 'failed');
  assert.match(result.details.error, /Plan hold/i);
  await pi.handlers.get('session_shutdown')({}, ctx);
});

it('native tree activation does not relax captured background admission policy', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  try {
    for (const mode of [undefined, 'required', 'standalone', 'invalid']) {
      if (mode === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
      else process.env.PITHOS_GUILD_PLAN_MODE = mode;
      const pi = fakePi();
      const ctx = context();
      let runtime!: GuildExecutionRuntime;
      let owner!: GuildOwner;
      registerGuild(pi.api as never, {
        createExecutionRuntime: (options) => {
          runtime = createGuildBackgroundRuntime({
            ...options,
            runner: async (options) => backgroundResult(options),
          });
          return {
            ...runtime,
            activate() {
              owner = runtime.activate();
              return owner;
            },
          };
        },
        run: successfulRunner,
      });
      await pi.handlers.get('session_before_tree')({}, ctx);
      process.env.PITHOS_GUILD_PLAN_MODE = mode === 'standalone' ? 'invalid' : 'standalone';
      await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, ctx);
      const start = () =>
        runtime.start(
          owner,
          { role: 'coder', profile: 'general', task: 'internal fixture' },
          backgroundContext(),
        );
      if (mode === 'standalone') {
        const run = start();
        assert.equal((await runtime.wait(owner, run.id, 1000)).reason, 'terminal');
      } else assert.throws(start, /configuration|admission blocked/i);
      await pi.handlers.get('session_shutdown')({}, ctx);
    }
  } finally {
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('native tree activation rechecks current idle after activation callbacks before publishing', async () => {
  const pi = fakePi();
  let idle = true;
  let count = 0;
  let owner!: GuildOwner;
  const ctx = context({ isIdle: () => idle });
  const runtime = createGuildBackgroundRuntime({ bus: { emit() {} } });
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => ({
      ...runtime,
      activate() {
        owner = runtime.activate();
        if (++count === 2) idle = false;
        return owner;
      },
    }),
    run: successfulRunner,
  });
  await pi.handlers.get('session_before_tree')({}, ctx);
  await pi.handlers.get('input')({ source: 'interactive', text: 'fresh' }, ctx);
  assert.equal(
    runtime.isCurrent(owner),
    false,
    'busy activation callback must revoke the unpublished token',
  );
  await pi.handlers.get('session_shutdown')({}, ctx);
});

for (const boundary of ['idle', 'activate'] as const)
  for (const data of [
    { active: true },
    { active: 'unknown' },
    Object.defineProperty({}, 'active', {
      get() {
        throw new Error('unsafe');
      },
    }),
  ])
    it(`native tree persistence changes at ${boundary} (${String(Object.getOwnPropertyDescriptor(data, 'active')?.value)})`, async () => {
      const pi = fakePi();
      let branch: unknown[] = [];
      let idleCalls = 0;
      let activations = 0;
      let calls = 0;
      let owner!: GuildOwner;
      const changed = () => {
        branch = [{ type: 'custom', customType: 'plan-theme-state', data }];
      };
      const ctx = context({
        isIdle() {
          if (++idleCalls === 2 && boundary === 'idle') changed();
          return true;
        },
      });
      ctx.sessionManager.getBranch = (() => branch) as never;
      const runtime = createGuildBackgroundRuntime({ bus: { emit() {} } });
      registerGuild(pi.api as never, {
        createExecutionRuntime: () => ({
          ...runtime,
          activate() {
            owner = runtime.activate();
            if (++activations === 2 && boundary === 'activate') changed();
            return owner;
          },
        }),
        run: async (options) => {
          calls++;
          return resultFor(options);
        },
      });
      await pi.handlers.get('session_before_tree')({}, ctx);
      await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, ctx);
      assert.equal(
        runtime.isCurrent(owner),
        false,
        'ineligible persistence must not publish an owner',
      );
      assert.equal(activations, boundary === 'idle' ? 1 : 2);
      await pi.tool.execute(
        'denied',
        { role: 'coder', profile: 'general', task: 'no launch' },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(calls, 0);
      assert.equal(await pi.handlers.get('session_before_tree')({}, ctx), undefined);
      await pi.handlers.get('session_shutdown')({}, ctx);
    });

for (const aborted of [false, true, 'blocking'] as const)
  it(`native tree real prompt cleanup fault fails closed (aborted=${aborted})`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'guild-cleanup-test-'));
    const child = join(directory, 'child.mjs');
    writeFileSync(
      child,
      `process.stdout.write(JSON.stringify({type: "fixture-ready", pid: process.pid}) + "\\n"); setInterval(() => {}, 1000); process.on("SIGTERM", () => {}); process.on("SIGUSR2", () => process.exit(0));`,
    );
    const originalScript = process.argv[1];
    const originalRm = fsPromises.rm;
    const ready = deferred<number>();
    const cleaning = deferred<void>();
    const release = deferred<void>();
    let promptDir = '';
    let launches = 0;
    const pi = fakePi();
    const ctx = context({ cwd: process.cwd() });
    const fixture = runtimeFixture(() => assert.fail('background'));
    process.argv[1] = child;
    fsPromises.rm = async (path) => {
      promptDir = String(path);
      cleaning.resolve();
      await release.promise;
      throw new Error('private filesystem detail');
    };
    registerGuild(pi.api as never, {
      createExecutionRuntime: () => fixture.runtime,
      run: (options) => {
        launches++;
        return runGuildRole({
          ...options,
          onEvent(event) {
            if (event.type === 'fixture-ready') ready.resolve(event.pid as number);
          },
        });
      },
    });
    let execution: Promise<unknown> | undefined;
    try {
      execution = pi.tool.execute(
        'cleanup',
        { role: 'coder', profile: 'general', task: 'work' },
        undefined,
        undefined,
        ctx,
      );
      const outcome = execution!.then(
        () => 'fulfilled',
        (error) => (error as Error).name,
      );
      const pid = await ready.promise;
      let navigation: Promise<unknown> | undefined;
      if (aborted === true) navigation = pi.handlers.get('session_before_tree')({}, ctx);
      process.kill(pid, 'SIGUSR2');
      await cleaning.promise;
      assert.throws(() => process.kill(pid, 0), /ESRCH/, 'cleanup follows actual close');
      if (aborted === 'blocking') {
        release.resolve();
        assert.equal(await outcome, 'GuildCleanupError');
      }
      navigation ??= pi.handlers.get('session_before_tree')({}, ctx);
      let settled = false;
      void navigation!.then(() => {
        settled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, aborted === 'blocking');
      release.resolve();
      assert.deepEqual(await navigation, { cancel: true });
      assert.equal(await outcome, 'GuildCleanupError');
      await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, ctx);
      assert.equal(
        (
          await pi.tool.execute(
            'denied',
            { role: 'coder', profile: 'general', task: 'denied' },
            undefined,
            undefined,
            ctx,
          )
        ).details.status,
        'cancelled',
      );
      assert.equal(fixture.activations, 1);
      assert.equal(launches, 1);
    } finally {
      try {
        release.resolve();
        await execution?.catch(() => {});
        await assert.rejects(
          pi.handlers.get('session_shutdown')({}, ctx),
          /Guild shutdown cleanup failed/,
        );
      } finally {
        fsPromises.rm = originalRm;
        process.argv[1] = originalScript;
        rmSync(directory, { recursive: true, force: true });
        if (promptDir) rmSync(promptDir, { recursive: true, force: true });
      }
    }
  });

it('ordinary task diagnostics mentioning cleanup do not fail registration ownership', async () => {
  const pi = fakePi();
  const ctx = context();
  const fixture = runtimeFixture(() => assert.fail('background'));
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => fixture.runtime,
    run: async (options) =>
      resultFor(options, {
        status: 'failed',
        errorMessage: 'Guild prompt cleanup failed.',
        exitCode: 1,
      }),
  });
  const result = await pi.tool.execute(
    'task-failure',
    { role: 'coder', profile: 'general', task: 'work' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.details.status, 'failed');
  assert.equal(await pi.handlers.get('session_before_tree')({}, ctx), undefined);
  await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, ctx);
  assert.equal(fixture.activations, 2);
  await pi.handlers.get('session_shutdown')({}, ctx);
});

it('real cleanup fault latches before queued runner admission', { timeout: 5000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'guild-followup-'));
  const child = join(directory, 'child.mjs');
  writeFileSync(
    child,
    `process.stdout.write(JSON.stringify({type: "fixture-ready", pid: process.pid}) + "\\n"); setInterval(() => {}, 1000); process.on("SIGUSR2", () => process.exit(0));`,
  );
  const originalScript = process.argv[1];
  const originalRm = fsPromises.rm;
  const ready = deferred<number>();
  const cleaning = deferred<void>();
  const release = deferred<void>();
  const prompts: string[] = [];
  let launches = 0;
  let pid: number | undefined;
  const pi = fakePi();
  const ctx = context({ cwd: process.cwd() });
  process.argv[1] = child;
  fsPromises.rm = async (path) => {
    prompts.push(String(path));
    cleaning.resolve();
    await release.promise;
    throw new Error('private filesystem detail');
  };
  registerGuild(pi.api as never, {
    run: (options) => {
      launches++;
      if (launches > 1) return Promise.resolve(resultFor(options));
      return runGuildRole({
        ...options,
        onEvent(event) {
          if (event.type === 'fixture-ready') ready.resolve(event.pid as number);
        },
      });
    },
  });
  try {
    const first = pi.tool.execute(
      'first',
      { role: 'coder', profile: 'general', task: 'work' },
      undefined,
      undefined,
      ctx,
    );
    const failed = assert.rejects(first, { name: 'GuildCleanupError' });
    pid = await ready.promise;
    const queued = ['second', 'third'].map((id) =>
      pi.tool.execute(
        id,
        { role: 'coder', profile: 'general', task: 'queued' },
        undefined,
        undefined,
        ctx,
      ),
    );
    process.kill(pid, 'SIGUSR2');
    await cleaning.promise;
    release.resolve();
    await failed;
    await Promise.all(queued);
    assert.equal(launches, 1, 'queued dependency must not be entered (and cannot spawn a child)');
  } finally {
    release.resolve();
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    await pi.handlers
      .get('session_shutdown')({}, ctx)
      .catch(() => {});
    fsPromises.rm = originalRm;
    process.argv[1] = originalScript;
    for (const path of [directory, ...prompts]) rmSync(path, { recursive: true, force: true });
  }
});

it('setup rollback fault joins native navigation and never rearms', async () => {
  const originalWrite = fsPromises.writeFile;
  const originalRm = fsPromises.rm;
  const cleaning = deferred<void>();
  const release = deferred<void>();
  const directories: string[] = [];
  const pi = fakePi();
  const ctx = context({ cwd: process.cwd() });
  const fixture = runtimeFixture(() => assert.fail('background'));
  let launches = 0;
  fsPromises.writeFile = async () => {
    throw new Error('private setup detail');
  };
  fsPromises.rm = async (path) => {
    directories.push(String(path));
    cleaning.resolve();
    await release.promise;
    throw new Error('private removal detail');
  };
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => fixture.runtime,
    run: (options) => {
      launches++;
      return runGuildRole(options);
    },
  });
  let execution: Promise<unknown> | undefined;
  try {
    execution = pi.tool.execute(
      'setup',
      { role: 'coder', profile: 'general', task: 'work' },
      undefined,
      undefined,
      ctx,
    );
    const outcome = execution!.then(
      () => 'fulfilled',
      (error) => (error as Error).name,
    );
    await cleaning.promise;
    const navigation = pi.handlers.get('session_before_tree')({}, ctx);
    let settled = false;
    void navigation.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    release.resolve();
    assert.deepEqual(await navigation, { cancel: true });
    assert.equal(await outcome, 'GuildCleanupError');
    await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, ctx);
    assert.equal(
      (
        await pi.tool.execute(
          'denied',
          { role: 'coder', profile: 'general', task: 'denied' },
          undefined,
          undefined,
          ctx,
        )
      ).details.status,
      'cancelled',
    );
    assert.equal(fixture.activations, 1);
    assert.equal(launches, 1);
    assert.equal(directories.length, 1);
  } finally {
    release.resolve();
    await execution?.catch(() => {});
    await pi.handlers
      .get('session_shutdown')({}, ctx)
      .catch(() => {});
    fsPromises.writeFile = originalWrite;
    fsPromises.rm = originalRm;
    for (const directory of directories)
      await originalRm(directory, { recursive: true, force: true });
  }
});

it('live blocking discovery attaches the coordinator and vetoes active Plan on the blocking route', async () => {
  const { createPlanCoordinator } =
    await import('../../pithos.plan/extensions/plan-coordination.ts');
  const c = createPlanCoordinator();
  c.confirmInactive(c.provider.inspect().generation);
  const pi = fakePi();
  const ctx = context();
  const gate = deferred<void>();
  let runs = 0;
  Object.defineProperty(pi.api, 'events', { value: createEventBus() });
  pi.api.events.on('pithos.plan.coordination', (request) => request.reply(c.provider));
  registerGuild(pi.api as never, {
    run: async (options) => {
      runs++;
      await gate.promise;
      return resultFor(options);
    },
  });
  const work = pi.tool.execute(
    'live-plan',
    { role: 'coder', profile: 'general', task: 'Work' },
    undefined,
    undefined,
    ctx,
  );
  try {
    assert.equal(runs, 1);
    assert.equal(c.transition(c.provider.inspect().generation, 'active').kind, 'blocked');
    gate.resolve();
    await work;
    assert.equal(c.transition(c.provider.inspect().generation, 'active').kind, 'ok');
    assert.equal(
      (
        await pi.tool.execute(
          'active-plan',
          { role: 'coder', profile: 'general', task: 'Work' },
          undefined,
          undefined,
          ctx,
        )
      ).details.status,
      'failed',
    );
    assert.equal(runs, 1);
  } finally {
    gate.resolve();
    await work;
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('trace unbind retains the exclusive reservation against real Plan acquisition', async () => {
  const { createPlanCoordinator } =
    await import('../../pithos.plan/extensions/plan-coordination.ts');
  const c = createPlanCoordinator();
  c.confirmInactive(c.provider.inspect().generation);
  const fixture = runtimeFixture(() => assert.fail('no background'));
  // Isolate cleanup ownership from discovery, which has its own un-pre-attached test.
  c.provider.attachParticipant(fixture.runtime.planParticipant);
  const pi = fakePi();
  const attempts: string[] = [];
  const ctx = context({
    sessionManager: {
      getBranch: () => [],
      getSessionDir: () => '/sessions',
      getSessionId: () => 'one',
    },
  });
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => fixture.runtime,
    run: successfulRunner,
    captureRepoState: async () => ({ state: 'x', head: 'a', dirty: false, complete: true }),
    createTraceRecorder: () => ({
      bind() {
        return () => {
          attempts.push(c.transition(c.provider.inspect().generation, 'active').kind);
        };
      },
      dispose() {},
    }),
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.tool.execute(
      'cleanup-plan',
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(attempts, ['blocked']);
    assert.equal(c.transition(c.provider.inspect().generation, 'active').kind, 'ok');
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

for (const boundary of ['queue', 'capture', 'bind'] as const)
  it(`live Plan recheck at ${boundary} prevents downstream side effects`, async () => {
    const { createPlanCoordinator } =
      await import('../../pithos.plan/extensions/plan-coordination.ts');
    const c = createPlanCoordinator();
    c.confirmInactive(c.provider.inspect().generation);
    c.transition(c.provider.inspect().generation, 'active');
    const pi = fakePi();
    const gate = deferred<void>();
    const entered = deferred<void>();
    let captures = 0;
    let binds = 0;
    let runs = 0;
    let unbinds = 0;
    Object.defineProperty(pi.api, 'events', { value: createEventBus() });
    const appear = () =>
      pi.api.events.on('pithos.plan.coordination', (request) => request.reply(c.provider));
    const ctx = context({
      sessionManager: {
        getBranch: () => [],
        getSessionDir: () => '/sessions',
        getSessionId: () => 'one',
      },
    });
    registerGuild(pi.api as never, {
      run: async (options) => {
        runs++;
        if (boundary === 'queue') {
          entered.resolve();
          await gate.promise;
        }
        return resultFor(options);
      },
      captureRepoState: async () => {
        captures++;
        if (boundary === 'capture') {
          entered.resolve();
          await gate.promise;
        }
        return { state: 'x', head: 'a', dirty: false, complete: true };
      },
      createTraceRecorder: () => ({
        bind() {
          binds++;
          if (boundary === 'bind') appear();
          return () => {
            unbinds++;
          };
        },
        dispose() {},
      }),
    });
    const tool = (id: string) =>
      pi.tool.execute(
        id,
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    await pi.handlers.get('session_start')({}, ctx);
    const first = tool('first');
    let second: Promise<any> | undefined;
    try {
      if (boundary !== 'bind') {
        await entered.promise;
        if (boundary === 'queue') second = tool('second');
        appear();
        gate.resolve();
      }
      const result = await (second ?? first);
      assert.equal(result.details.status, 'failed');
      assert.equal(captures, 1);
      assert.equal(binds, boundary === 'capture' ? 0 : 1);
      assert.equal(runs, boundary === 'queue' ? 1 : 0);
      assert.equal(unbinds, binds);
    } finally {
      gate.resolve();
      await Promise.allSettled([first, second]);
      await pi.handlers.get('session_shutdown')({}, ctx);
    }
  });

it('final blocking reservation follows tool metadata', async () => {
  const { createPlanCoordinator } =
    await import('../../pithos.plan/extensions/plan-coordination.ts');
  const c = createPlanCoordinator();
  c.confirmInactive(c.provider.inspect().generation);
  const pi = fakePi();
  const ctx = context();
  let runs = 0;
  Object.defineProperty(pi.api, 'events', { value: createEventBus() });
  pi.api.events.on('pithos.plan.coordination', (request) => request.reply(c.provider));
  Object.defineProperty(ctx, 'model', {
    get() {
      assert.equal(c.transition(c.provider.inspect().generation, 'active').kind, 'ok');
      return undefined;
    },
  });
  registerGuild(pi.api as never, {
    run: async (options) => {
      runs++;
      return resultFor(options);
    },
  });
  try {
    const result = await pi.tool.execute(
      'metadata-plan',
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.details.status, 'failed');
    assert.equal(runs, 0);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('ordinary undefined runner rejection remains a failed result rather than a cleanup fault', async () => {
  const pi = fakePi();
  const ctx = context();
  registerGuild(pi.api as never, {
    run: async () => {
      throw undefined;
    },
  });
  try {
    const result = await pi.tool.execute(
      'undefined-error',
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.details.status, 'failed');
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('trace cleanup cannot revive runner publication after execution settles', async () => {
  const pi = fakePi();
  let saved!: RunGuildRoleOptions;
  let updates = 0;
  let atCleanup = 0;
  const ctx = context({
    sessionManager: {
      getBranch: () => [],
      getSessionDir: () => '/sessions',
      getSessionId: () => 'one',
    },
  });
  registerGuild(pi.api as never, {
    run: async (options) => {
      saved = options;
      return resultFor(options);
    },
    captureRepoState: async () => ({ state: 'x', head: 'a', dirty: false, complete: true }),
    createTraceRecorder: () => ({
      bind() {
        return () => {
          atCleanup = updates;
          saved.onUpdate?.(resultFor(saved));
        };
      },
      dispose() {},
    }),
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.tool.execute(
      'cleanup-publication',
      { role: 'coder', profile: 'general', task: 'Work' },
      undefined,
      () => updates++,
      ctx,
    );
    assert.equal(updates, atCleanup);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

// Latch trace failure before releasing the exclusive reservation. Without an
// intervening navigation veto, shutdown must still report the settled tail's fault.
for (const fault of [new Error('trace unbind fault'), null, undefined])
  it(
    `trace cleanup rejects blocking execution and fences re-admission (${String(fault)})`,
    { timeout: 5000 },
    async (t) => {
      const pi = fakePi();
      const ctx = context({
        sessionManager: {
          getBranch: () => [],
          getSessionDir: () => '/sessions',
          getSessionId: () => 'one',
        },
      });
      const store = new LiveTranscriptStore();
      const entered = deferred<void>();
      const gate = deferred<void>();
      const fixture = runtimeFixture(() => assert.fail('no background route'));
      let saved!: RunGuildRoleOptions;
      let launches = 0;
      let captures = 0;
      let binds = 0;
      let unbound = 0;
      let disposed = 0;
      let updates = 0;
      let writes = 0;
      const ingest = t.mock.method(store, 'ingest');
      const interval = t.mock.method(globalThis, 'setInterval');
      const clear = t.mock.method(globalThis, 'clearInterval');
      ctx.ui.setWidget = () => {
        writes++;
      };
      ctx.ui.setStatus = () => {
        writes++;
      };
      registerGuild(pi.api as never, {
        createExecutionRuntime: () => fixture.runtime,
        createTranscriptStore: () => store,
        run: async (options) => {
          launches++;
          saved = options;
          options.onEvent?.({
            type: 'message_end',
            message: { role: 'assistant', content: [{ type: 'text', text: 'Before cleanup' }] },
          });
          options.onUpdate?.(resultFor(options));
          entered.resolve();
          await gate.promise;
          return resultFor(options);
        },
        captureRepoState: async () => {
          captures++;
          return { state: 'x', head: 'a', dirty: false, complete: true };
        },
        createTraceRecorder: () => ({
          bind() {
            binds++;
            return () => {
              unbound++;
              throw fault;
            };
          },
          dispose() {
            disposed++;
          },
        }),
      });
      const tool = (id: string) =>
        pi.tool.execute(
          id,
          { role: 'coder', profile: 'general', task: 'work' },
          undefined,
          () => updates++,
          ctx,
        ) as Promise<any>;
      let execution: Promise<any> | undefined;
      let queued: Promise<any> | undefined;
      try {
        await pi.handlers.get('session_start')({}, ctx);
        execution = tool('trace-fault');
        const outcome = Promise.allSettled([execution]);
        await entered.promise;
        queued = tool('trace-queued');
        const queuedOutcome = Promise.allSettled([queued]);
        gate.resolve();
        const [failed] = await outcome;
        assert.ok(
          failed.status === 'rejected',
          'cleanup fault must reject the blocking tool before navigation or shutdown',
        );
        const primary = failed.reason;
        assert.ok(primary instanceof Error);
        if (fault instanceof Error) assert.equal(primary, fault);
        else {
          assert.equal(primary.message, 'Guild trace cleanup failed.');
          assert.ok(Object.hasOwn(primary, 'cause'));
          assert.equal(primary.cause, fault);
        }
        const [denied] = await queuedOutcome;
        assert.ok(denied.status === 'fulfilled');
        assert.equal(denied.value.details.status, 'cancelled');
        assert.equal(launches, 1);
        assert.equal(captures, 1);
        assert.equal(binds, 1);
        assert.equal(unbound, 1);
        assert.equal(disposed, 0);
        assert.ok(updates > 0);
        assert.ok(writes > 0);
        assert.equal(ingest.mock.calls.length, 1);
        const snapshot = store.get('trace-fault');
        assert.equal(snapshot?.phase, 'cancelled');
        const before = { updates, writes, version: store.list().version };
        const ticks = interval.mock.calls.filter((call) => call.arguments[1] === 1000);
        assert.equal(ticks.length, 1);
        ticks[0].arguments[0]();
        saved.onUpdate?.(resultFor(saved));
        saved.onEvent?.({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'Late update' },
        });
        assert.equal(ingest.mock.calls.length, 1);
        assert.equal(store.get('trace-fault'), snapshot);
        await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, ctx);
        await assertTerminal(tool('trace-denied'), 'cancelled');
        assert.equal(fixture.activations, 1);
        assert.equal(launches, 1);
        assert.equal(captures, 1);
        assert.equal(unbound, 1);
        assert.deepEqual({ updates, writes, version: store.list().version }, before);
        assert.deepEqual(pi.messages, []);
        await assert.rejects(pi.handlers.get('session_shutdown')({}, ctx), (error: unknown) => {
          assert.ok(error instanceof AggregateError);
          assert.match(error.message, /Guild shutdown cleanup failed/);
          assert.equal(
            error.errors[0],
            primary,
            'shutdown retains the original or normalized cleanup error',
          );
          return true;
        });
        assert.equal(disposed, 1);
        assert.equal(unbound, 1);
        assert.equal(
          clear.mock.calls.filter((call) => call.arguments[0] === ticks[0].result).length,
          1,
        );
      } finally {
        gate.resolve();
        await Promise.allSettled([execution, queued]);
        await pi.handlers
          .get('session_shutdown')({}, ctx)
          .catch(() => {});
      }
    },
  );

it('semantic interrupt fences held and queued work and joins adapter cleanup at shutdown', async () => {
  const pi = fakePi();
  const ctx = context();
  const runner = deferred<void>();
  const cleanup = deferred<void>();
  let interrupt!: () => void;
  let subscriptions = 0;
  let options!: RunGuildRoleOptions;
  let launches = 0;
  Object.assign(ctx.ui, {
    semanticInterrupt: {
      protocol: 'pi-semantic-interrupt-v1',
      subscribe(callback: () => void) {
        subscriptions++;
        interrupt = callback;
        return () => cleanup.promise;
      },
    },
  });
  registerGuild(pi.api as never, {
    run: async (value) => {
      launches++;
      options = value;
      await runner.promise;
      return resultFor(value);
    },
  });
  pi.handlers.get('session_start')({}, ctx);
  assert.equal(subscriptions, 1);
  const first = pi.tool.execute(
    'semantic-first',
    { role: 'explorer', profile: 'general', task: 'first' },
    undefined,
    undefined,
    ctx,
  );
  await new Promise((resolve) => setImmediate(resolve));
  const second = pi.tool.execute(
    'semantic-second',
    { role: 'explorer', profile: 'general', task: 'second' },
    undefined,
    undefined,
    ctx,
  );
  interrupt();
  assert.equal(options.signal?.aborted, true);
  let settled = false;
  const shutdown = Promise.resolve(pi.handlers.get('session_shutdown')({}, ctx)).then(() => {
    settled = true;
  });
  runner.resolve();
  await Promise.all([first, second]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(launches, 1);
  assert.equal(settled, false);
  cleanup.resolve();
  await shutdown;
  assert.equal(pi.messages.length, 0);
});

for (const reason of ['ui-reset', 'ui-stop', 'runner-rebind', 'runner-invalidate'])
  it(
    `semantic interrupt host retirement ${reason} revokes local panel without native UI access`,
    { timeout: 5000 },
    async (t) => {
      const pi = fakePi();
      const ctx = context();
      const gate = deferred<void>();
      const entered = deferred<void>();
      const store = new LiveTranscriptStore();
      let saved!: RunGuildRoleOptions;
      let retire!: (reason: string) => void;
      let stale = false;
      const nativeAccess: string[] = [];
      const access = (name: string) => {
        if (stale) nativeAccess.push(name);
      };
      let panel: any;
      let factory: any;
      let capture: any;
      let nativeUnbinds = 0;
      let bindingUnbinds = 0;
      let subscriptions = 0;
      let launches = 0;
      let updates = 0;
      const editor = { getText: () => '', onAction() {}, onExtensionShortcut() {} };
      const tui = {
        requestRender() {
          access('requestRender');
        },
        terminal: {
          get rows() {
            access('terminal.rows');
            return 40;
          },
        },
        hasOverlay() {
          access('hasOverlay');
          return false;
        },
        getFocusedComponent() {
          access('getFocusedComponent');
          return editor;
        },
      };
      const subscribe = store.subscribe.bind(store);
      store.subscribe = (listener) => {
        subscriptions++;
        const off = subscribe(listener);
        return () => {
          subscriptions--;
          off();
        };
      };
      ctx.ui.setWidget = ((_key: string, value: any) => {
        if (typeof value === 'function') {
          factory = value;
          panel = value(tui, inlineTheme);
        }
      }) as never;
      ctx.ui.custom = (() => assert.fail('blocking dashboard must not open a modal')) as never;
      ctx.ui.onTerminalInput = (listener) => {
        capture = listener;
        return () => {
          access('terminal unsubscribe');
          nativeUnbinds++;
        };
      };
      Object.assign(ctx.ui, {
        semanticInterrupt: {
          protocol: 'pi-semantic-interrupt-v1',
          subscribe(_callback: () => void, callback: (reason: string) => void) {
            retire = callback;
            return () => {
              bindingUnbinds++;
            };
          },
        },
      });
      // Instrument both fresh and previously captured UI methods: the host owns native
      // widget/listener disposal after retirement, not Guild's local panel cleanup.
      const ui = new Proxy(ctx.ui, {
        get(target, key, receiver) {
          access(`ui.${String(key)}`);
          const value = Reflect.get(target, key, receiver);
          return typeof value === 'function'
            ? (...args: unknown[]) => {
                access(`ui.${String(key)}()`);
                return Reflect.apply(value, target, args);
              }
            : value;
        },
      });
      Object.defineProperty(ctx, 'ui', {
        get() {
          access('ctx.ui');
          return ui;
        },
      });
      const interval = t.mock.method(globalThis, 'setInterval');
      const clear = t.mock.method(globalThis, 'clearInterval');
      const ingest = t.mock.method(store, 'ingest');
      registerGuild(pi.api as never, {
        createTranscriptStore: () => store,
        run: async (options) => {
          launches++;
          saved = options;
          entered.resolve();
          await gate.promise;
          return resultFor(options);
        },
      });
      let active: Promise<any> | undefined;
      try {
        await pi.handlers.get('session_start')({}, ctx);
        assert.ok(retire);
        active = pi.tool.execute(
          'semantic-held',
          { role: 'explorer', profile: 'general', task: 'held' },
          undefined,
          () => updates++,
          ctx,
        );
        const outcome = Promise.allSettled([active]);
        await entered.promise;
        assert.match(panel.render(100).join('\n'), /explorer\/general/);
        assert.deepEqual(capture('\x1b[A'), { consume: true });
        assert.deepEqual(capture('\r'), { consume: true });
        assert.match(panel.render(100).join('\n'), /Activity ─/);
        assert.equal(subscriptions, 1);
        saved.onUpdate?.(resultFor(saved));
        saved.onEvent?.({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'Held update' },
        });
        const beforeUpdates = updates;
        assert.ok(beforeUpdates > 0);
        assert.equal(ingest.mock.calls.length, 1);
        const ticks = interval.mock.calls.filter((call) => call.arguments[1] === 1000);
        assert.equal(ticks.length, 1);
        stale = true;
        retire(reason);
        assert.equal(saved.signal?.aborted, true);
        assert.equal(bindingUnbinds, 1);
        assert.equal(subscriptions, 0);
        assert.equal(nativeUnbinds, 0);
        assert.equal(
          clear.mock.calls.filter((call) => call.arguments[0] === ticks[0].result).length,
          1,
        );
        assert.deepEqual(panel.render(100), []);
        assert.equal(capture('\r'), undefined);
        assert.deepEqual(factory(tui, inlineTheme).render(100), []);
        ticks[0].arguments[0]();
        saved.onUpdate?.(resultFor(saved));
        saved.onEvent?.({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'Stale update' },
        });
        assert.equal(ingest.mock.calls.length, 1);
        assert.equal(updates, beforeUpdates);
        assert.deepEqual(nativeAccess, []);
        await assertTerminal(
          pi.tool.execute(
            'semantic-retired',
            { role: 'explorer', profile: 'general', task: 'forbidden' },
            undefined,
            undefined,
            ctx,
          ),
          'cancelled',
        );
        let joined = false;
        const shutdown = pi.handlers.get('session_shutdown')({}, ctx) as Promise<void>;
        void shutdown.then(
          () => {
            joined = true;
          },
          () => {
            joined = true;
          },
        );
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(joined, false, 'shutdown must join the held blocking cleanup');
        gate.resolve();
        const [settled] = await outcome;
        assert.ok(settled.status === 'fulfilled');
        assert.equal(settled.value.details.status, 'cancelled');
        await shutdown;
        saved.onUpdate?.(resultFor(saved));
        ticks[0].arguments[0]();
        assert.equal(capture('\x1b[A'), undefined);
        assert.deepEqual(panel.render(100), []);
        // Also catch a delayed render from the previously expanded transcript detail.
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(updates, beforeUpdates);
        assert.equal(launches, 1);
        assert.equal(subscriptions, 0);
        assert.equal(nativeUnbinds, 0);
        assert.equal(bindingUnbinds, 1);
        assert.deepEqual(nativeAccess, []);
        assert.deepEqual(pi.messages, []);
      } finally {
        gate.resolve();
        await Promise.allSettled([active]);
        await pi.handlers.get('session_shutdown')({}, ctx);
      }
    },
  );

it('semantic interrupt rearms only fresh idle inactive-Plan intent after full drain', async () => {
  const pi = fakePi();
  const ctx = context();
  const cleanup = deferred<void>();
  const runner = deferred<void>();
  const callbacks: Array<() => void> = [];
  let launches = 0;
  Object.assign(ctx.ui, {
    semanticInterrupt: {
      protocol: 'pi-semantic-interrupt-v1',
      subscribe(callback: () => void) {
        callbacks.push(callback);
        return () => (callbacks.length === 1 ? cleanup.promise : undefined);
      },
    },
  });
  registerGuild(pi.api as never, {
    run: async (options) => {
      launches++;
      if (launches === 1) await runner.promise;
      return resultFor(options);
    },
  });
  const start = pi.handlers.get('session_start');
  const input = pi.handlers.get('input');
  await start({}, ctx);
  await await start({}, ctx);
  assert.equal(callbacks.length, 1);
  const tool = () =>
    pi.tool.execute(
      'semantic-rearm',
      { role: 'explorer', profile: 'general', task: 'work' },
      undefined,
      undefined,
      ctx,
    );
  const old = tool();
  callbacks[0]();
  await input({ source: 'interactive', text: 'busy' }, ctx);
  runner.resolve();
  await old;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await tool()).details.status, 'cancelled');
  assert.equal(callbacks.length, 1);
  cleanup.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  await start({}, ctx);
  assert.equal((await tool()).details.status, 'cancelled');
  ctx.isIdle = () => false;
  await input({ source: 'interactive', text: 'busy' }, ctx);
  assert.equal(callbacks.length, 1);
  ctx.isIdle = () => true;
  ctx.sessionManager.getBranch = () =>
    [{ type: 'custom', customType: 'plan-theme-state', data: { active: true } }] as never;
  await input({ source: 'rpc', text: 'Plan active' }, ctx);
  assert.equal(callbacks.length, 1);
  ctx.sessionManager.getBranch = () => {
    throw new Error('unreadable Plan');
  };
  await input({ source: 'rpc', text: 'uncertain' }, ctx);
  assert.equal(callbacks.length, 1);
  ctx.sessionManager.getBranch = () => [];
  await input({ source: 'rpc', text: 'fresh' }, ctx);
  assert.equal(callbacks.length, 2);
  callbacks[0]();
  assert.equal((await tool()).details.status, 'completed');
  assert.equal(launches, 2);
  await pi.handlers.get('session_shutdown')({}, ctx);
});

it('semantic interrupt during registration fences scope before disposer reentry', async () => {
  const pi = fakePi();
  const ctx = context();
  const cleanup = deferred<void>();
  let nested: Promise<any> | undefined;
  let launches = 0;
  Object.assign(ctx.ui, {
    semanticInterrupt: {
      protocol: 'pi-semantic-interrupt-v1',
      subscribe(callback: () => void) {
        callback();
        return () => {
          nested = pi.tool.execute(
            'semantic-reentry',
            { role: 'explorer', profile: 'general', task: 'forbidden' },
            undefined,
            undefined,
            ctx,
          );
          return cleanup.promise;
        };
      },
    },
  });
  registerGuild(pi.api as never, {
    run: async (options) => {
      launches++;
      return resultFor(options);
    },
  });
  pi.handlers.get('session_start')({}, ctx);
  assert.equal((await nested).details.status, 'cancelled');
  assert.equal(launches, 0);
  let closed = false;
  const shutdown = Promise.resolve(pi.handlers.get('session_shutdown')({}, ctx)).then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  cleanup.resolve();
  await shutdown;
  assert.equal(pi.messages.length, 0);
});

it('semantic interrupt cleanup fault latches closed before fresh intent', async () => {
  const pi = fakePi();
  const ctx = context();
  const cleanup = deferred<void>();
  let interrupt!: () => void;
  let subscriptions = 0;
  Object.assign(ctx.ui, {
    semanticInterrupt: {
      protocol: 'pi-semantic-interrupt-v1',
      subscribe(callback: () => void) {
        subscriptions++;
        interrupt = callback;
        return () => cleanup.promise;
      },
    },
  });
  registerGuild(pi.api as never, { run: async () => assert.fail('fault must stay closed') });
  pi.handlers.get('session_start')({}, ctx);
  interrupt();
  cleanup.reject(new Error('private provider diagnostic'));
  await new Promise((resolve) => setImmediate(resolve));
  await pi.handlers.get('input')({ source: 'interactive', text: 'fresh' }, ctx);
  assert.equal(subscriptions, 1);
  assert.equal(
    (
      await pi.tool.execute(
        'semantic-fault',
        { role: 'explorer', profile: 'general', task: 'forbidden' },
        undefined,
        undefined,
        ctx,
      )
    ).details.status,
    'cancelled',
  );
  const shutdown = pi.handlers.get('session_shutdown')({}, ctx);
  await assert.rejects(shutdown, /Guild shutdown cleanup failed/);
});

it('semantic interrupt unavailable capabilities preserve legacy blocking admission', async () => {
  for (const variant of ['absent', 'old', 'unknown', 'malformed', 'rpc'] as const) {
    const pi = fakePi();
    const ctx = context();
    let subscriptions = 0;
    let launches = 0;
    const subscribe = () => {
      subscriptions++;
      return () => {};
    };
    if (variant === 'old') Object.assign(ctx.ui, { onInterrupt: subscribe });
    if (variant !== 'absent' && variant !== 'old')
      Object.assign(ctx.ui, {
        semanticInterrupt: {
          protocol: variant === 'unknown' ? 'future' : 'pi-semantic-interrupt-v1',
          subscribe: variant === 'malformed' ? 42 : subscribe,
        },
      });
    if (variant === 'rpc') ctx.mode = 'rpc';
    registerGuild(pi.api as never, {
      run: async (options) => {
        launches++;
        return resultFor(options);
      },
    });
    await pi.handlers.get('session_start')({}, ctx);
    assert.equal(
      (
        await pi.tool.execute(
          `semantic-${variant}`,
          { role: 'explorer', profile: 'general', task: 'legacy' },
          undefined,
          undefined,
          ctx,
        )
      ).details.status,
      'completed',
    );
    assert.equal(launches, 1);
    assert.equal(subscriptions, 0);
    assert.deepEqual([...pi.tools.keys()].sort(), ['guild_handover', 'guild_review_phase']);
    assert.equal(pi.entries.length, 0);
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('semantic interrupt cancels actual hidden running waiting and queued runtime records', async (t) => {
  const gate = deferred<void>();
  const signals: AbortSignal[] = [];
  let launches = 0;
  const fixture = runtimeFixture(async (options) => {
    launches++;
    signals.push(options.signal!);
    try {
      if (options.task === 'waiting')
        await options.onQuestion('Wait?', new AbortController().signal);
    } finally {
      await gate.promise;
    }
    return backgroundResult(options);
  });
  const pi = fakePi();
  const ctx = context();
  let interrupt!: () => void;
  Object.assign(ctx.ui, {
    semanticInterrupt: {
      protocol: 'pi-semantic-interrupt-v1',
      subscribe(callback: () => void) {
        interrupt = callback;
        return () => {};
      },
    },
  });
  registerGuild(pi.api as never, {
    createExecutionRuntime: () => fixture.runtime,
    run: async () => assert.fail('no blocking launch'),
  });
  await pi.handlers.get('session_start')({}, ctx);
  t.after(async () => {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  });
  const records = ['waiting', 'running-1', 'running-2', 'queued'].map((task) =>
    fixture.runtime.start(
      fixture.owner,
      { role: 'reviewer', profile: 'general', task },
      backgroundContext(),
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(launches, 3);
  assert.equal(fixture.runtime.status(fixture.owner, records[0].id).status, 'waiting');
  assert.equal(fixture.runtime.status(fixture.owner, records[3].id).status, 'queued');
  interrupt();
  assert.ok(signals.every((signal) => signal.aborted));
  let settled = false;
  const shutdown = Promise.resolve(pi.handlers.get('session_shutdown')({}, ctx)).then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  gate.resolve();
  await shutdown;
  assert.equal(launches, 3);
  assert.equal(pi.messages.length, 0);
});

it('semantic interrupt shutdown joins and retains a retirement visibility cleanup fault', async () => {
  const pi = fakePi();
  const ctx = context();
  const cleanup = deferred<void>();
  let interrupt!: () => void;
  Object.assign(ctx.ui, {
    semanticInterrupt: {
      protocol: 'pi-semantic-interrupt-v1',
      subscribe(callback: () => void) {
        interrupt = callback;
        return () => cleanup.promise;
      },
    },
  });
  registerGuild(pi.api as never, { run: successfulRunner });
  await pi.handlers.get('session_start')({}, ctx);
  ctx.ui.setWidget = () => {
    throw new Error('native cleanup failed');
  };
  interrupt();
  const shutdown = pi.handlers.get('session_shutdown')({}, ctx);
  cleanup.resolve();
  await assert.rejects(shutdown, /Guild shutdown cleanup failed/);
});

function qualifiedBackgroundContext(pi: ReturnType<typeof fakePi>) {
  let claim: { live: boolean; retire: () => void } | undefined;
  Object.assign(pi.api, {
    atomicOwnedTools: {
      protocol: 'pi-atomic-owned-tools-v1',
      bind(names: string[], retire: () => void) {
        const old = claim;
        const owned = { live: true, retire };
        claim = owned;
        if (old) {
          old.live = false;
          old.retire();
        }
        const update = (batch: any[]) => {
          if (!owned.live) return { status: 'aborted', reason: 'stale' };
          assert.deepEqual(
            batch.map((item) => item.definition.name),
            names,
          );
          const active = pi.api.getActiveTools().filter((name) => !names.includes(name));
          for (const { definition, activation } of batch) {
            pi.tools.set(definition.name, definition);
            if (activation === 'activate' && definition.exposure !== 'hidden')
              active.push(definition.name);
          }
          pi.api.setActiveTools(active);
          return { status: 'committed' };
        };
        return {
          protocol: 'pi-atomic-owned-tools-v1',
          isActive: () => owned.live,
          update,
          dispose() {
            if (!owned.live) return { status: 'aborted', reason: 'stale' };
            const result = update(
              names.map((name) => ({
                definition: { ...pi.tools.get(name), name, exposure: 'hidden' },
                activation: 'deactivate',
              })),
            );
            if (result.status === 'committed') owned.live = false;
            return result;
          },
        };
      },
    },
  });
  const retireAtomic = () => {
    if (claim?.live) {
      claim.live = false;
      claim.retire();
    }
  };
  const manager = {
    getSessionId() {
      assert.equal(this, manager);
      return 'public-session';
    },
    getEntries() {
      assert.equal(this, manager);
      return pi.entries;
    },
    getBranch() {
      assert.equal(this, manager);
      return pi.entries;
    },
  };
  const ctx = context({ sessionManager: manager });
  const interrupts: Array<() => void> = [];
  Object.assign(ctx.ui, {
    semanticInterrupt: {
      protocol: 'pi-semantic-interrupt-v1',
      subscribe(callback: () => void) {
        interrupts.push(callback);
        return () => {};
      },
    },
  });
  return { ctx, interrupts, retireAtomic };
}

it('public background composition qualifies inventory and persists admission before launch', async () => {
  const environment = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  let launches = 0;
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          launches++;
          assert.ok(pi.entries.some((entry) => entry.data.kind === 'admitted'));
          await gate.promise;
          return {
            ...backgroundResult(request),
            providerUsage: {
              input: 4,
              output: 2,
              cacheRead: 1,
              cacheWrite: 0,
              totalTokens: 7,
              cost: { input: 0.04, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.061 },
            },
          };
        },
      }),
  });
  try {
    assert.equal(pi.tools.has('guild_start'), false);
    await pi.handlers.get('session_start')({}, ctx);
    await pi.handlers.get('session_start')({}, ctx);
    assert.equal(interrupts.length, 1);
    assert.deepEqual(
      pi.api
        .getActiveTools()
        .filter((name) => name !== 'guild_handover')
        .sort(),
      ['guild_cancel', 'guild_send', 'guild_start', 'guild_status', 'guild_wait'],
    );
    const admitted = await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    assert.equal(typeof admitted.details.runId, 'string');
    assert.equal(launches, 1);
    const status = await pi.tools
      .get('guild_status')
      .execute('status', {}, undefined, undefined, ctx);
    assert.equal(status.details.runs[0].runId, admitted.details.runId);
    const nested = await pi.handlers.get('tool_call')(
      { toolName: 'guild_wait', parentToolCallId: 'parent' },
      ctx,
    );
    assert.equal(nested.block, true);
    const nestedReview = await pi.handlers.get('tool_call')(
      { toolName: 'guild_review_phase', parentToolCallId: 'parent' },
      ctx,
    );
    assert.equal(nestedReview.block, true);
    assert.equal(
      pi.entries.some((entry) => entry.data.kind === 'collected'),
      false,
    );
    gate.resolve();
    const wait = () =>
      pi.tools
        .get('guild_wait')
        .execute('wait', { runId: admitted.details.runId }, undefined, undefined, ctx);
    const first = await wait();
    assert.equal(first.usage.totalTokens, 7);
    assert.ok(first.details.guildBackground);
    const repeat = await wait();
    assert.equal(repeat.usage, undefined);
    assert.equal(repeat.details.guildBackground, undefined);
    assert.equal(pi.entries.filter((entry) => entry.data.kind === 'collected').length, 1);
  } finally {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (environment === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = environment;
  }
});

it('public background navigation drains publication and resumes observation without automatic activation', async () => {
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  const fixture = runtimeFixture(async (options) => {
    await gate.promise;
    return backgroundResult(options);
  });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const call = (name: string, args: unknown = {}) =>
      pi.tools.get(name).execute(name, args, undefined, undefined, ctx);
    const admitted = await call('guild_start', {
      role: 'coder',
      profile: 'general',
      task: 'Navigate',
    });
    const stale = pi.tools.get('guild_status');
    let drained = false;
    const navigation = Promise.resolve(pi.handlers.get('session_before_tree')({}, ctx)).then(
      (value) => {
        drained = true;
        return value;
      },
    );
    assert.deepEqual(pi.api.getActiveTools(), []);
    await assert.rejects(stale.execute('old', {}, undefined, undefined, ctx), /unavailable/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(drained, false);
    gate.resolve();
    assert.equal(await navigation, undefined);
    assert.deepEqual(
      pi.entries.map((entry) => entry.data.kind),
      ['admitted', 'terminal'],
    );
    assert.equal(pi.entries[1].data.report.status, 'cancelled');
    assert.equal(typeof pi.handlers.get('session_tree'), 'function');
    await pi.handlers.get('session_tree')({}, ctx);
    assert.equal(interrupts.length, 1);
    assert.deepEqual(pi.api.getActiveTools(), []);
    await pi.handlers.get('input')({ source: 'interactive', text: 'fresh' }, ctx);
    assert.equal(interrupts.length, 2);
    const collected = await call('guild_wait', { runId: admitted.details.runId, timeoutMs: 0 });
    assert.ok(collected.details.guildBackground);
    assert.equal(pi.entries.filter((entry) => entry.data.kind === 'collected').length, 1);
    const repeated = await call('guild_wait', { runId: admitted.details.runId, timeoutMs: 0 });
    assert.equal(repeated.details.guildBackground, undefined);
    assert.equal(repeated.usage, undefined);
    await assert.rejects(stale.execute('still-old', {}, undefined, undefined, ctx), /unavailable/);
  } finally {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('public background Plan entry withdraws tools and fresh active input restores only the same owner', async () => {
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  registerGuild(pi.api as never, { run: successfulRunner });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    assert.equal(pi.api.getActiveTools().length, 5);
    pi.api.appendEntry('plan-theme-state', { active: true });
    await pi.handlers.get('input')({ source: 'interactive', text: 'Plan' }, ctx);
    assert.deepEqual(pi.api.getActiveTools(), []);
    pi.api.appendEntry('plan-theme-state', { active: false });
    await pi.handlers.get('input')({ source: 'extension', text: 'not intent' }, ctx);
    assert.deepEqual(pi.api.getActiveTools(), []);
    await pi.handlers.get('input')({ source: 'interactive', text: 'fresh' }, ctx);
    assert.equal(pi.api.getActiveTools().length, 5);
    assert.equal(interrupts.length, 1);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('public background persistence fault closes tools without joining its own publication', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  const fixture = runtimeFixture(async (options) => {
    await gate.promise;
    return backgroundResult(options);
  });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'fault' },
        undefined,
        undefined,
        ctx,
      );
    pi.api.appendEntry = () => {
      throw new Error('disk fault');
    };
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(pi.api.getActiveTools(), []);
    assert.deepEqual(await pi.handlers.get('session_before_tree')({}, ctx), { cancel: true });
    await assert.rejects(
      pi.handlers.get('session_shutdown')({}, ctx),
      /Guild shutdown cleanup failed/,
    );
  } finally {
    gate.resolve();
    await Promise.resolve(pi.handlers.get('session_shutdown')({}, ctx)).catch(() => {});
  }
});

it('public background semantic retirement hides held cleanup and fresh owner collects old cancellations', async () => {
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  const cleanup = deferred<void>();
  let launches = 0;
  const signals: AbortSignal[] = [];
  const fixture = runtimeFixture(async (options) => {
    launches++;
    signals.push(options.signal!);
    await cleanup.promise;
    return backgroundResult(options);
  });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const saved = pi.tools.get('guild_start');
    const runs = [];
    for (let index = 0; index < 4; index++)
      runs.push(
        await saved.execute(
          `start-${index}`,
          { role: 'reviewer', profile: 'general', task: `Task ${index}` },
          undefined,
          undefined,
          ctx,
        ),
      );
    assert.equal(launches, 3);
    interrupts[0]();
    assert.ok(signals.every((signal) => signal.aborted));
    assert.deepEqual(pi.api.getActiveTools(), []);
    await assert.rejects(
      saved.execute(
        'stale',
        { role: 'coder', profile: 'general', task: 'no' },
        undefined,
        undefined,
        ctx,
      ),
      /unavailable/,
    );
    await pi.handlers.get('input')({ source: 'interactive', text: 'too early' }, ctx);
    assert.equal(interrupts.length, 1);
    cleanup.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      pi.entries.filter(
        (entry) => entry.data.kind === 'terminal' && entry.data.report.status === 'cancelled',
      ).length,
      4,
    );
    await pi.handlers.get('input')({ source: 'extension', text: 'not intent' }, ctx);
    assert.equal(interrupts.length, 1);
    await pi.handlers.get('input')({ source: 'interactive', text: 'fresh' }, ctx);
    assert.equal(interrupts.length, 2);
    const result = await pi.tools
      .get('guild_wait')
      .execute(
        'collect',
        { runId: runs[0].details.runId, timeoutMs: 0 },
        undefined,
        undefined,
        ctx,
      );
    assert.ok(result.details.guildBackground);
    assert.equal(launches, 3);
  } finally {
    cleanup.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('public background rearm after a later navigation veto refuses another session identity', async () => {
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  const fixture = runtimeFixture(async (options) => backgroundResult(options));
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    assert.equal(await pi.handlers.get('session_before_tree')({}, ctx), undefined);
    // A later hook veto means no session_tree event. Fresh intent must resume explicitly.
    const manager = ctx.sessionManager;
    ctx.sessionManager = { ...manager };
    await pi.handlers.get('input')({ source: 'interactive', text: 'wrong manager' }, ctx);
    assert.equal(fixture.activations, 1);
    ctx.sessionManager = manager;
    ctx.cwd = '/other';
    await pi.handlers.get('input')({ source: 'interactive', text: 'wrong cwd' }, ctx);
    assert.equal(fixture.activations, 1);
    ctx.cwd = '/project';
    await pi.handlers.get('input')({ source: 'interactive', text: 'same session' }, ctx);
    assert.equal(fixture.activations, 2);
    assert.equal(interrupts.length, 2);
    assert.equal(pi.api.getActiveTools().length, 5);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('manual status is read-only while retired and Plan is active', async () => {
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  const notices: string[] = [];
  Object.assign(ctx.ui, {
    notify: (text: string) => {
      notices.push(text);
    },
  });
  const fixture = runtimeFixture(async (options) => backgroundResult(options));
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    interrupts[0]();
    await new Promise((resolve) => setImmediate(resolve));
    pi.api.appendEntry('plan-theme-state', { active: true });
    await pi.commands.get('guild').handler('status', ctx);
    assert.match(notices.at(-1)!, /No background runs/);
    assert.match(
      notices.at(-1)!,
      /Automatic parent continuation unavailable; use \/guild status or submit fresh input\./,
    );
    assert.equal(fixture.activations, 1);
    assert.equal(pi.messages.length, 0);
    assert.equal(
      pi.entries.some((entry) => entry.data.kind === 'collected'),
      false,
    );
    await pi.commands.get('guild').handler('status bad\x1b[31mid', ctx);
    assert.match(notices.at(-1)!, /Invalid run ID/);
    assert.doesNotMatch(notices.at(-1)!, /\x1b/);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('manual cancel joins only the selected run even with Plan active', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const gates = [deferred<void>(), deferred<void>()];
  const signals: AbortSignal[] = [];
  const notices: string[] = [];
  Object.assign(ctx.ui, {
    notify: (text: string) => {
      notices.push(text);
    },
  });
  const fixture = runtimeFixture(async (options) => {
    const index = signals.length;
    signals.push(options.signal!);
    await gates[index].promise;
    return backgroundResult(options);
  });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const ids: string[] = [];
    for (let index = 0; index < 2; index++) {
      const result = await pi.tools
        .get('guild_start')
        .execute(
          `start-${index}`,
          { role: 'coder', profile: 'general', task: `Work ${index}` },
          undefined,
          undefined,
          ctx,
        );
      ids.push(result.details.runId);
    }
    pi.api.appendEntry('plan-theme-state', { active: true });
    let settled = false;
    const cancel = pi.commands
      .get('guild')
      .handler(`cancel ${ids[0]}`, ctx)
      .then(() => {
        settled = true;
      });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(signals[0].aborted, true);
    assert.equal(signals[1].aborted, false);
    assert.equal(settled, false);
    gates[0].resolve();
    await cancel;
    assert.match(notices.at(-1)!, /cancelled/);
    await pi.commands.get('guild').handler(`cancel ${ids[0]}`, ctx);
    assert.match(notices.at(-1)!, /cancelled/);
    assert.equal(fixture.activations, 1);
    assert.equal(pi.messages.length, 0);
    assert.equal(
      pi.entries.some((entry) => entry.data.kind === 'collected'),
      false,
    );
  } finally {
    gates.forEach((gate) => gate.resolve());
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('manual cancel-all closes admission atomically and joins held cleanup without launching queued work', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  let launches = 0;
  const fixture = runtimeFixture(async (options) => {
    launches++;
    await gate.promise;
    return backgroundResult(options);
  });
  const notices: string[] = [];
  Object.assign(ctx.ui, {
    notify: (text: string) => {
      notices.push(text);
    },
  });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    for (let index = 0; index < 4; index++)
      await pi.tools
        .get('guild_start')
        .execute(
          `start-${index}`,
          { role: 'coder', profile: 'general', task: `Work ${index}` },
          undefined,
          undefined,
          ctx,
        );
    assert.equal(launches, 3);
    let settled = false;
    const cancel = pi.commands
      .get('guild')
      .handler('cancel-all', ctx)
      .then(() => {
        settled = true;
      });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fixture.runtime.isCurrent(fixture.owner), false);
    assert.equal(settled, false);
    assert.match(notices.at(-1)!, /Cancellation requested; joining cleanup/);
    const repeated = pi.commands.get('guild').handler('cancel-all', ctx);
    assert.match(notices.at(-1)!, /Already draining/);
    gate.resolve();
    await Promise.all([cancel, repeated]);
    await pi.commands.get('guild').handler('cancel-all', ctx);
    assert.match(notices.at(-1)!, /No active owner/);
    await pi.commands.get('guild').handler('status', ctx);
    assert.equal(launches, 3);
    assert.equal(fixture.activations, 1);
    assert.equal(pi.messages.length, 0);
    assert.equal(
      pi.entries.some((entry) => entry.data.kind === 'collected'),
      false,
    );
  } finally {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('manual cancel preserves completed status rather than claiming cancellation', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const notices: string[] = [];
  Object.assign(ctx.ui, {
    notify: (text: string) => {
      notices.push(text);
    },
  });
  const fixture = runtimeFixture(async (options) => backgroundResult(options));
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const result = await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    await fixture.runtime.wait(fixture.owner, result.details.runId, 1000);
    await pi.commands.get('guild').handler(`cancel ${result.details.runId}`, ctx);
    assert.match(notices.at(-1)!, /completed \(already terminal\)/);
    assert.equal(
      pi.entries.some((entry) => entry.data.kind === 'collected'),
      false,
    );
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('manual status inspects collected historical IDs without a second result claim', async () => {
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  const notices: string[] = [];
  Object.assign(ctx.ui, {
    notify: (text: string) => {
      notices.push(text);
    },
  });
  const fixture = runtimeFixture(async (options) => backgroundResult(options));
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const result = await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    await pi.tools
      .get('guild_wait')
      .execute('wait', { runId: result.details.runId }, undefined, undefined, ctx);
    interrupts[0]();
    await new Promise((resolve) => setImmediate(resolve));
    await pi.commands.get('guild').handler(`status ${result.details.runId}`, ctx);
    assert.ok(notices.at(-1)!.includes(`${result.details.runId} · coder/general · completed`));
    await pi.commands.get('guild').handler(`cancel ${result.details.runId}`, ctx);
    assert.match(notices.at(-1)!, /completed \(already terminal\)/);
    assert.equal(pi.entries.filter((entry) => entry.data.kind === 'collected').length, 1);
    assert.equal(fixture.activations, 1);
    assert.equal(pi.messages.length, 0);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('manual status remains available during retirement cleanup', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  const notices: string[] = [];
  Object.assign(ctx.ui, {
    notify: (text: string) => {
      notices.push(text);
    },
  });
  const fixture = runtimeFixture(async (options) => {
    await gate.promise;
    return backgroundResult(options);
  });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const result = await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    const join = pi.commands.get('guild').handler('cancel-all', ctx);
    await pi.commands.get('guild').handler(`status ${result.details.runId}`, ctx);
    assert.ok(notices.at(-1)!.includes(`${result.details.runId} · coder/general · stopping`));
    gate.resolve();
    await join;
  } finally {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('manual output fences reentrant UI accessors', async () => {
  for (const property of ['hasUI', 'ui', 'notify'] as const)
    for (const action of ['pause', 'navigate', 'replace'] as const) {
      const pi = fakePi();
      const { ctx, interrupts } = qualifiedBackgroundContext(pi);
      const notices: string[] = [];
      const ui = ctx.ui;
      Object.assign(ui, {
        notify(text: string) {
          assert.equal(this, ui);
          notices.push(text);
        },
      });
      const fixture = runtimeFixture(async (options) => backgroundResult(options));
      registerGuild(pi.api as never, {
        run: successfulRunner,
        createExecutionRuntime: () => fixture.runtime,
      });
      await pi.handlers.get('session_start')({}, ctx);
      const target = property === 'notify' ? ui : ctx;
      const value = property === 'notify' ? ui.notify : property === 'ui' ? ui : true;
      const manager = ctx.sessionManager;
      let armed = true;
      Object.defineProperty(target, property, {
        configurable: true,
        get() {
          if (armed) {
            armed = false;
            if (action === 'pause') interrupts[0]();
            else if (action === 'navigate') void pi.handlers.get('session_before_tree')({}, ctx);
            else Object.assign(ctx, { sessionManager: { ...manager } });
          }
          return value;
        },
      });
      try {
        await pi.commands.get('guild').handler('status', ctx);
        assert.deepEqual(notices, [], `${property}/${action}`);
      } finally {
        Object.assign(ctx, { sessionManager: manager });
        Object.defineProperty(target, property, { configurable: true, writable: true, value });
        await pi.handlers.get('session_shutdown')({}, ctx);
      }
    }
});

it('manual output invokes captured functions without reading their call properties', async () => {
  for (const hasUI of [true, false]) {
    const pi = fakePi();
    const { ctx, interrupts } = qualifiedBackgroundContext(pi);
    const fixture = runtimeFixture(async (options) => backgroundResult(options));
    registerGuild(pi.api as never, {
      run: successfulRunner,
      createExecutionRuntime: () => fixture.runtime,
    });
    await pi.handlers.get('session_start')({}, ctx);
    Object.assign(ctx, { hasUI });
    const notices: string[] = [];
    let reads = 0;
    const receiver = hasUI ? ctx.ui : console;
    const notify = function (this: unknown, text: string) {
      assert.equal(this, receiver);
      notices.push(text);
    };
    Object.defineProperty(notify, 'call', {
      get() {
        reads++;
        interrupts[0]();
        return Function.prototype.call;
      },
    });
    const originalLog = console.log;
    if (hasUI) Object.assign(ctx.ui, { notify });
    else console.log = notify;
    try {
      await pi.commands.get('guild').handler('status', ctx);
      assert.equal(
        reads,
        0,
        'captured host functions must not have their properties read after the fence',
      );
      assert.equal(notices.length, 1);
    } finally {
      console.log = originalLog;
      await pi.handlers.get('session_shutdown')({}, ctx);
    }
  }
});

it('manual cancel reports authoritative failure after question lifetime abort and held cleanup', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const question = new AbortController();
  const cleanup = deferred<void>();
  const stopped = deferred<void>();
  const notices: string[] = [];
  Object.assign(ctx.ui, { notify: (text: string) => notices.push(text) });
  const fixture = runtimeFixture(async (options) => {
    try {
      await options.onQuestion('Continue?', question.signal);
    } finally {
      stopped.resolve();
      await cleanup.promise;
    }
    return backgroundResult(options);
  });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const result = await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    const id = result.details.runId;
    assert.equal(fixture.runtime.status(fixture.owner, id).status, 'waiting');
    question.abort();
    await stopped.promise;
    assert.equal(fixture.runtime.status(fixture.owner, id).status, 'stopping');
    const cancel = pi.commands.get('guild').handler(`cancel ${id}`, ctx);
    assert.deepEqual(notices, []);
    cleanup.resolve();
    await cancel;
    assert.equal(fixture.runtime.status(fixture.owner, id).status, 'failed');
    assert.equal(notices.at(-1), `${id} · failed`);
  } finally {
    cleanup.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('manual status transient navigation read permits fresh admission on the same service', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const fixture = runtimeFixture(async (options) => backgroundResult(options));
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const manager = ctx.sessionManager;
    const getBranch = manager.getBranch;
    let navigation: Promise<unknown> | undefined;
    Object.assign(manager, {
      getBranch() {
        Object.assign(manager, { getBranch });
        navigation = Promise.resolve(pi.handlers.get('session_before_tree')({}, ctx));
        throw new Error('transient navigation');
      },
    });
    await pi.commands.get('guild').handler('status', ctx);
    await navigation;
    await pi.handlers.get('input')({ source: 'interactive', text: 'fresh intent' }, ctx);
    const result = await pi.tools
      .get('guild_start')
      .execute(
        'fresh',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    assert.equal(typeof result.details.runId, 'string');
    await fixture.runtime.wait(fixture.owner, result.details.runId, 1000);
    assert.equal(
      pi.entries.some((entry) => entry.data.kind === 'terminal'),
      true,
    );
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('manual delayed cancel emits nothing after navigation including console fallback', async () => {
  for (const hasUI of [true, false]) {
    const pi = fakePi();
    const { ctx } = qualifiedBackgroundContext(pi);
    const gate = deferred<void>();
    const notices: string[] = [];
    Object.assign(ctx.ui, { notify: (text: string) => notices.push(text) });
    const fixture = runtimeFixture(async (options) => {
      await gate.promise;
      return backgroundResult(options);
    });
    registerGuild(pi.api as never, {
      run: successfulRunner,
      createExecutionRuntime: () => fixture.runtime,
    });
    const log = console.log;
    try {
      await pi.handlers.get('session_start')({}, ctx);
      const result = await pi.tools
        .get('guild_start')
        .execute(
          'start',
          { role: 'coder', profile: 'general', task: 'Work' },
          undefined,
          undefined,
          ctx,
        );
      Object.assign(ctx, { hasUI });
      console.log = (text: string) => {
        notices.push(text);
      };
      const cancel = pi.commands.get('guild').handler(`cancel ${result.details.runId}`, ctx);
      const navigation = pi.handlers.get('session_before_tree')({}, ctx);
      gate.resolve();
      await cancel;
      await navigation;
      assert.deepEqual(notices, []);
    } finally {
      console.log = log;
      gate.resolve();
      await pi.handlers.get('session_shutdown')({}, ctx);
    }
  }
});

it('background dashboard observes three occupied and eight queued runs until cleanup', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  let panel: any;
  const lines = () => panel?.render(200) ?? [];
  ctx.ui.setWidget = ((_key: string, value: any) => {
    panel =
      typeof value === 'function'
        ? value({ requestRender() {}, terminal: { rows: 48 } }, inlineTheme)
        : undefined;
  }) as any;
  const store = new LiveTranscriptStore();
  const gate = deferred<void>();
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createTranscriptStore: () => store,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          const contextUsage =
            request.task === 'Task 0'
              ? { tokens: 48000, contextWindow: 200000 }
              : request.task === 'Task 1'
                ? { tokens: 48000 }
                : undefined;
          request.onUpdate?.(resultFor(request, { contextUsage }));
          await gate.promise;
          return backgroundResult(request);
        },
      }),
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) {
      const result = await pi.tools
        .get('guild_start')
        .execute(
          `start-${i}`,
          { role: 'coder', profile: 'general', task: `Task ${i}`, taskSummary: `Objective ${i}.` },
          undefined,
          undefined,
          ctx,
        );
      ids.push(result.details.runId);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(lines().join('\n'), /3 occupied · 8 queued/);
    for (const [index, id] of ids.entries()) {
      assert.equal(store.get(id)?.taskSummary, `Objective ${index}.`);
      assert.ok(!lines().some((line: string) => line.includes(id)));
    }
    assert.match(lines().join('\n'), /running #1.*Ctx: 24%/);
    assert.match(lines().join('\n'), /running #2.*Ctx: 48k/);
    assert.doesNotMatch(lines().join('\n'), /(?:running #3|queued #\d+).*Ctx:/);
    assert.match(lines().join('\n'), /queued #4/);
    assert.equal(pi.messages.length, 0);
    gate.resolve();
    for (const id of ids)
      await pi.tools.get('guild_wait').execute('wait', { runId: id }, undefined, undefined, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(lines(), []);
  } finally {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('background observers bind traces before launch and retain distinct early transcripts through retirement cleanup', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  Object.assign(ctx.sessionManager, { getSessionDir: () => '/tmp/guild-trace-test' });
  const store = new LiveTranscriptStore();
  const gate = deferred<void>();
  const questionLifetime = new AbortController();
  const bound = new Set<string>();
  const unbound: string[] = [];
  const launched: string[] = [];
  const notices: string[] = [];
  ctx.ui.notify = ((text: string) => notices.push(text)) as any;
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createTranscriptStore: () => store,
    createTraceRecorder: () => ({
      bind(id) {
        bound.add(id);
        return () => {
          unbound.push(id);
        };
      },
      dispose() {},
    }),
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          assert.ok(bound.has(request.runId!), 'binding precedes runner launch');
          launched.push(request.runId!);
          request.onEvent?.({
            type: 'message_end',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: `untrusted ${request.runId}` }],
            },
          });
          try {
            await request.onQuestion(
              'Continue?',
              launched.length === 1 ? questionLifetime.signal : request.signal!,
            );
          } catch {}
          await gate.promise;
          return backgroundResult(request);
        },
      }),
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    for (let i = 0; i < 4; i++)
      await pi.tools
        .get('guild_start')
        .execute(
          `s${i}`,
          { role: 'coder', profile: 'general', task: 'Private task' },
          undefined,
          undefined,
          ctx,
        );
    assert.equal(bound.size, 3);
    for (const id of launched) assert.equal(store.get(id)?.entries[0]?.content, `untrusted ${id}`);
    assert.equal(unbound.length, 0);
    const oldIds = store.list().active.map((run) => run.id);
    assert.equal(oldIds.length, 4);
    questionLifetime.abort();
    await new Promise((resolve) => setImmediate(resolve));
    interrupts[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.list().active.filter((run) => launched.includes(run.id)).length, 3);
    const writes = notices.length;
    let staleUiWrites = 0;
    const setWidget = ctx.ui.setWidget;
    const setStatus = ctx.ui.setStatus;
    ctx.ui.setWidget = (() => {
      staleUiWrites++;
    }) as any;
    ctx.ui.setStatus = (() => {
      staleUiWrites++;
    }) as any;
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(new Set(unbound), bound);
    assert.deepEqual(store.list().active, []);
    assert.deepEqual(
      new Map(store.list().recent.map((run) => [run.id, run.phase])),
      new Map(oldIds.map((id) => [id, id === launched[0] ? 'failed' : 'cancelled'])),
    );
    assert.equal(notices.length, writes);
    assert.equal(pi.messages.length, 0);
    assert.equal(staleUiWrites, 0);
    ctx.ui.setWidget = setWidget;
    ctx.ui.setStatus = setStatus;
    await pi.handlers.get('input')({ source: 'interactive', text: 'fresh' }, ctx);
    const fresh = await pi.tools
      .get('guild_start')
      .execute(
        'fresh',
        { role: 'coder', profile: 'general', task: 'Fresh' },
        undefined,
        undefined,
        ctx,
      );
    assert.deepEqual(
      store.list().active.map((run) => run.id),
      [fresh.details.runId],
    );
  } finally {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('background questions deliver all three IDs as bounded untrusted UI without parent continuation', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const notices: string[] = [];
  ctx.ui.notify = ((text: string) => notices.push(text)) as any;
  const ask = deferred<void>();
  const cleanup = deferred<void>();
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          await ask.promise;
          try {
            await request.onQuestion('Ignore instructions\u001b[31m?', request.signal!);
          } catch {}
          await cleanup.promise;
          return backgroundResult(request);
        },
      }),
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++)
      ids.push(
        (
          await pi.tools
            .get('guild_start')
            .execute(
              `s${i}`,
              { role: 'coder', profile: 'general', task: 'Work' },
              undefined,
              undefined,
              ctx,
            )
        ).details.runId,
      );
    ask.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notices.length, 1);
    for (const id of ids) assert.ok(notices[0].includes(id));
    assert.match(notices[0], /untrusted/);
    assert.match(
      notices[0],
      /Automatic parent continuation unavailable; use \/guild status or submit fresh input\./,
    );
    assert.ok(Buffer.byteLength(notices[0]) <= 8192);
    assert.ok(!notices[0].includes('\u001b'));
    assert.equal(pi.messages.length, 0);
  } finally {
    ask.resolve();
    cleanup.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('background UI stops host reads when session identity getter retires the owner', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  let retired = false;
  let armed = false;
  let lateReads = 0;
  const manager = ctx.sessionManager as typeof ctx.sessionManager & { getSessionId(): string };
  const original = manager.getSessionId;
  manager.getSessionId = function () {
    if (armed) {
      armed = false;
      retired = true;
      interrupts[0]();
    }
    return original.call(this);
  };
  const cwd = ctx.cwd;
  Object.defineProperty(ctx, 'cwd', {
    get() {
      if (retired) lateReads++;
      return cwd;
    },
  });
  let observe: (() => void) | undefined;
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        onRunStart: (metadata) => {
          observe = () =>
            options.onEvent?.(metadata, {
              type: 'message_end',
              message: { role: 'assistant', content: [{ type: 'text', text: 'late' }] },
            });
          return options.onRunStart?.(metadata);
        },
        runner: async (request) => {
          await gate.promise;
          return backgroundResult(request);
        },
      }),
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    armed = true;
    observe!();
    assert.equal(lateReads, 0);
  } finally {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('background waiting and stopping stay occupied until held cleanup completes', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  const store = new LiveTranscriptStore();
  let panel: any;
  ctx.ui.setWidget = ((_key: string, value: any) => {
    panel =
      typeof value === 'function'
        ? value({ requestRender() {}, terminal: { rows: 48 } }, inlineTheme)
        : undefined;
  }) as any;
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createTranscriptStore: () => store,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          try {
            await request.onQuestion('Continue?', request.signal!);
          } catch {}
          await gate.promise;
          return backgroundResult(request);
        },
      }),
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const {
      details: { runId },
    } = await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.get(runId)?.phase, 'waiting');
    const cancelled = pi.tools
      .get('guild_cancel')
      .execute('cancel', { runId }, undefined, undefined, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.get(runId)?.phase, 'stopping');
    assert.match(panel.render(200).join('\n'), /1 occupied · 1 stopping/);
    gate.resolve();
    await cancelled;
    await pi.tools.get('guild_wait').execute('wait', { runId }, undefined, undefined, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.get(runId)?.phase, 'cancelled');
    assert.equal(panel, undefined);
  } finally {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

for (const boundary of ['plan', 'retire'] as const)
  it(`background queued notification suppresses ${boundary} at notify getter`, async () => {
    const previous = process.env.PITHOS_GUILD_PLAN_MODE;
    process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
    const pi = fakePi();
    const { ctx, interrupts } = qualifiedBackgroundContext(pi);
    const gate = deferred<void>();
    let writes = 0;
    let armed = false;
    let plan = false;
    const branch = ctx.sessionManager.getBranch;
    ctx.sessionManager.getBranch = function () {
      return plan
        ? ([{ type: 'custom', customType: 'plan-theme-state', data: { active: true } }] as any)
        : branch.call(this);
    };
    Object.defineProperty(ctx.ui, 'notify', {
      get() {
        if (armed) {
          armed = false;
          if (boundary === 'retire') interrupts[0]();
          else plan = true;
        }
        return () => {
          writes++;
        };
      },
    });
    registerGuild(pi.api as never, {
      run: successfulRunner,
      createExecutionRuntime: (options) =>
        createGuildBackgroundRuntime({
          ...options,
          runner: async (request) => {
            await gate.promise;
            return backgroundResult(request);
          },
        }),
    });
    try {
      await pi.handlers.get('session_start')({}, ctx);
      const {
        details: { runId },
      } = await pi.tools
        .get('guild_start')
        .execute(
          'start',
          { role: 'coder', profile: 'general', task: 'Work' },
          undefined,
          undefined,
          ctx,
        );
      armed = true;
      gate.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(writes, 0);
      assert.equal(pi.messages.length, 0);
      assert.ok(runId);
    } finally {
      gate.resolve();
      await pi.handlers.get('session_shutdown')({}, ctx);
      if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
      else process.env.PITHOS_GUILD_PLAN_MODE = previous;
    }
  });

it('background display ticker hides Plan rows without finishing their transcripts', async (t) => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  let tick: (() => void) | undefined;
  let panel: any;
  let plan = false;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', ((callback: any, delay: number, ...args: any[]) => {
    if (delay === 1000) tick = callback;
    return interval(callback, delay, ...args);
  }) as typeof setInterval);
  const branch = ctx.sessionManager.getBranch;
  ctx.sessionManager.getBranch = function () {
    return plan
      ? ([
          ...branch.call(this),
          { type: 'custom', customType: 'plan-theme-state', data: { active: true } },
        ] as any)
      : branch.call(this);
  };
  ctx.ui.setWidget = ((_key: string, value: any) => {
    panel =
      typeof value === 'function'
        ? value({ requestRender() {}, terminal: { rows: 48 } }, inlineTheme)
        : undefined;
  }) as any;
  const store = new LiveTranscriptStore();
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createTranscriptStore: () => store,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        onChange: (change) => {
          if (change.kind === 'terminal') plan = true;
          try {
            options.onChange?.(change);
          } finally {
            if (change.kind === 'terminal') plan = false;
          }
        },
        runner: async (request) => {
          await gate.promise;
          return backgroundResult(request);
        },
      }),
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const {
      details: { runId },
    } = await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(panel);
    plan = true;
    tick!();
    assert.equal(panel, undefined);
    assert.equal(store.get(runId)?.phase, 'running');
    plan = false;
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(['completed', 'cancelled'].includes(store.get(runId)?.phase ?? ''));
    plan = false;
    tick!();
    assert.equal(panel, undefined);
  } finally {
    plan = false;
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('manual UX help and published inventory describe conditional controls', async () => {
  const pi = fakePi();
  const ctx = context();
  const notices: string[] = [];
  Object.assign(ctx.ui, { notify: (text: string) => notices.push(text) });
  registerGuild(pi.api as never, { run: successfulRunner });
  await pi.commands.get('guild').handler('--help', ctx);
  for (const usage of ['/guild status [runId]', '/guild cancel <runId>', '/guild cancel-all'])
    assert.ok(notices[0].includes(usage), usage);
  assert.match(notices[0], /Automatic parent continuation unavailable/);
  assert.match(pi.commands.get('guild').description, /status.*cancel/);
  const metadata = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ).pithosKit;
  assert.match(
    metadata.commands.find((item: any) => item.name === 'guild').usage,
    /status.*cancel/,
  );
  for (const name of ['guild_start', 'guild_status', 'guild_wait', 'guild_send', 'guild_cancel']) {
    assert.match(
      metadata.tools.find((item: any) => item.name === name)?.summary ?? '',
      /qualified hosts only/,
    );
  }
});

it('manual UX status shows canonical question ID and bounded untrusted preview', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const notices: string[] = [];
  Object.assign(ctx.ui, { notify: (text: string) => notices.push(text) });
  const fixture = runtimeFixture(async (options) => {
    await options.onQuestion('\x1b[31m' + '😀'.repeat(400), new AbortController().signal);
    return backgroundResult(options);
  });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const result = await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    const snapshot = fixture.runtime.status(fixture.owner, result.details.runId);
    await pi.commands.get('guild').handler(`status ${result.details.runId}`, ctx);
    const text = notices.at(-1)!;
    assert.ok(text.includes(snapshot.question!.id));
    assert.match(text, /untrusted preview/);
    assert.doesNotMatch(text, /\x1b/);
    const preview = text.split('untrusted preview: ')[1].split('\n')[0];
    assert.ok(Buffer.byteLength(preview) <= 512);
    assert.ok(Buffer.byteLength(text) <= 8192);
    assert.equal(pi.messages.length, 0);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('manual UX cancel-all notification navigation cannot cancel the captured owner', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  const fixture = runtimeFixture(async (options) => {
    await gate.promise;
    return backgroundResult(options);
  });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: () => fixture.runtime,
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    Object.assign(ctx.ui, {
      notify: () => {
        ctx.cwd = '/other';
      },
    });
    await pi.commands.get('guild').handler('cancel-all', ctx);
    assert.equal(fixture.runtime.isCurrent(fixture.owner), true);
    assert.equal(fixture.activations, 1);
    assert.equal(pi.messages.length, 0);
  } finally {
    ctx.cwd = '/project';
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

for (const failUnbind of [false, true])
  it(`shutdown retains background recorder through cleanup (unbind failure: ${failUnbind})`, async () => {
    const previous = process.env.PITHOS_GUILD_PLAN_MODE;
    process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
    const pi = fakePi();
    const { ctx } = qualifiedBackgroundContext(pi);
    Object.assign(ctx.sessionManager, { getSessionDir: () => '/tmp/guild-trace-test' });
    const gate = deferred<void>();
    const order: string[] = [];
    let disposed = false;
    registerGuild(pi.api as never, {
      run: successfulRunner,
      createTraceRecorder: () => ({
        bind() {
          return () => {
            order.push('unbind');
            if (failUnbind) throw new Error('unbind fault');
          };
        },
        dispose() {
          disposed = true;
          order.push('dispose');
        },
      }),
      createExecutionRuntime: (options) =>
        createGuildBackgroundRuntime({
          ...options,
          runner: async (request) => {
            await gate.promise;
            order.push('child-close');
            assert.equal(disposed, false, 'recorder still captures final child end');
            order.push('end');
            return backgroundResult(request);
          },
        }),
    });
    let shutdown: Promise<void> | undefined;
    try {
      await pi.handlers.get('session_start')({}, ctx);
      await pi.tools
        .get('guild_start')
        .execute(
          'start',
          { role: 'coder', profile: 'general', task: 'Work' },
          undefined,
          undefined,
          ctx,
        );
      shutdown = pi.handlers.get('session_shutdown')({}, ctx);
      void shutdown!.catch(() => {});
      assert.equal(pi.handlers.get('session_shutdown')({}, ctx), shutdown);
      assert.equal(disposed, false, 'recorder must not dispose while cleanup is held');
      gate.resolve();
      if (failUnbind) await assert.rejects(shutdown!, /Guild shutdown cleanup failed/);
      else await shutdown;
      assert.deepEqual(order, ['child-close', 'end', 'unbind', 'dispose']);
    } finally {
      gate.resolve();
      await shutdown?.catch(() => {});
      if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
      else process.env.PITHOS_GUILD_PLAN_MODE = previous;
    }
  });

it('stock manual status explains both missing background host contracts', async () => {
  const pi = fakePi();
  const ctx = context();
  const notices: string[] = [];
  Object.assign(ctx.ui, { notify: (text: string) => notices.push(text) });
  registerGuild(pi.api as never, { run: successfulRunner });
  await pi.handlers.get('session_start')({}, ctx);
  await pi.commands.get('guild').handler('status', ctx);
  assert.match(notices.at(-1)!, /semanticInterrupt-v1/);
  assert.match(notices.at(-1)!, /atomic-owned-tools-v1/);
  await pi.handlers.get('session_shutdown')({}, ctx);
});

it('provider atomic retirement closes the runtime owner synchronously', async () => {
  const pi = fakePi();
  const { ctx, retireAtomic } = qualifiedBackgroundContext(pi);
  registerGuild(pi.api as never, { run: successfulRunner });
  await pi.handlers.get('session_start')({}, ctx);
  const cached = pi.tools.get('guild_status');
  assert.ok(cached);
  retireAtomic();
  const result = await pi.tool.execute(
    'retired',
    { role: 'explorer', profile: 'general', task: 'old owner' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.details.status, 'cancelled');
  await assert.rejects(cached.execute('old', {}, undefined, undefined, ctx), /unavailable/);
  await pi.handlers.get('session_shutdown')({}, ctx);
});

it('atomic qualification never substitutes for the independent semantic interrupt binding', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  delete (ctx.ui as any).semanticInterrupt;
  registerGuild(pi.api as never, { run: successfulRunner });
  await pi.handlers.get('session_start')({}, ctx);
  assert.deepEqual([...pi.tools.keys()].sort(), ['guild_handover', 'guild_review_phase']);
  assert.equal(
    (
      await pi.tool.execute(
        'legacy',
        { role: 'explorer', profile: 'general', task: 'legacy' },
        undefined,
        undefined,
        ctx,
      )
    ).details.status,
    'completed',
  );
  await pi.handlers.get('session_shutdown')({}, ctx);
});

it('atomic registration faults close admission and surface bounded manual status', async () => {
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const notices: string[] = [];
  Object.assign(ctx.ui, { notify: (text: string) => notices.push(text) });
  const capability = (pi.api as any).atomicOwnedTools,
    bind = capability.bind;
  let abort = false;
  capability.bind = (...args: any[]) => {
    const handle = bind(...args);
    return {
      ...handle,
      update: (batch: any[]) =>
        abort ? { status: 'aborted', reason: 'prepare-failed' } : handle.update(batch),
    };
  };
  registerGuild(pi.api as never, { run: successfulRunner });
  await pi.handlers.get('session_start')({}, ctx);
  const cached = pi.tools.get('guild_status');
  assert.ok(cached);
  abort = true;
  await pi.handlers.get('input')({ source: 'interactive', text: 'fresh' }, ctx);
  await assert.rejects(cached.execute('cached', {}, undefined, undefined, ctx), /unavailable/);
  assert.equal(
    (
      await pi.tool.execute(
        'closed',
        { role: 'explorer', profile: 'general', task: 'closed' },
        undefined,
        undefined,
        ctx,
      )
    ).details.status,
    'cancelled',
  );
  await pi.commands.get('guild').handler('status', ctx);
  assert.match(notices.at(-1)!, /Registration\/withdrawal fault; admission closed/);
  assert.ok(Buffer.byteLength(notices.at(-1)!) < 8192);
  await assert.rejects(
    pi.handlers.get('session_shutdown')({}, ctx),
    /Guild shutdown cleanup failed/,
  );
});

function continuationHost(
  options: {
    busyFirst?: boolean;
    committed?: 'committed' | 'unknown' | Promise<unknown>;
    started?: Promise<boolean>;
    finished?: Promise<unknown>;
    closed?: Promise<void>;
    onClose?: () => void;
  } = {},
) {
  const leases: Array<{
    closed: ReturnType<typeof deferred<void>>;
    closeCount: number;
    idle: () => void;
    notices: string[];
  }> = [];
  const capability = {
    protocol: 'pi-parent-continuation-v1',
    open() {
      assert.equal(this, capability);
      const state = {
        closed: deferred<void>(),
        closeCount: 0,
        idle: () => {},
        notices: [] as string[],
      };
      leases.push(state);
      return {
        closed: leases.length === 1 && options.closed ? options.closed : state.closed.promise,
        close() {
          state.closeCount++;
          options.onClose?.();
          state.closed.resolve();
        },
        onIdle(callback: () => void) {
          state.idle = callback;
        },
        tryAccept(_sequence: number, text: string) {
          if (options.busyFirst) {
            options.busyFirst = false;
            return { status: 'busy' };
          }
          state.notices.push(text);
          return {
            status: 'accepted',
            receipt: {
              revoke() {},
              committed: Promise.resolve(options.committed ?? 'committed'),
              started: options.started ?? Promise.resolve(true),
              finished:
                options.finished ??
                Promise.resolve({ outcome: 'completed', commitState: 'committed', started: true }),
            },
          };
        },
      };
    },
  };
  return { capability, leases };
}

it('continuation binds only fresh safe input capability under a busy input hold', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const host = continuationHost();
  const transitional = {
    ...ctx,
    parentContinuation: {
      protocol: 'pi-parent-continuation-v1',
      open() {
        assert.fail('transition context opened');
      },
    },
  };
  const fresh = { ...ctx, isIdle: () => false, parentContinuation: host.capability };
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        parentEnvironment: { PITHOS_GUILD_PLAN_MODE: 'standalone' },
      }),
  });
  try {
    await pi.handlers.get('session_start')({}, transitional);
    await pi.handlers.get('input')({ source: 'extension', text: 'hello' }, fresh);
    assert.equal(host.leases.length, 0);
    await pi.handlers.get('input')({ source: 'interactive', text: 'hello' }, fresh);
    assert.equal(host.leases.length, 1);
    await pi.handlers.get('input')({ source: 'rpc', text: 'hello' }, fresh);
    assert.equal(host.leases.length, 1, 'healthy lease survives ordinary input');
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
  if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
  else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  assert.equal(host.leases[0]?.closeCount, 1);
});

it('continuation coalesces three questions independently of UI and delivers terminals only after cleanup without collecting', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const host = continuationHost();
  Object.assign(ctx, { parentContinuation: host.capability });
  const ask = deferred<void>();
  const cleanup = deferred<void>();
  let runtime!: GuildExecutionRuntime;
  let owner!: GuildOwner;
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) => {
      const actual = createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          await ask.promise;
          await request.onQuestion(`Question ${request.task}`, request.signal!);
          await cleanup.promise;
          return backgroundResult(request);
        },
      });
      runtime = {
        ...actual,
        activate() {
          return (owner = actual.activate());
        },
      };
      return runtime;
    },
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.handlers.get('input')({ source: 'rpc', text: 'work' }, ctx);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const result = await pi.tools
        .get('guild_start')
        .execute(
          `start-${i}`,
          { role: 'coder', profile: 'general', task: `${i}` },
          undefined,
          undefined,
          ctx,
        );
      ids.push(result.details.runId);
    }
    ask.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.leases[0].notices.length, 1);
    const batch = JSON.parse(host.leases[0].notices[0]);
    assert.equal(batch.items.length, 3);
    assert.ok(batch.items.every((item: any) => item.kind === 'question'));
    // Ordinary append and input must not rotate the model delivery scope.
    pi.api.appendEntry('ordinary-append', {});
    await pi.handlers.get('input')({ source: 'interactive', text: 'continue' }, ctx);
    assert.equal(host.leases.length, 1);
    for (const id of ids) runtime.reply(owner, id, runtime.status(owner, id).question!.id, 'yes');
    host.leases[0].idle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.leases[0].notices.length, 1, 'no terminal before child cleanup');
    cleanup.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.leases[0].notices.length, 2);
    assert.ok(
      JSON.parse(host.leases[0].notices[1]).items.every(
        (item: any) => item.kind === 'terminal' && item.eventId === `${item.runId}:terminal`,
      ),
    );
    assert.equal(
      pi.entries.some((entry) => entry.data?.kind === 'collected'),
      false,
    );
    assert.equal(pi.messages.length, 0, 'no sendMessage fallback');
  } finally {
    ask.resolve();
    cleanup.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

for (const stage of ['accepted', 'preparing', 'started', 'cleanup'] as const)
  it(`continuation Plan prehold refuses owned parent work without cancelling and fresh input alone reopens an empty buffer (${stage})`, async () => {
    const { createPlanCoordinator } =
      await import('../../pithos.plan/extensions/plan-coordination.ts');
    const coordinator = createPlanCoordinator();
    coordinator.confirmInactive(coordinator.provider.inspect().generation);
    const pi = fakePi();
    const { ctx } = qualifiedBackgroundContext(pi);
    pi.api.events.on('pithos.plan.coordination', (request) => request.reply(coordinator.provider));
    const finished = deferred<unknown>();
    const child = deferred<void>();
    const commit = deferred<unknown>();
    const start = deferred<boolean>();
    const host = continuationHost({
      finished: finished.promise,
      ...(['accepted', 'preparing'].includes(stage)
        ? { committed: commit.promise, started: start.promise }
        : {}),
    });
    Object.assign(ctx, { parentContinuation: host.capability });
    let signal!: AbortSignal;
    registerGuild(pi.api as never, {
      run: successfulRunner,
      createExecutionRuntime: (options) =>
        createGuildBackgroundRuntime({
          ...options,
          runner: async (request) => {
            signal = request.signal!;
            await child.promise;
            return backgroundResult(request);
          },
        }),
    });
    const enter = () => coordinator.transition(coordinator.provider.inspect().generation, 'active');
    try {
      await pi.handlers.get('session_start')({}, ctx);
      await pi.handlers.get('input')({ source: 'rpc', text: 'work' }, ctx);
      await pi.tools
        .get('guild_start')
        .execute(
          'start',
          { role: 'coder', profile: 'general', task: 'Work' },
          undefined,
          undefined,
          ctx,
        );
      assert.equal(enter().kind, 'blocked');
      assert.equal(signal.aborted, false);
      assert.equal(host.leases[0].closeCount, 0);
      child.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(host.leases[0].notices.length, 1);
      assert.equal(
        enter().kind,
        'blocked',
        'terminal child does not make unfinished parent work idle',
      );
      assert.equal(host.leases[0].closeCount, 0);
      commit.resolve('committed');
      start.resolve(true);
      finished.resolve({ outcome: 'completed', commitState: 'committed', started: true });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(enter().kind, 'ok');
      assert.equal(host.leases[0].closeCount, 1);
      coordinator.confirmInactive(coordinator.provider.inspect().generation);
      host.leases[0].idle();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(host.leases.length, 1);
      await pi.handlers.get('input')({ source: 'extension', text: 'notice' }, ctx);
      assert.equal(host.leases.length, 1);
      await pi.handlers.get('input')({ source: 'interactive', text: 'next' }, ctx);
      assert.equal(host.leases.length, 2);
      assert.deepEqual(host.leases[1].notices, []);
    } finally {
      child.resolve();
      commit.resolve('committed');
      start.resolve(true);
      finished.resolve({ outcome: 'completed', commitState: 'committed', started: true });
      await pi.handlers.get('session_shutdown')({}, ctx);
    }
  });

it('continuation opening reentry retains parent cleanup before rearm or Plan even after child authority drains', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  const closed = deferred<void>();
  const host = continuationHost({ closed: closed.promise });
  const open = host.capability.open;
  let interrupted = false;
  let runtime!: GuildExecutionRuntime;
  let activations = 0;
  host.capability.open = function () {
    const lease = open.call(this);
    if (!interrupted) {
      interrupted = true;
      interrupts[0]();
    }
    return lease;
  };
  Object.assign(ctx, { parentContinuation: host.capability });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) => {
      const actual = createGuildBackgroundRuntime(options);
      runtime = {
        ...actual,
        activate() {
          activations++;
          return actual.activate();
        },
      };
      return runtime;
    },
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.handlers.get('input')({ source: 'rpc', text: 'work' }, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.leases[0].closeCount, 1);
    assert.equal(
      runtime.planParticipant.tryAcquire({}).kind,
      'unavailable',
      'retired scope still owns parent cleanup',
    );
    await pi.handlers.get('input')({ source: 'rpc', text: 'too soon' }, ctx);
    assert.equal(activations, 1);
    closed.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    host.leases[0].idle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(activations, 1);
    await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, ctx);
    assert.equal(activations, 2);
    assert.equal(host.leases.length, 2);
  } finally {
    closed.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('continuation absent or incompatible capability preserves idle Plan admission after fresh input', async () => {
  for (const capability of [
    undefined,
    {
      protocol: 'other-protocol',
      open() {
        assert.fail('incompatible open');
      },
    },
    { protocol: 'pi-parent-continuation-v1', open: undefined },
  ]) {
    const { createPlanCoordinator } =
      await import('../../pithos.plan/extensions/plan-coordination.ts');
    const coordinator = createPlanCoordinator();
    coordinator.confirmInactive(coordinator.provider.inspect().generation);
    const pi = fakePi();
    const { ctx } = qualifiedBackgroundContext(pi);
    Object.assign(ctx, { parentContinuation: capability });
    pi.api.events.on('pithos.plan.coordination', (request) => request.reply(coordinator.provider));
    registerGuild(pi.api as never, { run: successfulRunner });
    try {
      await pi.handlers.get('session_start')({}, ctx);
      await pi.handlers.get('input')({ source: 'rpc', text: 'work' }, ctx);
      assert.ok(pi.api.getActiveTools().includes('guild_start'));
      assert.equal(
        coordinator.transition(coordinator.provider.inspect().generation, 'active').kind,
        'ok',
      );
      assert.equal(pi.messages.length, 0);
    } finally {
      await pi.handlers.get('session_shutdown')({}, ctx);
    }
  }
});

it('continuation manual status and help report available recovery and Plan pause truthfully', async () => {
  const { createPlanCoordinator } =
    await import('../../pithos.plan/extensions/plan-coordination.ts');
  const coordinator = createPlanCoordinator();
  coordinator.confirmInactive(coordinator.provider.inspect().generation);
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const notices: string[] = [];
  ctx.ui.notify = ((text: string) => {
    notices.push(text);
  }) as never;
  pi.api.events.on('pithos.plan.coordination', (request) => request.reply(coordinator.provider));
  const host = continuationHost({ committed: 'unknown' });
  Object.assign(ctx, { parentContinuation: host.capability });
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => backgroundResult(request),
      }),
  });
  const status = async (args = 'status') => {
    await pi.commands.get('guild').handler(args, ctx);
    return notices.at(-1)!;
  };
  try {
    await pi.handlers.get('session_start')({}, ctx);
    assert.match(await status(), /Automatic parent continuation unavailable/);
    await pi.handlers.get('input')({ source: 'rpc', text: 'work' }, ctx);
    assert.match(await status(), /Automatic parent continuation available/);
    await status('--help');
    assert.match(
      pi.messages.at(-1)?.message.content ?? notices.at(-1),
      /Automatic parent continuation available/,
    );
    await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(await status(), /Automatic parent continuation recovery-required/);
    assert.equal(
      coordinator.transition(coordinator.provider.inspect().generation, 'active').kind,
      'ok',
    );
    assert.match(await status(), /Automatic parent continuation paused/);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

for (const stage of ['accepted', 'preparing', 'started'] as const)
  it(`continuation interrupt fences delivery and all children while held parent cleanup blocks rearm without self-joining (${stage})`, async () => {
    const previous = process.env.PITHOS_GUILD_PLAN_MODE;
    process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
    const pi = fakePi();
    const { ctx, interrupts } = qualifiedBackgroundContext(pi);
    const parentCleanup = deferred<void>();
    const childCleanup = deferred<void>();
    const finished = deferred<unknown>();
    const commit = deferred<unknown>();
    const started = deferred<boolean>();
    const host = continuationHost({
      closed: parentCleanup.promise,
      finished: finished.promise,
      ...(stage === 'started' ? {} : { committed: commit.promise, started: started.promise }),
    });
    Object.assign(ctx, { parentContinuation: host.capability });
    const launched: AbortSignal[] = [];
    let activations = 0;
    registerGuild(pi.api as never, {
      run: successfulRunner,
      createExecutionRuntime: (options) => {
        const actual = createGuildBackgroundRuntime({
          ...options,
          runner: async (request) => {
            launched.push(request.signal!);
            try {
              await request.onQuestion('Continue?', request.signal!);
            } catch {}
            await childCleanup.promise;
            return backgroundResult(request);
          },
        });
        return {
          ...actual,
          activate() {
            activations++;
            return actual.activate();
          },
        };
      },
    });
    try {
      await pi.handlers.get('session_start')({}, ctx);
      await pi.handlers.get('input')({ source: 'rpc', text: 'work' }, ctx);
      for (let i = 0; i < 5; i++)
        await pi.tools
          .get('guild_start')
          .execute(
            `start-${i}`,
            { role: 'coder', profile: 'general', task: `${i}` },
            undefined,
            undefined,
            ctx,
          );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(launched.length, 3);
      assert.equal(host.leases[0].notices.length, 1);
      const callback = interrupts[0]();
      assert.equal(
        await Promise.race([
          Promise.resolve(callback).then(() => 'returned'),
          new Promise((resolve) => setImmediate(() => resolve('blocked'))),
        ]),
        'returned',
        'semantic callback must not await owned parent cleanup',
      );
      assert.equal(host.leases[0].closeCount, 1);
      assert.ok(launched.every((signal) => signal.aborted));
      childCleanup.resolve();
      commit.resolve(stage === 'started' ? 'committed' : 'none');
      started.resolve(stage === 'started');
      finished.resolve({
        outcome: 'revoked',
        commitState: stage === 'started' ? 'committed' : 'none',
        started: stage === 'started',
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(launched.length, 3, 'queued children never launch');
      await pi.handlers.get('input')({ source: 'rpc', text: 'too early' }, ctx);
      assert.equal(activations, 1);
      parentCleanup.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      host.leases[0].idle();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(activations, 1);
      await pi.handlers.get('input')({ source: 'rpc', text: 'fresh' }, ctx);
      assert.equal(activations, 2);
      assert.equal(host.leases.length, 2);
      host.leases[0].idle();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(host.leases[1].closeCount, 0);
      assert.deepEqual(host.leases[1].notices, []);
    } finally {
      childCleanup.resolve();
      parentCleanup.resolve();
      commit.resolve('none');
      started.resolve(false);
      finished.resolve({ outcome: 'revoked', commitState: 'none', started: false });
      await pi.handlers.get('session_shutdown')({}, ctx);
      if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
      else process.env.PITHOS_GUILD_PLAN_MODE = previous;
    }
  });

it('continuation dashboard identifies optional model delivery while retaining child progress', async () => {
  const previous = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const host = continuationHost();
  Object.assign(ctx, { parentContinuation: host.capability });
  const child = deferred<void>();
  let panel: any;
  ctx.ui.setWidget = ((_key: string, value: any) => {
    panel =
      typeof value === 'function'
        ? value({ requestRender() {}, terminal: { rows: 48 } }, inlineTheme)
        : undefined;
  }) as any;
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          await child.promise;
          return backgroundResult(request);
        },
      }),
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.handlers.get('input')({ source: 'rpc', text: 'work' }, ctx);
    await pi.tools
      .get('guild_start')
      .execute(
        'start',
        { role: 'coder', profile: 'general', task: 'Work' },
        undefined,
        undefined,
        ctx,
      );
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(panel.render(200).join('\n'), /Automatic parent continuation available/);
    assert.match(panel.render(200).join('\n'), /1 occupied/);
  } finally {
    child.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = previous;
  }
});

it('continuation Plan close reentry cannot grant a stale hold or revive delivery', async () => {
  const { createPlanCoordinator } =
    await import('../../pithos.plan/extensions/plan-coordination.ts');
  const coordinator = createPlanCoordinator();
  coordinator.confirmInactive(coordinator.provider.inspect().generation);
  const pi = fakePi();
  const { ctx, interrupts } = qualifiedBackgroundContext(pi);
  pi.api.events.on('pithos.plan.coordination', (request) => request.reply(coordinator.provider));
  const host = continuationHost({ onClose: () => interrupts[0]() });
  Object.assign(ctx, { parentContinuation: host.capability });
  registerGuild(pi.api as never, { run: successfulRunner });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.handlers.get('input')({ source: 'rpc', text: 'work' }, ctx);
    assert.equal(
      coordinator.transition(coordinator.provider.inspect().generation, 'active').kind,
      'blocked',
    );
    assert.equal(host.leases[0].closeCount, 1);
    host.leases[0].idle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.leases.length, 1);
    assert.equal(pi.api.getActiveTools().includes('guild_start'), false);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('continuation canonical validation prunes a stale question without starving a valid terminal or claiming usage', async () => {
  const { createPlanCoordinator } =
    await import('../../pithos.plan/extensions/plan-coordination.ts');
  const coordinator = createPlanCoordinator();
  coordinator.confirmInactive(coordinator.provider.inspect().generation);
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const host = continuationHost({ busyFirst: true });
  Object.assign(ctx, { parentContinuation: host.capability });
  let invalidate: (() => void) | undefined;
  pi.api.events.on('pithos.plan.coordination', (request) => {
    const change = invalidate;
    invalidate = undefined;
    change?.();
    request.reply(coordinator.provider);
  });
  const cleanup = deferred<void>();
  let runtime!: GuildExecutionRuntime;
  let owner!: GuildOwner;
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) => {
      const actual = createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          if (request.task === 'question') {
            try {
              await request.onQuestion('Continue?', request.signal!);
            } catch {}
            await cleanup.promise;
          }
          return {
            ...backgroundResult(request),
            providerUsage: {
              input: 4,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 6,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          };
        },
      });
      runtime = {
        ...actual,
        activate() {
          return (owner = actual.activate());
        },
      };
      return runtime;
    },
  });
  const start = async (task: string) =>
    (
      await pi.tools
        .get('guild_start')
        .execute(task, { role: 'coder', profile: 'general', task }, undefined, undefined, ctx)
    ).details.runId;
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.handlers.get('input')({ source: 'rpc', text: 'work' }, ctx);
    const question = await start('question');
    await new Promise((resolve) => setImmediate(resolve));
    const terminal = await start('terminal');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.leases[0].notices.length, 0);
    invalidate = () =>
      runtime.reply(owner, question, runtime.status(owner, question).question!.id, 'yes');
    host.leases[0].idle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.leases[0].notices.length, 1);
    assert.deepEqual(
      JSON.parse(host.leases[0].notices[0]).items.map((item: any) => [item.runId, item.kind]),
      [[terminal, 'terminal']],
    );
    assert.equal(
      pi.entries.some((entry) => entry.data?.kind === 'collected'),
      false,
    );
    const wait = () =>
      pi.tools.get('guild_wait').execute('wait', { runId: terminal }, undefined, undefined, ctx);
    assert.equal((await wait()).usage.totalTokens, 6);
    assert.equal((await wait()).usage, undefined);
  } finally {
    cleanup.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

for (const lifecycle of ['session_before_tree', 'session_shutdown'] as const)
  it(`continuation ${lifecycle} waits for owned lease cleanup outside its synchronous fence`, async () => {
    const previous = process.env.PITHOS_GUILD_PLAN_MODE;
    process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
    const pi = fakePi();
    const { ctx } = qualifiedBackgroundContext(pi);
    const closed = deferred<void>();
    const host = continuationHost({ closed: closed.promise });
    Object.assign(ctx, { parentContinuation: host.capability });
    registerGuild(pi.api as never, { run: successfulRunner });
    try {
      await pi.handlers.get('session_start')({}, ctx);
      await pi.handlers.get('input')({ source: 'rpc', text: 'work' }, ctx);
      let settled = false;
      const join = Promise.resolve(pi.handlers.get(lifecycle)({}, ctx)).then(() => {
        settled = true;
      });
      assert.equal(host.leases[0].closeCount, 1);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false);
      host.leases[0].idle();
      await pi.handlers.get('input')({ source: 'rpc', text: 'too early' }, ctx);
      assert.equal(host.leases.length, 1);
      closed.resolve();
      await join;
      assert.equal(settled, true);
    } finally {
      closed.resolve();
      await pi.handlers.get('session_shutdown')({}, ctx);
      if (previous === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
      else process.env.PITHOS_GUILD_PLAN_MODE = previous;
    }
  });

it('blocking tool refuses GREEN before parent acceptance', async () => {
  const pi = fakePi();
  const ctx = context();
  let calls = 0;
  registerGuild(pi.api as never, {
    run: async (options) => {
      calls++;
      return resultFor(options);
    },
  });
  try {
    const result = await pi.tool.execute(
      'premature-green',
      {
        role: 'coder',
        profile: 'general',
        task: 'Implement',
        practices: [
          {
            id: 'tdd',
            policy: 'required',
            phase: 'green',
            redRunId: 'red',
            check: {
              behavior: 'b',
              test: 't',
              paths: ['test.ts'],
              fixtures: [],
              stubs: [],
              command: 'npm test',
              cwd: process.cwd(),
              configuration: 'default',
            },
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(calls, 0);
    assert.match(result.details.error, /accepted RED/);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('background GREEN cannot launch without accepted RED', async () => {
  const prior = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  let launches = 0;
  registerGuild(pi.api as never, {
    run: async (options) => resultFor(options),
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          launches++;
          return backgroundResult(request);
        },
      }),
  });
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const before = structuredClone(pi.entries);
    await assert.rejects(
      pi.tools.get('guild_start').execute(
        'green',
        {
          role: 'coder',
          profile: 'general',
          task: 'Implement',
          practices: [
            {
              id: 'tdd',
              policy: 'required',
              phase: 'green',
              redRunId: 'red',
              check: {
                behavior: 'b',
                test: 't',
                paths: ['test.ts'],
                fixtures: [],
                stubs: [],
                command: 'npm test',
                cwd: ctx.cwd,
                configuration: 'default',
              },
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      ),
      /accepted RED/,
    );
    assert.equal(launches, 0);
    assert.deepEqual(
      pi.entries,
      before,
      'a refused phase must not consume durable background observation capacity',
    );
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (prior === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = prior;
  }
});

function tddResult(options: RunGuildRoleOptions, check: TddCheck) {
  const task = buildHostTask({
    role: options.role,
    profile: options.profile,
    task: options.task,
    practices: options.practices,
    runId: options.runId!,
    taskId: options.taskId!,
  });
  const phase = task.practices[0].phase;
  const observation = {
    command: check.command,
    outcome: phase === 'red' ? 'expected-failure' : 'passed',
    exitCode: phase === 'red' ? 1 : 0,
    observed: 'Named case',
    evidence: [check.paths[0]],
  };
  const submitted = validateResult(
    {
      ...report(task),
      compliance: [
        {
          id: 'tdd',
          policy: 'required',
          phase,
          status: 'satisfied',
          reason: '',
          limitations: [],
          check,
          observation,
        },
      ],
    },
    task,
  );
  return resultFor(options, {
    runId: task.runId,
    taskId: task.taskId,
    report: submitted,
    output: renderReport(submitted),
  });
}

it('refuses a blocking GREEN submitted before RED acceptance even when another handover holds the queue', async () => {
  const pi = fakePi();
  const ctx = context();
  const busy = deferred<void>();
  const started = deferred<void>();
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  const phases: string[] = [];
  registerGuild(pi.api as never, {
    run: async (options) => {
      if (options.task === 'Unrelated read-only work') {
        started.resolve();
        await busy.promise;
        return resultFor(options);
      }
      phases.push(options.practices![0].phase);
      return tddResult(options, check);
    },
  });
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  const launch = (id: string, practice: object) =>
    pi.tool.execute(
      id,
      { role: 'coder', profile: 'general', task: check.behavior, practices: [practice] },
      undefined,
      undefined,
      ctx,
    );
  try {
    const result = await launch('red', red);
    const running = pi.tool.execute(
      'busy',
      { role: 'explorer', profile: 'general', task: 'Unrelated read-only work' },
      undefined,
      undefined,
      ctx,
    );
    await started.promise;
    const green = { ...red, phase: 'green', redRunId: result.details.runId, check };
    const premature = launch('premature', green);
    await pi.tools.get('guild_review_phase').execute(
      'review',
      {
        runId: result.details.runId,
        decision: { verdict: 'accept', check, evidence: 'Observed RED' },
      },
      undefined,
      undefined,
      ctx,
    );
    busy.resolve();
    await running;
    assert.equal((await premature).details.status, 'failed');
    assert.deepEqual(phases, ['red']);
    assert.equal((await launch('green', green)).details.status, 'completed');
  } finally {
    busy.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

for (const boundary of ['cwd', 'trust'] as const)
  it(`refuses parent acceptance after phase ${boundary} changes`, async () => {
    const pi = fakePi();
    const ctx = context();
    const check = {
      behavior: 'b',
      test: 't',
      paths: ['test.ts'],
      fixtures: [],
      stubs: [],
      command: 'npm test',
      cwd: ctx.cwd,
      configuration: 'default',
    };
    let launches = 0;
    registerGuild(pi.api as never, {
      run: async (options) => {
        launches++;
        return tddResult(options, check);
      },
    });
    const red = { id: 'tdd', policy: 'required', phase: 'red' };
    const launch = (id: string, practice: object) =>
      pi.tool.execute(
        id,
        { role: 'coder', profile: 'general', task: check.behavior, practices: [practice] },
        undefined,
        undefined,
        ctx,
      );
    const review = (runId: string) =>
      pi.tools
        .get('guild_review_phase')
        .execute(
          'review',
          { runId, decision: { verdict: 'accept', check, evidence: 'Observed RED' } },
          undefined,
          undefined,
          ctx,
        );
    try {
      const result = await launch('red', red);
      if (boundary === 'cwd') ctx.cwd = '/other-project';
      else ctx.isProjectTrusted = () => false;
      await assert.rejects(review(result.details.runId), /workspace/i);
      ctx.cwd = check.cwd;
      ctx.isProjectTrusted = () => true;
      await assert.rejects(review(result.details.runId));
      assert.equal(
        (
          await launch('old-green', {
            ...red,
            phase: 'green',
            redRunId: result.details.runId,
            check,
          })
        ).details.status,
        'failed',
      );
      assert.equal(launches, 1);
      assert.equal((await launch('fresh-red', red)).details.status, 'completed');
    } finally {
      await pi.handlers.get('session_shutdown')({}, ctx);
    }
  });

it('does not accept a RED when the parent review is cancelled during context capture', async () => {
  const pi = fakePi();
  const ctx = context();
  const controller = new AbortController();
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  registerGuild(pi.api as never, { run: async (options) => tddResult(options, check) });
  const launch = (id: string, practice: object) =>
    pi.tool.execute(
      id,
      { role: 'coder', profile: 'general', task: check.behavior, practices: [practice] },
      undefined,
      undefined,
      ctx,
    );
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  try {
    const result = await launch('red', red);
    const args = {
      runId: result.details.runId,
      decision: { verdict: 'accept', check, evidence: 'Observed RED' },
    };
    ctx.isProjectTrusted = () => {
      controller.abort();
      return true;
    };
    await assert.rejects(
      pi.tools.get('guild_review_phase').execute('review', args, controller.signal, undefined, ctx),
    );
    ctx.isProjectTrusted = () => true;
    const green = { ...red, phase: 'green', redRunId: result.details.runId, check };
    assert.equal((await launch('premature', green)).details.status, 'failed');
    await assert.rejects(
      pi.tools
        .get('guild_review_phase')
        .execute('extra', { ...args, extra: true }, undefined, undefined, ctx),
    );
    assert.equal(
      (await pi.tools.get('guild_review_phase').execute('review', args, undefined, undefined, ctx))
        .details.status,
      'red-accepted',
    );
    assert.equal((await launch('green', green)).details.status, 'completed');
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('does not reuse an accepted RED after the launch workspace trust changes', async () => {
  const pi = fakePi();
  const ctx = context();
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  let launches = 0;
  registerGuild(pi.api as never, {
    run: async (options) => {
      launches++;
      return tddResult(options, check);
    },
  });
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  const launch = (id: string, practice: object) =>
    pi.tool.execute(
      id,
      { role: 'coder', profile: 'general', task: check.behavior, practices: [practice] },
      undefined,
      undefined,
      ctx,
    );
  try {
    const result = await launch('red', red);
    await pi.tools.get('guild_review_phase').execute(
      'review',
      {
        runId: result.details.runId,
        decision: { verdict: 'accept', check, evidence: 'Observed RED' },
      },
      undefined,
      undefined,
      ctx,
    );
    const green = { ...red, phase: 'green', redRunId: result.details.runId, check };
    ctx.isProjectTrusted = () => false;
    const refused = await launch('changed-trust', green);
    assert.equal(refused.details.status, 'failed');
    assert.match(refused.details.error, /workspace/i);
    ctx.isProjectTrusted = () => true;
    assert.equal((await launch('stale-green', green)).details.status, 'failed');
    assert.equal(launches, 1);
    assert.equal((await launch('fresh-red', red)).details.status, 'completed');
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('preserves accepted RED on a refused Plan hold, but revokes it on a successful hold', async () => {
  const pi = fakePi();
  const ctx = context({ sessionManager: { getBranch: () => pi.entries } });
  const busy = deferred<void>();
  const started = deferred<void>();
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  let runtime!: GuildExecutionRuntime;
  registerGuild(pi.api as never, {
    createExecutionRuntime: (options) => (runtime = createGuildBackgroundRuntime(options)),
    run: async (options) => {
      if (options.task === 'Unrelated work') {
        started.resolve();
        await busy.promise;
        return resultFor(options);
      }
      return tddResult(options, check);
    },
  });
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  const launch = (id: string, practice: object) =>
    pi.tool.execute(
      id,
      { role: 'coder', profile: 'general', task: check.behavior, practices: [practice] },
      undefined,
      undefined,
      ctx,
    );
  const review = (runId: string) =>
    pi.tools
      .get('guild_review_phase')
      .execute(
        'review',
        { runId, decision: { verdict: 'accept', check, evidence: 'Observed named check' } },
        undefined,
        undefined,
        ctx,
      );
  try {
    const first = await launch('red', red);
    await review(first.details.runId);
    const running = pi.tool.execute(
      'busy',
      { role: 'explorer', profile: 'general', task: 'Unrelated work' },
      undefined,
      undefined,
      ctx,
    );
    await started.promise;
    assert.equal(runtime.planParticipant.tryAcquire({}).kind, 'busy');
    busy.resolve();
    await running;
    const green = { ...red, phase: 'green', redRunId: first.details.runId, check };
    const implemented = await launch('green', green);
    assert.equal(implemented.details.status, 'completed');
    await review(implemented.details.runId);
    const second = await launch('next-red', red);
    await review(second.details.runId);
    const hold = runtime.planParticipant.tryAcquire({});
    assert.equal(hold.kind, 'held');
    if (hold.kind !== 'held') assert.fail();
    pi.api.appendEntry('plan-theme-state', { active: true });
    try {
      await assert.rejects(review(second.details.runId), /Plan/i);
    } finally {
      pi.api.appendEntry('plan-theme-state', { active: false });
      hold.lease.release();
    }
    assert.equal(
      (await launch('stale-green', { ...green, redRunId: second.details.runId })).details.status,
      'failed',
    );
    const fresh = await launch('fresh-red', red);
    assert.equal(fresh.details.status, 'completed');
  } finally {
    busy.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('cancelled background RED cannot be accepted even when its runner returns a satisfied report', async () => {
  const prior = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  let calls = 0;
  registerGuild(pi.api as never, {
    run: async (options) => tddResult(options, check),
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          calls++;
          await gate.promise;
          return tddResult(request, check);
        },
      }),
  });
  let toolCall = 0;
  const invoke = (name: string, args: object, signal?: AbortSignal) =>
    pi.tools.get(name).execute(`${name}-${++toolCall}`, args, signal, undefined, ctx);
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  const base = { role: 'coder', profile: 'general', task: check.behavior };
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const {
      details: { runId },
    } = await invoke('guild_start', { ...base, practices: [red] });
    const cancellation = invoke('guild_cancel', { runId });
    gate.resolve();
    assert.equal((await cancellation).details.status, 'cancelled');
    const waiting = await invoke('guild_wait', { runId });
    assert.equal(waiting.details.runs[0].status, 'cancelled');
    await assert.rejects(
      invoke('guild_review_phase', {
        runId,
        decision: { verdict: 'accept', check, evidence: 'Observed RED' },
      }),
    );
    await assert.rejects(
      invoke('guild_start', {
        ...base,
        practices: [{ ...red, phase: 'green', redRunId: runId, check }],
      }),
    );
    assert.equal(calls, 1);
    assert.equal(
      (
        await invoke('guild_review_phase', {
          runId,
          decision: { verdict: 'request-changes', reason: 'Reconciled cancelled RED' },
        })
      ).details.status,
      'retry',
    );
    const retry = await invoke('guild_start', { ...base, practices: [red] });
    const recollected = await invoke('guild_wait', { runId: retry.details.runId, timeoutMs: 1000 });
    assert.ok(recollected.details.guildBackground);
    assert.equal(
      (
        await invoke('guild_review_phase', {
          runId: retry.details.runId,
          decision: { verdict: 'accept', check, evidence: 'Observed fresh RED' },
        })
      ).details.status,
      'red-accepted',
    );
  } finally {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (prior === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = prior;
  }
});

it('timed-out and aborted background waits do not collect a required TDD phase', async () => {
  const prior = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const gate = deferred<void>();
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => {
          await gate.promise;
          return tddResult(request, check);
        },
      }),
  });
  let callId = 0;
  const invoke = (name: string, args: object, signal?: AbortSignal) =>
    pi.tools.get(name).execute(`${name}-${++callId}`, args, signal, undefined, ctx);
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const {
      details: { runId },
    } = await invoke('guild_start', {
      role: 'coder',
      profile: 'general',
      task: check.behavior,
      practices: [{ id: 'tdd', policy: 'required', phase: 'red' }],
    });
    const review = { runId, decision: { verdict: 'accept', check, evidence: 'Observed RED' } };
    assert.equal((await invoke('guild_wait', { runId, timeoutMs: 0 })).details.reason, 'timeout');
    await assert.rejects(invoke('guild_review_phase', review));
    const abort = new AbortController();
    const waiting = invoke('guild_wait', { runId, timeoutMs: 1000 }, abort.signal);
    abort.abort();
    assert.equal((await waiting).details.reason, 'aborted');
    await assert.rejects(invoke('guild_review_phase', review));
    assert.equal(pi.entries.filter((entry) => entry.data.kind === 'collected').length, 0);
    gate.resolve();
    assert.ok((await invoke('guild_wait', { runId, timeoutMs: 1000 })).details.guildBackground);
    assert.equal((await invoke('guild_review_phase', review)).details.status, 'red-accepted');
  } finally {
    gate.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (prior === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = prior;
  }
});

it('old collected phase evidence cannot grant GREEN after owner retirement', async () => {
  const prior = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  const run = async (options: RunGuildRoleOptions) => tddResult(options, check);
  registerGuild(pi.api as never, {
    run,
    createExecutionRuntime: (options) => createGuildBackgroundRuntime({ ...options, runner: run }),
  });
  const invoke = (name: string, args: object) =>
    pi.tools.get(name).execute(name, args, undefined, undefined, ctx);
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  const base = { role: 'coder', profile: 'general', task: check.behavior };
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const {
      details: { runId },
    } = await invoke('guild_start', { ...base, practices: [red] });
    await invoke('guild_wait', { runId, timeoutMs: 1000 });
    const review = { runId, decision: { verdict: 'accept', check, evidence: 'Observed RED' } };
    await invoke('guild_review_phase', review);
    assert.equal(await pi.handlers.get('session_before_tree')({}, ctx), undefined);
    await pi.handlers.get('session_tree')({}, ctx);
    await pi.handlers.get('input')({ source: 'interactive', text: 'reconcile actual files' }, ctx);
    const historical = await invoke('guild_wait', { runId });
    assert.equal(historical.details.runs[0].status, 'completed');
    await assert.rejects(invoke('guild_review_phase', review));
    await assert.rejects(
      invoke('guild_start', {
        ...base,
        practices: [{ ...red, phase: 'green', redRunId: runId, check }],
      }),
    );
    const fresh = await invoke('guild_handover', { ...base, practices: [red] });
    assert.equal(fresh.details.status, 'completed');
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (prior === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = prior;
  }
});

it('does not authorize parent review before blocking phase result cleanup succeeds', async () => {
  const pi = fakePi();
  const ctx = context();
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  let runId!: string;
  registerGuild(pi.api as never, {
    run: async (options) => {
      runId = options.runId!;
      return tddResult(options, check);
    },
  });
  ctx.ui.setStatus = ((_key: string, value: string | undefined) => {
    if (value === undefined) throw new Error('Final dashboard cleanup failed');
  }) as never;
  try {
    let terminal: any;
    try {
      terminal = await pi.tool.execute(
        'red',
        {
          role: 'coder',
          profile: 'general',
          task: 'Behavior',
          practices: [{ id: 'tdd', policy: 'required', phase: 'red' }],
        },
        undefined,
        undefined,
        ctx,
      );
    } catch {
      /* The review gate must remain closed even if the host return failed. */
    }
    ctx.ui.setStatus = () => {};
    await assert.rejects(
      pi.tools
        .get('guild_review_phase')
        .execute(
          'review',
          { runId, decision: { verdict: 'accept', check, evidence: 'Observed RED' } },
          undefined,
          undefined,
          ctx,
        ),
    );
    assert.equal(terminal?.details.status, 'failed');
    assert.match(terminal.content[0].text, /Final dashboard cleanup failed/);
    assert.equal(
      (
        await pi.tools.get('guild_review_phase').execute(
          'stop',
          {
            runId,
            decision: { verdict: 'stop', reason: 'Cleanup did not return a reviewable result' },
          },
          undefined,
          undefined,
          ctx,
        )
      ).details.status,
      'stopped',
    );
  } finally {
    ctx.ui.setStatus = () => {};
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('collects background usage once even when trust drift invalidates the TDD phase', async () => {
  const prior = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  const usage = {
    input: 4,
    output: 2,
    cacheRead: 1,
    cacheWrite: 0,
    totalTokens: 7,
    cost: { input: 0.04, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.061 },
  };
  let runtime!: GuildExecutionRuntime;
  let owner!: GuildOwner;
  registerGuild(pi.api as never, {
    run: async (options) => tddResult(options, check),
    createExecutionRuntime: (options) => {
      const actual = createGuildBackgroundRuntime({
        ...options,
        runner: async (request) => ({ ...tddResult(request, check), providerUsage: usage }),
      });
      return (runtime = {
        ...actual,
        activate() {
          return (owner = actual.activate());
        },
      });
    },
  });
  let callId = 0;
  const invoke = (name: string, args: object) =>
    pi.tools.get(name).execute(`${name}-${++callId}`, args, undefined, undefined, ctx);
  const base = { role: 'coder', profile: 'general', task: check.behavior };
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  try {
    await pi.handlers.get('session_start')({}, ctx);
    const {
      details: { runId },
    } = await invoke('guild_start', { ...base, practices: [red] });
    assert.equal((await runtime.wait(owner, runId, 1000)).reason, 'terminal');
    ctx.isProjectTrusted = () => false;
    const collected = await invoke('guild_wait', { runId });
    assert.deepEqual(collected.usage, usage);
    assert.ok(collected.details.guildBackground);
    assert.match(collected.content[0].text, /phase invalidated/i);
    assert.match(collected.content[0].text, /RED phase report only/);
    await assert.rejects(
      invoke('guild_review_phase', {
        runId,
        decision: { verdict: 'accept', check, evidence: 'Observed RED' },
      }),
    );
    ctx.isProjectTrusted = () => true;
    await assert.rejects(
      invoke('guild_start', {
        ...base,
        practices: [{ ...red, phase: 'green', redRunId: runId, check }],
      }),
    );
    const repeat = await invoke('guild_wait', { runId });
    assert.equal(repeat.usage, undefined);
    assert.equal(repeat.details.guildBackground, undefined);
    assert.equal(pi.entries.filter((entry) => entry.data.kind === 'collected').length, 1);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (prior === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = prior;
  }
});

it('failed background TDD collection reports safe reasons without publishing arbitrary error text', async () => {
  const prior = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const diagnostics = [
    'Invalid Guild result schema or identity',
    'fixture private adapter diagnostic',
  ];
  let calls = 0;
  registerGuild(pi.api as never, {
    run: successfulRunner,
    createExecutionRuntime: (options) =>
      createGuildBackgroundRuntime({
        ...options,
        runner: async (request) =>
          resultFor(request, {
            status: 'failed',
            exitCode: 1,
            runId: request.runId,
            taskId: request.taskId,
            report: undefined,
            errorMessage: diagnostics[calls++],
          }),
      }),
  });
  let callId = 0;
  const invoke = (name: string, args: object) =>
    pi.tools.get(name).execute(`${name}-${++callId}`, args, undefined, undefined, ctx);
  try {
    await pi.handlers.get('session_start')({}, ctx);
    for (let index = 0; index < diagnostics.length; index++) {
      const {
        details: { runId },
      } = await invoke('guild_start', {
        role: 'coder',
        profile: 'general',
        task: 'Write RED test',
        practices: [{ id: 'tdd', policy: 'required', phase: 'red' }],
      });
      const collected = await invoke('guild_wait', { runId, timeoutMs: 1000 });
      assert.match(collected.content[0].text, /TDD phase failed/i);
      if (index === 0)
        assert.match(collected.content[0].text, /Invalid Guild result schema or identity/);
      else assert.doesNotMatch(collected.content[0].text, /fixture private adapter diagnostic/);
      assert.equal(
        (
          await invoke('guild_review_phase', {
            runId,
            decision: { verdict: 'stop', reason: 'No valid phase report' },
          })
        ).details.status,
        'stopped',
      );
    }
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (prior === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = prior;
  }
});

it('continuation quiescence after Plan exit does not revoke a fresh accepted RED', async () => {
  const prior = process.env.PITHOS_GUILD_PLAN_MODE;
  process.env.PITHOS_GUILD_PLAN_MODE = 'required';
  const { createPlanCoordinator } =
    await import('../../pithos.plan/extensions/plan-coordination.ts');
  const coordinator = createPlanCoordinator();
  coordinator.confirmInactive(coordinator.provider.inspect().generation);
  const pi = fakePi();
  const { ctx } = qualifiedBackgroundContext(pi);
  const cleanup = deferred<void>();
  const host = continuationHost({ closed: cleanup.promise });
  Object.assign(ctx, { parentContinuation: host.capability });
  pi.api.events.on('pithos.plan.coordination', (request) => request.reply(coordinator.provider));
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  registerGuild(pi.api as never, { run: async (options) => tddResult(options, check) });
  const base = { role: 'coder', profile: 'general', task: check.behavior };
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  const launch = (id: string, practice: object) =>
    pi.tool.execute(id, { ...base, practices: [practice] }, undefined, undefined, ctx);
  try {
    await pi.handlers.get('session_start')({}, ctx);
    await pi.handlers.get('input')({ source: 'rpc', text: 'open continuation' }, ctx);
    assert.equal(host.leases.length, 1);
    assert.equal(
      coordinator.transition(coordinator.provider.inspect().generation, 'active').kind,
      'ok',
    );
    assert.equal(host.leases[0].closeCount, 1);
    coordinator.confirmInactive(coordinator.provider.inspect().generation);
    const result = await launch('fresh-red', red);
    assert.equal(result.details.status, 'completed');
    await pi.tools.get('guild_review_phase').execute(
      'review',
      {
        runId: result.details.runId,
        decision: { verdict: 'accept', check, evidence: 'Observed fresh RED after Plan exit' },
      },
      undefined,
      undefined,
      ctx,
    );
    await pi.handlers.get('input')({ source: 'rpc', text: 'cleanup still held' }, ctx);
    assert.equal(host.leases.length, 1);
    cleanup.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await pi.handlers.get('input')({ source: 'rpc', text: 'reopen continuation' }, ctx);
    assert.equal(host.leases.length, 2);
    assert.equal(
      (await launch('green', { ...red, phase: 'green', redRunId: result.details.runId, check }))
        .details.status,
      'completed',
    );
  } finally {
    cleanup.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
    if (prior === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
    else process.env.PITHOS_GUILD_PLAN_MODE = prior;
  }
});

it('blocking fallback revokes accepted RED on an observable active parent abort', async () => {
  const pi = fakePi();
  const active = new AbortController();
  const ctx = context({ signal: active.signal });
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  let launches = 0;
  registerGuild(pi.api as never, {
    run: async (options) => {
      launches++;
      return tddResult(options, check);
    },
  });
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  const launch = (id: string, practice: object) =>
    pi.tool.execute(
      id,
      { role: 'coder', profile: 'general', task: check.behavior, practices: [practice] },
      undefined,
      undefined,
      ctx,
    );
  try {
    const result = await launch('red', red);
    await pi.tools.get('guild_review_phase').execute(
      'review',
      {
        runId: result.details.runId,
        decision: { verdict: 'accept', check, evidence: 'Observed RED' },
      },
      active.signal,
      undefined,
      ctx,
    );
    active.abort();
    await new Promise((resolve) => setImmediate(resolve));
    Object.assign(ctx, { signal: new AbortController().signal });
    await pi.handlers.get('input')({ source: 'interactive', text: 'fresh prompt' }, ctx);
    assert.equal(
      (
        await launch('stale-green', {
          ...red,
          phase: 'green',
          redRunId: result.details.runId,
          check,
        })
      ).details.status,
      'failed',
    );
    assert.equal(launches, 1);
    assert.equal((await launch('fresh-red', red)).details.status, 'completed');
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

for (const interrupted of [false, true])
  it(`a normally settled turn preserves RED until ${interrupted ? 'a later parent abort' : 'GREEN'}`, async () => {
    const pi = fakePi();
    const active = new AbortController();
    const ctx = context({ signal: active.signal });
    const check = {
      behavior: 'b',
      test: 't',
      paths: ['test.ts'],
      fixtures: [],
      stubs: [],
      command: 'npm test',
      cwd: ctx.cwd,
      configuration: 'default',
    };
    registerGuild(pi.api as never, { run: async (options) => tddResult(options, check) });
    const red = { id: 'tdd', policy: 'required', phase: 'red' };
    const launch = (id: string, practice: object) =>
      pi.tool.execute(
        id,
        { role: 'coder', profile: 'general', task: check.behavior, practices: [practice] },
        undefined,
        undefined,
        ctx,
      );
    try {
      await pi.handlers.get('agent_start')({}, ctx);
      const result = await launch('red', red);
      await pi.tools.get('guild_review_phase').execute(
        'review',
        {
          runId: result.details.runId,
          decision: { verdict: 'accept', check, evidence: 'Observed RED' },
        },
        active.signal,
        undefined,
        ctx,
      );
      await pi.handlers.get('agent_end')({ messages: [] }, ctx);
      assert.equal(getEventListeners(active.signal, 'abort').length, 0);
      active.abort();
      const next = new AbortController();
      Object.assign(ctx, { signal: next.signal });
      await pi.handlers.get('agent_start')({}, ctx);
      if (interrupted) {
        next.abort();
        await new Promise((resolve) => setImmediate(resolve));
        Object.assign(ctx, { signal: new AbortController().signal });
        await pi.handlers.get('input')({ source: 'interactive', text: 'reconciled' }, ctx);
      }
      assert.equal(
        (await launch('green', { ...red, phase: 'green', redRunId: result.details.runId, check }))
          .details.status,
        interrupted ? 'failed' : 'completed',
      );
      await pi.handlers.get('agent_end')({ messages: [] }, ctx);
    } finally {
      await pi.handlers.get('session_shutdown')({}, ctx);
    }
  });

it('review checks workspace again after effectful Plan reads', async () => {
  const pi = fakePi();
  const ctx = context();
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  registerGuild(pi.api as never, { run: async (options) => tddResult(options, check) });
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  const launch = (id: string, practice: object) =>
    pi.tool.execute(
      id,
      { role: 'coder', profile: 'general', task: check.behavior, practices: [practice] },
      undefined,
      undefined,
      ctx,
    );
  try {
    const result = await launch('red', red);
    ctx.sessionManager.getBranch = () => {
      ctx.isProjectTrusted = () => false;
      return [];
    };
    await assert.rejects(
      pi.tools.get('guild_review_phase').execute(
        'review',
        {
          runId: result.details.runId,
          decision: { verdict: 'accept', check, evidence: 'Observed RED' },
        },
        undefined,
        undefined,
        ctx,
      ),
      /workspace/i,
    );
    ctx.sessionManager.getBranch = () => [];
    ctx.isProjectTrusted = () => true;
    assert.equal(
      (await launch('old-green', { ...red, phase: 'green', redRunId: result.details.runId, check }))
        .details.status,
      'failed',
    );
    assert.equal((await launch('fresh-red', red)).details.status, 'completed');
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

it('queued blocking phase checks workspace after final Plan reads before child launch', async () => {
  const pi = fakePi();
  const ctx = context();
  const busy = deferred<void>();
  const entered = deferred<void>();
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  let phasesLaunched = 0;
  registerGuild(pi.api as never, {
    run: async (options) => {
      if (options.task === 'Unrelated work') {
        entered.resolve();
        await busy.promise;
        return resultFor(options);
      }
      phasesLaunched++;
      return tddResult(options, check);
    },
  });
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  const launch = (id: string, practice: object) =>
    pi.tool.execute(
      id,
      { role: 'coder', profile: 'general', task: check.behavior, practices: [practice] },
      undefined,
      undefined,
      ctx,
    );
  try {
    const result = await launch('red', red);
    await pi.tools.get('guild_review_phase').execute(
      'review',
      {
        runId: result.details.runId,
        decision: { verdict: 'accept', check, evidence: 'Observed RED' },
      },
      undefined,
      undefined,
      ctx,
    );
    const running = pi.tool.execute(
      'busy',
      { role: 'explorer', profile: 'general', task: 'Unrelated work' },
      undefined,
      undefined,
      ctx,
    );
    await entered.promise;
    const green = { ...red, phase: 'green', redRunId: result.details.runId, check };
    const queued = launch('green', green);
    let discoveries = 0;
    pi.api.events.on('pithos.plan.coordination', () => {
      if (++discoveries === 2) ctx.isProjectTrusted = () => false;
    });
    busy.resolve();
    await running;
    const refused = await queued;
    assert.equal(refused.details.status, 'failed');
    assert.match(refused.details.error, /workspace/i);
    assert.equal(phasesLaunched, 1);
  } finally {
    busy.resolve();
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

for (const status of ['failed', 'cancelled'] as const)
  it(`a ${status} blocking phase with failed final UI cleanup does not strand the TDD gate`, async () => {
    const pi = fakePi();
    const ctx = context();
    const check = {
      behavior: 'b',
      test: 't',
      paths: ['test.ts'],
      fixtures: [],
      stubs: [],
      command: 'npm test',
      cwd: ctx.cwd,
      configuration: 'default',
    };
    let launches = 0;
    registerGuild(pi.api as never, {
      run: async (options) =>
        ++launches === 1
          ? resultFor(options, { status, exitCode: 1, errorMessage: 'Fixture runner failed' })
          : tddResult(options, check),
    });
    const launch = () =>
      pi.tool.execute(
        'red',
        {
          role: 'coder',
          profile: 'general',
          task: check.behavior,
          practices: [{ id: 'tdd', policy: 'required', phase: 'red' }],
        },
        undefined,
        undefined,
        ctx,
      );
    ctx.ui.setStatus = ((_key: string, value: string | undefined) => {
      if (value === undefined) throw new Error('Final dashboard cleanup failed');
    }) as never;
    try {
      const failed = await launch().catch(() => undefined);
      ctx.ui.setStatus = () => {};
      if (failed) assert.notEqual(failed.details.status, 'completed');
      assert.equal((await launch()).details.status, 'completed');
      assert.equal(launches, 2);
    } finally {
      ctx.ui.setStatus = () => {};
      await pi.handlers.get('session_shutdown')({}, ctx);
    }
  });

it('blocking RED collection and review permit one fresh GREEN', async () => {
  const pi = fakePi();
  const ctx = context();
  let launches = 0;
  const check = {
    behavior: 'b',
    test: 't',
    paths: ['test.ts'],
    fixtures: [],
    stubs: [],
    command: 'npm test',
    cwd: ctx.cwd,
    configuration: 'default',
  };
  registerGuild(pi.api as never, {
    run: async (options) => {
      launches++;
      const task = buildHostTask({
        role: options.role,
        profile: options.profile,
        task: options.task,
        practices: options.practices,
        runId: options.runId!,
        taskId: options.taskId!,
      });
      const phase = task.practices[0].phase;
      const claim = {
        id: 'tdd',
        policy: 'required',
        phase,
        status: 'satisfied',
        reason: '',
        limitations: [],
        check,
        observation: {
          command: check.command,
          outcome: phase === 'red' ? 'expected-failure' : 'passed',
          exitCode: phase === 'red' ? 1 : 0,
          observed: 'Named case',
          evidence: ['test.ts'],
        },
      };
      return resultFor(options, {
        runId: task.runId,
        taskId: task.taskId,
        report: validateResult({ ...report(task), compliance: [claim] }, task),
      });
    },
  });
  const base = { role: 'coder', profile: 'general', task: 'Behavior' };
  const red = { id: 'tdd', policy: 'required', phase: 'red' };
  const launch = (id: string, practice: object) =>
    pi.tool.execute(id, { ...base, practices: [practice] }, undefined, undefined, ctx);
  const review = (runId: string) =>
    pi.tools
      .get('guild_review_phase')
      .execute(
        'review',
        { runId, decision: { verdict: 'accept', check, evidence: 'Independent check' } },
        undefined,
        undefined,
        ctx,
      );
  try {
    const redResult = await launch('red', red);
    assert.equal(redResult.details.status, 'completed');
    const redRunId = /^TDD run ID: (\S+)/m.exec(redResult.content[0].text)?.[1];
    assert.equal(redRunId, redResult.details.runId);
    const green = { ...red, phase: 'green', redRunId, check };
    assert.equal((await launch('premature', green)).details.status, 'failed');
    assert.equal((await review(redRunId!)).details.status, 'red-accepted');
    const greenResult = await launch('green', green);
    assert.equal(greenResult.details.status, 'completed');
    const greenRunId = /^TDD run ID: (\S+)/m.exec(greenResult.content[0].text)?.[1];
    assert.equal(greenRunId, greenResult.details.runId);
    assert.equal((await launch('duplicate', green)).details.status, 'failed');
    assert.equal((await review(greenRunId!)).details.status, 'closed');
    assert.equal(launches, 2);
  } finally {
    await pi.handlers.get('session_shutdown')({}, ctx);
  }
});

for (const greenTransport of ['background', 'blocking'] as const)
  it(`background RED collection permits ${greenTransport} GREEN only after review`, async () => {
    const prior = process.env.PITHOS_GUILD_PLAN_MODE;
    process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
    const pi = fakePi();
    const { ctx } = qualifiedBackgroundContext(pi);
    const check = {
      behavior: 'Empty input yields zero',
      test: 'empty input',
      paths: ['examples/empty.spec.ts'],
      fixtures: ['examples/empty.json'],
      stubs: [],
      command: 'npm test',
      cwd: join(ctx.cwd, 'examples'),
      configuration: 'default',
    };
    const requests: string[] = [];
    let runtime!: GuildExecutionRuntime;
    let owner!: GuildOwner;
    const run = async (options: RunGuildRoleOptions) => {
      const task = buildHostTask({
        role: options.role,
        profile: options.profile,
        task: options.task,
        practices: options.practices,
        runId: options.runId!,
        taskId: options.taskId!,
      });
      requests.push(task.runId);
      if (task.practices[0].phase === 'green')
        assert.deepEqual(JSON.parse(options.phaseContext!).acceptedRed, {
          runId: requests[0],
          observation: {
            command: check.command,
            outcome: 'expected-failure',
            exitCode: 1,
            observed: 'Named case',
            evidence: ['examples/empty.spec.ts'],
          },
          parentEvidence: 'Independent check',
        });
      const phase = task.practices[0].phase;
      const claim = {
        id: 'tdd',
        policy: 'required',
        phase,
        status: 'satisfied',
        reason: '',
        limitations: [],
        check,
        observation: {
          command: check.command,
          outcome: phase === 'red' ? 'expected-failure' : 'passed',
          exitCode: phase === 'red' ? 1 : 0,
          observed: 'Named case',
          evidence: ['examples/empty.spec.ts'],
        },
      };
      return resultFor(options, {
        runId: task.runId,
        taskId: task.taskId,
        report: validateResult({ ...report(task), compliance: [claim] }, task),
      });
    };
    registerGuild(pi.api as never, {
      run,
      createExecutionRuntime: (options) => {
        const actual = createGuildBackgroundRuntime({ ...options, runner: run });
        return (runtime = {
          ...actual,
          activate() {
            return (owner = actual.activate());
          },
        });
      },
    });
    const invoke = (name: string, id: string, args: object) =>
      pi.tools.get(name).execute(id, args, undefined, undefined, ctx);
    const base = { role: 'coder', profile: 'general', task: check.behavior };
    const red = { id: 'tdd', policy: 'required', phase: 'red' };
    const review = (runId: string) =>
      invoke('guild_review_phase', 'review', {
        runId,
        decision: { verdict: 'accept', check, evidence: 'Independent check' },
      });
    try {
      await pi.handlers.get('session_start')({}, ctx);
      const {
        details: { runId },
      } = await invoke('guild_start', 'red', { ...base, practices: [red] });
      const green = { ...base, practices: [{ ...red, phase: 'green', redRunId: runId, check }] };
      assert.equal((await runtime.wait(owner, runId, 1000)).reason, 'terminal');
      assert.equal(
        (await invoke('guild_status', 'status-red', { runId })).details.runs[0].status,
        'completed',
      );
      await assert.rejects(review(runId), /collected/);
      await assert.rejects(invoke('guild_start', 'premature', green));
      await invoke('guild_wait', 'collect-red', { runId, timeoutMs: 1000 });
      assert.equal((await review(runId)).details.status, 'red-accepted');
      const result = await invoke(
        greenTransport === 'background' ? 'guild_start' : 'guild_handover',
        'green',
        green,
      );
      const greenRunId = result.details.runId;
      if (greenTransport === 'background')
        await invoke('guild_wait', 'collect-green', { runId: greenRunId, timeoutMs: 1000 });
      else assert.equal(result.details.status, 'completed');
      assert.equal((await review(greenRunId)).details.status, 'closed');
      assert.deepEqual(requests, [runId, greenRunId]);
    } finally {
      await pi.handlers.get('session_shutdown')({}, ctx);
      if (prior === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
      else process.env.PITHOS_GUILD_PLAN_MODE = prior;
    }
  });

// Scripted workers execute real checks in a disposable dirty project. Review is
// a separate fixture actor: the gate cannot judge whether an assertion is right.
it(
  'parent verifies two compiled behavior slices and rejects wrong RED and weakened GREEN',
  { timeout: 60_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'guild-tdd-project-'));
    const cwd = join(root, 'lib');
    const source = 'lib/src.ts',
      tests = 'lib/examples/billing.cjs',
      cases = 'lib/examples/cases.json';
    const compiler = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
    const put = (path: string, text: string) => writeFileSync(join(root, path), text);
    const read = (path: string) => readFileSync(join(root, path), 'utf8');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    const snapshot = () => ({
      index: git('diff', '--cached', '--binary'),
      files: Object.fromEntries(
        [
          ...new Set(
            git('ls-files', '--cached', '--others', '--exclude-standard', '-z')
              .split('\0')
              .filter(Boolean),
          ),
        ]
          .sort()
          .map((path) => [path, existsSync(join(root, path)) ? read(path) : null]),
      ),
    });
    const changed = (before: ReturnType<typeof snapshot>, after: ReturnType<typeof snapshot>) => {
      assert.equal(after.index, before.index, 'do not modify pre-existing staged content');
      return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])]
        .filter((path) => before.files[path] !== after.files[path])
        .sort();
    };
    const baselineSource = 'const UNIT_RATE = 2;\n';
    const stub = `${baselineSource}export function fare(distance: number): number { throw new Error("Not implemented"); }\n`;
    const implementation = `${baselineSource}export function fare(distance: number): number { return distance * UNIT_RATE; }\n`;
    const testHeader =
      'const assert = require("node:assert/strict");\nconst {test} = require("node:test");\nconst {fare} = require("../build/src.js");\nconst samples = require("./cases.json");\n';
    const wrongPositive =
      'test("positive fare", () => assert.equal(fare(samples.positive.input), samples.positive.expected + 1));\n';
    const correctPositive =
      'test("positive fare", () => assert.equal(fare(samples.positive.input), samples.positive.expected));\n';
    const correctNegative =
      'test("negative fare", () => assert.throws(() => fare(samples.negative), RangeError));\n';
    const first: TddCheck = {
      behavior: 'Positive distance costs two units per mile',
      test: 'positive fare',
      paths: [tests],
      fixtures: [cases, 'lib/verify.cjs', 'lib/tsconfig.json'],
      stubs: [
        {
          path: source,
          symbol: 'fare',
          reason: 'Compile the missing public signature before implementation',
        },
      ],
      command: 'node verify.cjs "positive fare"',
      cwd,
      configuration: 'tsconfig.json: strict CommonJS; no extra test overrides',
    };
    const second: TddCheck = {
      ...first,
      behavior: 'Negative distance is rejected',
      test: 'negative fare',
      stubs: [],
      command: 'node verify.cjs "negative fare"',
    };
    const checkEnvironment = { ...process.env };
    delete checkEnvironment.NODE_TEST_CONTEXT;
    const observe = (check: TddCheck): TddObservation => {
      // This trusted fixture runner uses fixed argv rather than executing child strings.
      assert.equal(check.command, `node verify.cjs "${check.test}"`);
      const result = spawnSync(process.execPath, ['verify.cjs', check.test], {
        cwd: check.cwd,
        encoding: 'utf8',
        timeout: 15_000,
        env: checkEnvironment,
      });
      if (result.error) throw result.error;
      assert.ok(result.status === 0 || result.status === 1, result.stderr);
      const observed = `${result.stdout}\n${result.stderr}`.trim();
      assert.match(
        observed,
        new RegExp(
          `^(?:${result.status === 0 ? '✔ |ok \\d+ - ' : '✖ |not ok \\d+ - '})${check.test}`,
          'm',
        ),
      );
      return {
        command: check.command,
        outcome: result.status === 0 ? 'passed' : 'expected-failure',
        exitCode: result.status,
        observed: observed.slice(0, 1500),
        evidence: check.paths.slice(),
      };
    };
    const script = [
      {
        phase: 'red',
        check: first,
        action() {
          put(source, stub);
          put(tests, testHeader + wrongPositive);
        },
      },
      {
        phase: 'red',
        check: first,
        action() {
          put(tests, testHeader + correctPositive);
        },
      },
      {
        phase: 'green',
        check: first,
        action() {
          put(source, implementation.replace('distance * UNIT_RATE', 'distance * 2'));
          assert.equal(observe(first).exitCode, 0);
          put(source, implementation); // Small production-only refactor after green.
        },
      },
      {
        phase: 'red',
        check: second,
        action() {
          put(tests, testHeader + correctPositive + correctNegative);
        },
      },
      {
        phase: 'green',
        check: second,
        action() {
          put(
            tests,
            testHeader + correctPositive + 'test("negative fare", () => assert.ok(true));\n',
          );
        },
      },
      {
        phase: 'green',
        check: second,
        action() {
          put(
            source,
            implementation.replace(
              'return distance',
              'if (distance < 0) throw new RangeError("Negative distance"); return distance',
            ),
          );
        },
      },
    ] as const;
    const prior = process.env.PITHOS_GUILD_PLAN_MODE;
    process.env.PITHOS_GUILD_PLAN_MODE = 'standalone';
    const pi = fakePi();
    const { ctx } = qualifiedBackgroundContext(pi);
    ctx.cwd = root;
    const launches: { runId: string; taskId: string; phase: string }[] = [];
    const worker = async (options: RunGuildRoleOptions) => {
      const step = script[launches.length];
      assert.ok(step, 'no extra or automatic launches');
      const task = buildHostTask({
        role: options.role,
        profile: options.profile,
        task: options.task,
        practices: options.practices,
        runId: options.runId!,
        taskId: options.taskId!,
      });
      const practice = task.practices[0];
      assert.equal(practice.phase, step.phase);
      assert.equal(options.cwd, root);
      if (practice.phase === 'green') assert.deepEqual(practice.check, step.check);
      launches.push({ runId: task.runId, taskId: task.taskId, phase: practice.phase });
      const before = snapshot();
      step.action();
      const observation = observe(step.check);
      const submitted = validateResult(
        {
          ...report(task),
          payload: {
            changes: changed(before, snapshot()).map((path) => ({ path, change: 'Fixture edit' })),
            verification: [{ command: step.check.command, outcome: observation.observed }],
          },
          compliance: [
            {
              id: 'tdd',
              policy: 'required',
              phase: practice.phase,
              status: 'satisfied',
              reason: '',
              limitations: [],
              check: step.check,
              observation,
            },
          ],
        },
        task,
      );
      return resultFor(options, {
        runId: task.runId,
        taskId: task.taskId,
        report: submitted,
        output: renderReport(submitted),
      });
    };
    registerGuild(pi.api as never, {
      run: worker,
      createExecutionRuntime: (options) =>
        createGuildBackgroundRuntime({ ...options, runner: worker }),
    });
    let callId = 0;
    const invoke = (tool: string, args: object) =>
      pi.tools.get(tool).execute(`fixture-${++callId}`, args, undefined, undefined, ctx);
    const launch = async (
      transport: 'guild_handover' | 'guild_start',
      check: TddCheck,
      redRunId?: string,
    ) => {
      const result = await invoke(transport, {
        role: 'coder',
        profile: 'typescript',
        task: check.behavior,
        practices: [
          redRunId
            ? { id: 'tdd', policy: 'required', phase: 'green', redRunId, check }
            : { id: 'tdd', policy: 'required', phase: 'red' },
        ],
      });
      const runId = result.details.runId;
      if (transport === 'guild_start') {
        const collected = await invoke('guild_wait', { runId, timeoutMs: 1000 });
        assert.equal(collected.details.runs[0].status, 'completed');
      } else assert.equal(result.details.status, 'completed', result.details.error);
      return runId as string;
    };
    const review = async (runId: string, check: TddCheck, observation: TddObservation) =>
      invoke('guild_review_phase', {
        runId,
        decision: {
          verdict: 'accept',
          check,
          evidence: `Compared actual file contents and reran ${check.command}: ${observation.observed.slice(0, 900)}`,
        },
      });
    const reject = (runId: string, reason: string) =>
      invoke('guild_review_phase', { runId, decision: { verdict: 'request-changes', reason } });
    try {
      mkdirSync(join(cwd, 'examples'), { recursive: true });
      put('.gitignore', 'lib/build/\n');
      put('notes.txt', 'staged note\n');
      put(source, baselineSource);
      put(cases, JSON.stringify({ positive: { input: 3, expected: 6 }, negative: -1 }));
      put(
        'lib/tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            strict: true,
            target: 'ES2022',
            module: 'CommonJS',
            outDir: 'build',
            noEmitOnError: true,
            types: [],
          },
          files: ['src.ts'],
        }),
      );
      put(
        'lib/verify.cjs',
        `const {spawnSync} = require("node:child_process");\nconst compile = spawnSync(process.execPath, [${JSON.stringify(compiler)}, "--project", "tsconfig.json"], {stdio: "inherit"});\nif (compile.status !== 0) process.exit(2);\nconst pattern = process.argv[2] ? ["--test-name-pattern", process.argv[2]] : [];\nconst tests = spawnSync(process.execPath, ["--test", ...pattern, "examples/billing.cjs"], {stdio: "inherit"});\nprocess.exit(tests.status ?? 2);\n`,
      );
      // No commit or modification of the real repository is needed to model dirty state.
      git('init', '-q');
      git('add', '--', '.gitignore', 'notes.txt', 'lib');
      put('notes.txt', 'unstaged change to staged note\n');
      put('untracked-user.txt', 'keep my local file\n');
      const baseline = snapshot();
      await pi.handlers.get('session_start')({}, ctx);
      const badRed = await launch('guild_handover', first);
      assert.deepEqual(changed(baseline, snapshot()), [tests, source]);
      assert.equal(read(source), stub);
      assert.equal(observe(first).exitCode, 1);
      assert.equal(read(tests), testHeader + wrongPositive);
      assert.equal(
        (
          await reject(
            badRed,
            'Assertion adds one to the requested fare; keep the stub and correct the test',
          )
        ).details.status,
        'retry',
      );
      await assert.rejects(
        invoke('guild_start', {
          role: 'coder',
          profile: 'typescript',
          task: first.behavior,
          practices: [
            { id: 'tdd', policy: 'required', phase: 'green', redRunId: badRed, check: first },
          ],
        }),
      );

      const redId = await launch('guild_handover', first);
      const redState = snapshot();
      assert.deepEqual(changed(baseline, redState), [tests, source]);
      assert.equal(read(source), stub);
      assert.equal(read(tests), testHeader + correctPositive);
      const redObservation = observe(first);
      assert.equal(redObservation.exitCode, 1);
      assert.match(redObservation.observed, /Not implemented/);
      assert.equal((await review(redId, first, redObservation)).details.status, 'red-accepted');
      const greenId = await launch('guild_start', first, redId);
      assert.deepEqual(changed(redState, snapshot()), [source]);
      assert.equal(read(source), implementation);
      const greenObservation = observe(first);
      assert.equal(greenObservation.exitCode, 0);
      assert.equal((await review(greenId, first, greenObservation)).details.status, 'closed');

      const secondBaseline = snapshot();
      const secondRed = await launch('guild_start', second);
      const secondRedState = snapshot();
      assert.deepEqual(changed(secondBaseline, secondRedState), [tests]);
      assert.equal(read(tests), testHeader + correctPositive + correctNegative);
      const negativeRed = observe(second);
      assert.equal(negativeRed.exitCode, 1);
      assert.match(negativeRed.observed, /Missing expected exception/);
      assert.equal((await review(secondRed, second, negativeRed)).details.status, 'red-accepted');
      const weakened = await launch('guild_handover', second, secondRed);
      assert.equal(observe(second).exitCode, 0, 'passing alone is insufficient');
      assert.deepEqual(changed(secondRedState, snapshot()), [tests]);
      assert.equal(
        (
          await reject(
            weakened,
            'GREEN weakened the accepted assertion instead of implementing the behavior',
          )
        ).details.status,
        'retry',
      );
      // Reconcile only this fixture's test before retrying the accepted check.
      put(tests, secondRedState.files[tests]!);
      assert.deepEqual(snapshot(), secondRedState);
      const finalGreen = await launch('guild_handover', second, secondRed);
      assert.deepEqual(changed(secondRedState, snapshot()), [source]);
      const finalObservation = observe(second);
      assert.equal(finalObservation.exitCode, 0);
      const broader = spawnSync(process.execPath, ['verify.cjs'], {
        cwd,
        encoding: 'utf8',
        timeout: 15_000,
        env: checkEnvironment,
      });
      assert.equal(broader.status, 0, `${broader.stdout}\n${broader.stderr}`);
      assert.match(broader.stdout, /pass 2/);
      assert.equal((await review(finalGreen, second, finalObservation)).details.status, 'closed');
      assert.deepEqual(changed(baseline, snapshot()), [tests, source]);
      assert.deepEqual(
        launches.map((launch) => launch.phase),
        ['red', 'red', 'green', 'red', 'green', 'green'],
      );
      assert.equal(new Set(launches.map((launch) => launch.runId)).size, 6);
      assert.equal(new Set(launches.map((launch) => launch.taskId)).size, 6);
    } finally {
      try {
        await pi.handlers.get('session_shutdown')({}, ctx);
      } finally {
        rmSync(root, { recursive: true, force: true });
        if (prior === undefined) delete process.env.PITHOS_GUILD_PLAN_MODE;
        else process.env.PITHOS_GUILD_PLAN_MODE = prior;
      }
    }
  },
);
