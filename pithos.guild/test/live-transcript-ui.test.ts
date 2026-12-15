import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { LiveTranscriptStore } from '../src/live-transcript.ts';
import { homedir } from 'node:os';
import {
  createLiveTranscriptInspector,
  displayPath,
  latestActivity,
  reasoningTitle,
} from '../src/live-transcript-ui.ts';
const theme = { fg: (_: string, text: string) => text } as any;
// Layout-independent content assertion: ignore only the card's framing/padding.
const rowText = (row: string) =>
  stripTerminalSequences(row)
    .replace(/^[│╭╰] ?/, '')
    .replace(/[│╮╯]$/, '')
    .trimEnd();
const seek = (ui: ReturnType<typeof createLiveTranscriptInspector>, text: string, width = 80) => {
  ui.handleInput('\x1b[H');
  for (let i = 0; i < 100; i++) {
    if (rowText(ui.render(width)[1]) === text) return;
    ui.handleInput('tui.select.down');
  }
  assert.fail(`Missing scroll anchor: ${text}`);
};
const keys = { matches: (data: string, binding: string) => data === binding };
const start = (store: LiveTranscriptStore, id: string) =>
  store.start({
    id,
    role: 'coder',
    profile: 'typescript',
    task: `Task ${id}`,
    phase: 'queued',
    startedAt: 0,
  });
it('keeps selected IDs through completion and eviction, then backs out without child cancellation', () => {
  const store = new LiveTranscriptStore({ maxRecentRuns: 1 });
  start(store, 'a');
  start(store, 'b');
  let closed = 0;
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 20 } },
    theme,
    keys,
    () => closed++,
  );
  ui.handleInput('tui.select.down');
  ui.handleInput('tui.select.confirm');
  assert.match(ui.render(80).join('\n'), /Task b/);
  store.finish('b', 'failed', 'failure detail');
  assert.match(ui.render(80).join('\n'), /failed/);
  assert.match(ui.render(80).join('\n'), /failure detail/);
  store.finish('a', 'completed');
  assert.match(ui.render(80).join('\n'), /unavailable/);
  ui.handleInput('tui.select.cancel');
  assert.equal(closed, 0);
  assert.match(ui.render(80).join('\n'), /b.*unavailable/);
  ui.handleInput('tui.select.cancel');
  assert.equal(closed, 1);
  ui.handleInput('tui.select.cancel');
  assert.equal(closed, 1);
  assert.deepEqual(ui.render(80), []);
});
it('wraps plain text/tools within responsive height and preserves manual scroll until End', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  const emit = (text: string) =>
    store.ingest('a', {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    });
  emit(Array.from({ length: 30 }, (_, i) => `line ${i} 中文👨‍👩‍👧‍👦`).join('\n'));
  const tui = { requestRender() {}, terminal: { rows: 12 } };
  const ui = createLiveTranscriptInspector(store, tui, theme, keys, () => {});
  ui.handleInput('tui.select.confirm');
  ui.handleInput('\t');
  let lines = ui.render(40);
  assert.ok(lines.length <= 10);
  assert.match(lines.join('\n'), /line 29/);
  ui.handleInput('\x1b[H');
  lines = ui.render(40);
  assert.match(lines.join('\n'), /line 0/);
  assert.match(lines.at(-1)!, /↓ \d+ lines below/);
  emit(Array.from({ length: 35 }, (_, i) => `line ${i} 中文`).join('\n'));
  assert.match(ui.render(40).join('\n'), /line 0/);
  assert.doesNotMatch(ui.render(40).join('\n'), /line 34/);
  ui.handleInput('\x1b[F');
  assert.match(ui.render(40).join('\n'), /line 34/);
  store.ingest('a', {
    type: 'tool_execution_start',
    toolCallId: 't',
    toolName: 'read',
    args: { path: 'safe' },
  });
  store.ingest('a', {
    type: 'tool_execution_end',
    toolCallId: 't',
    result: { content: [{ type: 'text', text: 'result\x1b[31m\x07' }] },
  });
  assert.match(ui.render(80).join('\n'), /read.*completed/);
  assert.match(ui.render(80).join('\n'), /path.*safe/);
  for (const rows of [1, 2, 3, 6, 12])
    for (const width of [0, 1, 2, 5, 20]) {
      tui.terminal.rows = rows;
      const output = ui.render(width);
      assert.ok(output.length <= Math.max(1, rows - 2));
      assert.ok(output.every((line) => visibleWidth(line) <= width));
    }
  ui.dispose();
});
it('coalesces updates to at most ten renders/second and removes subscription/timer on close', async () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  let renders = 0;
  let closes = 0;
  let subscriptions = 0;
  const subscribe = store.subscribe.bind(store);
  store.subscribe = (listener) => {
    subscriptions++;
    const off = subscribe(listener);
    return () => {
      subscriptions--;
      off();
    };
  };
  const ui = createLiveTranscriptInspector(
    store,
    {
      requestRender() {
        renders++;
      },
      terminal: { rows: 20 },
    },
    theme,
    keys,
    () => closes++,
  );
  for (let i = 0; i < 100; i++) store.updatePhase('a', 'running');
  assert.equal(renders, 0);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(renders, 1);
  store.finish('a', 'completed');
  ui.close();
  ui.close();
  assert.equal(subscriptions, 0);
  assert.equal(closes, 1);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(renders, 1);
  ui.handleInput('tui.select.confirm');
  assert.equal(renders, 1);
});
it('selects fullscreen mouse rows by rendered ID, including a scrolled roster', () => {
  const store = new LiveTranscriptStore();
  for (let i = 0; i < 12; i++) start(store, `id-${i}`);
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 10 } },
    theme,
    keys,
    () => {},
    'id-10',
  );
  const lines = ui.render(80);
  const row = lines.findIndex((line) => line.includes('id-10'));
  assert.ok(row > 0);
  const event = { type: 'click', button: 'left', x: 2, y: row } as any;
  assert.deepEqual(ui.handleMouse!(event), { handled: true, focus: true, render: false });
  ui.handleInput('tui.select.confirm');
  assert.match(ui.render(80).join('\n'), /Task id-10/);
  ui.close();
});
it('roster distinguishes same-role tasks with sanitized bounded previews before long IDs', () => {
  const store = new LiveTranscriptStore();
  for (const [id, task] of [
    ['a'.repeat(100), 'First\n\x1b[31m task\x07'],
    ['b'.repeat(100), 'Second 中文 task ' + '界'.repeat(100)],
  ]) {
    store.start({ id, role: 'coder', profile: 'typescript', task, phase: 'running', startedAt: 0 });
  }
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 10 } },
    theme,
    keys,
    () => {},
  );
  const lines = ui.render(120);
  const text = lines.join('\n');
  assert.match(text, /First task/);
  assert.match(text, /Second 中文 task/);
  assert.doesNotMatch(text, /\x1b\[31m|\x07|a{30}|b{30}/);
  assert.ok(lines.every((line) => visibleWidth(line) <= 120));
  ui.handleMouse!({ type: 'click', button: 'left', x: 2, y: 2 } as any);
  ui.handleInput('tui.select.confirm');
  assert.match(ui.render(80).join('\n'), /Second 中文 task/);
  ui.dispose();
});
it('roster reserves omission/truncation notices with no selected run and keeps click IDs exact', () => {
  const empty = new LiveTranscriptStore({ maxRecentRuns: 0 });
  start(empty, 'gone');
  empty.finish('gone', 'completed');
  const tui = { requestRender() {}, terminal: { rows: 8 } };
  const ui = createLiveTranscriptInspector(empty, tui, theme, keys, () => {});
  assert.match(ui.render(80).join('\n'), /1 runs omitted\/evicted/);
  ui.dispose();
  const store = new LiveTranscriptStore({ maxEntries: 0 });
  start(store, 'first');
  start(store, 'second');
  store.ingest('first', {
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'omitted' }] },
  });
  const roster = createLiveTranscriptInspector(store, tui, theme, keys, () => {});
  let lines = roster.render(100);
  assert.match(lines.join('\n'), /1 transcripts truncated/);
  const row = lines.findIndex((line) => line.includes('second'));
  assert.ok(row > 0);
  roster.handleMouse!({ type: 'click', button: 'left', x: 0, y: row } as any);
  roster.handleInput('tui.select.confirm');
  assert.match(roster.render(100).join('\n'), /Task second/);
  roster.handleInput('tui.select.cancel');
  for (const rows of [1, 2, 3, 4, 5, 8]) {
    tui.terminal.rows = rows;
    lines = roster.render(100);
    assert.ok(lines.length <= Math.max(1, rows - 2));
    assert.match(lines.join('\n'), /truncated/);
    assert.match(lines.at(-1)!, /Esc/);
    for (const width of [0, 1, 2, 5, 20])
      assert.ok(roster.render(width).every((line) => visibleWidth(line) <= width));
  }
  roster.dispose();
});

const append = (store: LiveTranscriptStore, text: string) => {
  store.ingest('a', { type: 'message_start', message: { role: 'assistant' } });
  store.ingest('a', {
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
};
it('counts the lines below a scrolled view and resumes live at the end', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  append(store, Array.from({ length: 20 }, (_, i) => `row ${i}`).join('\n'));
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 8 } },
    theme,
    keys,
    () => {},
    'a',
    true,
  );
  ui.handleInput('\t');
  ui.render(80);
  assert.match(rowText(ui.render(80).at(-1)!), /^live/);
  ui.handleInput('tui.select.up');
  assert.match(ui.render(80).at(-1)!, /↓ 1 line below/);
  ui.handleInput('tui.select.up');
  assert.match(ui.render(80).at(-1)!, /↓ 2 lines below/);
  // New output while scrolled back grows the count instead of moving the view:
  // a spacer, the Assistant header and the text.
  append(store, 'fresh');
  assert.match(ui.render(80).at(-1)!, /↓ 5 lines below/);
  for (let i = 0; i < 5; i++) ui.handleInput('tui.select.down');
  assert.match(rowText(ui.render(80).at(-1)!), /^live/);
  append(store, 'newest');
  assert.match(ui.render(80).join('\n'), /newest/);
  ui.dispose();
});
it('paused anchor survives preceding entry eviction', () => {
  const store = new LiveTranscriptStore({ maxEntries: 3 });
  start(store, 'a');
  append(store, 'earlier');
  append(store, 'anchor\nsecond\nthird\nfourth\nfifth');
  append(store, 'later');
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 6 } },
    theme,
    keys,
    () => {},
    'a',
    true,
  );
  ui.handleInput('\t');
  ui.render(80);
  ui.handleInput('\x1b[H');
  ui.render(80);
  seek(ui, 'anchor');
  assert.equal(rowText(ui.render(80)[1]), 'anchor');
  append(store, 'newest');
  assert.equal(rowText(ui.render(80)[1]), 'anchor');
  assert.match(ui.render(80).at(-1)!, /↓ \d+ lines? below/);
  ui.dispose();
});
it('paused anchor survives logical line and character rewrapping', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  append(
    store,
    'prefix'.repeat(8) + '\n' + 'abcdefghijklmnopqrstuvwx' + '\ntail\ntail\ntail\ntail',
  );
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 6 } },
    theme,
    keys,
    () => {},
    'a',
    true,
  );
  ui.handleInput('\t');
  seek(ui, 'mnopqrstuvwx', 16);
  assert.equal(rowText(ui.render(16)[1]), 'mnopqrstuvwx');
  assert.equal(rowText(ui.render(10)[1]), 'mnopqr');
  assert.equal(rowText(ui.render(28)[1]), 'abcdefghijklmnopqrstuvwx');
  assert.equal(rowText(ui.render(10)[1]), 'mnopqr');
  ui.dispose();
});
it('evicted paused anchor reports loss at remaining start until End resumes live', () => {
  const store = new LiveTranscriptStore({ maxEntries: 2 });
  start(store, 'a');
  append(store, 'old\nold2\nold3');
  append(store, 'remaining\nremaining2\nremaining3');
  const tui = { requestRender() {}, terminal: { rows: 6 } };
  const ui = createLiveTranscriptInspector(store, tui, theme, keys, () => {}, 'a', true);
  ui.handleInput('\t');
  seek(ui, 'old', 100);
  assert.equal(rowText(ui.render(100)[1]), 'old');
  append(store, 'new\nnew2\nnew3');
  let lines = ui.render(100);
  assert.equal(rowText(lines[1]), 'Run ID: a');
  assert.match(lines.join('\n'), /Assistant/);
  assert.match(lines.at(-1)!, /anchor evicted.*remaining start/);
  assert.doesNotMatch(lines.at(-1)!, /below/);
  assert.match(ui.render(100).at(-1)!, /anchor evicted/);
  for (const rows of [1, 2, 3, 4, 6])
    for (const width of [1, 2, 5, 20, 100]) {
      tui.terminal.rows = rows;
      lines = ui.render(width);
      assert.ok(lines.length <= Math.max(1, rows - 2));
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
      if (width === 100) assert.match(lines.at(-1)!, /anchor evicted/);
    }
  tui.terminal.rows = 6;
  ui.handleInput('\x1b[F');
  lines = ui.render(100);
  assert.match(rowText(lines.at(-1)!), /^live/);
  assert.match(lines.join('\n'), /new3/);
  append(store, 'latest\nlatest2\nlatest3');
  assert.match(ui.render(100).join('\n'), /latest3/);
  ui.dispose();
});
it('captures pause against the last rendered content before an intervening eviction and resets on selection', () => {
  const store = new LiveTranscriptStore({ maxEntries: 3 });
  start(store, 'a');
  start(store, 'b');
  append(store, 'earlier');
  append(store, 'anchor\nsecond\nthird');
  append(store, 'later');
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 6 } },
    theme,
    keys,
    () => {},
    'a',
    true,
  );
  ui.handleInput('\t');
  seek(ui, 'Assistant');
  // Move to the second entry's text using its last displayed layout.
  for (let i = 0; i < 3; i++) {
    ui.handleInput('tui.select.down');
    ui.render(80);
  }
  ui.handleInput('tui.select.down'); // No render before the store update.
  append(store, 'newest');
  assert.equal(rowText(ui.render(80)[1]), 'anchor');
  ui.handleInput('tui.select.cancel');
  ui.handleInput('tui.select.down');
  ui.handleInput('tui.select.confirm');
  assert.match(rowText(ui.render(80).at(-1)!), /^live/);
  assert.match(ui.render(80)[0], /coder\/typescript/);
  ui.dispose();
});

it('renders an opaque padded bounded Guild inspector with short title and plain hierarchical data', () => {
  const store = new LiveTranscriptStore();
  store.start({
    id: 'a',
    role: 'coder',
    profile: 'typescript',
    task: 'LONG_TASK ' + '界'.repeat(200),
    phase: 'running',
    startedAt: 0,
  });
  append(store, 'Assistant text\n\n中文 👨‍👩‍👧‍👦');
  store.ingest('a', {
    type: 'tool_execution_start',
    toolCallId: 't',
    toolName: 'read',
    args: { path: 'safe' },
  });
  store.ingest('a', {
    type: 'tool_execution_end',
    toolCallId: 't',
    result: {
      content: [{ type: 'text', text: '# not markdown\n\x1b]52;c;SECRET\x07safe output' }],
    },
  });
  const tui = { requestRender() {}, terminal: { rows: 24 } };
  const ui = createLiveTranscriptInspector(store, tui, theme, keys, () => {}, 'a', true);
  ui.handleInput('\t');
  const lines = ui.render(400);
  assert.equal(visibleWidth(lines[0]), 108);
  assert.match(lines[0], /╭.*Guild.*coder\/typescript.*running.*╮/);
  assert.doesNotMatch(lines[0], /LONG_TASK/);
  assert.match(lines[1], /Task · LONG_TASK/);
  assert.match(lines.join('\n'), /Assistant\n|Assistant .*│/);
  assert.match(lines.join('\n'), /Tool · read · completed/);
  assert.match(lines.join('\n'), /Input ·/);
  assert.match(lines.join('\n'), /Output ·/);
  assert.doesNotMatch(lines.join('\n'), /SECRET/);
  assert.ok(
    lines.every((line) => line.startsWith('\x1b[48;2;45;37;56m') && visibleWidth(line) === 108),
  );
  assert.ok(
    lines.some((line) => /│ +│/.test(line)),
    'blank rows are also padded and opaque',
  );
  for (const rows of [1, 2, 3, 4, 6, 10, 24])
    for (const width of [1, 2, 4, 5, 9, 20, 108, 400]) {
      tui.terminal.rows = rows;
      const output = ui.render(width);
      assert.ok(output.length <= Math.max(1, rows - 2));
      assert.ok(output.every((line) => visibleWidth(line) <= Math.min(width, 108)));
      assert.ok(output.every((line) => line.startsWith('\x1b[48;2;45;37;56m')));
    }
  ui.dispose();
});
it('labels assistant and ordinary tool input/output separately from an internal submission', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  append(store, 'hello');
  store.ingest('a', {
    type: 'tool_execution_start',
    toolCallId: 't',
    toolName: 'read',
    args: { path: 'safe' },
  });
  store.ingest('a', {
    type: 'tool_execution_end',
    toolCallId: 't',
    result: { content: [{ type: 'text', text: 'done' }] },
  });
  store.ingest('a', {
    type: 'tool_execution_end',
    toolCallId: 'r',
    toolName: 'guild_submit_result',
    result: { details: { summary: 'Fixed card' } },
  });
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 24 } },
    theme,
    keys,
    () => {},
    'a',
    true,
  );
  ui.handleInput('\t');
  const text = ui.render(108).join('\n');
  assert.match(text, /Assistant/);
  assert.match(text, /Tool · read/);
  assert.match(text, /Input ·/);
  assert.match(text, /Output ·/);
  assert.match(text, /Submission/);
  assert.match(text, /Report submitted/);
  assert.doesNotMatch(text, /guild_submit_result.*completed/);
  ui.dispose();
});
it('preserves narrow Unicode tool output as sanitized plain text rather than markdown', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  const text = '中文界中文界中文界中文界';
  store.ingest('a', {
    type: 'tool_execution_end',
    toolCallId: 't',
    toolName: 'read',
    result: { content: [{ type: 'text', text: text + '\x1b]52;c;secret\x07' }] },
  });
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 26 } },
    theme,
    keys,
    () => {},
    'a',
    true,
  );
  ui.handleInput('\t');
  const lines = ui.render(12);
  assert.ok(lines.every((line) => visibleWidth(line) === 12));
  assert.equal(
    lines
      .map(rowText)
      .join('')
      .replace(/[^中文界]/g, ''),
    text,
  );
  assert.doesNotMatch(lines.join('\n'), /secret/);
  ui.dispose();
});
it('keeps the back control visible on a narrow terminal even after anchor eviction', () => {
  const store = new LiveTranscriptStore({ maxEntries: 1 });
  start(store, 'a');
  append(store, 'old\nold2\nold3');
  const tui = { requestRender() {}, terminal: { rows: 6 } };
  const ui = createLiveTranscriptInspector(store, tui, theme, keys, () => {}, 'a', true);
  ui.handleInput('\t');
  seek(ui, 'old');
  append(store, 'new\nnew2\nnew3');
  ui.render(80);
  for (const rows of [3, 4, 6, 12]) {
    tui.terminal.rows = rows;
    assert.match(rowText(ui.render(20).at(-1)!), /Esc back/);
  }
  ui.dispose();
});

it('uses semantic activity colors and readable task labels with real ANSI themes without leaking child escapes', async () => {
  const { loadThemeFromPath } =
    await import('../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js');
  for (const name of ['light', 'dark'])
    for (const mode of ['truecolor', '256color'] as const) {
      const realTheme = loadThemeFromPath(
        new URL(
          `../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/${name}.json`,
          import.meta.url,
        ).pathname,
        mode,
      );
      const store = new LiveTranscriptStore();
      start(store, 'a');
      store.updatePhase('a', 'running');
      for (const [id, status] of [
        ['done', 'completed'],
        ['bad', 'failed'],
        ['busy', 'running'],
      ]) {
        store.ingest('a', {
          type: 'tool_execution_start',
          toolCallId: id,
          toolName: 'read',
          args: { path: id + '\x1b]52;c;SECRET\x07' },
        });
        if (status !== 'running')
          store.ingest('a', {
            type: 'tool_execution_end',
            toolCallId: id,
            isError: status === 'failed',
            result: { content: [{ type: 'text', text: 'output' }] },
          });
      }
      store.ingest('a', {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'pending', name: 'read', arguments: { path: 'later' } },
          ],
        },
      });
      const ui = createLiveTranscriptInspector(
        store,
        { requestRender() {}, terminal: { rows: 26 } },
        realTheme,
        keys,
        () => {},
        'a',
        true,
      );
      const output = ui.render(108).join('\n');
      for (const [color, label] of [
        ['success', '✓ Read done.'],
        ['error', '✗ Failed to read bad.'],
        ['warning', '→ Reading busy.'],
        ['muted', '○ Requested: Read later.'],
      ] as const) {
        assert.ok(
          output.includes(realTheme.fg(color, label)),
          `${name}/${mode}: ${color} ${label}`,
        );
      }
      assert.ok(
        output.includes(realTheme.fg('accent', 'Task · ') + realTheme.fg('text', 'Task a')),
      );
      assert.doesNotMatch(output, /SECRET|\x1b\]|\x07/);
      assert.ok(ui.render(20).every((line) => visibleWidth(line) <= 20));
      store.updatePhase('a', 'queued');
      assert.ok(
        ui
          .render(108)
          .join('\n')
          .includes(realTheme.fg('muted', '○ Queued; no child execution yet')),
      );
      ui.dispose();
    }
});

for (const rows of [20, 6])
  it(`pages contiguous numbered history in both directions with pinned work at ${rows} rows`, () => {
    const store = new LiveTranscriptStore();
    start(store, 'a');
    store.updatePhase('a', 'running');
    for (let i = 0; i < 80; i++) append(store, `history-${i}`);
    for (const id of ['one', 'two', 'three'])
      store.ingest('a', {
        type: 'tool_execution_start',
        toolCallId: id,
        toolName: 'read',
        args: { path: id },
      });
    const ui = createLiveTranscriptInspector(
      store,
      { requestRender() {}, terminal: { rows } },
      theme,
      keys,
      () => {},
      'a',
      true,
    );
    const history = () =>
      [
        ...ui
          .render(100)
          .join('\n')
          .matchAll(/\bhistory-(\d+)/g),
      ].map((match) => Number(match[1]));
    try {
      ui.render(100);
      ui.handleInput('\x1b[H');
      const first = history();
      assert.equal(first[0], 0);
      assert.ok(first.length > 0);
      const pages = [first];
      for (let i = 0; i < 3; i++) {
        ui.handleInput('tui.select.pageDown');
        const next = history();
        assert.equal(next[0], pages.at(-1)!.at(-1)! + 1, 'PageDown must not skip history');
        pages.push(next);
      }
      for (let i = pages.length - 2; i >= 0; i--) {
        ui.handleInput('tui.select.pageUp');
        assert.deepEqual(history(), pages[i], 'PageUp must restore the preceding page');
      }
    } finally {
      ui.dispose();
      store.dispose();
    }
  });

it('identifies opaque shell commands throughout their lifecycle with bounded safe previews and raw recovery', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  store.updatePhase('a', 'running');
  const command = 'custom-check\n--flag\t' + 'x'.repeat(100) + ' RAW_TAIL\x1b]52;c;SECRET\x07';
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 26 } },
    theme,
    keys,
    () => {},
    'a',
    true,
  );
  try {
    store.ingest('a', {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'cmd', name: 'bash', arguments: { command } }],
      },
    });
    assert.match(ui.render(108).join('\n'), /Requested: Run shell command: custom-check --flag/);
    store.ingest('a', {
      type: 'tool_execution_start',
      toolCallId: 'cmd',
      toolName: 'bash',
      args: { command },
    });
    assert.match(ui.render(108).join('\n'), /Running shell command: custom-check --flag/);
    store.ingest('a', {
      type: 'tool_execution_end',
      toolCallId: 'cmd',
      isError: true,
      result: { content: [] },
    });
    assert.match(ui.render(108).join('\n'), /Failed to run shell command: custom-check --flag/);
    store.ingest('a', {
      type: 'tool_execution_start',
      toolCallId: 'ok',
      toolName: 'bash',
      args: { command },
    });
    store.ingest('a', { type: 'tool_execution_end', toolCallId: 'ok', result: { content: [] } });
    const activity = ui.render(108).join('\n');
    assert.match(activity, /Finished shell command: custom-check --flag/);
    assert.match(activity, /…/);
    assert.doesNotMatch(activity, /RAW_TAIL|SECRET|tests passed|\x1b\]/);
    ui.handleInput('\t');
    ui.handleInput('\x1b[H');
    assert.match(ui.render(108).join('\n'), /RAW_TAIL/);
  } finally {
    ui.dispose();
    store.dispose();
  }
});

it('distinguishes read sections by valid offset and limit without inventing an end line', () => {
  for (const [range, label] of [
    [{ offset: 10, limit: 20 }, 'lines 10–29'],
    [{ limit: 5 }, 'lines 1–5'],
    [{ offset: 30 }, 'from line 30'],
    [{ offset: 0, limit: -1 }, undefined],
  ] as const) {
    const store = new LiveTranscriptStore();
    start(store, 'a');
    store.updatePhase('a', 'running');
    const ui = createLiveTranscriptInspector(
      store,
      { requestRender() {}, terminal: { rows: 20 } },
      theme,
      keys,
      () => {},
      'a',
      true,
    );
    try {
      store.ingest('a', {
        type: 'tool_execution_start',
        toolCallId: 'read',
        toolName: 'read',
        args: { path: 'README.md', ...range },
      });
      assert.ok(
        ui
          .render(108)
          .join('\n')
          .includes(`Reading README.md${label ? ` (${label})` : ''}.`),
      );
      store.ingest('a', {
        type: 'tool_execution_end',
        toolCallId: 'read',
        result: { content: [] },
      });
      assert.ok(
        ui
          .render(108)
          .join('\n')
          .includes(`Read README.md${label ? ` (${label})` : ''}.`),
      );
    } finally {
      ui.dispose();
      store.dispose();
    }
  }
});

it('summarizes the latest tool action for the collapsed panel without claiming queued work', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  assert.equal(latestActivity(undefined), undefined);
  assert.equal(latestActivity(store.get('a')), undefined, 'queued runs have no activity row');
  store.updatePhase('a', 'running');
  assert.deepEqual(latestActivity(store.get('a')), {
    text: '→ Awaiting child events',
    color: 'muted',
  });
  store.ingest('a', {
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'thinking out loud' }] },
  });
  assert.deepEqual(
    latestActivity(store.get('a')),
    { text: '→ Awaiting next activity', color: 'muted' },
    'assistant text is not an action',
  );
  store.ingest('a', {
    type: 'tool_execution_start',
    toolCallId: 'r1',
    toolName: 'read',
    args: { path: 'src/a.ts' },
  });
  store.ingest('a', {
    type: 'tool_execution_start',
    toolCallId: 'r2',
    toolName: 'edit',
    args: { path: 'src/b.ts' },
  });
  store.ingest('a', {
    type: 'tool_execution_end',
    toolCallId: 'r2',
    toolName: 'edit',
    result: { content: [] },
  });
  // A still-running tool beats a newer finished one.
  assert.deepEqual(latestActivity(store.get('a')), {
    text: '→ Reading src/a.ts.',
    color: 'warning',
  });
  // With nothing running, the most recently started tool is the latest action.
  store.ingest('a', {
    type: 'tool_execution_end',
    toolCallId: 'r1',
    toolName: 'read',
    result: { content: [] },
  });
  assert.deepEqual(latestActivity(store.get('a')), {
    text: '✓ Updated src/b.ts.',
    color: 'success',
  });
  store.ingest('a', {
    type: 'tool_execution_start',
    toolCallId: 'r3',
    toolName: 'read',
    args: { path: 'src/c.ts' },
  });
  store.ingest('a', {
    type: 'tool_execution_end',
    toolCallId: 'r3',
    toolName: 'read',
    isError: true,
    result: { content: [] },
  });
  assert.deepEqual(latestActivity(store.get('a')), {
    text: '✗ Failed to read src/c.ts.',
    color: 'error',
  });
  store.ingest('a', {
    type: 'tool_execution_start',
    toolCallId: 'b1',
    toolName: 'bash',
    args: { command: 'npm test', intent: 'Run the guild suite' },
  });
  assert.deepEqual(latestActivity(store.get('a')), {
    text: '→ Run the guild suite',
    color: 'warning',
  });
  store.updatePhase('a', 'waiting');
  assert.deepEqual(latestActivity(store.get('a')), {
    text: '→ Waiting for parent',
    color: 'accent',
  });
  store.updatePhase('a', 'stopping');
  assert.deepEqual(latestActivity(store.get('a')), {
    text: '→ Stopping; awaiting cleanup',
    color: 'muted',
  });
});

describe('activity steps', () => {
  const message = (store: LiveTranscriptStore, content: unknown[]) => {
    store.ingest('a', { type: 'message_start', message: { role: 'assistant' } });
    store.ingest('a', { type: 'message_end', message: { role: 'assistant', content } });
  };
  const tool = (
    store: LiveTranscriptStore,
    id: string,
    name: string,
    args: Record<string, unknown>,
    isError = false,
  ) => {
    store.ingest('a', { type: 'tool_execution_start', toolCallId: id, toolName: name, args });
    store.ingest('a', {
      type: 'tool_execution_end',
      toolCallId: id,
      isError,
      result: { content: [] },
    });
  };
  const activity = (store: LiveTranscriptStore) => {
    const ui = createLiveTranscriptInspector(
      store,
      { requestRender() {}, terminal: { rows: 40 } },
      theme,
      keys,
      () => {},
      'a',
      true,
    );
    try {
      return ui.render(100).map(rowText);
    } finally {
      ui.dispose();
    }
  };
  const setup = () => {
    const store = new LiveTranscriptStore();
    start(store, 'a');
    store.updatePhase('a', 'running');
    return store;
  };

  it("shows the agent's why, then folds its completed tools into one count line", () => {
    const store = setup();
    message(store, [
      { type: 'text', text: 'The `runner` owns\n**retries**, so reading it first.' },
    ]);
    for (const path of ['a.ts', 'b.ts', 'a.ts'])
      tool(store, `r-${Math.random()}`, 'read', { path });
    tool(store, 'g1', 'grep', { pattern: 'x' });
    tool(store, 'g2', 'find', { pattern: 'y' });
    tool(store, 'b1', 'bash', { command: 'npm test' });
    const rows = activity(store);
    const why = rows.indexOf('● The runner owns retries, so reading it first.');
    assert.ok(why >= 0, rows.join('\n'));
    assert.equal(rows[why + 1], '  ⎿ ✓ Read 2 files · searched 2 times · ran 1 command');
    assert.doesNotMatch(rows.join('\n'), /Assistant:|Read a\.ts/);
  });

  it('uses the reasoning title when there is no text, and text when both exist', () => {
    const store = setup();
    message(store, [
      { type: 'thinking', thinking: '**Tracing reviewer boundary**\n\nLong private-looking body.' },
    ]);
    tool(store, 'r1', 'read', { path: 'src/guild.ts' });
    message(store, [
      { type: 'thinking', thinking: '**Ignored title**' },
      { type: 'text', text: 'Checking the tests next.' },
    ]);
    tool(store, 'r2', 'read', { path: 'test/guild.test.ts' });
    const text = activity(store).join('\n');
    assert.match(text, /● Tracing reviewer boundary\n  ⎿ ✓ Read src\/guild\.ts\./);
    assert.match(text, /● Checking the tests next\.\n  ⎿ ✓ Read tests in test\/guild\.test\.ts\./);
    assert.doesNotMatch(text, /Long private-looking body|Ignored title/);
  });

  it('keeps failures on their own line and running work pinned, not folded', () => {
    const store = setup();
    message(store, [{ type: 'text', text: 'Searching fixtures.' }]);
    tool(store, 'r1', 'read', { path: 'a' });
    tool(store, 'f', 'grep', { path: 'fixtures' }, true);
    tool(store, 'r2', 'read', { path: 'b' });
    store.ingest('a', {
      type: 'tool_execution_start',
      toolCallId: 'busy',
      toolName: 'read',
      args: { path: 'busy' },
    });
    const rows = activity(store);
    const why = rows.indexOf('● Searching fixtures.');
    assert.deepEqual(rows.slice(why + 1, why + 3), [
      '  ⎿ ✓ Read 2 files',
      '    ✗ Failed to search file contents in fixtures.',
    ]);
    assert.equal(rows.filter((row) => row.includes('Reading busy')).length, 1);
    assert.doesNotMatch(rows.join('\n'), /Read 3 files/);
  });

  it('labels reasoning in Tab details', () => {
    const store = setup();
    message(store, [{ type: 'thinking', thinking: '**Plan**\n\nbody' }]);
    const ui = createLiveTranscriptInspector(
      store,
      { requestRender() {}, terminal: { rows: 40 } },
      theme,
      keys,
      () => {},
      'a',
      true,
    );
    try {
      ui.handleInput('\t');
      const text = ui.render(100).map(rowText).join('\n');
      assert.match(text, /Reasoning\n\*\*Plan\*\*/);
      assert.match(text, /body/);
    } finally {
      ui.dispose();
    }
  });

  it('hangs wrapped narration under its text, not its marker', () => {
    const store = setup();
    message(store, [{ type: 'text', text: 'word '.repeat(30).trim() }]);
    tool(store, 'r1', 'read', { path: 'a.ts' });
    const ui = createLiveTranscriptInspector(
      store,
      { requestRender() {}, terminal: { rows: 40 } },
      theme,
      keys,
      () => {},
      'a',
      true,
    );
    try {
      const rows = ui.render(60).map(rowText);
      const first = rows.findIndex((row) => row.startsWith('● word'));
      assert.match(rows[first + 1], /^  word/);
      assert.ok(
        rows.slice(first + 1).some((row) => row === '  ⎿ ✓ Read a.ts.'),
        rows.join('\n'),
      );
    } finally {
      ui.dispose();
    }
  });

  it('separates steps with a blank row inline, only when there is room', () => {
    const store = setup();
    message(store, [{ type: 'text', text: 'First step.' }]);
    tool(store, 'r1', 'read', { path: 'a.ts' });
    message(store, [{ type: 'text', text: 'Second step.' }]);
    tool(store, 'r2', 'read', { path: 'b.ts' });
    const inline = (rows: number) => {
      const ui = createLiveTranscriptInspector(
        store,
        { requestRender() {}, terminal: { rows } },
        theme,
        keys,
        () => {},
        'a',
        true,
        true,
      );
      try {
        return ui.render(80).map((line) => stripTerminalSequences(line).trim());
      } finally {
        ui.dispose();
      }
    };
    const roomy = inline(20);
    assert.equal(roomy[roomy.indexOf('● Second step.') - 1], '');
    // Short sessions give breathing room back to the log first.
    const tight = inline(12);
    assert.equal(tight[tight.indexOf('● Second step.') - 1], '⎿ ✓ Read a.ts.');
  });

  it("never stacks a step gap under the rule's spacer, at any scroll position", () => {
    const store = setup();
    for (let i = 0; i < 12; i++) {
      message(store, [{ type: 'text', text: `Step ${i}.` }]);
      tool(store, `r${i}`, 'read', { path: `f${i}.ts` });
    }
    const ui = createLiveTranscriptInspector(
      store,
      { requestRender() {}, terminal: { rows: 20 } },
      theme,
      keys,
      () => {},
      'a',
      true,
      true,
    );
    try {
      const heights = new Set<number>();
      for (let i = 0; i < 40; i++) {
        const rows = ui.render(80).map((line) => stripTerminalSequences(line).trim());
        heights.add(rows.length);
        const rule = rows.findIndex((row) => row.startsWith('Activity'));
        assert.ok(!(rows[rule + 1] === '' && rows[rule + 2] === ''), rows.join('\n'));
        ui.handleInput('tui.select.up');
      }
      assert.equal(heights.size, 1, 'height stays fixed while scrolling');
    } finally {
      ui.dispose();
    }
  });

  it('shows paths relative to the workspace and home as ~', () => {
    assert.equal(displayPath('/work/repo/src/a.ts', '/work/repo'), 'src/a.ts');
    assert.equal(displayPath('/work/repo', '/work/repo/'), './');
    assert.equal(displayPath('/work/repository/a.ts', '/work/repo'), '/work/repository/a.ts');
    assert.equal(displayPath(`${homedir()}/notes.md`), '~/notes.md');
    assert.equal(displayPath('src/a.ts', '/work/repo'), 'src/a.ts');
    assert.equal(displayPath('/work/repo//src/a.ts', '/work/repo'), 'src/a.ts');
    assert.equal(displayPath('/work/repo///', '/work/repo'), './');
    assert.equal(displayPath('.', '/work/repo'), './');
    assert.equal(displayPath(homedir()), '~');
    const store = setup();
    message(store, [{ type: 'text', text: 'Looking around.' }]);
    tool(store, 'l1', 'ls', { path: '/work/repo' });
    const ui = createLiveTranscriptInspector(
      store,
      { requestRender() {}, terminal: { rows: 40 } },
      theme,
      keys,
      () => {},
      'a',
      true,
      false,
      () => false,
      '/work/repo',
    );
    try {
      assert.match(ui.render(100).map(rowText).join('\n'), /Listed files in the workspace root\./);
    } finally {
      ui.dispose();
    }
  });

  it('reasoningTitle falls back to the first sentence', () => {
    assert.equal(reasoningTitle('**  Spaced   title **\n\nx'), 'Spaced title');
    assert.equal(
      reasoningTitle('I will read the runner. Then the tests.'),
      'I will read the runner.',
    );
    assert.equal(reasoningTitle('   '), undefined);
  });

  it('reasoningTitle skips list markers, empty headings and ellipses', () => {
    assert.equal(reasoningTitle('1. Inspect the runner.\n2. Run tests.'), 'Inspect the runner.');
    assert.equal(reasoningTitle('** ** Checking runner.'), 'Checking runner.');
    assert.equal(
      reasoningTitle('Hmm... checking the runner. Then tests.'),
      'Hmm... checking the runner.',
    );
    assert.equal(reasoningTitle('\n## Plan\nbody'), 'Plan');
  });

  it('keeps a later turn without a why out of the previous step', () => {
    const store = setup();
    message(store, [{ type: 'text', text: 'Checking the retry runner.' }]);
    tool(store, 'r1', 'read', { path: 'src/runner.ts' });
    message(store, []);
    tool(store, 'e1', 'edit', { path: 'src/auth.ts' });
    tool(store, 'b1', 'bash', { command: 'npm test' });
    message(store, [{ type: 'thinking', thinking: '[Reasoning redacted]', redacted: true }]);
    tool(store, 'w1', 'write', { path: 'notes.md' });
    const rows = activity(store);
    const why = rows.indexOf('● Checking the retry runner.');
    assert.deepEqual(
      rows.slice(why + 1, why + 5),
      [
        '  ⎿ ✓ Read src/runner.ts.',
        '✓ Updated src/auth.ts.',
        '✓ Finished running tests.',
        '✓ Wrote notes.md.',
      ],
      rows.join('\n'),
    );
  });

  it('caps narration at three rows after wrapping', () => {
    const store = setup();
    message(store, [{ type: 'text', text: 'Tenletters '.repeat(80).trim() }]);
    tool(store, 'r1', 'read', { path: 'a.ts' });
    for (const width of [34, 60, 100]) {
      const ui = createLiveTranscriptInspector(
        store,
        { requestRender() {}, terminal: { rows: 40 } },
        theme,
        keys,
        () => {},
        'a',
        true,
        true,
      );
      try {
        const rows = ui.render(width).map((line) => stripTerminalSequences(line).trim());
        const first = rows.findIndex((row) => row.startsWith('● Tenletters'));
        const tools = rows.indexOf('⎿ ✓ Read a.ts.');
        assert.equal(tools - first, 3, rows.join('\n'));
        assert.match(rows[tools - 1], /…$/);
      } finally {
        ui.dispose();
      }
    }
  });

  it('keeps text readable on very narrow views', () => {
    const store = setup();
    message(store, [{ type: 'text', text: 'Reading the runner now.' }]);
    tool(store, 'r1', 'read', { path: 'a.ts' });
    for (const width of [4, 5, 7, 10, 12]) {
      const ui = createLiveTranscriptInspector(
        store,
        { requestRender() {}, terminal: { rows: 40 } },
        theme,
        keys,
        () => {},
        'a',
        true,
        true,
      );
      try {
        const rows = ui.render(width).map(stripTerminalSequences);
        assert.ok(rows.every((row) => visibleWidth(row) <= width));
        assert.match(rows.join('\n'), /Rea/, `${width} columns`);
      } finally {
        ui.dispose();
      }
    }
    const ui = createLiveTranscriptInspector(
      store,
      { requestRender() {}, terminal: { rows: 3 } },
      theme,
      keys,
      () => {},
      'a',
      true,
      true,
    );
    try {
      assert.equal(stripTerminalSequences(ui.render(10)[0]), '← collapse');
    } finally {
      ui.dispose();
    }
  });

  it('keeps a paused view on a tool when it folds into a count line', () => {
    const store = setup();
    message(store, [{ type: 'text', text: 'Reading two files at once.' }]);
    store.ingest('a', {
      type: 'tool_execution_start',
      toolCallId: 'p1',
      toolName: 'read',
      args: { path: 'slow.ts' },
    });
    tool(store, 'p2', 'read', { path: 'fast.ts' });
    for (let i = 0; i < 10; i++) {
      message(store, [{ type: 'text', text: `Later ${i}.` }]);
      tool(store, `l${i}`, 'read', { path: `l${i}.ts` });
    }
    const ui = createLiveTranscriptInspector(
      store,
      { requestRender() {}, terminal: { rows: 12 } },
      theme,
      keys,
      () => {},
      'a',
      true,
    );
    try {
      const top = () => rowText(ui.render(100)[2]);
      ui.handleInput('\x1b[H');
      for (let i = 0; i < 20 && top() !== '  ⎿ ✓ Read fast.ts.'; i++)
        ui.handleInput('tui.select.down');
      assert.equal(top(), '  ⎿ ✓ Read fast.ts.');
      store.ingest('a', { type: 'tool_execution_end', toolCallId: 'p1', result: { content: [] } });
      assert.equal(top(), '  ⎿ ✓ Read 2 files');
      assert.doesNotMatch(ui.render(100).join('\n'), /anchor/);
    } finally {
      ui.dispose();
    }
  });

  it('keeps a paused view when step gaps vanish on a shorter terminal', () => {
    const store = setup();
    for (let i = 0; i < 12; i++) {
      message(store, [{ type: 'text', text: `Step ${i}.` }]);
      tool(store, `r${i}`, 'read', { path: `f${i}.ts` });
    }
    const tui = { requestRender() {}, terminal: { rows: 20 } };
    for (let steps = 0; steps < 30; steps++) {
      const ui = createLiveTranscriptInspector(store, tui, theme, keys, () => {}, 'a', true, true);
      try {
        tui.terminal.rows = 20;
        ui.render(80);
        ui.handleInput('\x1b[H');
        for (let i = 0; i < steps; i++) ui.handleInput('tui.select.down');
        ui.render(80);
        tui.terminal.rows = 12;
        assert.doesNotMatch(ui.render(80).join('\n'), /anchor/, `${steps} rows down`);
      } finally {
        ui.dispose();
      }
    }
  });
});

it('never slices past the bottom when a wider view leaves the paused row beyond it', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  append(store, Array.from({ length: 30 }, (_, i) => `row ${i} ${'wide '.repeat(10)}`).join('\n'));
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 14 } },
    theme,
    keys,
    () => {},
    'a',
    true,
  );
  try {
    ui.handleInput('\t');
    const height = ui.render(40).length;
    for (let i = 0; i < 3; i++) ui.handleInput('tui.select.up');
    ui.render(40);
    const wide = ui.render(100);
    assert.equal(wide.length, height, wide.map(rowText).join('\n'));
  } finally {
    ui.dispose();
  }
});

it('stays live when moving down before new output is painted', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  append(store, Array.from({ length: 20 }, (_, i) => `row ${i}`).join('\n'));
  const ui = createLiveTranscriptInspector(
    store,
    { requestRender() {}, terminal: { rows: 8 } },
    theme,
    keys,
    () => {},
    'a',
    true,
  );
  try {
    ui.handleInput('\t');
    ui.render(80);
    append(store, 'fresh');
    ui.handleInput('tui.select.down');
    assert.match(rowText(ui.render(80).at(-1)!), /^live/);
  } finally {
    ui.dispose();
  }
});
