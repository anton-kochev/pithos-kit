import assert from 'node:assert/strict';
import {
  createEventBus,
  withFileMutationQueue,
  type EventBus,
} from '@earendil-works/pi-coding-agent';
import { KeybindingsManager, TUI_KEYBINDINGS } from '@earendil-works/pi-tui';
import { mkdtemp, realpath, readdir, readFile, writeFile, unlink, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { rm } from 'node:fs/promises';
import telos from '../src/telos';
import { captureTaskSession, loadSessionTasks, runSessionOperation } from '../src/session-store';
import { summarizeTask, type Task, type TaskOperation, type TaskSummary } from '../src/tasks';
import { waitForTaskLoad, waitForView } from './ui-helpers.ts';

const directories: string[] = [];
after(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
});
async function directory() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'telos-extension-')));
  directories.push(cwd);
  return cwd;
}
function harness(bus?: EventBus) {
  let command: any;
  let tool: any;
  const events = new Map<string, (...args: any[]) => any>();
  telos({
    events: bus,
    registerCommand: (_name: string, value: any) => {
      command = value;
    },
    registerTool: (value: any) => {
      tool = value;
    },
    on: (event: string, handler: any) => {
      events.set(event, handler);
    },
  } as any);
  return { command, tool, events };
}
function context(cwd: string, id: string, sessionFile?: string) {
  return {
    cwd,
    hasUI: false,
    mode: 'json',
    sessionManager: { getSessionId: () => id, getSessionFile: () => sessionFile },
    ui: { notify: () => {} },
  };
}

function withFooter(ctx: ReturnType<typeof context>, fg = (_color: string, text: string) => text) {
  const statuses = new Map<string, string>();
  return {
    ...ctx,
    hasUI: true,
    mode: 'tui',
    statuses,
    ui: {
      ...ctx.ui,
      theme: { fg, strikethrough: (text: string) => text },
      setStatus(key: string, text?: string) {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
    },
  };
}

const PLAN_REVIEW_CHANNEL = 'pithos.telos.plan-review';
type GuardDiscovery = { version: number; kind: string; reply(provider: unknown): void };
function onGuardRequest(bus: EventBus, respond: (request: GuardDiscovery) => void) {
  return bus.on(PLAN_REVIEW_CHANNEL, (data) => {
    const request = data as GuardDiscovery | undefined;
    if (request?.kind === 'guard') respond(request);
  });
}

async function reviewedTasks(
  bus: EventBus,
  execute: (operation: TaskOperation) => Promise<{ details: { tasks?: TaskSummary[] } }>,
): Promise<Task[]> {
  let tasks: Task[] | undefined;
  const unsubscribe = bus.on(PLAN_REVIEW_CHANNEL, (data) => {
    const request = data as GuardDiscovery;
    if (request.kind === 'result-evidence')
      request.reply((details: { tasks: Task[] }) => {
        tasks = details.tasks;
      });
  });
  try {
    const result = await execute({ action: 'list', scope: 'all' });
    assert.ok(tasks, 'full list evidence must be delivered locally');
    assert.deepEqual(result.details.tasks, tasks.map(summarizeTask));
    return tasks;
  } finally {
    unsubscribe();
  }
}

describe('optional Plan review integration', () => {
  it('advertises one version-1 capability synchronously and releases it on shutdown', async () => {
    const bus = createEventBus();
    const { events } = harness(bus);
    const replies: unknown[] = [];
    const reply = (provider: unknown) => replies.push(provider);
    for (const request of [
      null,
      {},
      { version: 1, reply },
      { version: 2, kind: 'capability', reply },
      { version: '1', kind: 'capability', reply },
      { version: 1, kind: 'capability', reply: null },
      { version: 1, kind: 'guard', reply },
    ]) {
      bus.emit(PLAN_REVIEW_CHANNEL, request);
    }
    assert.deepEqual(replies, []);
    bus.emit(PLAN_REVIEW_CHANNEL, { version: 1, kind: 'capability', reply });
    assert.deepEqual(replies, [{ version: 1 }]);

    await events.get('session_shutdown')!(
      { reason: 'reload' },
      context(await directory(), 'capability'),
    );
    harness(bus);
    bus.emit(PLAN_REVIEW_CHANNEL, { version: 1, kind: 'capability', reply });
    assert.deepEqual(
      replies,
      [{ version: 1 }, { version: 1 }],
      'reload must not leave duplicate capabilities',
    );
  });

  it('offers exact review history only to a synchronous local recipient, never in tool result details', async () => {
    const ctx = context(await directory(), 'local-evidence');
    const owner = captureTaskSession(ctx);
    const bus = createEventBus();
    const { tool } = harness(bus);
    const created = await runSessionOperation(owner, {
      action: 'create',
      title: 'Private history',
    });
    const full = await runSessionOperation(owner, {
      action: 'comment',
      id: created.task!.id,
      author: 'user',
      text: 'LOCAL_ONLY_PRIVATE_COMMENT',
    });
    const received: unknown[] = [];
    const requests: Record<string, unknown>[] = [];
    let late: GuardDiscovery['reply'] | undefined;
    const unsubscribe = bus.on(PLAN_REVIEW_CHANNEL, (value) => {
      const request = value as GuardDiscovery;
      if (request.kind !== 'result-evidence') return;
      requests.push(value as Record<string, unknown>);
      late = request.reply;
      request.reply((details: unknown) => received.push(details));
    });
    const listed = await tool.execute(
      'list-evidence',
      { action: 'list', scope: 'all' },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].toolCallId, 'list-evidence');
    assert.equal(requests[0].sessionId, owner.sessionId);
    assert.equal(requests[0].cwd, owner.cwd);
    assert.doesNotMatch(JSON.stringify(requests), /LOCAL_ONLY_PRIVATE_COMMENT/);
    assert.deepEqual(received, [{ rejected: false, tasks: full.artifact.tasks }]);
    const { comments, ...metadata } = full.task!;
    assert.deepEqual(listed.details.tasks, [{ ...metadata, commentCount: 1 }]);
    assert.equal(listed.details.taskFormat, 2);
    assert.doesNotMatch(JSON.stringify(listed), /LOCAL_ONLY_PRIVATE_COMMENT/);
    late?.((details: unknown) => received.push(details));
    assert.equal(received.length, 1, 'late replies cannot obtain private evidence');
    const ambiguous = bus.on(PLAN_REVIEW_CHANNEL, (value) => {
      const request = value as GuardDiscovery;
      if (request.kind === 'result-evidence')
        request.reply((details: unknown) => received.push(details));
    });
    await tool.execute(
      'ambiguous-evidence',
      { action: 'list', scope: 'all' },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(received.length, 1, 'multiple recipients must not get history');
    ambiguous();
    unsubscribe();
  });

  it('authorizes the normalized tool call for the captured owner before queueing and honors denial', async () => {
    const cwd = await directory();
    const alias = join(cwd, 'alias');
    await symlink(cwd, alias, 'junction');
    const ctx = context(alias, 'physical-session-id');
    const bus = createEventBus();
    const { tool } = harness(bus);
    const foundation = (
      await tool.execute(
        'initial',
        { action: 'create', title: 'Foundation' },
        undefined,
        undefined,
        ctx,
      )
    ).details.task;
    const expectedTasks = await reviewedTasks(bus, (operation) =>
      tool.execute('list', operation, undefined, undefined, ctx),
    );
    let permit: unknown = { version: 1, expectedTasks, isCurrent: () => true };
    const requests: unknown[] = [];
    const discoveries: GuardDiscovery[] = [];
    onGuardRequest(bus, (request) => {
      discoveries.push(request);
      request.reply({
        version: 1,
        authorize: (call: unknown) => {
          requests.push(call);
          return permit;
        },
      });
    });

    const params = {
      action: 'create',
      title: 'Review work',
      priority: 'high',
      notes: 'Task notes',
      dependencies: [foundation.id],
      scope: 'all',
    };
    const pending = tool.execute('review-create', params, undefined, undefined, ctx);
    // The queued write must not depend on a mutable reference to the caller's params.
    params.dependencies.length = 0;
    const result = await pending;
    assert.deepEqual(
      discoveries.map((request) => Object.keys(request).sort()),
      [['kind', 'reply', 'version']],
    );
    assert.equal(discoveries[0].version, 1);
    assert.deepEqual(requests, [
      {
        toolCallId: 'review-create',
        sessionId: 'physical-session-id',
        cwd,
        operation: {
          action: 'create',
          title: 'Review work',
          priority: 'high',
          notes: 'Task notes',
          dependencies: [foundation.id],
        },
      },
    ]);
    assert.equal(result.details.rejected, false);
    assert.equal(result.details.task.status, 'todo');
    assert.deepEqual(result.details.task.dependencies, [foundation.id]);

    permit = undefined;
    await assert.rejects(
      () =>
        tool.execute(
          'denied',
          { action: 'create', title: 'Not authorized' },
          undefined,
          undefined,
          ctx,
        ),
      /Plan review/i,
    );
    assert.equal(
      (await tool.execute('list', { action: 'list', scope: 'all' }, undefined, undefined, ctx))
        .details.tasks.length,
      2,
    );
  });

  it('fails closed for malformed or ambiguous replies, without treating late replies or absence as a guard', async () => {
    const ctx = { ...context(await directory(), 'guard-validation'), hasUI: true };
    const bus = createEventBus();
    const { command, tool } = harness(bus);
    type Reply = GuardDiscovery['reply'];
    let respond: (reply: Reply) => void = () => {};
    let discoveries = 0;
    onGuardRequest(bus, ({ reply }) => {
      discoveries++;
      respond(reply);
    });
    const execute = (params: Record<string, unknown>) =>
      tool.execute('call', params, undefined, undefined, ctx);
    const created = (await execute({ action: 'create', title: 'Manual work', status: 'done' }))
      .details.task;
    assert.equal(created.status, 'done', 'no reply means ordinary tool semantics');
    let lateAuthorizations = 0;
    respond = (reply) =>
      queueMicrotask(() => {
        reply({
          version: 1,
          authorize() {
            lateAuthorizations++;
          },
        });
        reply(Promise.reject(new Error('Late guard reply rejected')));
      });
    assert.equal((await execute({ action: 'reopen', id: created.id })).details.task.status, 'todo');
    assert.equal(lateAuthorizations, 0);
    // Give node:test an event-loop turn to detect any unhandled rejection from the late reply.
    await new Promise<void>((resolve) => setImmediate(resolve));

    const expectedTasks = await reviewedTasks(bus, execute);
    const validPermit = { version: 1, expectedTasks, isCurrent: () => true };
    const validGuard = { version: 1, authorize: () => validPermit };
    const marker = 'PRIVATE_REVIEW_CONTENT';
    const throws = () => {
      throw new Error(marker);
    };
    const invalid: Array<[string, (reply: Reply) => void]> = [
      ['explicit undefined reply', (reply) => reply(undefined)],
      ['null provider', (reply) => reply(null)],
      ['wrong provider version', (reply) => reply({ ...validGuard, version: 2 })],
      ['missing authorize', (reply) => reply({ version: 1 })],
      [
        'duplicate replies',
        (reply) => {
          reply(validGuard);
          reply(validGuard);
        },
      ],
      ['throwing authorize', (reply) => reply({ version: 1, authorize: throws })],
      [
        'throwing provider field',
        (reply) =>
          reply({
            get version() {
              return throws();
            },
          }),
      ],
      ...(
        [
          ['wrong permit version', { ...validPermit, version: 2 }],
          ['missing current check', { version: 1, expectedTasks }],
          ['non-array snapshot', { ...validPermit, expectedTasks: {} }],
          [
            'malformed task',
            { ...validPermit, expectedTasks: [{ ...expectedTasks[0], status: marker }] },
          ],
          [
            'duplicate task ID',
            { ...validPermit, expectedTasks: [expectedTasks[0], expectedTasks[0]] },
          ],
          [
            'malformed dependencies',
            {
              ...validPermit,
              expectedTasks: [{ ...expectedTasks[0], dependencies: ['missing-id'] }],
            },
          ],
          [
            'compact metadata is not full evidence',
            { ...validPermit, expectedTasks: expectedTasks.map(summarizeTask) },
          ],
        ] as const
      ).map(([label, permit]): [string, (reply: Reply) => void] => [
        label,
        (reply) => reply({ version: 1, authorize: () => permit }),
      ]),
      [
        'asynchronous authorize',
        (reply) => reply({ version: 1, authorize: async () => validPermit }),
      ],
      ['asynchronous error', (reply) => reply({ version: 1, authorize: async () => throws() })],
    ];
    const safeFailure = (error: unknown) => {
      assert.match(String(error), /Plan review/i);
      assert.doesNotMatch(String(error), new RegExp(marker));
      return true;
    };
    for (const [label, invalidResponse] of invalid) {
      respond = invalidResponse;
      await assert.rejects(
        () => execute({ action: 'create', title: 'Must not add' }),
        safeFailure,
        label,
      );
      assert.deepEqual(await reviewedTasks(bus, execute), expectedTasks, label);
    }
    const emit = bus.emit;
    bus.emit = throws;
    try {
      await assert.rejects(
        () => execute({ action: 'create', title: 'No fallback' }),
        safeFailure,
        'throwing discovery',
      );
    } finally {
      bus.emit = emit;
    }

    respond = (reply) => reply(null);
    const beforeRead = discoveries;
    assert.deepEqual(await reviewedTasks(bus, execute), expectedTasks);
    assert.equal((await execute({ action: 'show', id: created.id })).details.task.id, created.id);
    await command.handler(`complete ${created.id}`, ctx);
    assert.equal(discoveries, beforeRead, 'reads and user commands do not consult the guard');
    assert.equal((await execute({ action: 'show', id: created.id })).details.task.status, 'done');
  });

  it('notifies Plan of a manual mutation synchronously for the captured owner before entering the queue', async () => {
    const cwd = await directory();
    const alias = join(cwd, 'alias');
    await symlink(cwd, alias, 'junction');
    const sessionFile = join(cwd, 'manual.jsonl');
    await writeFile(sessionFile, JSON.stringify({ type: 'session', id: 'manual', cwd }) + '\n');
    const ctx = { ...context(alias, 'manual', sessionFile), hasUI: true };
    const owner = captureTaskSession(ctx);
    const bus = createEventBus();
    const { command } = harness(bus);
    const payloads: unknown[] = [];
    let beforeMutation: ReturnType<typeof runSessionOperation> | undefined;
    bus.on(PLAN_REVIEW_CHANNEL, (data) => {
      payloads.push(data);
      // A read queued by the synchronous observer must run before the manual mutation.
      beforeMutation = runSessionOperation(owner, { action: 'list', scope: 'all' });
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blocker = withFileMutationQueue(owner.filePath!, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    try {
      const pending = command.handler(
        'create --notes "Private task notes" "Private task title"',
        ctx,
      );
      const onStack = [...payloads];
      ctx.sessionManager.getSessionId = () => 'other-session';
      release.resolve();
      assert.match(await pending, /Created .*: Private task title/);
      assert.deepEqual(onStack, [
        { version: 1, kind: 'manual-mutation', sessionId: 'manual', cwd },
      ]);
      assert.deepEqual(
        payloads,
        onStack,
        'manual commands emit only one data-free notice, not guard discovery',
      );
      assert.deepEqual((await beforeMutation!).tasks, []);
      assert.equal((await loadSessionTasks(owner)).artifact.tasks[0]?.title, 'Private task title');
      assert.deepEqual((await loadSessionTasks(captureTaskSession(ctx))).artifact.tasks, []);
    } finally {
      release.resolve();
      await blocker;
      await beforeMutation;
    }
  });

  it('notifies only for parsed manual mutations, including those which subsequently fail', async () => {
    const cwd = await directory();
    const ctx = { ...context(cwd, 'manual-filter'), hasUI: true };
    const bus = createEventBus();
    const { command, tool } = harness(bus);
    const payloads: unknown[] = [];
    bus.on(PLAN_REVIEW_CHANNEL, (data) => {
      if ((data as GuardDiscovery).kind !== 'result-evidence') payloads.push(data);
    });
    const task = (
      await tool.execute(
        'create',
        { action: 'create', title: 'Agent task' },
        undefined,
        undefined,
        ctx,
      )
    ).details.task;
    await tool.execute('list', { action: 'list', scope: 'all' }, undefined, undefined, ctx);
    assert.deepEqual(
      payloads.map((data) => (data as GuardDiscovery).kind),
      ['guard'],
      'ordinary tool writes do not emit manual notices',
    );
    payloads.length = 0;
    const before = (await loadSessionTasks(captureTaskSession(ctx))).artifact;
    for (const [args, response] of [
      ['', /Agent task/],
      ['list --all', /Agent task/],
      [`show ${task.id}`, /Agent task/],
      [`delete ${task.id}`, /Physical deletion is not supported/],
      ['cleanup', /No eligible orphan/],
      ['--help', /Usage:/],
      ['cleanup -h', /Usage:/],
      ['create', /Error: create requires a title/],
      ['status', /Error: status requires/],
      ['list --unsupported', /Error: Unknown list option/],
    ] as const) {
      assert.match(await command.handler(args, ctx), response, args);
      assert.deepEqual(payloads, [], args);
    }
    await assert.rejects(
      () => command.handler('create "unterminated', ctx),
      /Unterminated quoted argument/,
    );
    assert.deepEqual(payloads, []);
    assert.deepEqual((await loadSessionTasks(captureTaskSession(ctx))).artifact, before);

    // A guard that would deny every tool mutation must not be consulted by these user commands.
    onGuardRequest(bus, ({ reply }) => reply(undefined));
    const notices = { version: 1, kind: 'manual-mutation', sessionId: 'manual-filter', cwd };
    for (const [args, response] of [
      ['add "Manual task"', /Created/],
      [`edit ${task.id} --notes "Manual progress"`, /Updated/],
      [`status ${task.id} in_progress`, /status to in_progress/],
      [`done ${task.id}`, /status to done/],
      [`reopen ${task.id}`, /status to todo/],
      [`block ${task.id}`, /status to blocked/],
      [`archive ${task.id}`, /status to archived/],
      ['complete not-found', /Error: No task exists/],
    ] as const) {
      assert.match(await command.handler(args, ctx), response, args);
      assert.deepEqual(payloads.splice(0), [notices], args);
    }
    const final = (await loadSessionTasks(captureTaskSession(ctx))).artifact.tasks;
    assert.equal(final.length, 2);
    assert.equal(final[0].status, 'archived');
    assert.equal(final[0].notes, 'Manual progress');
  });

  it('preserves manual command behavior when notification delivery fails', async (t) => {
    const cwd = await directory();
    const ctx = { ...context(cwd, 'manual-observer'), hasUI: true };
    const bus = createEventBus();
    const { command } = harness(bus);
    const observer = new Error('Observer failed');
    const observed: unknown[] = [];
    const errors = t.mock.method(console, 'error', () => {});
    bus.on(PLAN_REVIEW_CHANNEL, (data) => {
      observed.push(data);
      throw observer;
    });
    assert.match(await command.handler('create "Manual task"', ctx), /Created/);
    assert.equal(errors.mock.calls.length, 1, 'Pi catches and reports observer failures');
    const [task] = (await loadSessionTasks(captureTaskSession(ctx))).artifact.tasks;
    bus.emit = (_channel, data) => {
      observed.push(data);
      throw observer;
    };
    assert.match(await command.handler(`complete ${task.id}`, ctx), /status to done/);
    assert.deepEqual(
      observed,
      Array.from({ length: 2 }, () => ({
        version: 1,
        kind: 'manual-mutation',
        sessionId: 'manual-observer',
        cwd,
      })),
    );
    assert.equal(
      (await loadSessionTasks(captureTaskSession(ctx))).artifact.tasks[0].status,
      'done',
    );
  });

  it('compares the complete reviewed task list under the mutation queue and preserves intervening changes', async () => {
    for (const persisted of [false, true]) {
      const cwd = await directory();
      const sessionFile = persisted ? join(cwd, 'review.jsonl') : undefined;
      if (sessionFile)
        await writeFile(
          sessionFile,
          JSON.stringify({ type: 'session', id: 'snapshot', cwd }) + '\n',
        );
      const ctx = { ...context(cwd, 'snapshot', sessionFile), hasUI: true };
      const owner = captureTaskSession(ctx);
      const bus = createEventBus();
      const { command, tool } = harness(bus);
      const execute = (operation: TaskOperation) =>
        tool.execute('review', operation, undefined, undefined, ctx);
      const target = (await execute({ action: 'create', title: 'Open work' })).details
        .task as TaskSummary;
      const manual = (
        await execute({ action: 'create', title: 'Manual work', status: 'in_progress' })
      ).details.task as TaskSummary;
      await execute({ action: 'create', title: 'Archived work', status: 'archived' });
      await runSessionOperation(owner, {
        action: 'comment',
        id: manual.id,
        author: 'user',
        text: 'First',
      });
      await runSessionOperation(owner, {
        action: 'comment',
        id: manual.id,
        author: 'agent',
        text: 'Second',
      });
      const list = () => reviewedTasks(bus, execute);
      let expectedTasks = await list();
      onGuardRequest(bus, ({ reply }) =>
        reply({
          version: 1,
          authorize: () => ({ version: 1, expectedTasks, isCurrent: () => true }),
        }),
      );

      // The visible list is status-sorted, unlike storage. Freeze the snapshot by value, not list identity or order.
      assert.equal(expectedTasks[0].id, manual.id);
      const creating = execute({ action: 'create', title: 'Reviewed work' });
      expectedTasks[0].notes = "Changed the provider's returned list while queued";
      assert.equal((await creating).details.task.title, 'Reviewed work');
      expectedTasks = await list();
      await command.handler(`complete ${target.id}`, ctx);
      const state = async () =>
        owner.filePath
          ? readFile(owner.filePath, 'utf8')
          : (await loadSessionTasks(owner)).artifact;
      const assertUnchanged = async (operation: TaskOperation) => {
        const before = await state();
        await assert.rejects(() => execute(operation), /snapshot changed/i);
        assert.deepEqual(await state(), before);
      };
      await assertUnchanged({
        action: 'update',
        id: target.id,
        notes: 'Do not replace completed row',
      });
      expectedTasks = await list();
      await command.handler(`update ${manual.id} --notes "Changed manually"`, ctx);
      await assertUnchanged({ action: 'create', title: 'Do not write with stale unrelated notes' });

      expectedTasks = await list();
      const added = runSessionOperation(owner, {
        action: 'create',
        title: 'Concurrent manual task',
      });
      const stale = assert.rejects(
        execute({ action: 'create', title: 'Stale duplicate' }),
        /snapshot changed/i,
      );
      const addition = await added;
      await stale;
      assert.deepEqual((await loadSessionTasks(owner)).artifact, addition.artifact);

      // Each canonical field matters, including fields not normally shown in a list's text output.
      const current = await list();
      const comments = current.find((task) => task.id === manual.id)!.comments;
      for (const patch of [
        { id: 'alternative-id' },
        { title: 'Edited title' },
        { notes: 'Edited notes' },
        { priority: 'urgent' },
        { status: 'blocked' },
        { dependencies: [target.id] },
        { comments: [] },
        { comments: [...comments].reverse() },
        { comments: [{ ...comments[0], text: 'Rewritten' }, comments[1]] },
        { comments: [{ ...comments[0], author: 'agent' }, comments[1]] },
        { comments: [{ ...comments[0], created: '2026-01-01T00:00:00.000Z' }, comments[1]] },
        { created: '2026-01-01T00:00:00.000Z' },
        { updated: '2026-01-01T00:00:00.000Z' },
      ]) {
        expectedTasks = current.map((task) =>
          task.id === manual.id ? ({ ...task, ...patch } as Task) : task,
        );
        await assertUnchanged({ action: 'create', title: 'Mismatched field' });
      }
      expectedTasks = current;
      if (owner.filePath) {
        const malformed = '{"telos_version":2,"tasks":[PRIVATE_TASK_CONTENT';
        await writeFile(owner.filePath, malformed);
        await assert.rejects(
          () => execute({ action: 'create', title: 'Invalid artifact' }),
          (error: unknown) => {
            assert.match(String(error), /Plan review/i);
            assert.doesNotMatch(String(error), /PRIVATE_TASK_CONTENT/);
            return true;
          },
        );
        assert.equal(await readFile(owner.filePath, 'utf8'), malformed);
      }
    }
  });

  it('restricts guarded mutations to new todo tasks and mutable fields on unfinished tasks', async () => {
    const ctx = context(await directory(), 'guarded-fields');
    const bus = createEventBus();
    const { tool } = harness(bus);
    const execute = (operation: TaskOperation) =>
      tool.execute('guarded', operation, undefined, undefined, ctx);
    const done = (await execute({ action: 'create', title: 'Completed work', status: 'done' }))
      .details.task as TaskSummary;
    const archived = (
      await execute({ action: 'create', title: 'Archived work', status: 'archived' })
    ).details.task as TaskSummary;
    let working = (
      await execute({
        action: 'create',
        title: 'In progress',
        status: 'in_progress',
        notes: 'Prior work',
      })
    ).details.task as TaskSummary;
    working = (
      await execute({
        action: 'comment',
        id: working.id,
        text: 'Prior progress history',
        author: 'agent',
      })
    ).details.task as TaskSummary;
    const list = () => reviewedTasks(bus, execute);
    let expectedTasks = await list();
    const requests: TaskOperation[] = [];
    onGuardRequest(bus, ({ reply }) =>
      reply({
        version: 1,
        authorize: ({ operation }: { operation: TaskOperation }) => {
          requests.push(operation);
          return { version: 1, expectedTasks, isCurrent: () => true };
        },
      }),
    );
    const disallowed: TaskOperation[] = [
      { action: 'create', title: 'Not todo', status: 'done' },
      { action: 'create', title: 'Not todo', status: 'in_progress' },
      { action: 'create', title: 'Not todo', status: 'blocked' },
      { action: 'create', title: 'Not todo', status: 'archived' },
      { action: 'update', id: working.id, title: 'Change status', status: 'todo' },
      { action: 'update', id: working.id, status: working.status },
      { action: 'update', id: done.id, notes: 'Overwrite completed work' },
      { action: 'update', id: archived.id, title: 'Overwrite archived work' },
      { action: 'update', id: 'not-found', title: 'Unknown task' },
      { action: 'update', id: working.id },
      { action: 'comment', id: working.id, text: 'Forbidden during review', author: 'agent' },
      { action: 'status', id: working.id, status: 'done' },
      { action: 'complete', id: working.id },
      { action: 'reopen', id: done.id },
      { action: 'block', id: working.id },
      { action: 'archive', id: working.id },
      { action: 'delete', id: working.id },
      { action: 'create', title: 'Unknown dependency', dependencies: ['not-found'] },
      { action: 'update', id: working.id, dependencies: [working.id] },
    ];
    for (const operation of disallowed) {
      await assert.rejects(() => execute(operation), /Plan review/i, operation.action);
      assert.deepEqual(
        requests.at(-1),
        operation,
        'all non-read tool actions require authorization',
      );
      assert.deepEqual(await list(), expectedTasks);
    }

    const updated = (
      await execute({
        action: 'update',
        id: working.id,
        title: 'Refined work',
        notes: '',
        priority: 'high',
        dependencies: [done.id, archived.id],
      })
    ).details;
    assert.equal(updated.rejected, false);
    assert.equal(updated.task.id, working.id);
    assert.equal(updated.task.status, 'in_progress');
    assert.equal(updated.task.created, working.created);
    assert.deepEqual(updated.task.dependencies, [done.id, archived.id]);
    assert.equal(updated.task.notes, '');
    assert.equal(updated.task.priority, 'high');
    assert.equal(updated.task.title, 'Refined work');
    assert.equal(updated.task.commentCount, working.commentCount);
    assert.equal(
      (await loadSessionTasks(captureTaskSession(ctx))).artifact.tasks.find(
        (task) => task.id === working.id,
      )!.comments[0].text,
      'Prior progress history',
    );
    expectedTasks = await list();
    assert.deepEqual(expectedTasks.filter((task) => task.id !== working.id).map(summarizeTask), [
      done,
      archived,
    ]);
    const created = (
      await execute({
        action: 'create',
        title: 'Another task',
        status: 'todo',
        dependencies: [working.id],
      })
    ).details;
    assert.equal(created.rejected, false);
    assert.equal(created.task.status, 'todo');
  });

  it('rejects invalid liveness and cancellation before work and while a mutation waits in the queue', async () => {
    const cwd = await directory();
    const sessionFile = join(cwd, 'queued.jsonl');
    await writeFile(sessionFile, JSON.stringify({ type: 'session', id: 'queued', cwd }) + '\n');
    const ctx = context(cwd, 'queued', sessionFile);
    const owner = captureTaskSession(ctx);
    const bus = createEventBus();
    const { tool } = harness(bus);
    let isCurrent: () => unknown = () => true;
    let authorizations = 0;
    onGuardRequest(bus, ({ reply }) =>
      reply({
        version: 1,
        authorize: () => {
          authorizations++;
          return { version: 1, expectedTasks: [], isCurrent };
        },
      }),
    );
    const execute = (signal?: AbortSignal) =>
      tool.execute(
        'queued-call',
        { action: 'create', title: 'Never commit' },
        signal,
        undefined,
        ctx,
      );
    const marker = 'PRIVATE_LIVENESS_CONTENT';
    const safeFailure = (error: unknown) => {
      assert.match(String(error), /Plan review/i);
      assert.doesNotMatch(String(error), new RegExp(marker));
      return true;
    };
    for (const invalid of [
      () => false,
      () => undefined,
      () => 1,
      async () => true,
      async () => {
        throw new Error(marker);
      },
      () => {
        throw new Error(marker);
      },
    ]) {
      isCurrent = invalid;
      await assert.rejects(() => execute(), safeFailure);
    }
    isCurrent = () => true;
    const aborted = new AbortController();
    aborted.abort(new Error(marker));
    await assert.rejects(() => execute(aborted.signal), safeFailure);

    for (const cancel of ['revoke', 'abort']) {
      let live = true;
      isCurrent = () => live;
      const controller = new AbortController();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const blocker = withFileMutationQueue(owner.filePath!, async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      try {
        const before = authorizations;
        const pending = execute(controller.signal);
        const authorizedBeforeWaiting = authorizations === before + 1;
        if (cancel === 'revoke') live = false;
        else controller.abort(new Error(marker));
        release.resolve();
        await assert.rejects(pending, safeFailure);
        assert(
          authorizedBeforeWaiting,
          'the permit must be captured before waiting for the file queue',
        );
      } finally {
        release.resolve();
        await blocker;
      }
    }
    assert.equal((await loadSessionTasks(owner)).existed, false);
    assert.deepEqual(
      await readdir(cwd),
      ['queued.jsonl'],
      'cancelled queued mutations must not prepare a task file',
    );
  });

  it('checks the permit at the durable rename boundary and cleans the prepared temporary on revocation or abort', async (t) => {
    const cwd = await directory();
    const sessionFile = join(cwd, 'commit.jsonl');
    await writeFile(sessionFile, JSON.stringify({ type: 'session', id: 'commit', cwd }) + '\n');
    const ctx = context(cwd, 'commit', sessionFile);
    const owner = captureTaskSession(ctx);
    const filePath = owner.filePath!;
    const bus = createEventBus();
    const { tool } = harness(bus);
    const execute = (operation: TaskOperation, signal?: AbortSignal) =>
      tool.execute('durable', operation, signal, undefined, ctx);
    const task = (
      await execute({
        action: 'create',
        title: 'Manual progress',
        status: 'in_progress',
        notes: 'Keep',
      })
    ).details.task as Task;
    const expectedTasks = await reviewedTasks(bus, execute);
    let live = true;
    onGuardRequest(bus, ({ reply }) =>
      reply({
        version: 1,
        authorize: () => ({ version: 1, expectedTasks, isCurrent: () => live }),
      }),
    );
    const before = await readFile(filePath, 'utf8');
    const originalFiles = await readdir(dirname(filePath));
    const fs = (await import('node:fs/promises')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const originalLstat = fs.lstat;
    for (const cancel of ['revoke', 'abort']) {
      live = true;
      const controller = new AbortController();
      let prepared = false;
      const mock = t.mock.method(fs, 'lstat', async (...args: Parameters<typeof fs.lstat>) => {
        const info = await originalLstat(...args);
        // Revoke during the final awaited path check, with the exclusive temporary already written.
        if (
          args[0] === filePath &&
          (await readdir(dirname(filePath))).some(
            (name) => name.startsWith('.telos-') && name.endsWith('.tmp'),
          )
        ) {
          prepared = true;
          if (cancel === 'revoke') live = false;
          else controller.abort();
        }
        return info;
      });
      syncBuiltinESMExports();
      try {
        const operation: TaskOperation =
          cancel === 'revoke'
            ? { action: 'create', title: 'Cancelled create' }
            : { action: 'update', id: task.id, notes: 'Cancelled update' };
        await assert.rejects(() => execute(operation, controller.signal), /Plan review/i);
        assert(prepared, 'test must reach the final path check after preparing the temporary file');
        assert.equal(await readFile(filePath, 'utf8'), before);
        assert.deepEqual(await readdir(dirname(filePath)), originalFiles);
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
    }

    live = true;
    const controller = new AbortController();
    const originalRename = fs.rename;
    const renameMock = t.mock.method(
      fs,
      'rename',
      async (...args: Parameters<typeof fs.rename>) => {
        await originalRename(...args);
        if (args[1] === filePath) {
          live = false;
          controller.abort();
        }
      },
    );
    syncBuiltinESMExports();
    try {
      const result = await execute(
        { action: 'update', id: task.id, notes: 'Committed refinement' },
        controller.signal,
      );
      assert.equal(
        result.details.rejected,
        false,
        'revocation after commit cannot turn a committed write into a rejection',
      );
      assert.deepEqual((await loadSessionTasks(owner)).artifact.tasks.map(summarizeTask), [
        result.details.task,
      ]);
      assert.equal(result.details.task.status, 'in_progress');
      assert.deepEqual(await readdir(dirname(filePath)), originalFiles);
    } finally {
      renameMock.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

describe('Telos command/tool integration', () => {
  it('lets the agent append a comment, assigns attribution itself, and shows history only in task details', async () => {
    const ctx = context(await directory(), 'agent-comments');
    const { tool, command } = harness();
    const execute = (params: Record<string, unknown>) =>
      tool.execute('comment-test', params, undefined, undefined, ctx);
    const id = (await execute({ action: 'create', title: 'Verify', notes: 'Keep this note' }))
      .details.task.id;
    const text = '  Verified café\nSecond line  ';
    const result = await execute({
      action: 'comment',
      id,
      text,
      author: 'user',
      created: 'forged',
      status: 'done',
    });
    assert.equal(result.details.task.status, 'todo');
    assert.equal(result.details.task.notes, 'Keep this note');
    const [comment] = (await loadSessionTasks(captureTaskSession(ctx))).artifact.tasks[0].comments;
    assert.deepEqual(comment, { author: 'agent', text, created: result.details.task.updated });
    assert.equal(new Date(comment.created).toISOString(), comment.created);
    const list = await execute({ action: 'list', scope: 'all' });
    assert.ok(!list.content[0].text.includes(text));
    assert.equal(list.details.tasks[0].commentCount, 1);
    assert.doesNotMatch(
      JSON.stringify(list.details),
      /Verified café/,
      'compact details may themselves be provider-bound',
    );
    assert.deepEqual(list.details.tasks[0], result.details.task);
    const details = await execute({ action: 'show', id });
    assert.ok(details.content[0].text.includes(JSON.stringify(text)));
    assert.ok(details.content[0].text.includes('agent'));
    assert.match(
      await command.handler(`comment ${id} Must not create a CLI route`, ctx),
      /unknown|invalid/i,
    );
    assert.equal((await execute({ action: 'show', id })).details.task.commentCount, 1);
  });
  it('bounds task show text and lets the agent read earlier pages of an append-only thread', async () => {
    const ctx = context(await directory(), 'comment-pages');
    const { tool } = harness();
    const execute = (params: Record<string, unknown>) =>
      tool.execute('page-test', params, undefined, undefined, ctx);
    const id = (await execute({ action: 'create', title: 'Thread' })).details.task.id;
    const comments = Array.from(
      { length: 6 },
      (_, index) => `Comment number ${index + 1}: ${'😀\n'.repeat(490)}`,
    );
    for (const text of comments) await execute({ action: 'comment', id, text });
    const latest = await execute({ action: 'show', id });
    assert.match(latest.content[0].text, /page 2\/2/i);
    assert.ok(latest.content[0].text.includes(JSON.stringify(comments[5])));
    assert.doesNotMatch(latest.content[0].text, /Comment number 1:/);
    const first = await execute({ action: 'show', id, commentPage: 1 });
    assert.match(first.content[0].text, /page 1\/2/i);
    assert.ok(
      comments.slice(0, 5).every((text) => first.content[0].text.includes(JSON.stringify(text))),
    );
    assert.doesNotMatch(first.content[0].text, /Comment number 6:/);
    for (const result of [latest, first]) {
      assert.ok(Buffer.byteLength(result.content[0].text, 'utf8') < 50 * 1024);
      assert.ok(result.content[0].text.split('\n').length < 2000);
      assert.equal(result.details.task.commentCount, 6, 'the guard snapshot covers all comments');
      assert.doesNotMatch(JSON.stringify(result.details), /Comment number/);
    }
    await assert.rejects(() => execute({ action: 'show', id, commentPage: 3 }), /comment page/i);
  });

  it('keeps requested comment pages readable even with oversized task metadata', async () => {
    const ctx = context(await directory(), 'large-comment-metadata');
    const { tool } = harness();
    const execute = (params: Record<string, unknown>) =>
      tool.execute('page-budget', params, undefined, undefined, ctx);
    const notes = 'Large note line.\n'.repeat(5000);
    const id = (await execute({ action: 'create', title: 'Thread', notes })).details.task.id;
    const comments = Array.from(
      { length: 6 },
      (_, index) => `Comment ${index + 1}: ${'\u0000'.repeat(980)}`,
    );
    for (const text of comments) await execute({ action: 'comment', id, text });
    for (const page of [1, 2]) {
      const result = await execute({ action: 'show', id, commentPage: page });
      const output = result.content[0].text;
      assert.match(output, new RegExp(`page ${page}/2`));
      for (const text of comments.slice((page - 1) * 5, page * 5))
        assert.ok(output.includes(JSON.stringify(text)));
      assert.ok(Buffer.byteLength(output) < 50 * 1024 + 256);
      assert.equal(result.details.task.notes, notes);
    }
    const manual = await runSessionOperation(captureTaskSession(ctx), { action: 'show', id });
    assert.ok(manual.text.includes(notes), 'manual reads retain complete metadata and history');
  });

  it(
    'posts an interactive user comment once and invalidates a Plan review before the manual write',
    { timeout: 5000 },
    async () => {
      const ctx = withFooter(context(await directory(), 'manual-comment'));
      const owner = captureTaskSession(ctx);
      const created = await runSessionOperation(owner, {
        action: 'create',
        title: 'Task to comment on',
        status: 'done',
      });
      const id = created.task!.id;
      const bus = createEventBus();
      const { command, events } = harness(bus);
      const notices: unknown[] = [];
      let beforeMutation: ReturnType<typeof runSessionOperation> | undefined;
      bus.on(PLAN_REVIEW_CHANNEL, (value) => {
        notices.push(value);
        beforeMutation = runSessionOperation(owner, { action: 'show', id });
      });
      let component: any;
      const mounted = Promise.withResolvers<void>();
      const rendered = Promise.withResolvers<void>();
      const interactive = {
        ...ctx,
        ui: {
          ...ctx.ui,
          custom: (factory: any, options: any) =>
            new Promise<void>((done) => {
              assert.notEqual(
                options?.overlay,
                true,
                'the task viewer belongs in the original inline editor area',
              );
              component = factory(
                {
                  terminal: { rows: 36 },
                  requestRender: () => {
                    if (component?.render(120).join('\n').includes('Comments · 1/100'))
                      rendered.resolve();
                  },
                },
                ctx.ui.theme,
                new KeybindingsManager(TUI_KEYBINDINGS),
                done,
              );
              component.focused = true;
              mounted.resolve();
            }),
        },
      };
      const running = command.handler('', interactive);
      await mounted.promise;
      try {
        await waitForTaskLoad(component);
        component.handleInput('\r');
        assert.match(component.render(120).join('\n'), /c to add a comment/);
        component.handleInput('c');
        component.render(120);
        component.handleInput('  Verified in staging.  ');
        assert.deepEqual(notices, [], 'opening and typing must not invalidate Plan review');
        component.handleInput('\r');
        component.handleInput('\r');
        await rendered.promise;
        assert.deepEqual(notices, [
          { version: 1, kind: 'manual-mutation', cwd: owner.cwd, sessionId: owner.sessionId },
        ]);
        assert.deepEqual(
          (await beforeMutation!).task!.comments,
          [],
          'notice occurs before entering the task queue',
        );
        const [task] = (await loadSessionTasks(owner)).artifact.tasks;
        assert.equal(task.status, 'done');
        assert.deepEqual(task.comments, [
          { author: 'user', created: task.updated, text: '  Verified in staging.  ' },
        ]);
      } finally {
        await events.get('session_shutdown')!({ reason: 'reload' }, interactive);
        await running;
      }
    },
  );

  it(
    'retains a cancelled translation draft across tree/reload in its original session only',
    { timeout: 5000 },
    async () => {
      const cwd = await directory();
      const file = join(cwd, 'comment-recovery.jsonl');
      await writeFile(file, JSON.stringify({ type: 'session', id: 'recovery', cwd }) + '\n');
      const ctx = withFooter(context(cwd, 'recovery', file));
      const owner = captureTaskSession(ctx);
      const created = await runSessionOperation(owner, {
        action: 'create',
        title: 'Original task',
      });
      const bus = createEventBus();
      const first = harness(bus);
      const started = Promise.withResolvers<AbortSignal>();
      const late = Promise.withResolvers<unknown>();
      const unsubscribe = bus.on('pithos.translate.input', (value) =>
        (value as { reply(value: unknown): void }).reply({
          version: 1,
          translate(_text: string, signal: AbortSignal) {
            started.resolve(signal);
            return late.promise;
          },
        }),
      );
      let mounted = Promise.withResolvers<any>();
      const open = (command: any, context: ReturnType<typeof withFooter>) => {
        mounted = Promise.withResolvers<any>();
        const pending = command.handler('', {
          ...context,
          ui: {
            ...context.ui,
            custom: (factory: any) =>
              new Promise<void>((done) => {
                const component = factory(
                  { terminal: { rows: 36 }, requestRender() {} },
                  context.ui.theme,
                  new KeybindingsManager(TUI_KEYBINDINGS),
                  done,
                );
                component.focused = true;
                mounted.resolve(component);
              }),
          },
        });
        return {
          pending,
          screen: mounted.promise.then(async (component) => {
            await waitForTaskLoad(component);
            return component;
          }),
        };
      };
      const source = 'Interrupted original draft';
      const firstView = open(first.command, ctx);
      const screen = await firstView.screen;
      screen.handleInput('\r');
      screen.handleInput('c');
      screen.render(120);
      screen.handleInput(source);
      screen.handleInput('\r');
      const signal = await started.promise;
      await first.events.get('session_tree')!({}, ctx);
      await firstView.pending;
      assert.ok(signal.aborted);
      assert.deepEqual((await loadSessionTasks(owner)).artifact.tasks[0].comments, []);
      unsubscribe();
      late.resolve({ ok: true, text: 'Never post late' });
      await first.events.get('session_shutdown')!({ reason: 'reload' }, ctx);
      const reloaded = harness(bus);
      const other = withFooter(context(cwd, 'other', join(cwd, 'other.jsonl')));
      const otherView = open(reloaded.command, other);
      const otherScreen = await otherView.screen;
      assert.doesNotMatch(otherScreen.render(120).join('\n'), /Interrupted original/);
      otherScreen.handleInput('q');
      await otherView.pending;
      const recovered = open(reloaded.command, ctx);
      const recoveredScreen = await recovered.screen;
      const output = recoveredScreen.render(120).join('\n');
      assert.match(output, new RegExp(created.task!.id));
      assert.match(output, /Recovered draft.*[\s\S]*Interrupted original draft/);
      recoveredScreen.handleInput('\r');
      await new Promise<void>((resolve) => setImmediate(resolve));
      for (
        let i = 0;
        i < 100 && !(await loadSessionTasks(owner)).artifact.tasks[0].comments.length;
        i++
      )
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      assert.deepEqual(
        (await loadSessionTasks(owner)).artifact.tasks[0].comments.map(({ text }) => text),
        [source],
      );
      await reloaded.events.get('session_shutdown')!({ reason: 'reload' }, ctx);
      await recovered.pending;
      const final = harness(bus);
      const finalView = open(final.command, ctx);
      const finalScreen = await finalView.screen;
      assert.doesNotMatch(finalScreen.render(120).join('\n'), /Recovered draft|Comment on/);
      finalScreen.handleInput('q');
      await finalView.pending;
    },
  );

  it('restores progress in the footer on resume and clears it on shutdown', async () => {
    const cwd = await directory();
    const ctx = withFooter(
      context(cwd, 'saved', join(cwd, 'saved.jsonl')),
      (color, text) => `<${color}>${text}</${color}>`,
    );
    const session = captureTaskSession(ctx);
    for (const status of ['blocked', 'todo', 'in_progress', 'done', 'done', 'archived'] as const) {
      await runSessionOperation(session, { action: 'create', title: status, status });
    }
    const { events } = harness();
    await events.get('session_start')!({ reason: 'resume' }, ctx);
    assert.equal(
      ctx.statuses.get('telos'),
      'Tasks · <muted>□ 1</muted> · <accent>▣ 1</accent> · <success>■ 2</success>',
    );
    await events.get('session_shutdown')!({ reason: 'new' }, ctx);
    assert.equal(ctx.statuses.has('telos'), false);
  });

  it('updates footer counts after tool and command changes and hides an empty checklist', async () => {
    const ctx = withFooter(context(await directory(), 'memory'));
    const { command, tool, events } = harness();
    await events.get('session_start')!({ reason: 'startup' }, ctx);
    assert.equal(ctx.statuses.has('telos'), false);

    const created = await tool.execute(
      'create',
      { action: 'create', title: 'Write docs' },
      undefined,
      undefined,
      ctx,
    );
    const id = created.details.task.id;
    assert.equal(ctx.statuses.get('telos'), 'Tasks · □ 1 · ▣ 0 · ■ 0');
    await command.handler(`block ${id}`, ctx);
    assert.equal(ctx.statuses.get('telos'), 'Tasks · □ 0 · ▣ 0 · ■ 0');
    await command.handler(`status ${id} in_progress`, ctx);
    assert.equal(ctx.statuses.get('telos'), 'Tasks · □ 0 · ▣ 1 · ■ 0');
    await tool.execute('finish', { action: 'complete', id }, undefined, undefined, ctx);
    assert.equal(ctx.statuses.get('telos'), 'Tasks · □ 0 · ▣ 0 · ■ 1');
    await command.handler(`archive ${id}`, ctx);
    assert.equal(ctx.statuses.has('telos'), false);
  });

  it('routes command and tool to the same session and labels memory-only results', async () => {
    const cwd = await directory();
    const { command, tool } = harness();
    const a = context(cwd, 'a');
    const b = context(cwd, 'b');
    const created = await command.handler('create "Session A task"', a);
    assert.match(created, /memory-only/);
    const listed = await tool.execute('call', { action: 'list' }, undefined, undefined, a);
    assert.match(listed.content[0].text, /Session A task/);
    assert.match(listed.content[0].text, /memory-only/);
    const other = await tool.execute('other', { action: 'list' }, undefined, undefined, b);
    assert.match(other.content[0].text, /No active tasks/);
    assert.doesNotMatch(other.content[0].text, /Session A task/);
    const plain = await command.handler('', a);
    assert.match(plain, /Session A task/);
    assert.deepEqual(await readdir(cwd), []);
  });

  it('preserves ephemeral tasks through reload but releases them on session replacement', async () => {
    const cwd = await directory();
    const { command, events } = harness();
    const ctx = context(cwd, 'lifecycle');
    await command.handler('create "Retain for reload"', ctx);
    await events.get('session_shutdown')!({ reason: 'reload' }, ctx);
    assert.match(await command.handler('list', ctx), /Retain for reload/);
    await events.get('session_shutdown')!({ reason: 'new' }, ctx);
    assert.doesNotMatch(await command.handler('list', ctx), /Retain for reload/);
  });

  it(
    'mounts the session snapshot, refreshes it while open, and closes on runtime shutdown',
    { timeout: 5000 },
    async () => {
      const cwd = await directory();
      const { command, events } = harness();
      const ctx = withFooter(context(cwd, 'live'));
      await events.get('session_start')!({ reason: 'startup' }, ctx);
      const owner = captureTaskSession(ctx);
      const initial = await runSessionOperation(owner, { action: 'create', title: 'Before mount' });
      let component: any;
      let renders = 0;
      let mounted!: () => void;
      const mounting = new Promise<void>((resolve) => {
        mounted = resolve;
      });
      const interactive = {
        ...ctx,
        ui: {
          ...ctx.ui,
          custom: async (factory: any) => {
            // Changes before the inline slot is mounted must be in its first live snapshot.
            await runSessionOperation(owner, {
              action: 'update',
              id: initial.task!.id,
              title: 'After mount',
              status: 'in_progress',
            });
            return new Promise<void>((done) => {
              component = factory(
                {
                  requestRender: () => {
                    renders++;
                  },
                },
                { fg: (_: string, text: string) => text, strikethrough: (text: string) => text },
                {},
                done,
              );
              component.focused = true;
              assert.match(component.render(120).join('\n'), /Loading tasks/);
              mounted();
            });
          },
        },
      };
      const running = command.handler('', interactive);
      await mounting;
      await waitForTaskLoad(component);
      assert(component, 'custom screen was mounted before the load');
      assert.match(component.render(120).join('\n'), /After mount/);
      assert.equal(ctx.statuses.get('telos'), 'Tasks · □ 0 · ▣ 1 · ■ 0');
      await runSessionOperation(owner, {
        action: 'update',
        id: initial.task!.id,
        title: 'Live refresh',
        status: 'done',
      });
      await waitForView(
        () => component.render(120).join('\n').includes('Live refresh'),
        'task changes did not refresh the mounted view',
      );
      assert.equal(ctx.statuses.get('telos'), 'Tasks · □ 0 · ▣ 0 · ■ 1');
      assert.match(component.render(120).join('\n'), /Ephemeral session/);
      assert(events.has('session_shutdown'));
      await events.get('session_shutdown')!(
        { type: 'session_shutdown', reason: 'new' },
        interactive,
      );
      await running;
      const count = renders;
      component.updateTasks([]);
      assert.equal(renders, count, 'disposed screen ignores late updates');
      assert.deepEqual(await readdir(cwd), []);
    },
  );

  it(
    'keeps one mounted inline task viewer and settles its command if the host disposes it',
    { timeout: 5000 },
    async () => {
      const ctx = withFooter(context(await directory(), 'one-inline-view'));
      const { command } = harness();
      const mounted = Promise.withResolvers<any>();
      let mounts = 0;
      let overlay: boolean | undefined;
      const interactive = {
        ...ctx,
        ui: {
          ...ctx.ui,
          custom: (factory: any, options?: { overlay?: boolean }) =>
            new Promise<void>((done) => {
              if (++mounts > 1) {
                done();
                return;
              }
              overlay = options?.overlay;
              const component = factory(
                { terminal: { rows: 24 }, requestRender() {} },
                ctx.ui.theme,
                new KeybindingsManager(TUI_KEYBINDINGS),
                done,
              );
              component.focused = true;
              mounted.resolve(component);
            }),
        },
      };
      const opened = command.handler('', interactive);
      const component = await mounted.promise;
      try {
        assert.notEqual(overlay, true, 'use the original inline editor slot');
        assert.match(await command.handler('', interactive), /already open/i);
        assert.equal(mounts, 1);
      } finally {
        component.dispose();
        await opened;
      }
    },
  );

  it('applies the configured visible count to the open task screen', async (t) => {
    const cwd = await directory();
    const { command } = harness();
    const ctx = context(cwd, 'configured-view');
    const owner = captureTaskSession(ctx);
    for (let i = 0; i < 12; i++)
      await runSessionOperation(owner, { action: 'create', title: `Task ${i}` });
    const fs = (await import('node:fs/promises')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const originalRead = fs.readFile;
    const mock = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
      if (args[0] === join(cwd, '.pi', 'telos.json')) return '{"visibleTaskCount":3}';
      return originalRead(...args);
    });
    syncBuiltinESMExports();
    let component: any;
    let mounted!: () => void;
    const mounting = new Promise<void>((resolve) => {
      mounted = resolve;
    });
    let running: Promise<unknown> | undefined;
    try {
      running = command.handler('', {
        ...ctx,
        hasUI: true,
        mode: 'tui',
        ui: {
          notify: () => {},
          custom: (factory: any) =>
            new Promise<void>((done) => {
              component = factory(
                { requestRender: () => {} },
                { fg: (_: string, text: string) => text },
                {},
                done,
              );
              component.focused = true;
              mounted();
            }),
        },
      });
      await mounting;
      await waitForView(
        () => component.render(120).join('\n').includes('1–3 of 12'),
        'configured row count did not load',
      );
      const lines = component.render(120);
      assert.equal(lines.filter((line: string) => line.includes('TSK-')).length, 3);
      assert(lines.join('\n').includes('1–3 of 12'));
    } finally {
      component?.handleInput('q');
      await running;
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it('uses text output instead of a terminal screen for RPC clients', async () => {
    const cwd = await directory();
    const { command } = harness();
    const ctx = context(cwd, 'rpc');
    await runSessionOperation(captureTaskSession(ctx), { action: 'create', title: 'RPC task' });
    let text = '';
    await command.handler('', {
      ...ctx,
      hasUI: true,
      mode: 'rpc',
      ui: {
        notify: (value: string) => {
          text = value;
        },
        custom: () => {
          throw new Error('RPC cannot render custom terminal screens');
        },
      },
    });
    assert.match(text, /RPC task/);
  });

  it('previews cleanup, requires confirmation, and never deletes without UI', async () => {
    const cwd = await directory();
    const sessionFile = join(cwd, 'old-session.jsonl');
    await writeFile(sessionFile, JSON.stringify({ type: 'session', id: 'old', cwd }) + '\n');
    const old = captureTaskSession(context(cwd, 'old', sessionFile));
    await runSessionOperation(old, { action: 'create', title: 'Orphan task' });
    await unlink(sessionFile);
    const bus = createEventBus();
    const { command, tool } = harness(bus);
    const reviewEvents: unknown[] = [];
    bus.on(PLAN_REVIEW_CHANNEL, (data) => reviewEvents.push(data));
    const current = context(cwd, 'current', join(cwd, 'current.jsonl'));
    const noUI = await command.handler('cleanup', current);
    assert.match(noUI, /confirmation|interactive/i);
    assert.equal((await readdir(join(cwd, '.pi', 'telos', 'sessions'))).length, 1);
    let approved = false;
    let preview = '';
    const interactive = {
      ...current,
      hasUI: true,
      mode: 'tui',
      ui: {
        notify: () => {},
        confirm: async (_title: string, message: string) => {
          preview = message;
          return approved;
        },
      },
    };
    await command.handler('cleanup', interactive);
    assert.match(preview, /old-session\.jsonl/);
    assert.match(preview, /moved|restore/i);
    assert.equal((await readdir(join(cwd, '.pi', 'telos', 'sessions'))).length, 1);
    approved = true;
    const result = await command.handler('cleanup', interactive);
    assert.match(result, /1 deleted/);
    assert.deepEqual(await readdir(join(cwd, '.pi', 'telos', 'sessions')), []);
    assert.equal(tool.parameters.properties.action.enum.includes('cleanup'), false);
    assert.deepEqual(
      reviewEvents,
      [],
      "Confirmed orphan cleanup does not mutate the active owner's checklist",
    );
  });
});
