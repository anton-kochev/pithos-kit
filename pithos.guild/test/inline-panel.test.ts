import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { Theme } from '@earendil-works/pi-coding-agent';
import { readFileSync } from 'node:fs';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { createInlineGuildPanel } from '../src/inline-panel.ts';
import { LiveTranscriptStore } from '../src/live-transcript.ts';
import { SPINNER_FRAMES } from '../src/ui.ts';
// A run's inline session follows its Task row, an optional Now row and a spacer.
const detailAfter = (task: string) =>
  new RegExp(`Task: ${task}[^\\n]*\\n(?:[^\\n]*Now: [^\\n]*\\n)?[^\\n]*\\n[^\\n]*Activity ─`);
const spin = `[${SPINNER_FRAMES.join('')}]`;
const inverse = (text: string) => `\x1b[7m${text}\x1b[27m`;
const theme = { fg: (_: string, text: string) => text, inverse } as any;
const start = (store: LiveTranscriptStore, id: string) =>
  store.start({
    id,
    role: 'coder',
    profile: 'typescript',
    task: id,
    phase: 'running',
    startedAt: 0,
  });
it('uses the full available width for inline detail and rewraps on resize', () => {
  const store = new LiveTranscriptStore();
  start(store, 'wide');
  const text = '界'.repeat(70) + ' tail';
  store.ingest('wide', {
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
  let capture: any;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 40 } },
    theme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(['Guild · 1 active', '⏳ coder/typescript · running · wide'], ['wide']);
  capture('\x1b[A');
  capture('\r');
  capture('\t');
  for (const width of [200, 80, 320]) {
    const output = panel.render(width).map(stripTerminalSequences);
    const top = output.findIndex((line) => /^ +Details ─/.test(line));
    const bottom = output.findIndex((line) => line.includes('End live'));
    assert.ok(top >= 0 && bottom > top);
    assert.ok(
      output.slice(top, bottom + 1).every((line) => visibleWidth(line) === width),
      `detail must fill ${width} columns`,
    );
    assert.ok(output.every((line) => visibleWidth(line) <= width));
    if (width > 108)
      assert.ok(
        output.some((line) => line.includes(text)),
        'wide detail must not wrap at the old cap',
      );
  }
  panel.dispose();
});

it('removes terminal eviction, leaves neighboring runs collapsed, and bounds tiny Unicode inline geometry', () => {
  const store = new LiveTranscriptStore({ maxRecentRuns: 0 });
  start(store, '中文🧪');
  start(store, 'neighbor');
  let capture: any;
  let listeners = 0;
  const tui = { requestRender() {}, terminal: { rows: 24 } };
  const panel = createInlineGuildPanel(
    store,
    tui,
    theme,
    (handler) => {
      capture = handler;
      listeners++;
      return () => {
        listeners--;
      };
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(
    [
      'Guild · 2 active',
      '⏳ coder/typescript · running · 0s · 中文🧪',
      '⏳ coder/typescript · running · 0s · neighbor',
    ],
    ['中文🧪', 'neighbor'],
  );
  capture('\x1b[A');
  capture('\x1b[A');
  capture('\r');
  const expanded = panel.render(80);
  assert.match(expanded.join('\n'), detailAfter('中文🧪'));
  assert.doesNotMatch(expanded.join('\n'), /F6|inspector/);
  // Detail should advertise expansion/navigation rather than duplicate a modal list.
  assert.match(expanded[1], /← collapse/);
  assert.match(expanded[2], new RegExp(`\\x1b\\[7m${spin} coder/typescript\\x1b\\[27m`));
  store.finish('中文🧪', 'completed');
  panel.update(['Guild · 1 active', '⏳ coder/typescript · running · 0s · neighbor'], ['neighbor']);
  assert.doesNotMatch(panel.render(80).join('\n'), /unavailable|中文🧪|Activity ─/);
  assert.doesNotMatch(panel.render(80).join('\n'), detailAfter('neighbor'));
  for (const rows of [1, 2, 3, 4, 6, 10, 24])
    for (const width of [0, 1, 2, 4, 5, 10, 20, 108, 200]) {
      tui.terminal.rows = rows;
      const output = panel.render(width);
      assert.ok(output.length <= Math.max(1, Math.min(24, Math.floor(rows / 2))));
      assert.ok(output.every((line) => visibleWidth(line) <= width));
      assert.doesNotMatch(output.join('\n'), /F6/);
    }
  capture('\x1b');
  capture('\x1b');
  assert.equal(listeners, 1);
  assert.equal(panel.navigating, false);
  panel.dispose();
  assert.deepEqual(panel.render(80), []);
});
it('marks the selected row with real ANSI themes, not just unstyled fixtures', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  let capture: any;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 24 } },
    { fg: (_: string, text: string) => `\x1b[32m${text}\x1b[39m`, inverse } as any,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(['Guild · 1 active', '⏳ coder/typescript · running · 0s'], ['a']);
  capture('\x1b[A');
  assert.match(panel.render(80)[2], /\x1b\[7m.*coder\/typescript.*\x1b\[27m/);
  panel.dispose();
});

// Behavior list: nearest activation, draft/history passthrough, bottom boundary,
// Esc back/release, typing passthrough, ownership transitions, observer lifecycle.
it('activates only empty eligible editors at the nearest row and consumes the bottom boundary once', () => {
  const store = new LiveTranscriptStore();
  start(store, 'first');
  start(store, 'last');
  let capture: any;
  let listeners = 0;
  let registrations = 0;
  let draft = '';
  let eligible = true;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 35 } },
    theme,
    (handler) => {
      capture = handler;
      listeners++;
      registrations++;
      return () => {
        listeners--;
      };
    },
    () => {},
    () => draft,
    () => eligible,
  );
  panel.update(
    [
      'Guild · 2 active',
      '⏳ coder/typescript · running · first',
      '⏳ coder/typescript · queued · last',
    ],
    ['first', 'last'],
  );
  assert.equal(listeners, 1);
  assert.equal(panel.navigating, false);
  for (const text of ['draft', ' ', '\n', ' \n']) {
    draft = text;
    assert.equal(capture('\x1b[A'), undefined);
    assert.equal(capture('\x1b[B'), undefined);
    assert.equal(draft, text);
    assert.equal(panel.navigating, false);
  }
  draft = '';
  eligible = false;
  assert.equal(capture('\x1b[A'), undefined);
  eligible = true;
  assert.equal(capture('\x1b[B'), undefined);
  assert.deepEqual(capture('\x1b[A'), { consume: true });
  assert.match(
    panel.render(100).find((line) => line.includes('last'))!,
    /\x1b\[7m○ coder\/typescript\x1b\[27m/,
  );
  assert.doesNotMatch(
    panel.render(100).find((line) => line.includes('first'))!,
    /\x1b\[7m/,
  );
  assert.deepEqual(capture('\r'), { consume: true });
  assert.match(panel.render(100).join('\n'), detailAfter('last'));
  assert.deepEqual(capture('\x1b[A'), { consume: true }); // detail scroll, not roster selection
  assert.deepEqual(capture('\x1b'), { consume: true });
  assert.deepEqual(capture('\x1b[B'), { consume: true });
  assert.equal(panel.navigating, false);
  assert.equal(capture('\x1b[B'), undefined);
  capture('\x1b[A');
  capture('\x1b[A');
  assert.match(
    panel.render(100).find((line) => line.includes('first'))!,
    new RegExp(`\\x1b\\[7m${spin} coder/typescript\\x1b\\[27m`),
  );
  assert.doesNotMatch(
    panel.render(100).find((line) => line.includes('last'))!,
    /\x1b\[7m/,
  );
  assert.equal(capture('x'), undefined);
  assert.equal(panel.navigating, false);
  assert.doesNotMatch(panel.render(100).join('\n'), /\x1b\[7m/);
  capture('\x1b[A');
  eligible = false;
  assert.equal(capture('\x1b'), undefined);
  assert.equal(panel.navigating, false);
  eligible = true;
  capture('\x1b[A');
  draft = ' ';
  assert.equal(capture('\x1b[B'), undefined);
  assert.equal(panel.navigating, false);
  draft = '';
  capture('\x1b[A');
  capture('\x1b');
  panel.update(['Guild · 0 active'], []);
  assert.equal(capture('\x1b[A'), undefined);
  assert.equal(registrations, 1);
  assert.equal(listeners, 1);
  panel.dispose();
  assert.equal(listeners, 0);
  assert.equal(capture('\x1b[A'), undefined);
});
it("reactivates at the nearest row without showing another row's retained detail", () => {
  const store = new LiveTranscriptStore();
  start(store, 'first');
  start(store, 'last');
  let capture: any;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 35 } },
    theme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(
    [
      'Guild · 2 active',
      '⏳ coder/typescript · running · first',
      '⏳ coder/typescript · queued · last',
    ],
    ['first', 'last'],
  );
  capture('\x1b[A');
  capture('\x1b[A');
  capture('\r');
  assert.match(panel.render(100).join('\n'), detailAfter('first'));
  capture('x');
  capture('\x1b[A');
  capture('\r');
  assert.match(panel.render(100).join('\n'), detailAfter('last'));
  assert.doesNotMatch(panel.render(100).join('\n'), detailAfter('first'));
  panel.dispose();
});

it('Right opens one session idempotently and Left collapses without cancelling or releasing selection', () => {
  const store = new LiveTranscriptStore();
  start(store, 'first');
  start(store, 'last');
  let capture: any;
  let subscriptions = 0;
  let peak = 0;
  const subscribe = store.subscribe.bind(store);
  store.subscribe = (listener) => {
    subscriptions++;
    peak = Math.max(peak, subscriptions);
    const off = subscribe(listener);
    return () => {
      subscriptions--;
      off();
    };
  };
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 48 } },
    theme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(
    [
      'Guild · 2 active',
      '⏳ coder/typescript · running · first',
      '⏳ coder/typescript · running · last',
    ],
    ['first', 'last'],
  );
  capture('\x1b[A');
  assert.deepEqual(capture('\x1b[D'), { consume: true });
  assert.equal(panel.navigating, true);
  assert.deepEqual(capture('\x1b[C'), { consume: true });
  assert.equal(subscriptions, 1);
  capture('\x1b[H');
  const paused = panel.render(120);
  capture('\x1b[C');
  capture('\r');
  assert.deepEqual(panel.render(120), paused);
  assert.equal(subscriptions, 1);
  // A click on the row after the inserted session must replace, not stack, detail.
  const row = paused.findIndex((line) => line.includes('first'));
  assert.ok(row >= 0);
  panel.handleMouse!({ type: 'click', button: 'left', x: 2, y: row } as any);
  const switched = panel.render(120);
  assert.match(switched.join('\n'), detailAfter('first'));
  assert.doesNotMatch(switched.join('\n'), detailAfter('last'));
  panel.handleMouse!({
    type: 'click',
    button: 'left',
    x: 2,
    y: switched.findIndex((line) => line.includes('last')),
  } as any);
  assert.match(panel.render(120).join('\n'), detailAfter('last'));
  assert.equal(peak, 1);
  capture('\x1b[D');
  assert.equal(subscriptions, 0);
  assert.equal(panel.navigating, true);
  assert.doesNotMatch(panel.render(120).join('\n'), /Activity ─/);
  assert.equal(store.get('first')?.phase, 'running');
  assert.equal(store.get('last')?.phase, 'running');
  capture('\x1b[C');
  capture('\x1b');
  assert.equal(subscriptions, 0);
  assert.equal(panel.navigating, true);
  capture('\x1b');
  assert.equal(panel.navigating, false);
  panel.dispose();
  assert.equal(subscriptions, 0);
});
it('separates inline sessions with opaque breathing room, padded sections and a reserved collapse footer', () => {
  const store = new LiveTranscriptStore();
  start(store, 'first');
  start(store, 'last');
  store.ingest('first', {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: Array.from({ length: 40 }, (_, i) => `line ${i} 中文🧪`).join('\n') },
      ],
    },
  });
  let capture: any;
  const tui = { requestRender() {}, terminal: { rows: 48 } };
  const ansiTheme = {
    fg: (_: string, text: string) => `\x1b[32m${text}\x1b[39m`,
    inverse,
    name: 'light',
    getColorMode: () => '256color',
  } as any;
  const panel = createInlineGuildPanel(
    store,
    tui,
    ansiTheme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(
    [
      'Guild · 2 active',
      '⏳ coder/typescript · running · first',
      '⏳ coder/typescript · running · last',
    ],
    ['first', 'last'],
  );
  capture('\x1b[A');
  capture('\x1b[A');
  capture('\r');
  const output = panel.render(100);
  const plain = output.map(stripTerminalSequences);
  const selected = output.findIndex((line) => line.includes('\x1b[7m'));
  const title = plain.findIndex((line) => /^ {3}Activity ─+ live $/.test(line));
  assert.equal(title, selected + 3, 'opaque gap before the activity rule');
  assert.equal(plain[selected + 2].trim(), '');
  // The expanded run's activity lives in its session, so it gets no Now row; the collapsed one does.
  assert.doesNotMatch(plain.slice(0, title).join('\n'), /Now:/);
  assert.match(plain.join('\n'), /Task: last[^\n]*\n[^\n]*Now: → Awaiting child events/);
  assert.match(plain[selected + 1], /Task: first/);
  assert.equal(plain[title + 1].trim(), '');
  // One frame: the session is a section of the panel, not a box inside it.
  assert.doesNotMatch(plain.join('\n'), /[╭╮╰╯│├┤]/);
  // Key hints appear once: collapse in the panel header, scrolling in the session footer.
  assert.match(plain[1], /← collapse · Esc back/);
  const footer = plain.findIndex(
    (line) => line.includes('Tab details') && line.includes('End live'),
  );
  assert.ok(footer > title);
  assert.equal(plain[footer - 1].trim(), '');
  assert.match(plain[footer], /^ {3}Tab details/);
  assert.doesNotMatch(plain[footer], /← collapse/);
  assert.ok(
    output
      .slice(selected + 1, footer + 1)
      .every((line) => line.startsWith('\x1b[48;5;189m') && visibleWidth(line) === 100),
  );
  const other = plain.findIndex((line) => line.includes('last'));
  assert.ok(other > footer);
  panel.handleMouse!({ type: 'click', button: 'left', x: 2, y: other } as any);
  assert.match(panel.render(100).map(stripTerminalSequences).join('\n'), detailAfter('last'));
  assert.doesNotMatch(
    panel.render(100).map(stripTerminalSequences).join('\n'),
    detailAfter('first'),
  );
  for (const rows of [1, 2, 4, 6, 8, 10, 12, 20, 48])
    for (const width of [1, 2, 4, 6, 10, 20, 100, 200]) {
      tui.terminal.rows = rows;
      const lines = panel.render(width);
      assert.ok(
        lines.length <=
          (rows >= 18
            ? Math.min(40, Math.floor((rows * 2) / 3), rows - 6)
            : Math.max(1, Math.floor(rows / 2))),
      );
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
      if (width >= 20)
        assert.match(lines.join('\n'), /← collapse/, `${rows} rows keep collapse control`);
    }
  panel.dispose();
});

// Pins for the retained content-anchor contract and real Pi color implementation.
it('inline paused anchors survive resize/preceding eviction and repeated Right; End follows', () => {
  const store = new LiveTranscriptStore({ maxEntries: 3 });
  start(store, 'a');
  const append = (text: string) => {
    store.ingest('a', { type: 'message_start', message: { role: 'assistant' } });
    store.ingest('a', {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    });
  };
  append('earlier');
  append(Array.from({ length: 40 }, (_, i) => `anchor ${i} 中文`).join('\n'));
  append('later');
  let capture: any;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 48 } },
    theme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(['Guild · 1 active', '⏳ coder/typescript · running · a'], ['a']);
  capture('\x1b[A');
  capture('\x1b[C');
  capture('\t');
  panel.render(100);
  capture('\x1b[H');
  const firstBody = (width: number) => {
    const lines = panel.render(width).map(stripTerminalSequences);
    // The Details rule is followed by a breathing row, then the first body row.
    return lines[lines.findIndex((line) => /^ +Details ─/.test(line)) + 2].trim();
  };
  for (let i = 0; firstBody(100) !== 'anchor 0 中文' && i < 20; i++) capture('\x1b[B');
  assert.equal(firstBody(100), 'anchor 0 中文');
  append('newest');
  assert.equal(firstBody(100), 'anchor 0 中文');
  assert.equal(firstBody(40), 'anchor 0 中文');
  assert.equal(firstBody(200), 'anchor 0 中文');
  const paused = panel.render(100);
  capture('\x1b[C');
  assert.deepEqual(panel.render(100), paused);
  capture('\x1b[F');
  assert.match(panel.render(100).join('\n'), /newest/);
  append('latest');
  assert.match(panel.render(100).join('\n'), /latest/);
  panel.dispose();
});
it('renders a uniformly colored selected identity and opaque session with actual Pi Theme ANSI in light/dark modes', () => {
  const colors = JSON.parse(
    readFileSync(
      new URL(
        '../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ).colors;
  for (const name of ['light', 'dark'])
    for (const mode of ['truecolor', '256color'] as const) {
      const palette = Object.fromEntries(
        Object.keys(colors).map((key) => [key, name === 'light' ? '#303030' : '#dddddd']),
      );
      const realTheme = new Theme(
        palette as any,
        { ...palette, toolPendingBg: name === 'light' ? '#eeeeee' : '#222222' } as any,
        mode,
        { name },
      );
      const store = new LiveTranscriptStore();
      start(store, 'a');
      let capture: any;
      const panel = createInlineGuildPanel(
        store,
        { requestRender() {}, terminal: { rows: 48 } },
        realTheme,
        (handler) => {
          capture = handler;
          return () => {};
        },
        () => {},
        () => '',
        () => true,
      );
      panel.update(['Guild · 1 active', '⏳ coder/typescript · running · a'], ['a']);
      capture('\x1b[A');
      capture('\x1b[C');
      const lines = panel.render(80);
      assert.match(
        stripTerminalSequences(lines[2]),
        new RegExp(`^ ${spin} coder/typescript · running`),
      );
      const glyph = stripTerminalSequences(lines[2]).trim()[0];
      const identity = realTheme.fg('accent', `${glyph} coder/typescript`);
      assert.ok(
        lines[2].includes(realTheme.inverse(identity) + realTheme.fg('dim', ' · running · a')),
      );
      assert.doesNotMatch(lines.join('\n'), /›/);
      assert.ok(lines.every((line) => visibleWidth(line) === 80));
      const card = lines.find((line) => line.includes('Activity'))!;
      assert.ok(
        card.startsWith(
          mode === '256color'
            ? `\x1b[48;5;${name === 'light' ? 189 : 236}m`
            : `\x1b[48;2;${name === 'light' ? '233;221;242' : '45;37;56'}m`,
        ),
      );
      panel.dispose();
    }
});
it('reserves the detail footer instead of slicing it off at the five-row boundary', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  let capture: any;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 10 } },
    theme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(['Guild · 1 active', '⏳ coder/typescript · running · a'], ['a']);
  capture('\x1b[A');
  capture('\x1b[C');
  const lines = panel.render(80).map(stripTerminalSequences);
  assert.ok(lines.length <= 5);
  assert.match(lines.at(-1)!, /^ +← collapse/);
  panel.dispose();
});

// Removed active IDs are authoritative; store retention/omission is not lifecycle.
for (const terminal of ['completed', 'failed', 'cancelled'] as const)
  for (const sibling of ['queued', 'running'] as const) {
    it(`collapses selected ${terminal} beside ${sibling} without expanding its adjacent survivor`, () => {
      const store = new LiveTranscriptStore();
      start(store, 'before');
      start(store, 'selected');
      start(store, 'after');
      store.updatePhase('after', sibling);
      let capture: any;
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
      const panel = createInlineGuildPanel(
        store,
        { requestRender() {}, terminal: { rows: 48 } },
        theme,
        (handler) => {
          capture = handler;
          return () => {};
        },
        () => {},
        () => '',
        () => true,
      );
      const rows = (ids: string[]) => [
        `Guild · ${ids.length} active`,
        ...ids.map((id) => `⏳ coder/typescript · ${store.get(id)?.phase} · ${id}`),
      ];
      panel.update(rows(['before', 'selected', 'after']), ['before', 'selected', 'after']);
      capture('\x1b[A');
      capture('\x1b[A');
      capture('\x1b[C');
      assert.equal(subscriptions, 1);
      store.finish('selected', terminal);
      assert.equal(store.get('selected')?.phase, terminal);
      panel.update(rows(['before', 'after']), ['before', 'after']);
      const output = panel.render(120).map(stripTerminalSequences).join('\n');
      assert.equal(subscriptions, 0);
      assert.doesNotMatch(output, /selected|Activity ─/);
      assert.match(output, /coder\/typescript.*after/);
      assert.match(output, /before/);
      const selectedRow = panel.render(120).find((line) => line.includes('after'))!;
      assert.match(selectedRow, /\x1b\[7m.*coder\/typescript.*\x1b\[27m/);
      assert.doesNotMatch(
        panel.render(120).find((line) => line.includes('before'))!,
        /\x1b\[7m/,
      );
      // Esc racing removal releases compact navigation, rather than opening/cancelling a neighbor.
      assert.deepEqual(capture('\x1b'), { consume: true });
      assert.equal(capture('\x1b'), undefined);
      capture('\x1b[A');
      capture('\x1b[C');
      assert.match(panel.render(120).join('\n'), detailAfter('after'));
      capture('\x1b[D');
      store.updatePhase('after', 'running');
      panel.update(rows(['before', 'after']), ['before', 'after']);
      assert.equal(subscriptions, 0);
      assert.doesNotMatch(panel.render(120).join('\n'), /Activity ─/);
      assert.equal(store.get('after')?.phase, 'running');
      panel.dispose();
    });
  }
it('labels omitted still-active detail but removes it once its active ID disappears', () => {
  const store = new LiveTranscriptStore({ maxRuns: 1 });
  start(store, 'omitted');
  start(store, 'survivor');
  assert.equal(store.get('omitted'), undefined);
  let capture: any;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 48 } },
    theme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(
    [
      'Guild · 2 active',
      '⏳ coder/typescript · running · omitted',
      '⏳ coder/typescript · running · survivor',
    ],
    ['omitted', 'survivor'],
  );
  capture('\x1b[A');
  capture('\x1b[A');
  capture('\x1b[C');
  assert.match(panel.render(100).join('\n'), /unavailable/);
  panel.update(['Guild · 1 active', '⏳ coder/typescript · running · survivor'], ['survivor']);
  assert.doesNotMatch(panel.render(100).join('\n'), /omitted|unavailable|Activity ─/);
  panel.dispose();
});

// Follow-up behavior list: expanded room with editor reserve; semantic activity/task hierarchy.
it('gives expanded detail two-thirds height up to 40 rows while keeping collapsed and tiny layouts compact', () => {
  const store = new LiveTranscriptStore();
  start(store, 'room');
  store.ingest('room', {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: Array.from({ length: 100 }, (_, i) => `detail ${i}`).join('\n') },
      ],
    },
  });
  let capture: any;
  const tui = { requestRender() {}, terminal: { rows: 60 } };
  const panel = createInlineGuildPanel(
    store,
    tui,
    theme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(['Guild · 1 active', '⏳ coder/typescript · running · room'], ['room']);
  const collapsed = panel.render(100);
  capture('\x1b[A');
  capture('\x1b[C');
  capture('\t');
  for (const [rows, expected] of [
    [24, 16],
    [40, 26],
    [60, 40],
    [100, 40],
    [10, 5],
  ]) {
    tui.terminal.rows = rows;
    const output = panel.render(100);
    assert.equal(output.length, expected, `${rows} terminal rows`);
    assert.match(stripTerminalSequences(output.join('\n')), /← collapse/);
  }
  capture('\x1b[D');
  tui.terminal.rows = 60;
  assert.equal(panel.render(100).length, collapsed.length);
  panel.dispose();
});
it('separates inline task labels from readable task text and muted metadata', () => {
  const store = new LiveTranscriptStore();
  start(store, 'readable task');
  const colors = {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    inverse,
  } as any;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 24 } },
    colors,
    () => () => {},
    () => {},
    () => '',
    () => true,
  );
  panel.update(['Guild · 1 active', '⏳ coder/typescript · running · 0s'], ['readable task']);
  const output = panel.render(200).join('\n');
  assert.ok(output.includes('<accent>  Task: </accent><text>readable task</text>'));
  assert.ok(output.includes('<dim> · running · 0s</dim>'));
  panel.dispose();
});

// Phase markers and live activity: spinner only while a run runs; Now shows its latest action.
it('shows the latest tool action under the task for running runs and nothing for queued runs', () => {
  const store = new LiveTranscriptStore();
  start(store, 'busy');
  start(store, 'later');
  store.updatePhase('later', 'queued');
  store.ingest('busy', {
    type: 'tool_execution_start',
    toolCallId: 'c1',
    toolName: 'read',
    args: { path: 'src/a.ts' },
  });
  store.ingest('busy', {
    type: 'tool_execution_end',
    toolCallId: 'c1',
    toolName: 'read',
    result: { content: [] },
  });
  store.ingest('busy', {
    type: 'tool_execution_start',
    toolCallId: 'c2',
    toolName: 'grep',
    args: { pattern: 'x', path: 'src' },
  });
  const colors = {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    inverse,
  } as any;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 40 } },
    colors,
    () => () => {},
    () => {},
    () => '',
    () => true,
  );
  panel.update(
    [
      'Guild · 2 active',
      '• coder/typescript • running #1 • 3s • 1 turn',
      '• coder/typescript • queued #2 • 3s • 0 turns',
    ],
    ['busy', 'later'],
  );
  const plainOf = (lines: string[]) =>
    lines.map((line) => stripTerminalSequences(line).replace(/<\/?\w+>/g, ''));
  const plain = plainOf(panel.render(200));
  const task = plain.findIndex((line) => line.includes('Task: busy'));
  assert.match(plain[task + 1], /Now: → Searching file contents in src\./);
  const output = panel.render(200).join('\n');
  assert.ok(
    output.includes('<accent>  Now: </accent><warning>→ Searching file contents in src.</warning>'),
  );
  // Once the running tool ends, the latest finished action stays visible.
  store.ingest('busy', {
    type: 'tool_execution_end',
    toolCallId: 'c2',
    toolName: 'grep',
    result: { content: [] },
  });
  assert.match(plainOf(panel.render(200)).join('\n'), /Now: ✓ Searched file contents in src\./);
  const queued = plain.findIndex((line) => line.includes('Task: later'));
  assert.doesNotMatch(plain[queued + 1] ?? '', /Now:/);
  assert.match(output, /<muted>○<\/muted> <accent>coder\/typescript<\/accent><dim> • queued #2/);
  panel.dispose();
});
it('animates running rows with a repaint timer that exists only while a run is running', () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 });
  try {
    const store = new LiveTranscriptStore();
    start(store, 'a');
    store.updatePhase('a', 'queued');
    let renders = 0;
    const panel = createInlineGuildPanel(
      store,
      {
        requestRender() {
          renders++;
        },
        terminal: { rows: 24 },
      },
      theme,
      () => () => {},
      () => {},
      () => '',
      () => true,
    );
    const row = (phase: string) => [
      'Guild · 1 active',
      `• coder/typescript • ${phase} #1 • 0s • 0 turns`,
    ];
    panel.update(row('queued'), ['a']);
    renders = 0;
    mock.timers.tick(1000);
    assert.equal(renders, 0, 'queued runs never schedule repaints');
    assert.match(panel.render(80)[2], /○ coder\/typescript/);
    store.updatePhase('a', 'running');
    panel.update(row('running'), ['a']);
    renders = 0;
    const frameAt = (now: number) => SPINNER_FRAMES[Math.floor(now / 80) % SPINNER_FRAMES.length];
    assert.equal(stripTerminalSequences(panel.render(80)[2]).trim()[0], frameAt(Date.now()));
    mock.timers.tick(80);
    assert.equal(renders, 1);
    const next = stripTerminalSequences(panel.render(80)[2]).trim()[0];
    assert.equal(next, frameAt(Date.now()));
    assert.notEqual(next, frameAt(Date.now() - 80), 'frame advances');
    mock.timers.tick(800);
    assert.equal(renders, 11);
    store.updatePhase('a', 'waiting');
    panel.update(['Guild · 1 active', '• coder/typescript • waiting #1 • 1s • 0 turns'], ['a']);
    renders = 0;
    mock.timers.tick(1000);
    assert.equal(renders, 0, 'timer stops once nothing runs');
    assert.match(panel.render(80)[2], /◐ coder\/typescript/);
    store.updatePhase('a', 'running');
    panel.update(row('running'), ['a']);
    panel.dispose();
    renders = 0;
    mock.timers.tick(1000);
    assert.equal(renders, 0, 'dispose clears the timer');
  } finally {
    mock.timers.reset();
  }
});

it('moves one row per key press when the terminal also reports key releases', () => {
  const store = new LiveTranscriptStore();
  for (const id of ['one', 'two', 'three']) start(store, id);
  for (let i = 0; i < 30; i++) {
    store.ingest('one', { type: 'message_start', message: { role: 'assistant' } });
    store.ingest('one', {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: `line-${i}` }] },
    });
  }
  let capture: any;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 40 } },
    theme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(['Guild · 3 active', '• one', '• two', '• three'], ['one', 'two', 'three']);
  // Kitty flag 2: each physical press is followed by a release event for the same key.
  const press = (key: 'A' | 'B') => {
    const consumed = capture(`\x1b[1;1:1${key}`);
    const released = capture(`\x1b[1;1:3${key}`);
    return { consumed, released };
  };
  const highlighted = () => panel.render(100).find((line) => line.includes('\x1b[7m'));
  const { consumed, released } = press('A');
  assert.deepEqual(consumed, { consume: true });
  assert.equal(released, undefined, 'releases pass through for pi-tui to drop');
  assert.match(highlighted()!, /three/);
  press('A');
  assert.match(highlighted()!, /two/);
  press('A');
  assert.match(highlighted()!, /one/);
  press('B');
  assert.match(highlighted()!, /two/);
  // Scrolling inside an expanded session also moves one row per press.
  press('A');
  capture('\r');
  const rowOf = (n: number) =>
    panel.render(100).findIndex((line) => new RegExp(`line-${n}\\b`).test(line));
  const top = Number(/line-(\d+)/.exec(panel.render(100).join('\n'))![1]);
  const before = rowOf(top);
  press('A');
  assert.equal(rowOf(top), before + 1);
  panel.dispose();
});

it('keeps delivery status on the collapsed panel and gives an open session the room', () => {
  const store = new LiveTranscriptStore();
  start(store, 'a');
  let capture: any;
  const panel = createInlineGuildPanel(
    store,
    { requestRender() {}, terminal: { rows: 40 } },
    theme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(
    [
      'Guild · 1 occupied · Automatic parent continuation available',
      '⏳ coder/typescript · running · a',
    ],
    ['a'],
  );
  assert.match(
    stripTerminalSequences(panel.render(120)[1]),
    /Automatic parent continuation available/,
  );
  capture('\x1b[A');
  capture('\x1b[C');
  const header = stripTerminalSequences(panel.render(120)[1]);
  assert.match(header, /^ Guild · 1 occupied · ← collapse · Esc back/);
  assert.doesNotMatch(header, /continuation/);
  capture('\x1b[D');
  assert.match(stripTerminalSequences(panel.render(120)[1]), /continuation available/);
  panel.dispose();
});
it("keeps the panel's bottom edge on short terminals, collapsed and expanded", () => {
  const store = new LiveTranscriptStore();
  start(store, 'short');
  store.ingest('short', {
    type: 'tool_execution_start',
    toolCallId: 'c1',
    toolName: 'read',
    args: { path: 'x.ts' },
  });
  let capture: any;
  const tui = { requestRender() {}, terminal: { rows: 8 } };
  const panel = createInlineGuildPanel(
    store,
    tui,
    theme,
    (handler) => {
      capture = handler;
      return () => {};
    },
    () => {},
    () => '',
    () => true,
  );
  panel.update(['Guild · 1 active', '⏳ coder/typescript · running · short'], ['short']);
  const last = (rows: number) => {
    tui.terminal.rows = rows;
    return stripTerminalSequences(panel.render(80).at(-1)!);
  };
  // Now and Task rows give way first; the edge never does.
  for (const rows of [8, 10, 11, 12, 13, 20])
    assert.match(last(rows), /^▀+$/, `${rows} rows collapsed`);
  capture('\x1b[A');
  capture('\x1b[C');
  // Too short for roster and session together: the session alone, with its collapse control.
  for (const rows of [12, 13]) assert.match(last(rows), /← collapse/, `${rows} rows expanded`);
  for (const rows of [18, 20, 40]) assert.match(last(rows), /^▀+$/, `${rows} rows expanded`);
  panel.dispose();
});
