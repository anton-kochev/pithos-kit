import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import compass, { STATE_ENTRY } from '../extensions/index.ts';

type Handler = (event: any, context: any) => unknown;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(config?: object): string {
  const cwd = mkdtempSync(join(tmpdir(), 'pithos-compass-'));
  dirs.push(cwd);
  if (config) {
    mkdirSync(join(cwd, '.pi'));
    writeFileSync(join(cwd, '.pi', 'compass.json'), JSON.stringify(config));
  }
  return cwd;
}

function harness(cwd: string, answer?: string, hasUI = true) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, { handler: Handler }>();
  const entries: Array<{ type: string; customType: string; data: unknown }> = [];
  const prompts: string[] = [];
  const promptOpts: unknown[] = [];
  const notes: string[] = [];
  let aborted = 0;
  compass({
    on: (event: string, handler: Handler) =>
      handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    sendMessage: () => {},
    getThinkingLevel: () => 'low',
    registerCommand: (name: string, definition: any) => commands.set(name, definition),
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ type: 'custom', customType, data: structuredClone(data) }),
  } as never);
  const ctx = {
    cwd,
    hasUI,
    abort: () => {
      aborted += 1;
    },
    sessionManager: { getBranch: () => entries },
    ui: {
      select: async (title: string, _options?: string[], opts?: unknown) => {
        prompts.push(title);
        promptOpts.push(opts);
        return answer;
      },
      notify: (message: string) => notes.push(message),
    },
  };
  const emit = async (event: string, payload: object = {}) => {
    let result: unknown;
    for (const handler of handlers.get(event) ?? [])
      result = (await handler({ type: event, ...payload }, ctx)) ?? result;
    return result;
  };
  return { emit, commands, entries, prompts, promptOpts, notes, ctx, aborted: () => aborted };
}

const assistant = (cost: number) => ({
  message: { role: 'assistant', usage: { cost: { total: cost } } },
});
const userInput = (text: string) => ({ text, source: 'interactive' });

describe('Compass budget tripwire', () => {
  it('lets work under the limits run without asking', async () => {
    const h = harness(project({ limits: { modelCalls: 5 } }));
    await h.emit('session_start', { reason: 'startup' });
    await h.emit('input', userInput('fix the typo'));
    await h.emit('message_end', assistant(0.01));
    const result = await h.emit('tool_call', { toolName: 'read', input: { path: 'a.ts' } });
    assert.equal(result, undefined);
    assert.equal(h.prompts.length, 0);
  });

  it('stops the run when a limit is passed and the user chooses stop', async () => {
    const h = harness(project({ limits: { modelCalls: 2 } }), 'Stop and let me decide');
    await h.emit('session_start', { reason: 'startup' });
    await h.emit('input', userInput('make /commit work in a worktree'));
    await h.emit('message_end', assistant(0.5));
    await h.emit('message_end', assistant(0.5));
    const result: any = await h.emit('tool_call', { toolName: 'bash', input: { command: 'ls' } });
    assert.equal(result.block, true);
    assert.equal(result.terminate, true);
    assert.equal(h.aborted(), 1);
    assert.match(h.prompts[0], /model calls/);
    assert.match(h.prompts[0], /You asked: make \/commit work in a worktree/);
    assert.match(h.prompts[0], /\$1\.00/);
    assert.deepEqual(h.promptOpts[0], { blockedKind: 'permission' });
  });

  it('doubles only the passed limit when the user chooses to continue', async () => {
    const h = harness(
      project({ limits: { modelCalls: 2 } }),
      'Continue (double the passed limits for this turn)',
    );
    await h.emit('session_start', { reason: 'startup' });
    await h.emit('input', userInput('go'));
    await h.emit('message_end', assistant(0));
    await h.emit('message_end', assistant(0));
    assert.equal(await h.emit('tool_call', { toolName: 'bash', input: {} }), undefined);
    await h.emit('message_end', assistant(0));
    assert.equal(await h.emit('tool_call', { toolName: 'bash', input: {} }), undefined);
    assert.equal(h.prompts.length, 1);
    await h.emit('message_end', assistant(0));
    await h.emit('tool_call', { toolName: 'bash', input: {} });
    assert.equal(h.prompts.length, 2);
  });

  it('stops without a dialog when there is no UI', async () => {
    const h = harness(project({ limits: { delegations: 1 } }), undefined, false);
    await h.emit('session_start', { reason: 'startup' });
    await h.emit('input', userInput('go'));
    const result: any = await h.emit('tool_call', { toolName: 'guild_start', input: {} });
    assert.equal(result.block, true);
    assert.equal(h.aborted(), 1);
  });

  it('counts changed lines and new files from edit and write', async () => {
    const cwd = project({ limits: { changedLines: 1000, newFiles: 2 } });
    writeFileSync(join(cwd, 'existing.ts'), 'old\n');
    const h = harness(cwd, 'Stop and let me decide');
    await h.emit('session_start', { reason: 'startup' });
    await h.emit('input', userInput('go'));
    await h.emit('tool_call', {
      toolName: 'edit',
      input: { path: 'existing.ts', edits: [{ oldText: 'a\nb', newText: 'a\nb\nc' }] },
    });
    await h.emit('tool_call', {
      toolName: 'write',
      input: { path: 'existing.ts', content: 'x\ny' },
    });
    await h.emit('tool_call', { toolName: 'write', input: { path: 'new-one.ts', content: 'x' } });
    assert.equal(h.prompts.length, 0);
    const result: any = await h.emit('tool_call', {
      toolName: 'write',
      input: { path: 'new-two.ts', content: 'x' },
    });
    assert.equal(result.block, true);
    assert.match(h.prompts[0], /changed lines: 7 \/ 1000/);
    assert.match(h.prompts[0], /new files: 2 \/ 2/);
  });

  it('starts a fresh turn budget on each real user message, not on steering or extension input', async () => {
    const h = harness(project({ limits: { modelCalls: 2 } }), 'Stop and let me decide');
    await h.emit('session_start', { reason: 'startup' });
    await h.emit('input', userInput('first'));
    await h.emit('message_end', assistant(0));
    await h.emit('input', { text: 'nudge', source: 'interactive', streamingBehavior: 'steer' });
    await h.emit('input', { text: 'auto', source: 'extension' });
    await h.emit('message_end', assistant(0));
    assert.equal(
      ((await h.emit('tool_call', { toolName: 'bash', input: {} })) as any)?.block,
      true,
    );
    await h.emit('input', userInput('second'));
    await h.emit('message_end', assistant(0));
    assert.equal(await h.emit('tool_call', { toolName: 'bash', input: {} }), undefined);
  });

  it('restores usage after a reload and can be paused for the session', async () => {
    const h = harness(project({ limits: { modelCalls: 2 } }), 'Stop and let me decide');
    await h.emit('session_start', { reason: 'startup' });
    await h.emit('input', userInput('go'));
    await h.emit('message_end', assistant(0));
    await h.emit('message_end', assistant(0));
    await h.emit('agent_end', { messages: [] });
    await h.emit('session_start', { reason: 'reload' });
    assert.equal(
      ((await h.emit('tool_call', { toolName: 'bash', input: {} })) as any)?.block,
      true,
    );
    await h.commands.get('compass')!.handler('off', h.ctx);
    assert.equal(await h.emit('tool_call', { toolName: 'bash', input: {} }), undefined);
    assert.equal(h.entries.at(-1)?.customType, STATE_ENTRY);
  });

  it('warns about a bad config and keeps the default limits', async () => {
    const h = harness(project({ limits: { modelCalls: -1, bogus: 1 }, extra: true }));
    await h.emit('session_start', { reason: 'startup' });
    assert.match(h.notes[0], /limits\.modelCalls must be a number/);
    assert.match(h.notes[0], /unknown limit "bogus"/);
    assert.match(h.notes[0], /unknown field "extra"/);
    const status = String(await h.commands.get('compass')!.handler('status', h.ctx));
    assert.match(status, /model calls: 0 \/ 150/);
  });
});
