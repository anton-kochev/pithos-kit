import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import type {
  ExtensionCommandContext,
  ExtensionUIContext,
  Theme,
} from '@earendil-works/pi-coding-agent';
import {
  Container,
  KeybindingsManager,
  TUI_KEYBINDINGS,
  TuiAltScreen,
  TuiMainScreen,
  stripTerminalSequences,
  type Component,
  type Terminal,
  type TUI,
} from '@earendil-works/pi-tui';
import { createChatViewport } from '../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js';
import {
  captureTaskSession,
  releaseSessionTasks,
  runSessionOperation,
} from '../src/session-store.ts';
import { showTaskList, type CommentPublisher } from '../src/ui.ts';
import { commentDraftsFor, forgetCommentDraft } from '../src/comment-drafts.ts';

const theme = {
  fg: (_color: string, text: string) => text,
  strikethrough: (text: string) => text,
} as Theme;
type View = Component & { dispose?(): void };

// Use the pinned Pi viewport and input routing to catch clipping that raw component renders cannot see.
async function inlineUi(
  t: TestContext,
  rows = 40,
  columns = 120,
  stacked = false,
  mode: 'fullscreen' | 'regular' = 'fullscreen',
  persisted = false,
) {
  const cwd = await mkdtemp(join(tmpdir(), 'telos-inline-ui-'));
  const sessionFile = persisted ? join(cwd, 'session.jsonl') : undefined;
  if (sessionFile)
    await writeFile(
      sessionFile,
      JSON.stringify({ type: 'session', id: 'inline-ui-fixture', cwd }) + '\n',
    );
  const noop = () => {};
  let input = (_data: string) => {};
  const terminal = {
    rows,
    columns,
    kittyProtocolActive: false,
    start(onInput) {
      input = onInput;
    },
    stop: noop,
    async drainInput() {},
    write: noop,
    moveBy: noop,
    hideCursor: noop,
    showCursor: noop,
    clearLine: noop,
    clearFromCursor: noop,
    clearScreen: noop,
    setTitle: noop,
    setProgress: noop,
  } satisfies Terminal;
  const tui =
    mode === 'fullscreen'
      ? new TuiAltScreen(terminal, false, undefined, { mouse: false })
      : new TuiMainScreen(terminal);
  const fixed = (...lines: string[]): Component => ({ render: () => lines, invalidate() {} });
  const document = fixed('Transcript stays above tasks');
  const pendingMessages = new Container();
  const status = new Container();
  const widgetsAbove = new Container();
  widgetsAbove.addChild(fixed('Context usage', ''));
  const widgetsBelow = new Container();
  const footer = fixed('Working directory', 'Model', 'Tasks · □ 12 · ▣ 0 · ■ 0');
  const editor = fixed('Chat editor');
  const editorContainer = new Container();
  editorContainer.addChild(editor);
  const viewport = createChatViewport({
    document,
    pendingMessages,
    status,
    widgetsAbove,
    editor: editorContainer,
    widgetsBelow,
    footer,
  });
  for (const child of [
    document,
    pendingMessages,
    status,
    widgetsAbove,
    editorContainer,
    widgetsBelow,
    footer,
  ])
    tui.addChild(child);
  if (tui instanceof TuiAltScreen) tui.setLayoutRoot(viewport.root);
  tui.setFocus(editor);
  tui.start();
  let mounted = Promise.withResolvers<View>();
  let hostSettlements = 0;
  let editorText = '';
  const dialogs: View[] = [];
  const mount = (view: View) => {
    editorContainer.clear();
    editorContainer.addChild(view);
    tui.setFocus(view);
    tui.requestRender();
  };
  const custom: ExtensionUIContext['custom'] = <T>(
    factory: (
      tui: TUI,
      theme: Theme,
      keys: KeybindingsManager,
      done: (result: T) => void,
    ) => View | Promise<View>,
    options?: Parameters<ExtensionUIContext['custom']>[1],
  ) =>
    new Promise<T>((resolve, reject) => {
      assert.notEqual(options?.overlay, true);
      let view: View | undefined;
      let closed = false;
      const done = (result: T) => {
        if (closed) return;
        closed = true;
        hostSettlements++;
        if (stacked) {
          const index = dialogs.indexOf(view!);
          if (index >= 0) {
            dialogs.splice(index, 1);
            if (index === dialogs.length) mount(dialogs.at(-1) ?? editor);
          }
        } else mount(editor);
        // Both versions restore the editor text saved at custom() entry.
        editorText = '';
        resolve(result);
        view?.dispose?.();
        tui.requestRender();
      };
      Promise.resolve(factory(tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), done)).then(
        (next) => {
          if (closed) return;
          view = next;
          if (stacked) dialogs.push(view);
          mount(view);
          mounted.resolve(view);
        },
        reject,
      );
    });
  const ctx = {
    cwd,
    mode: 'tui',
    hasUI: true,
    ui: {
      custom,
      onTerminalInput: (listener: Parameters<TUI['addInputListener']>[0]) =>
        tui.addInputListener(listener),
      getEditorText: () => editorText,
      setEditorText: (text: string) => {
        editorText = text;
      },
      getEditorComponent: () => undefined,
    },
    sessionManager: {
      getSessionId: () => 'inline-ui-fixture',
      getSessionFile: () => sessionFile,
    },
  } as unknown as ExtensionCommandContext;
  const owner = captureTaskSession(ctx);
  const views = new Set<() => void>();
  let running: Promise<void> | undefined;
  t.after(async () => {
    for (const close of views) close();
    await running;
    tui.stop();
    forgetCommentDraft(owner);
    await releaseSessionTasks(owner);
    await rm(cwd, { recursive: true, force: true });
  });
  const screenLines = () => {
    if (tui instanceof TuiAltScreen) return tui.getScreenLines();
    const frame = tui.captureRenderState();
    return frame.previousLines.slice(
      frame.previousViewportTop,
      frame.previousViewportTop + terminal.rows,
    );
  };
  return {
    tui,
    terminal,
    owner,
    editor,
    editorContainer,
    screenLines,
    get hostSettlements() {
      return hostSettlements;
    },
    get editorText() {
      return editorText;
    },
    async open(publisher?: CommentPublisher, waitForLoad = true) {
      mounted = Promise.withResolvers<View>();
      const loaded = Promise.withResolvers<void>();
      running = showTaskList(ctx, owner, views, () => loaded.resolve(), publisher);
      const view = await mounted.promise;
      if (waitForLoad)
        await Promise.race([
          loaded.promise,
          running.then(() => {
            throw new Error('Task view closed before loading');
          }),
        ]);
      return view;
    },
    closed: () => running,
    retire: () => {
      for (const close of views) close();
    },
    replace(textAfter = '') {
      const other: View = {
        ...fixed('Newer inline approval'),
        handleInput(key) {
          if (key !== '\r') return;
          if (stacked) dialogs.pop();
          editorText = textAfter;
          mount(stacked ? (dialogs.at(-1) ?? editor) : editor);
        },
      };
      if (stacked) dialogs.push(other);
      mount(other);
      return other;
    },
    press(key: string) {
      input(key);
    },
    draw() {
      tui.renderNow();
      return stripTerminalSequences(screenLines().join('\n'));
    },
    addWidget(...lines: string[]) {
      widgetsAbove.addChild(fixed(...lines));
    },
    addBelow(...lines: string[]) {
      widgetsBelow.addChild(fixed(...lines));
    },
  };
}

it(
  'fits the original inline task list and keeps selection, controls and Pi footer visible in the actual fullscreen dock',
  { timeout: 5000 },
  async (t) => {
    const ui = await inlineUi(t, 26);
    for (let i = 0; i < 12; i++)
      await runSessionOperation(ui.owner, { action: 'create', title: `Task row ${i + 1}` });
    await ui.open();
    const original = ui.draw();
    assert.match(
      original,
      /Transcript stays above tasks[\s\S]*Context usage[\s\S]*Telos Tasks[\s\S]*1–10 of 12[\s\S]*Working directory[\s\S]*Tasks · □ 12/,
    );
    ui.addWidget('Extra widget one', 'Extra widget two', 'Extra widget three', 'Extra widget four');
    ui.addBelow('Below-editor widget');
    const crowded = ui.draw();
    assert.match(
      crowded,
      /Extra widget four[\s\S]*Telos Tasks[\s\S]*Esc[\s\S]*Below-editor widget[\s\S]*Tasks · □ 12/,
    );
    for (let i = 0; i < 11; i++) {
      ui.press('\x1b[B');
      ui.draw();
    }
    assert.match(ui.draw(), /› □ TSK-[a-f0-9]+ ●○○ Task row 12[\s\S]*Esc[\s\S]*Tasks · □ 12/);
    ui.press('q');
    await ui.closed();
    assert.equal(ui.tui.getFocusedComponent(), ui.editor);
  },
);

it(
  'keeps the collapsed indicator and independent thread navigation in the painted fullscreen detail',
  { timeout: 5000 },
  async (t) => {
    const ui = await inlineUi(t);
    const created = await runSessionOperation(ui.owner, {
      action: 'create',
      title: 'Inspect long history',
      notes: 'Pinned description',
    });
    const id = created.task!.id;
    for (let i = 0; i < 20; i++)
      await runSessionOperation(ui.owner, {
        action: 'comment',
        id,
        author: 'agent',
        text: `History entry ${i + 1} — fixture`,
      });
    await ui.open();
    ui.press('\r');
    assert.match(
      ui.draw(),
      /Context usage[\s\S]*Inspect long history[\s\S]*Pinned description[\s\S]*Created[\s\S]*Updated[\s\S]*▸ Comments · 20\/100[\s\S]*Press Tab to expand[\s\S]*Esc[\s\S]*Tasks · □ 12/,
    );
    assert.doesNotMatch(ui.draw(), /History entry \d+/);
    ui.press('\t');
    assert.match(
      ui.draw(),
      /Pinned description[\s\S]*▾ Comments · 20\/100[\s\S]*History entry 20[\s\S]*Tasks · □ 12/,
    );
    for (let i = 0; i < 65; i++) {
      ui.press('\x1b[A');
      ui.draw();
    }
    assert.match(
      ui.draw(),
      /Pinned description[\s\S]*Updated[\s\S]*▾ Comments · 20\/100[\s\S]*History entry 1 — fixture/,
    );
    ui.terminal.rows = 22;
    ui.terminal.columns = 84;
    ui.press('\t');
    assert.match(ui.draw(), /Updated[\s\S]*▸ Comments · 20\/100[\s\S]*Esc[\s\S]*Tasks · □ 12/);
    ui.press('\t');
    assert.match(
      ui.draw(),
      /Updated[\s\S]*▾ Comments · 20\/100[\s\S]*History entry 20[\s\S]*Esc[\s\S]*Tasks · □ 12/,
    );
    ui.press(' ');
    ui.press('\r');
    assert.match(ui.draw(), /▸ Comments · 20\/100/);
    assert.doesNotMatch(ui.draw(), /History entry \d+/);
  },
);

it(
  'requires the composer disclosure and controls to be painted, not merely measured, before posting',
  { timeout: 5000 },
  async (t) => {
    const ui = await inlineUi(t, 24, 84);
    await runSessionOperation(ui.owner, { action: 'create', title: 'Informed comment' });
    const posted: string[] = [];
    const committed = Promise.withResolvers<void>();
    const notice =
      'Input translation is on. Submitting sends comment text to the translation provider.';
    const view = await ui.open({
      prepare: () => ({
        notice,
        publish: async (id, text) => {
          posted.push(text);
          const result = await runSessionOperation(ui.owner, {
            action: 'comment',
            id,
            text,
            author: 'user',
          });
          committed.resolve();
          return result.artifact.tasks;
        },
      }),
    });
    ui.press('\r');
    ui.draw();
    ui.press('c');
    ui.press('Original inline draft');
    // A layout measurement can render our component without drawing its rows yet.
    view.render(84);
    assert.doesNotMatch(ui.screenLines().join('\n'), /Input translation is on/);
    ui.press('\r');
    assert.deepEqual(posted, [], 'unpainted notice must not authorize a post');
    assert.match(
      ui.draw(),
      /Input translation is on[\s\S]*Original inline draft[\s\S]*Esc cancels[\s\S]*Tasks · □ 12/,
    );
    ui.terminal.rows = 23;
    view.render(84); // New budget, but the old fullscreen frame is still painted.
    ui.press('\r');
    assert.deepEqual(
      posted,
      [],
      'a measured resize cannot authorize against an old-size fullscreen frame',
    );
    ui.draw();
    const noticeRow = ui
      .screenLines()
      .findIndex((line) => line.includes('Input translation is on'));
    const cover = ui.tui.showOverlay(
      { render: () => ['Unrelated status'], invalidate() {} },
      { row: noticeRow, col: 0, width: '100%', nonCapturing: true },
    );
    try {
      assert.doesNotMatch(ui.draw(), /Input translation is on/);
      assert.strictEqual(ui.tui.getFocusedComponent(), view);
      ui.press('\r');
      assert.deepEqual(posted, [], 'another component can hide the notice without stealing focus');
    } finally {
      cover.hide();
    }
    ui.draw();
    ui.addWidget('Extra dock row one', 'Extra dock row two');
    ui.press('\r');
    assert.deepEqual(posted, [], 'a dock size change invalidates the painted disclosure');
    assert.match(ui.draw(), /Input translation is on[\s\S]*Esc cancels/);
    ui.press('\r');
    await committed.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(posted, ['Original inline draft']);
    assert.match(ui.draw(), /▾ Comments · 1\/100[\s\S]*Original inline draft/);
  },
);

it(
  'posts after a painted composer with Thai and Lao task titles in both renderer modes',
  { timeout: 5000 },
  async (t) => {
    for (const mode of ['fullscreen', 'regular'] as const) {
      const ui = await inlineUi(t, 40, 120, false, mode);
      await runSessionOperation(ui.owner, { action: 'create', title: 'Thai กำ · Lao ກຳ' });
      const committed = Promise.withResolvers<void>();
      const posted: string[] = [];
      await ui.open({
        prepare: () => ({
          notice:
            'Input translation is on. Submitting sends comment text to the translation provider.',
          publish: async (id, text) => {
            posted.push(text);
            const result = await runSessionOperation(ui.owner, {
              action: 'comment',
              id,
              author: 'user',
              text,
            });
            committed.resolve();
            return result.artifact.tasks;
          },
        }),
      });
      ui.press('\r');
      ui.press('c');
      ui.press('Unicode title fixture');
      assert.match(ui.draw(), /Input translation is on[\s\S]*Esc cancels/);
      ui.press('\r');
      assert.deepEqual(
        posted,
        ['Unicode title fixture'],
        `terminal display normalization must not block ${mode} submissions`,
      );
      await committed.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.match(ui.draw(), /▾ Comments · 1\/100[\s\S]*Unicode title fixture/);
      ui.press('q');
      await ui.closed();
    }
  },
);

it(
  'does not mount a stale task viewer over a dialog opened during interrupted-draft recovery',
  { timeout: 5000 },
  async (t) => {
    const ui = await inlineUi(t);
    const created = await runSessionOperation(ui.owner, {
      action: 'create',
      title: 'Original task',
    });
    const interrupted = Promise.withResolvers<boolean>();
    commentDraftsFor(ui.owner).retain(
      { id: created.task!.id, title: 'Original task', text: 'Draft waiting for commit outcome' },
      interrupted.promise,
    );
    const publisher: CommentPublisher = {
      prepare: () => ({
        notice: undefined,
        publish: async () => {
          throw new Error('Unexpected write');
        },
      }),
    };
    const opening = ui.open(publisher, false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const newer = ui.replace();
    interrupted.resolve(false);
    await opening;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(
      ui.tui.getFocusedComponent() === newer,
      'a late recovery result must not replace the newer approval',
    );
    assert.match(ui.draw(), /Newer inline approval/);
    await ui.closed();
    ui.press('\r');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await ui.open(publisher);
    assert.match(ui.draw(), /Recovered draft[\s\S]*Draft waiting for commit outcome/);
    ui.press('\x1b');
    ui.press('q');
    await ui.closed();
  },
);

it(
  'keeps a newer approval mounted when an initial saved-task read finishes late',
  { timeout: 5000 },
  async (t) => {
    const ui = await inlineUi(t, 40, 120, false, 'fullscreen', true);
    await runSessionOperation(ui.owner, { action: 'create', title: 'Saved fixture' });
    const fs = (await import('node:fs/promises')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalRead = fs.readFile;
    const mock = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
      if (args[0] === ui.owner.filePath) {
        entered.resolve();
        await release.promise;
      }
      return originalRead(...args);
    });
    syncBuiltinESMExports();
    try {
      const opening = ui.open(undefined, false);
      await entered.promise;
      assert.match(ui.draw(), /Loading tasks/);
      const newer = ui.replace();
      release.resolve();
      await opening;
      await ui.closed();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(ui.editorContainer.children, [newer]);
      assert.match(ui.draw(), /Newer inline approval/);
      ui.press('\r');
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(ui.hostSettlements, 1);
    } finally {
      release.resolve();
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

it(
  'retires an already-unfocused loading view without waiting for its interrupted commit',
  { timeout: 5000 },
  async (t) => {
    const ui = await inlineUi(t);
    const created = await runSessionOperation(ui.owner, {
      action: 'create',
      title: 'Waiting task',
    });
    const interrupted = Promise.withResolvers<boolean>();
    commentDraftsFor(ui.owner).retain(
      { id: created.task!.id, title: 'Waiting task', text: 'Keep waiting draft' },
      interrupted.promise,
    );
    const publisher: CommentPublisher = {
      prepare: () => ({
        notice: undefined,
        publish: async () => {
          throw new Error('Unexpected write');
        },
      }),
    };
    await ui.open(publisher, false);
    assert.match(ui.draw(), /Waiting for interrupted comment/);
    const overlay = ui.tui.showOverlay({ render: () => ['Temporary cover'], invalidate() {} });
    t.after(() => {
      interrupted.resolve(false);
      overlay.hide();
    });
    await Promise.resolve();
    const newer = ui.replace();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const retired = await Promise.race([
        ui.closed()!.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 1800);
        }),
      ]);
      assert.ok(retired, 'an interrupted outcome must not keep a displaced loading view alive');
    } finally {
      clearTimeout(timer);
    }
    assert.deepEqual(ui.editorContainer.children, [newer]);
    interrupted.resolve(false);
    overlay.hide();
    ui.press('\r');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await ui.open(publisher);
    assert.match(ui.draw(), /Recovered draft[\s\S]*Keep waiting draft/);
    ui.press('\x1b');
    ui.press('q');
    await ui.closed();
  },
);

it(
  'retires a displaced inline task view without clearing the successor and recovers the cancelled draft',
  { timeout: 5000 },
  async (t) => {
    for (const stacked of [false, true]) {
      const ui = await inlineUi(t, 40, 120, stacked);
      await runSessionOperation(ui.owner, { action: 'create', title: 'Original task' });
      const pending = Promise.withResolvers<never>();
      let signal: AbortSignal | undefined;
      const publisher: CommentPublisher = {
        prepare: () => ({
          notice: undefined,
          publish: (_id, _text, value) => {
            signal = value;
            return pending.promise;
          },
        }),
      };
      await ui.open(publisher);
      ui.press('\r');
      ui.press('c');
      ui.press('Original pending draft');
      ui.draw();
      ui.press('\r');
      assert.ok(signal && !signal.aborted);
      const newer = ui.replace();
      // Also cover a lifecycle event before the focus-loss microtask runs.
      if (stacked) ui.retire();
      await ui.closed();
      assert.ok(signal.aborted, 'the displaced draft must not keep posting');
      assert.strictEqual(ui.tui.getFocusedComponent(), newer);
      assert.deepEqual(ui.editorContainer.children, [newer]);
      assert.match(ui.draw(), /Newer inline approval/);
      assert.equal(
        ui.hostSettlements,
        0,
        "do not call the host's stale done while another dialog owns the slot",
      );
      pending.reject(new Error('Cancelled'));
      ui.press('\r');
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.strictEqual(ui.tui.getFocusedComponent(), ui.editor);
      assert.equal(
        ui.hostSettlements,
        1,
        'settle the raw custom promise when the original editor or the retired view returns safely',
      );
      await ui.open(publisher);
      assert.match(ui.draw(), /Recovered draft[\s\S]*Original pending draft/);
      ui.press('\x1b');
      ui.press('q');
      await ui.closed();
    }
  },
);

it(
  'detects a later inline replacement even if the task viewer already lost focus to another overlay',
  { timeout: 5000 },
  async (t) => {
    const ui = await inlineUi(t);
    await runSessionOperation(ui.owner, { action: 'create', title: 'Displaced after blur' });
    const publisher: CommentPublisher = {
      prepare: () => ({
        notice: undefined,
        publish: async () => {
          throw new Error('Unexpected write');
        },
      }),
    };
    const view = await ui.open(publisher);
    ui.press('\r');
    ui.press('c');
    ui.press('Draft survives later displacement');
    ui.draw();
    const overlay = ui.tui.showOverlay({ render: () => ['Temporary cover'], invalidate() {} });
    t.after(() => overlay.hide());
    await Promise.resolve();
    assert.deepEqual(
      ui.editorContainer.children,
      [view],
      'ordinary focus loss has not yet displaced the inline view',
    );
    const newer = ui.replace();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const retired = await Promise.race([
        ui.closed()!.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 1800);
        }),
      ]);
      assert.ok(
        retired,
        'the existing refresh loop must notice that the already-unfocused view left the slot',
      );
    } finally {
      clearTimeout(timer);
    }
    assert.deepEqual(ui.editorContainer.children, [newer]);
    overlay.hide();
    ui.press('\r');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await ui.open(publisher);
    assert.match(ui.draw(), /Recovered draft[\s\S]*Draft survives later displacement/);
    ui.press('\x1b');
    ui.press('q');
    await ui.closed();
  },
);

it(
  'does not drain a displaced legacy callback over new chat text',
  { timeout: 5000 },
  async (t) => {
    const ui = await inlineUi(t);
    await ui.open();
    const newer = ui.replace('Preserve newer chat draft');
    await ui.closed();
    assert.strictEqual(ui.tui.getFocusedComponent(), newer);
    ui.press('\r');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.strictEqual(ui.tui.getFocusedComponent(), ui.editor);
    assert.equal(ui.editorText, 'Preserve newer chat draft');
    assert.equal(ui.hostSettlements, 0, 'legacy done would overwrite the newer draft');
  },
);

it(
  "retires the inline viewer without stealing an unrelated overlay's focus",
  { timeout: 5000 },
  async (t) => {
    const ui = await inlineUi(t);
    await ui.open();
    const other = { render: () => ['Unrelated prompt'], invalidate() {} };
    const overlay = ui.tui.showOverlay(other);
    t.after(() => overlay.hide());
    ui.retire();
    await ui.closed();
    assert.strictEqual(ui.tui.getFocusedComponent(), other);
    assert.ok(overlay.isFocused());
    overlay.hide();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.strictEqual(ui.tui.getFocusedComponent(), ui.editor);
    assert.equal(ui.hostSettlements, 1);
    assert.doesNotMatch(ui.draw(), /Telos Tasks|Unrelated prompt/);
  },
);
