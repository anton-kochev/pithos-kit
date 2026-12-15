import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { visibleWidth } from '@earendil-works/pi-tui';
import { GuildRunTracker, taskPreview } from '../src/visibility';

describe('Guild member run visibility', () => {
  it('prefers canonical identity and distinguishes queued from running without exposing run internals', () => {
    const tracker = new GuildRunTracker();
    const queuedRun = {
      id: 'run-1',
      role: 'architect' as const,
      profile: 'dotnet' as const,
      phase: 'queued' as const,
      member: 'dotnet-architect' as const,
      startedAt: 1_000,
      task: 'Inspect task · queued',
      model: 'do-not-show-this-model',
      tools: ['read'],
    };
    tracker.start(queuedRun);
    tracker.start({
      id: 'run-2',
      role: 'coder',
      profile: 'angular',
      phase: 'queued',
      startedAt: 2_000,
    });
    tracker.update('run-1', { turns: 2 });
    tracker.update('run-2', { phase: 'running' });

    const lines = tracker.formatLines(6_000);

    assert.deepEqual(lines, [
      'Guild · 1 occupied · 1 queued',
      '• architect/dotnet • queued #1 • 5s\t↻ 2',
      '• coder/angular • running #2 • 4s\t↻ 0',
    ]);
    assert.doesNotMatch(lines.join('\n'), /do-not-show|\bread\b/);
  });

  it("appends compact token counts only to the reporting run's row", () => {
    const tracker = new GuildRunTracker();
    tracker.start({ id: 'one', member: 'first', startedAt: 0, turns: 1 });
    tracker.start({ id: 'two', member: 'second', startedAt: 0 });

    for (const [tokens, label] of [
      [48_000, '48k'],
      [0, '0'],
      [512, '512'],
      [1_500_000, '1.5M'],
    ] as const) {
      tracker.update('one', { contextUsage: { tokens } });
      assert.deepEqual(tracker.formatLines(0).slice(1), [
        `• first • running #1 • 0s • Ctx: ${label}\t↻ 1`,
        '• second • running #2 • 0s\t↻ 0',
      ]);
    }
  });

  it('replaces the prior reading with a rounded percentage only for a positive window', () => {
    const tracker = new GuildRunTracker();
    tracker.start({ id: 'one', member: 'first', startedAt: 0 });
    const row = (ctx: string) => tracker.formatLines(0)[1].replace('\t', ` • Ctx: ${ctx}\t`);
    const before = row('');
    tracker.update('one', { contextUsage: { tokens: 64_000 } });
    tracker.update('one', { contextUsage: { tokens: 47_900, contextWindow: 200_000 } });
    assert.equal(tracker.formatLines(0)[1], before.replace(' • Ctx: ', ' • Ctx: 24%'));

    tracker.update('one', { contextUsage: { tokens: 0, contextWindow: 200_000 } });
    assert.equal(tracker.formatLines(0)[1], before.replace(' • Ctx: ', ' • Ctx: 0%'));
    tracker.update('one', { contextUsage: { tokens: 48_000, contextWindow: 0 } });
    assert.equal(tracker.formatLines(0)[1], before.replace(' • Ctx: ', ' • Ctx: 48k'));
  });

  it('preserves a sample on turn and phase updates but hides it on explicit clear', () => {
    const tracker = new GuildRunTracker();
    tracker.start({ id: 'one', member: 'first', startedAt: 0 });
    tracker.update('one', { contextUsage: { tokens: 48_000 } });
    tracker.update('one', { turns: 2 });
    tracker.update('one', { phase: 'waiting' });
    assert.equal(tracker.formatLines(0)[1], '• first • waiting #1 • 0s • Ctx: 48k\t↻ 2');

    tracker.update('one', { contextUsage: undefined });
    assert.equal(tracker.formatLines(0)[1], '• first • waiting #1 • 0s\t↻ 2');
  });

  it('puts turns, output tokens and cost after the tab, hiding what is not reported', () => {
    const tracker = new GuildRunTracker();
    tracker.start({ id: 'one', member: 'first', startedAt: 0 });
    const usage = () => tracker.formatLines(0)[1].split('\t')[1];
    tracker.update('one', { turns: 10, output: 0, cost: 0 });
    assert.equal(usage(), '↻ 10');
    tracker.update('one', { output: 184_300 });
    assert.equal(usage(), '↻ 10 • ↓ 184k tokens');
    tracker.update('one', { cost: 0.4249 });
    assert.equal(usage(), '↻ 10 • ↓ 184k tokens · $0.42');
    // Totals only grow: unknown, invalid or lower readings never erase what was reported.
    tracker.update('one', { turns: NaN, output: 0.5, cost: -1 });
    assert.equal(usage(), '↻ 10 • ↓ 184k tokens · $0.42');
    tracker.update('one', { turns: 3, output: 0, cost: 0.004 });
    assert.equal(usage(), '↻ 10 • ↓ 184k tokens · $0.42');
  });

  it('formats edge amounts, subscription costs and runs that have not started', () => {
    const tracker = new GuildRunTracker();
    tracker.start({
      id: 'q',
      role: 'explorer',
      profile: 'typescript',
      phase: 'queued',
      startedAt: 0,
    });
    tracker.start({
      id: 's',
      role: 'explorer',
      profile: 'typescript',
      phase: 'running',
      startedAt: 0,
      subscription: true,
    });
    const row = (index: number) => tracker.formatLines(0)[index];
    assert.doesNotMatch(row(1), /\t|↻/, 'a queued run has no usage yet');
    tracker.update('s', { turns: 2, cost: 0.004 });
    assert.equal(row(2).split('\t')[1], '↻ 2 • <$0.01 (sub)');
    tracker.update('s', { output: 1 });
    assert.equal(row(2).split('\t')[1], '↻ 2 • ↓ 1 token · <$0.01 (sub)');
  });

  it('does not present an invalid token count as known usage', () => {
    const tracker = new GuildRunTracker();
    tracker.start({ id: 'one', member: 'first', startedAt: 0 });
    for (const tokens of [NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      tracker.update('one', { contextUsage: { tokens, contextWindow: 200_000 } });
      assert.doesNotMatch(tracker.formatLines(0)[1], /Ctx:/);
    }
  });

  it('formats long elapsed times as readable units', () => {
    const tracker = new GuildRunTracker();
    tracker.start({
      id: 'long-run',
      role: 'coder',
      profile: 'angular',
      phase: 'running',
      startedAt: 2_000,
    });

    const text = tracker.formatLines(2_980_000).join('\n');

    assert.match(text, /coder\/angular.*49m 38s/);
    assert.doesNotMatch(text, /2978s/);
  });

  it('renders legacy member-only inputs and removes finished runs from active-only state', () => {
    const tracker = new GuildRunTracker();
    const base = {
      startedAt: 0,
    };
    tracker.start({ ...base, id: 'one', member: 'dotnet-architect' });
    tracker.start({ ...base, id: 'two', member: 'frontend-architect' });

    tracker.finish('one');
    assert.equal(tracker.size, 1);
    assert.doesNotMatch(tracker.formatLines(1_000).join('\n'), /dotnet-architect|recent|completed/);
    assert.match(tracker.formatLines(1_000).join('\n'), /• frontend-architect/);

    tracker.finish('two');
    assert.equal(tracker.size, 0);
    assert.deepEqual(tracker.formatLines(2_000), []);

    tracker.start({ ...base, id: 'three', member: 'dotnet-architect', startedAt: 3_000 });
    assert.match(tracker.formatLines(4_000)[0], /^Guild · 1 occupied$/);
    assert.doesNotMatch(
      tracker.formatLines(4_000).join('\n'),
      /frontend-architect|recent|completed/,
    );
  });
});

it('sanitizes and bounds previews without changing the original task', () => {
  const tracker = new GuildRunTracker();
  const task = '\x1b[31mInspect\x1b[0m\n\t' + '界'.repeat(100) + '\x00\x07';
  const run = {
    id: 'preview',
    role: 'coder' as const,
    profile: 'typescript' as const,
    phase: 'queued' as const,
    startedAt: 0,
    task,
  };
  tracker.start(run);
  const preview = taskPreview(task)!;
  assert.equal(run.task, task);
  assert.match(preview, /^Inspect 界/);
  assert.match(preview, /…$/);
  assert.ok(visibleWidth(preview) <= 80);
  assert.doesNotMatch(preview, /[\x00-\x1f\x7f-\x9f]/);
});

it('counts occupied waiting and stopping slots separately from queued rows with distinct IDs', () => {
  const tracker = new GuildRunTracker();
  for (const [index, phase] of (
    ['running', 'waiting', 'stopping', ...Array(8).fill('queued')] as const
  ).entries()) {
    tracker.start({
      id: `run-${index}`,
      role: 'coder',
      profile: 'typescript',
      startedAt: 0,
      phase,
    });
  }
  const lines = tracker.formatLines(0);
  assert.equal(lines[0], 'Guild · 3 occupied · 8 queued · 1 waiting · 1 stopping');
  assert.equal(lines.length, 12);
  for (let index = 0; index < 11; index++)
    assert.ok(lines[index + 1].includes(` #${index + 1} • `));
  tracker.update('run-1', { phase: 'running' });
  assert.equal(tracker.formatLines(0)[0], 'Guild · 3 occupied · 8 queued · 1 stopping');
});
