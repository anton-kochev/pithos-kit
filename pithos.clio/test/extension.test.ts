import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionUIContext,
  type KeybindingsManager,
  type Theme,
} from '@earendil-works/pi-coding-agent';
import {
  Container,
  getKeybindings,
  stripTerminalSequences,
  TuiAltScreen,
  visibleWidth,
  type Component,
  type Terminal,
  type TUI,
} from '@earendil-works/pi-tui';
import { createChatViewport } from '../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js';
import clio from '../extensions/index.ts';
import { Inbox } from '../src/inbox.ts';
import { makeRepo } from './helpers.ts';

const until = async (check: () => Promise<boolean> | boolean, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

async function start(
  options: {
    plan?: boolean;
    child?: boolean;
    mode?: ExtensionContext['mode'];
    ui?: Partial<ExtensionUIContext>;
    extensions?: ExtensionFactory[];
    paths?: string[];
  } = {},
) {
  const repo = await makeRepo({
    'README.md': '# Guide\n\nIntro.\n',
    'src/flow.js': 'export const steps = [];\n',
  });
  await mkdir(join(repo.root, 'agent'));
  // Keep Pi's own files out of the work tree, as a real project would.
  await repo.write('.gitignore', 'agent/\n');
  await repo.commit('ignore agent dir');
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
    defaultProjectTrust: 'always',
  });
  const runtime = await ModelRuntime.create({
    authPath: join(repo.root, 'agent/auth.json'),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const faux = fauxProvider({
    provider: 'clio-test',
    models: [{ id: 'test', reasoning: false }],
    tokensPerSecond: Infinity,
  });
  runtime.registerNativeProvider(faux.provider);
  await runtime.getAvailable();
  const fixtures: ExtensionFactory = (pi) => {
    pi.on('session_start', () => {
      if (options.plan) pi.appendEntry('plan-theme-state', { active: true });
    });
  };
  const loader = new DefaultResourceLoader({
    cwd: repo.root,
    agentDir: join(repo.root, 'agent'),
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [fixtures, ...(options.paths ? [] : [clio]), ...(options.extensions ?? [])],
    additionalExtensionPaths: options.paths,
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const manager = SessionManager.inMemory(repo.root);
  if (options.child) manager.newSession({ parentSession: '/parent/session.jsonl' });
  const session: AgentSession = (
    await createAgentSession({
      cwd: repo.root,
      agentDir: join(repo.root, 'agent'),
      modelRuntime: runtime,
      model: faux.getModel(),
      thinkingLevel: 'off',
      settingsManager: settings,
      sessionManager: manager,
      resourceLoader: loader,
      tools: ['read'],
    })
  ).session;
  const errors: string[] = [];
  await session.bindExtensions({
    mode: options.mode ?? 'json',
    uiContext: options.ui as ExtensionUIContext | undefined,
    onError: (e) => errors.push(e.error),
  });
  const results = () =>
    manager
      .getBranch()
      .filter((e) => e.type === 'custom_message' && e.customType === 'clio-result')
      .map((e) => String((e as { content: unknown }).content));
  return { ...repo, faux, session, manager, errors, results };
}

function reviewUi(rows = 24, select: ExtensionUIContext['select'] = async () => undefined) {
  initTheme();
  type View = Component & { dispose?(): void };
  const terminal = { rows, columns: 110 };
  const overlays: Array<{ view: View; visible: boolean }> = [];
  let inline: View | undefined;
  const focused = () => overlays.filter((entry) => entry.visible).at(-1)?.view ?? inline;
  const showOverlay: TUI['showOverlay'] = (view, options) => {
    const entry = { view, visible: options?.visible?.(terminal.columns, terminal.rows) ?? true };
    overlays.push(entry);
    return {
      hide() {
        const index = overlays.indexOf(entry);
        if (index >= 0) overlays.splice(index, 1);
      },
    } as ReturnType<TUI['showOverlay']>;
  };
  let redraws = 0;
  let mounts = 0;
  const tui = {
    terminal,
    requestRender() {
      redraws++;
    },
    showOverlay,
  } as TUI;
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as Theme;
  type CustomOptions = Parameters<ExtensionUIContext['custom']>[1];
  const custom: ExtensionUIContext['custom'] = <T>(
    factory: (
      tui: TUI,
      theme: Theme,
      keys: KeybindingsManager,
      done: (result: T) => void,
    ) => View | Promise<View>,
    options?: CustomOptions,
  ) =>
    new Promise<T>((resolve, reject) => {
      mounts++;
      let closed = false;
      let view: View | undefined;
      const done = (result: T) => {
        if (closed) return;
        closed = true;
        if (options?.overlay) overlays.pop();
        else inline = undefined;
        view?.dispose?.();
        resolve(result);
      };
      Promise.resolve(factory(tui, theme, getKeybindings() as KeybindingsManager, done)).then(
        (next) => {
          view = next;
          if (closed) next.dispose?.();
          else if (options?.overlay) {
            const layout =
              typeof options.overlayOptions === 'function'
                ? options.overlayOptions()
                : options.overlayOptions;
            const handle = showOverlay(next, layout);
            options.onHandle?.(handle);
          } else inline = next;
        },
        reject,
      );
    });
  const notifications: string[] = [];
  return {
    ui: {
      custom,
      select,
      notify(message: string) {
        notifications.push(message);
      },
    },
    terminal,
    notifications,
    draw: (width = 110) => focused()?.render(width).join('\n') ?? '',
    isInline: () => inline !== undefined && focused() === inline,
    get mounts() {
      return mounts;
    },
    get redraws() {
      return redraws;
    },
    press: (key: string) => focused()?.handleInput?.(key),
    resetInline() {
      inline?.dispose?.();
      inline = undefined;
    },
    showOverlay: (title: string) => showOverlay({ render: () => [title], invalidate() {} }),
  };
}

// Exercise Pi's pinned fullscreen layout and input routing, not only the component's raw rows.
function fullscreenReviewUi(rows = 24) {
  initTheme();
  type View = Component & { dispose?(): void };
  const noop = () => {};
  let input = (_data: string) => {};
  const terminal = {
    rows,
    columns: 110,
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
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
  const fixed = (...lines: string[]): Component => ({ render: () => lines, invalidate() {} });
  const document = fixed('Transcript');
  const pendingMessages = new Container();
  const status = new Container();
  const widgetsAbove = new Container();
  widgetsAbove.addChild(fixed('Context usage', ''));
  const widgetsBelow = new Container();
  const footer = fixed('Working directory', 'Model', 'Clio background status');
  const editorKeys: string[] = [];
  const editor: Component = {
    ...fixed('Editor'),
    handleInput: (key) => {
      editorKeys.push(key);
    },
  };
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
  tui.setLayoutRoot(viewport.root);
  tui.setFocus(editor);
  tui.start();
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as Theme;
  type CustomOptions = Parameters<ExtensionUIContext['custom']>[1];
  const custom: ExtensionUIContext['custom'] = <T>(
    factory: (
      tui: TUI,
      theme: Theme,
      keys: KeybindingsManager,
      done: (result: T) => void,
    ) => View | Promise<View>,
    options?: CustomOptions,
  ) =>
    new Promise<T>((resolve, reject) => {
      assert.notEqual(options?.overlay, true);
      let closed = false;
      let view: View | undefined;
      const done = (result: T) => {
        if (closed) return;
        closed = true;
        // Match Pi 1.0.3's inline custom completion, including its editor focus restoration.
        editorContainer.clear();
        editorContainer.addChild(editor);
        tui.setFocus(editor);
        tui.requestRender();
        resolve(result);
        view?.dispose?.();
      };
      Promise.resolve(factory(tui, theme, getKeybindings() as KeybindingsManager, done)).then(
        (next) => {
          if (closed) next.dispose?.();
          else {
            view = next;
            editorContainer.clear();
            editorContainer.addChild(next);
            tui.setFocus(next);
            tui.requestRender();
          }
        },
        reject,
      );
    });
  return {
    ui: { custom, select: async () => undefined, notify: noop },
    tui,
    terminal,
    editor,
    editorKeys,
    editorContainer,
    draw() {
      tui.renderNow();
      return stripTerminalSequences(tui.getScreenLines().join('\n'));
    },
    press: (key: string) => input(key),
    addWidget: (...lines: string[]) => widgetsAbove.addChild(fixed(...lines)),
    stop: () => tui.stop(),
  };
}

type TranslateSections = (
  sections: readonly string[],
  signal: AbortSignal,
) => Promise<{ language: string; sections: string[] } | undefined>;

function reviewTranslator(translate: TranslateSections): ExtensionFactory {
  return (pi) => {
    pi.events.on('pithos.translate.display', (data) => {
      const request = data as { version: number; reply(provider: unknown): void };
      type Section = string | { document: string; start: number; end: number };
      if (request.version === 1)
        request.reply({
          version: 1,
          translate: (sections: Section[], signal: AbortSignal) =>
            translate(
              sections.map((section) =>
                typeof section === 'string'
                  ? section
                  : section.document.slice(section.start, section.end),
              ),
              signal,
            ),
        });
    });
  };
}

test(
  'fullscreen review keeps every action visible as widgets and status take dock space',
  { timeout: 15_000 },
  async () => {
    const ui = fullscreenReviewUi();
    const repo = await start({ mode: 'tui', ui: ui.ui });
    try {
      const inbox = new Inbox(await repo.git.clioDir());
      const newText = Array.from({ length: 40 }, (_, i) => `Step ${i + 1}.`).join('\n');
      const item = await inbox.add('range', 'Needs approval', {
        type: 'edit',
        edit: {
          path: 'README.md',
          oldText: 'Intro.',
          newText,
          kind: 'howto',
          value: 'Explain the change',
          sources: ['file:README.md'],
        },
      });
      const head = await repo.git.head();
      let finished = false;
      const command = repo.session.prompt('/clio review').finally(() => {
        finished = true;
      });
      await until(() => ui.draw().includes('Clio inbox'));
      assert.match(ui.draw(), /Commit it[\s\S]*Drop it[\s\S]*→ Skip[\s\S]*Stop/);
      assert.match(ui.draw(), /Context usage[\s\S]*Clio background status/);
      ui.addWidget('Extra widget 1', 'Extra widget 2', 'Extra widget 3', 'Extra widget 4');
      assert.match(ui.draw(), /Commit it[\s\S]*Drop it[\s\S]*→ Skip[\s\S]*Stop/);
      for (let i = 0; i < 15; i++) {
        ui.press(' ');
        ui.draw();
      }
      assert.match(ui.draw(), /… 1 more lines/);
      assert.match(ui.draw(), /→ Skip[\s\S]*Stop/);
      ui.terminal.rows = 12;
      ui.press('\r'); // Resize arrived before the next render.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(finished, false, 'do not confirm against a layout that no longer fits');
      assert.match(ui.draw(), /Enlarge the terminal/);
      ui.press('\r');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(finished, false, 'do not accept a confirmation when the controls cannot fit');
      ui.press('\x1b');
      await command;
      assert.equal(ui.tui.getFocusedComponent(), ui.editor);
      assert.deepEqual(await inbox.list(), [item]);
      assert.equal(await repo.git.head(), head);
      assert.deepEqual(repo.errors, []);
    } finally {
      ui.press('\x1b');
      ui.stop();
      repo.session.dispose();
      await rm(repo.root, { recursive: true, force: true });
    }
  },
);

test(
  'fullscreen review cancellation leaves a newer overlay interactive and restores the editor when it closes',
  { timeout: 15_000 },
  async () => {
    const ui = fullscreenReviewUi(28);
    let requestSignal: AbortSignal | undefined;
    let finish: (() => void) | undefined;
    let other: ReturnType<TUI['showOverlay']> | undefined;
    const translator = reviewTranslator((sections, signal) => {
      requestSignal = signal;
      return new Promise((resolve) => {
        finish = () =>
          resolve({ language: 'French', sections: sections.map(() => 'LATE TRANSLATION') });
      });
    });
    const repo = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
    try {
      const inbox = new Inbox(await repo.git.clioDir());
      const item = await inbox.add('range', 'Needs approval', {
        type: 'edit',
        edit: {
          path: 'README.md',
          oldText: 'Intro.',
          newText: 'Revised.',
          kind: 'howto',
          value: 'Explain the change',
          sources: ['file:README.md'],
        },
      });
      const head = await repo.git.head();
      const command = repo.session.prompt('/clio review');
      await until(() => ui.draw().includes('Translating review') && requestSignal !== undefined);
      const overlayKeys: string[] = [];
      const overlay: Component = {
        render: () => ['Transcript search'],
        invalidate() {},
        handleInput(key) {
          if (key === '\x1b') other?.hide();
          else overlayKeys.push(key);
        },
      };
      other = ui.tui.showOverlay(overlay, { anchor: 'top-right', width: 32 });
      assert.equal(ui.tui.getFocusedComponent(), overlay);
      await repo.session.reload();
      await command;
      assert.equal(requestSignal?.aborted, true);
      assert.match(ui.draw(), /Transcript search/);
      assert.equal(
        ui.tui.getFocusedComponent(),
        overlay,
        'cancelling the inline review must not steal overlay focus',
      );
      ui.press('x');
      assert.deepEqual(overlayKeys, ['x']);
      assert.deepEqual(ui.editorKeys, []);
      // Reload can replace the editor while the search stays open. Restore the live slot, not a saved object.
      const replacementKeys: string[] = [];
      const replacement: Component = {
        render: () => ['Replacement editor'],
        invalidate() {},
        handleInput: (key) => {
          replacementKeys.push(key);
        },
      };
      ui.editorContainer.clear();
      ui.editorContainer.addChild(replacement);
      ui.press('\x1b');
      assert.equal(
        ui.tui.getFocusedComponent(),
        replacement,
        'closing the overlay must not restore a disposed review or editor',
      );
      ui.press('y');
      assert.deepEqual(replacementKeys, ['y']);
      assert.deepEqual(ui.editorKeys, []);
      finish?.();
      await new Promise((resolve) => setImmediate(resolve));
      assert.doesNotMatch(ui.draw(), /Clio inbox|LATE TRANSLATION/);
      assert.deepEqual(await inbox.list(), [item]);
      assert.equal(await repo.git.head(), head);
      assert.deepEqual(repo.errors, []);
    } finally {
      other?.hide();
      ui.press('\x1b');
      finish?.();
      ui.stop();
      repo.session.dispose();
      await rm(repo.root, { recursive: true, force: true });
    }
  },
);

test('review shows the original inline and accepts actions without waiting for translation', async (t) => {
  for (const action of ['commit', 'drop', 'skip', 'stop'] as const) {
    await t.test(action, { timeout: 15_000 }, async () => {
      const ui = reviewUi();
      let requestSignal: AbortSignal | undefined;
      let complete: (() => void) | undefined;
      const translator = reviewTranslator((sections, signal) => {
        requestSignal = signal;
        return new Promise((resolve) => {
          complete = () =>
            resolve({ language: 'French', sections: sections.map(() => 'LATE TRANSLATION') });
        });
      });
      const repo = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
      try {
        const inbox = new Inbox(await repo.git.clioDir());
        const item = await inbox.add('range', 'Needs approval', {
          type: 'edit',
          edit: {
            path: 'README.md',
            oldText: 'Intro.',
            newText: 'Revised.',
            kind: 'howto',
            value: 'Explain the change',
            sources: ['file:README.md'],
          },
        });
        const head = await repo.git.head();
        const command = repo.session.prompt('/clio review');
        await until(() => ui.draw().includes('Translating review') && requestSignal !== undefined);
        assert.match(
          ui.draw(),
          /README\.md · Needs approval[\s\S]*Why: Explain the change[\s\S]*- Intro\.[\s\S]*\+ Revised\./,
        );
        assert.match(ui.draw(), /Commit it[\s\S]*Drop it[\s\S]*→ Skip[\s\S]*Stop/);
        assert.ok(ui.isInline(), 'review must not cover the transcript in an overlay');
        if (action === 'commit' || action === 'drop') ui.press('\x1b[A');
        if (action === 'commit') ui.press('\x1b[A');
        if (action === 'stop') ui.press('\x1b[B');
        ui.press('\r');
        await command;
        assert.equal(requestSignal?.aborted, true);
        const redraws = ui.redraws;
        complete?.();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(ui.redraws, redraws);
        assert.equal(ui.draw(), '');
        assert.deepEqual(
          await inbox.list(),
          action === 'commit' || action === 'drop' ? [] : [item],
        );
        if (action === 'commit')
          assert.equal(await repo.git.run(['show', 'HEAD:README.md']), '# Guide\n\nRevised.\n');
        else assert.equal(await repo.git.head(), head);
        assert.deepEqual(repo.errors, []);
      } finally {
        ui.press('\x1b');
        complete?.();
        repo.session.dispose();
        await rm(repo.root, { recursive: true, force: true });
      }
    });
  }
});

test(
  'review replaces only the visible content in place, commits the original proposal and leaves the session unchanged',
  { timeout: 15_000 },
  async () => {
    const ui = reviewUi(120);
    const submitted: Array<readonly string[]> = [];
    const promptTitles: string[] = [];
    const discoveryKeys: string[][] = [];
    const dictionary: Record<string, string> = {
      'Needs approval': 'À approuver',
      'Safer upgrades': 'mises à jour plus sûres',
      'Intro.': 'Introduction.',
    };
    const translator = reviewTranslator(async (sections) => {
      submitted.push(sections);
      return {
        language: 'French',
        sections: sections.map(
          (text) =>
            dictionary[text] ??
            text.replace('Back up before upgrading.', 'Sauvegardez avant la mise à jour.'),
        ),
      };
    });
    const observe: ExtensionFactory = (pi) => {
      pi.on('ui_prompt_start', (event) => {
        if (event.title) promptTitles.push(event.title);
      });
      pi.events.on('pithos.translate.display', (data) =>
        discoveryKeys.push(Object.keys(data as object).sort()),
      );
    };
    const t = await start({ mode: 'tui', ui: ui.ui, extensions: [translator, observe] });
    try {
      const inbox = new Inbox(await t.git.clioDir());
      const newText = [
        'Back up before upgrading.',
        ...Array.from({ length: 38 }, (_, i) => `Line ${i + 1}`),
        'NOT IN PREVIEW',
      ].join('\n');
      await inbox.add('range', 'Needs approval', {
        type: 'edit',
        edit: {
          path: 'README.md',
          oldText: 'Intro.',
          newText,
          kind: 'howto',
          value: 'Safer upgrades',
          sources: ['file:README.md'],
        },
      });
      const entries = structuredClone(t.manager.getEntries());
      const messages = structuredClone(t.session.messages);
      let finished = false;
      const command = t.session.prompt('/clio review').finally(() => {
        finished = true;
      });
      await until(() => finished || ui.draw().includes('À approuver'));
      assert.deepEqual(
        submitted,
        [
          [
            'Needs approval',
            'Safer upgrades',
            'Intro.',
            newText.split('\n').slice(0, 39).join('\n'),
          ],
        ],
        'send only visible prose, not paths, labels or omitted lines',
      );
      assert.deepEqual(discoveryKeys, [['reply', 'version']]);
      const dialog = ui.draw();
      assert.ok(ui.isInline());
      assert.match(dialog, /Clio inbox 1\/1/);
      assert.match(dialog, /Translated · French/);
      assert.match(dialog, /README\.md · À approuver/);
      assert.match(dialog, /Why: mises à jour plus sûres/);
      assert.match(dialog, /- Introduction\.[\s\S]*\+ Sauvegardez avant la mise à jour\./);
      assert.match(dialog, /… 1 more lines/);
      assert.match(dialog, /Commit it[\s\S]*Drop it[\s\S]*→ Skip[\s\S]*Stop/);
      assert.doesNotMatch(
        dialog,
        /Translating review|Translated reading copy|Needs approval|Safer upgrades|- Intro\.|Back up before upgrading\.|NOT IN PREVIEW/,
      );
      ui.press('\x1b[A');
      ui.press('\x1b[A');
      ui.press('\r');
      await command;
      assert.equal(await t.git.run(['show', 'HEAD:README.md']), `# Guide\n\n${newText}\n`);
      assert.equal((await inbox.list()).length, 0);
      assert.deepEqual(t.manager.getEntries(), entries);
      assert.deepEqual(t.session.messages, messages);
      assert.deepEqual(promptTitles, []);
      assert.equal(t.faux.state.callCount, 0);
      assert.deepEqual(t.errors, []);
    } finally {
      ui.press('\x1b');
      t.session.dispose();
      await rm(t.root, { recursive: true, force: true });
    }
  },
);

test(
  'review scrolls new-page previews and ignores a skipped item’s late translation',
  { timeout: 15_000 },
  async () => {
    const ui = reviewUi();
    const requests: { sections: readonly string[]; signal: AbortSignal; complete(): void }[] = [];
    const translator = reviewTranslator(
      (sections, signal) =>
        new Promise((resolve) => {
          requests.push({
            sections,
            signal,
            complete: () =>
              resolve({
                language: 'French',
                sections: sections.map((text) =>
                  text.replace('New proposal', 'Nouvelle proposition'),
                ),
              }),
          });
        }),
    );
    const t = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
    try {
      const inbox = new Inbox(await t.git.clioDir());
      const names = new Map<string, string>();
      for (const name of ['Alpha', 'Beta']) {
        const content = [
          `New proposal ${name}`,
          ...Array.from({ length: 39 }, (_, i) => `Details ${i + 1}`),
          `Hidden ${name}`,
        ].join('\n');
        const item = await inbox.add('range', 'Needs approval', {
          type: 'create',
          create: {
            path: `docs/${name}.md`,
            content,
            kind: 'howto',
            value: 'Provide instructions',
            sources: ['file:README.md'],
          },
        });
        names.set(item.id, name);
      }
      const [first, second] = await inbox.list();
      const firstName = names.get(first.id)!;
      const secondName = names.get(second.id)!;
      const head = await t.git.head();
      const command = t.session.prompt('/clio review');
      await until(() => ui.draw().includes('Translating review') && requests.length === 1);
      assert.equal(first.change.type, 'create');
      assert.deepEqual(requests[0].sections, [
        'Needs approval',
        'Provide instructions',
        first.change.create.content.split('\n').slice(0, 40).join('\n'),
      ]);
      const original = ui.draw();
      assert.ok(original.includes(`docs/${firstName}.md`));
      assert.ok(original.includes(`+ New proposal ${firstName}`));
      assert.ok(original.split('\n').length <= ui.terminal.rows);
      ui.press('\x1b[6~');
      assert.doesNotMatch(ui.draw(), /New proposal/);
      ui.press('\x1b[5~');
      assert.ok(ui.draw().includes(`+ New proposal ${firstName}`));
      for (let i = 0; i < 5; i++) {
        ui.press('\x1b[6~');
        ui.draw();
      }
      assert.match(ui.draw(), /… 1 more lines/);
      assert.equal(requests.length, 1, 'do not translate later items in advance');
      ui.press('\r'); // Skip while the first request is still pending.
      await until(() => ui.draw().includes('Clio inbox 2/2') && requests.length === 2);
      assert.equal(requests[0].signal.aborted, true);
      assert.ok(requests[1].sections.at(-1)?.startsWith(`New proposal ${secondName}\n`));
      requests[0].complete();
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(ui.draw().includes(`+ New proposal ${secondName}`));
      assert.doesNotMatch(ui.draw(), /Translated ·|Nouvelle proposition/);
      ui.press('\x1b[A');
      requests[1].complete();
      await until(() => ui.draw().includes('Translated · French'));
      const translated = ui.draw();
      assert.ok(translated.includes(`+ Nouvelle proposition ${secondName}`));
      assert.doesNotMatch(translated, /New proposal|Translating review/);
      assert.match(translated, /→ Drop it/);
      assert.equal(ui.mounts, 2, 'one view per item, not one view per language');
      for (let i = 0; i < 5; i++) {
        ui.press(' ');
        ui.draw();
      }
      assert.match(ui.draw(), /… 1 more lines/);
      assert.doesNotMatch(ui.draw(), /Hidden/);
      for (let i = 0; i < 5; i++) {
        ui.press('b');
        ui.draw();
      }
      assert.ok(ui.draw().includes(`+ Nouvelle proposition ${secondName}`));
      ui.press('\r'); // Drop the second item only.
      await command;
      assert.deepEqual(
        (await inbox.list()).map((item) => item.id),
        [first.id],
      );
      assert.equal(await t.git.head(), head);
      assert.deepEqual(t.errors, []);
    } finally {
      ui.press('\x1b');
      for (const request of requests) request.complete();
      t.session.dispose();
      await rm(t.root, { recursive: true, force: true });
    }
  },
);

test(
  'review keeps the current diff section and selected action when translation reflows preceding text',
  { timeout: 15_000 },
  async () => {
    const ui = reviewUi();
    let complete: (() => void) | undefined;
    const translator = reviewTranslator(
      (sections) =>
        new Promise((resolve) => {
          complete = () =>
            resolve({
              language: 'French',
              sections: sections.map((text) =>
                text === 'Explain the change'
                  ? 'Explication longue. '.repeat(100).trim()
                  : text.replaceAll('Step ', 'Étape '),
              ),
            });
        }),
    );
    const repo = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
    try {
      const inbox = new Inbox(await repo.git.clioDir());
      const newText = Array.from({ length: 30 }, (_, i) => `Step ${i + 1}.`).join('\n');
      await inbox.add('range', 'Needs approval', {
        type: 'edit',
        edit: {
          path: 'README.md',
          oldText: 'Intro.',
          newText,
          kind: 'howto',
          value: 'Explain the change',
          sources: ['file:README.md'],
        },
      });
      const command = repo.session.prompt('/clio review');
      await until(() => ui.draw().includes('Translating review') && complete !== undefined);
      ui.press('\x1b[6~');
      ui.press('\x1b[A');
      const firstVisibleStep = ui
        .draw()
        .split('\n')
        .find((line) => line.trimStart().startsWith('+ Step '));
      assert.ok(
        firstVisibleStep && !firstVisibleStep.includes('Step 1.'),
        'start partway through the added text',
      );
      complete?.();
      await until(() => ui.draw().includes('Translated · French'));
      const firstVisibleTranslation = ui
        .draw()
        .split('\n')
        .find((line) => line.trimStart().startsWith('+ Étape '));
      assert.equal(
        firstVisibleTranslation?.trim(),
        firstVisibleStep.trim().replace('Step ', 'Étape '),
      );
      assert.match(ui.draw(), /→ Drop it/);
      assert.equal(ui.mounts, 1);
      assert.ok(ui.isInline());
      ui.press('\x1b');
      await command;
      assert.equal((await inbox.list()).length, 1);
      assert.deepEqual(repo.errors, []);
    } finally {
      ui.press('\x1b');
      complete?.();
      repo.session.dispose();
      await rm(repo.root, { recursive: true, force: true });
    }
  },
);

test('review stays inline without a compatible translator and keeps the original picker outside the TUI', async (t) => {
  let requests = 0;
  const failedTranslator = reviewTranslator(async () => {
    requests++;
    throw new Error('PRIVATE provider details');
  });
  const outdated: ExtensionFactory = (pi) => {
    pi.events.on('pithos.translate.display', (data) => {
      (data as { reply(provider: unknown): void }).reply({
        version: 0,
        translate() {
          requests++;
        },
      });
    });
  };
  for (const scenario of [
    { name: 'missing', extensions: [], requests: 0 },
    { name: 'older protocol', extensions: [outdated], requests: 0 },
    { name: 'ambiguous providers', extensions: [failedTranslator, failedTranslator], requests: 0 },
    { name: 'RPC', mode: 'rpc' as const, extensions: [failedTranslator], requests: 0 },
  ]) {
    await t.test(scenario.name, async () => {
      let title = '';
      let labels: string[] = [];
      const ui = reviewUi(24, async (text, choices) => {
        title = text;
        labels = choices;
        return 'unexpected';
      });
      const repo = await start({
        mode: scenario.mode ?? 'tui',
        ui: ui.ui,
        extensions: scenario.extensions,
      });
      try {
        const inbox = new Inbox(await repo.git.clioDir());
        const item = await inbox.add('range', 'Needs approval', {
          type: 'edit',
          edit: {
            path: 'README.md',
            oldText: 'Intro.',
            newText: 'Revised.',
            kind: 'howto',
            value: 'Explain the change',
            sources: ['file:README.md'],
          },
        });
        const head = await repo.git.head();
        const before = requests;
        let finished = false;
        const command = repo.session.prompt('/clio review').finally(() => {
          finished = true;
        });
        await until(() => finished || ui.draw().includes('→ Skip'));
        if (scenario.mode === 'rpc') {
          assert.match(title, /README\.md · Needs approval[\s\S]*- Intro\.[\s\S]*\+ Revised\./);
          assert.deepEqual(labels, ['Commit it', 'Drop it', 'Skip', 'Stop']);
        } else {
          assert.ok(ui.isInline());
          assert.match(ui.draw(), /README\.md · Needs approval[\s\S]*- Intro\.[\s\S]*\+ Revised\./);
          assert.match(ui.draw(), /Commit it[\s\S]*Drop it[\s\S]*→ Skip[\s\S]*Stop/);
          assert.doesNotMatch(ui.draw(), /Translating review|Translated ·/);
          assert.equal(title, '', 'must not open the original selector as a second view');
          ui.press('\x1b');
        }
        await command;
        assert.equal(requests - before, scenario.requests);
        assert.equal(await repo.git.head(), head);
        assert.deepEqual(await inbox.list(), [item]);
        assert.deepEqual(repo.errors, []);
      } finally {
        ui.press('\x1b');
        repo.session.dispose();
        await rm(repo.root, { recursive: true, force: true });
      }
    });
  }
});

test('provider failures and invalid copies leave the original review and its selection intact', async (t) => {
  const failures: [
    string,
    (sections: readonly string[]) => Awaited<ReturnType<TranslateSections>>,
  ][] = [
    [
      'provider error',
      () => {
        throw new Error('PRIVATE provider details');
      },
    ],
    ['no result', () => undefined],
    ['missing section', (sections) => ({ language: 'French', sections: sections.slice(1) })],
    [
      'blank section',
      (sections) => ({
        language: 'French',
        sections: sections.map((_text, i) => (i === 0 ? ' ' : 'Translated prose')),
      }),
    ],
    [
      'multiline language',
      (sections) => ({ language: 'French\nInjected row', sections: [...sections] }),
    ],
    ['unsafe language', (sections) => ({ language: 'French\x1b[31m', sections: [...sections] })],
  ];
  for (const [name, respond] of failures) {
    await t.test(name, { timeout: 15_000 }, async () => {
      let reopened = 0;
      let complete: (() => void) | undefined;
      const ui = reviewUi(24, async () => {
        reopened++;
        return 'Stop';
      });
      const translator = reviewTranslator(
        (sections) =>
          new Promise((resolve, reject) => {
            complete = () => {
              try {
                resolve(respond(sections));
              } catch (error) {
                reject(error);
              }
            };
          }),
      );
      const repo = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
      try {
        const inbox = new Inbox(await repo.git.clioDir());
        const item = await inbox.add('range', 'Needs approval', {
          type: 'edit',
          edit: {
            path: 'README.md',
            oldText: 'Intro.',
            newText: 'Revised.',
            kind: 'howto',
            value: 'Explain the change',
            sources: ['file:README.md'],
          },
        });
        const head = await repo.git.head();
        const command = repo.session.prompt('/clio review');
        await until(() => ui.draw().includes('Translating review') && complete !== undefined);
        ui.press('\x1b[A');
        complete?.();
        await until(() => !ui.draw().includes('Translating review'));
        assert.equal(reopened, 0);
        assert.equal(ui.mounts, 1);
        assert.ok(ui.isInline());
        assert.match(ui.draw(), /README\.md · Needs approval[\s\S]*- Intro\.[\s\S]*\+ Revised\./);
        assert.match(ui.draw(), /→ Drop it/);
        assert.doesNotMatch(ui.draw(), /Translated ·|Translated prose|PRIVATE|Injected row/);
        ui.press('\x1b');
        await command;
        assert.equal(await repo.git.head(), head);
        assert.deepEqual(await inbox.list(), [item]);
        assert.deepEqual(repo.errors, []);
      } finally {
        ui.press('\x1b');
        complete?.();
        repo.session.dispose();
        await rm(repo.root, { recursive: true, force: true });
      }
    });
  }
});

test('Escape and reload abort a pending review translation and ignore late results', async (t) => {
  for (const cancel of [
    'escape',
    'reload',
    'reload with another overlay',
    'host reset before reload',
  ] as const) {
    await t.test(cancel, { timeout: 15_000 }, async () => {
      let requestSignal: AbortSignal | undefined;
      let finish: (() => void) | undefined;
      let fallback = 0;
      const ui = reviewUi(24, async () => {
        fallback++;
        return 'Commit it';
      });
      const translator = reviewTranslator((sections, signal) => {
        requestSignal = signal;
        return new Promise((resolve) => {
          finish = () => resolve({ language: 'French', sections: [...sections] });
        });
      });
      const repo = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
      try {
        const inbox = new Inbox(await repo.git.clioDir());
        const item = await inbox.add('range', 'Needs approval', {
          type: 'edit',
          edit: {
            path: 'README.md',
            oldText: 'Intro.',
            newText: 'Revised.',
            kind: 'howto',
            value: 'Explain the change',
            sources: ['file:README.md'],
          },
        });
        const head = await repo.git.head();
        let finished = false;
        const command = repo.session.prompt('/clio review').finally(() => {
          finished = true;
        });
        await until(() => ui.draw().includes('Translating review') && requestSignal !== undefined);
        const other =
          cancel === 'reload with another overlay'
            ? ui.showOverlay('Transcript search')
            : undefined;
        if (cancel === 'escape') ui.press('\x1b');
        else {
          if (cancel === 'host reset before reload') {
            ui.resetInline(); // Pi can dispose its dialogs before session_shutdown, without calling done().
            assert.equal(requestSignal?.aborted, true);
          }
          await repo.session.reload();
        }
        await until(() => finished, 2_000);
        await command;
        assert.equal(requestSignal?.aborted, true);
        finish?.();
        await new Promise((resolve) => setImmediate(resolve));
        if (other) {
          assert.equal(ui.draw(), 'Transcript search');
          other.hide();
        }
        assert.equal(ui.draw(), '');
        assert.equal(fallback, 0);
        assert.equal(await repo.git.head(), head);
        assert.deepEqual(await inbox.list(), [item]);
        assert.deepEqual(repo.errors, []);
      } finally {
        ui.press('\x1b');
        finish?.();
        repo.session.dispose();
        await rm(repo.root, { recursive: true, force: true });
      }
    });
  }
});

const clioPath = fileURLToPath(new URL('../extensions/index.ts', import.meta.url));
const translatePath = fileURLToPath(
  new URL('../../pithos.translate/extensions/index.ts', import.meta.url),
);

async function enableOutput(
  repo: Awaited<ReturnType<typeof start>>,
  ui: ReturnType<typeof reviewUi>,
) {
  const boot = repo.session.prompt('/translate output-on');
  await until(() => ui.draw().includes('Target language'));
  for (const letter of 'French') ui.press(letter);
  ui.press('\r');
  await boot;
  assert.match(
    ui.notifications.at(-1) ?? '',
    /Automatic translation is on/,
    repo.errors.join('\n'),
  );
}

test(
  'Clio and Translate work together in either load order and follow output-off',
  { timeout: 15_000 },
  async () => {
    for (const paths of [
      [clioPath, translatePath],
      [translatePath, clioPath],
    ]) {
      const ui = reviewUi(40, async (_title, choices) =>
        choices.includes('Stop') ? 'Stop' : choices[0],
      );
      const repo = await start({ mode: 'tui', ui: ui.ui, paths });
      try {
        const inbox = new Inbox(await repo.git.clioDir());
        await inbox.add('range', 'Needs approval', {
          type: 'edit',
          edit: {
            path: 'README.md',
            oldText: 'Intro.',
            newText: 'Back up first.',
            kind: 'howto',
            value: 'Explain the change',
            sources: ['file:README.md'],
          },
        });
        await enableOutput(repo, ui);
        let request = '';
        repo.faux.setResponses([
          (context) => {
            const source = context.messages.find((message) => message.role === 'user')?.content;
            request = (
              JSON.parse(
                typeof source === 'string'
                  ? source
                  : (source ?? [])
                      .map((block) => (block.type === 'text' ? block.text : ''))
                      .join('\n'),
              ) as { source: string }
            ).source;
            return fauxAssistantMessage(
              JSON.stringify({
                translation: request.replace('Back up first.', 'Sauvegardez d’abord.'),
              }),
            );
          },
        ]);
        const entries = structuredClone(repo.manager.getEntries());
        let finished = false;
        const command = repo.session.prompt('/clio review').finally(() => {
          finished = true;
        });
        await until(() => finished || ui.draw().includes('Translated · French'));
        assert.match(request, /Back up first\./, repo.errors.join('\n'));
        assert.doesNotMatch(
          request,
          /README\.md|Clio inbox|Why:|Translated reading copy|Commit it|Drop it|Skip|Stop|Removed text|Added text/,
        );
        assert.ok(ui.isInline());
        assert.match(ui.draw(), /\+ Sauvegardez d’abord\./);
        assert.doesNotMatch(ui.draw(), /Back up first\./);
        ui.press('\x1b[B');
        ui.press('\r'); // Stop, without touching the item.
        await command;
        assert.deepEqual(repo.manager.getEntries(), entries);
        assert.deepEqual(repo.session.messages, []);
        assert.equal(repo.faux.state.callCount, 1);
        assert.equal((await inbox.list()).length, 1);
        await repo.session.prompt('/translate output-off');
        const originalReview = repo.session.prompt('/clio review');
        await until(() => ui.draw().includes('→ Skip'));
        assert.ok(ui.isInline());
        assert.match(ui.draw(), /\+ Back up first\./);
        assert.doesNotMatch(ui.draw(), /Translated ·|Translating review|Sauvegardez/);
        ui.press('\x1b');
        await originalReview;
        assert.equal(repo.faux.state.callCount, 1);
        assert.equal((await inbox.list()).length, 1);
        assert.deepEqual(repo.errors, []);
      } finally {
        ui.press('\x1b');
        repo.session.dispose();
        await rm(repo.root, { recursive: true, force: true });
      }
    }
  },
);

test('review does not send code cut by proposal boundaries or the 40-line preview', async (t) => {
  for (const scenario of ['edit', 'create', 'stale edit'] as const) {
    await t.test(scenario, { timeout: 15_000 }, async () => {
      const ui = reviewUi(120, async (_title, choices) =>
        choices.includes('Stop') ? 'Stop' : choices[0],
      );
      const repo = await start({ mode: 'tui', ui: ui.ui, paths: [clioPath, translatePath] });
      try {
        await repo.write(
          'README.md',
          'Your commands:\n\n```sh\nPRIVATE_OLD_COMMAND\n```\n\nAFTER_EXISTING_EDIT\n',
        );
        await repo.commit('fixture: fenced command');
        const inbox = new Inbox(await repo.git.clioDir());
        const evidence = {
          kind: 'howto' as const,
          value: 'Explain the change',
          sources: ['file:README.md'],
        };
        const content = [
          'Page opening',
          ...Array.from({ length: 37 }, () => 'Some detail'),
          'Command `PRIVATE_INLINE_OPEN',
          'PRIVATE_INLINE_END',
          'HIDDEN_CODE_BOUNDARY`',
          'AFTER_NEW_PAGE',
        ].join('\n');
        const oldText = scenario === 'stale edit' ? 'PRIVATE_STALE_COMMAND' : 'PRIVATE_OLD_COMMAND';
        await inbox.add(
          'range',
          'Needs approval',
          scenario === 'create'
            ? { type: 'create', create: { ...evidence, path: 'docs/Page.md', content } }
            : {
                type: 'edit',
                edit: { ...evidence, path: 'README.md', oldText, newText: 'PRIVATE_NEW_COMMAND' },
              },
        );
        await enableOutput(repo, ui);
        let request = '';
        repo.faux.setResponses([
          (context) => {
            const source = context.messages.find((message) => message.role === 'user')?.content;
            request = (
              JSON.parse(
                typeof source === 'string'
                  ? source
                  : (source ?? [])
                      .map((block) => (block.type === 'text' ? block.text : ''))
                      .join('\n'),
              ) as { source: string }
            ).source;
            return fauxAssistantMessage(
              JSON.stringify({
                translation: request.replace('Explain the change', 'Expliquez le changement'),
              }),
            );
          },
        ]);
        let finished = false;
        const command = repo.session.prompt('/clio review').finally(() => {
          finished = true;
        });
        await until(() => finished || ui.draw().includes('Expliquez le changement'));
        assert.match(request, /Explain the change/);
        assert.doesNotMatch(
          request,
          /PRIVATE_|HIDDEN_CODE_BOUNDARY|AFTER_EXISTING_EDIT|AFTER_NEW_PAGE/,
        );
        assert.match(ui.draw(), /Translated · French/);
        assert.match(ui.draw(), /Why: Expliquez le changement/);
        assert.doesNotMatch(ui.draw(), /Removed text|Added text|Explain the change/);
        if (scenario === 'stale edit') {
          assert.match(ui.draw(), /- PRIVATE_STALE_COMMAND[\s\S]*\+ PRIVATE_NEW_COMMAND/);
        } else {
          assert.match(
            ui.draw(),
            scenario === 'edit'
              ? /- PRIVATE_OLD_COMMAND[\s\S]*\+ PRIVATE_NEW_COMMAND/
              : /\+ PRIVATE_INLINE_END/,
          );
        }
        ui.press('\x1b');
        await command;
        assert.deepEqual(repo.errors, []);
      } finally {
        ui.press('\x1b');
        repo.session.dispose();
        await rm(repo.root, { recursive: true, force: true });
      }
    });
  }
});

test('review translates an edit excerpt only when the normalized match is unique and unredacted', async (t) => {
  for (const scenario of [
    { name: 'stale with capture revision', document: 'Different text.\n', eligible: true },
    { name: 'stale', document: 'Different text.\n', eligible: false },
    { name: 'ambiguous', document: 'Intro.\nNext.\nIntro.\nNext.\n', eligible: false },
    {
      name: 'redacted context',
      document: 'Intro.\nNext.\n\napi_key: fixture-only\n',
      eligible: false,
    },
    { name: 'normalized match', document: 'Intro.\r\nNext.\r\n', eligible: true },
  ]) {
    await t.test(scenario.name, { timeout: 15_000 }, async () => {
      const ui = reviewUi(40);
      const submitted: (readonly string[])[] = [];
      const oldText = 'Intro.\nNext.';
      const newText = 'Revised.\nNew details.';
      const dictionary: Record<string, string> = {
        'Needs approval': 'À approuver',
        'Explain the change': 'Expliquez le changement',
        [oldText]: 'Introduction.\nSuite.',
        [newText]: 'Révisé.\nNouveaux détails.',
      };
      const translator = reviewTranslator(async (sections) => {
        submitted.push(sections);
        return { language: 'French', sections: sections.map((text) => dictionary[text] ?? text) };
      });
      const repo = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
      try {
        let range = 'range';
        if (scenario.name === 'stale with capture revision') {
          await repo.write('README.md', `${oldText}\n`);
          await repo.commit('fixture: captured prose');
          range = `1234567..${(await repo.git.head())!.slice(0, 7)}`;
        }
        await repo.write('README.md', scenario.document);
        const inbox = new Inbox(await repo.git.clioDir());
        const item = await inbox.add(range, 'Needs approval', {
          type: 'edit',
          edit: {
            path: 'README.md',
            oldText,
            newText,
            kind: 'howto',
            value: 'Explain the change',
            sources: ['file:README.md'],
          },
        });
        const command = repo.session.prompt('/clio review');
        await until(() => ui.draw().includes('Translated · French'));
        assert.deepEqual(submitted, [
          [
            'Needs approval',
            'Explain the change',
            ...(scenario.eligible ? [oldText, newText] : []),
          ],
        ]);
        assert.match(ui.draw(), /README\.md · À approuver[\s\S]*Why: Expliquez le changement/);
        if (scenario.eligible) {
          assert.match(
            ui.draw(),
            /- Introduction\.[\s\S]*- Suite\.[\s\S]*\+ Révisé\.[\s\S]*\+ Nouveaux détails\./,
          );
          assert.doesNotMatch(ui.draw(), /- Intro\.|\+ Revised\./);
        } else {
          assert.match(
            ui.draw(),
            /- Intro\.[\s\S]*- Next\.[\s\S]*\+ Revised\.[\s\S]*\+ New details\./,
          );
        }
        ui.press('\x1b');
        await command;
        assert.deepEqual(await inbox.list(), [item]);
        assert.deepEqual(repo.errors, []);
      } finally {
        ui.press('\x1b');
        repo.session.dispose();
        await rm(repo.root, { recursive: true, force: true });
      }
    });
  }
});

test(
  'translated review escapes terminal controls and remains bounded and cancellable on resize',
  { timeout: 15_000 },
  async () => {
    const ui = reviewUi(40);
    const translator = reviewTranslator(async (sections) => ({
      language: 'French',
      sections: sections.map((text) =>
        text === 'Revised.' ? `Révisé. \x1b[31m\u202e新しい説明\nक${'\u093e'.repeat(40)}` : text,
      ),
    }));
    const repo = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
    try {
      const inbox = new Inbox(await repo.git.clioDir());
      const item = await inbox.add('range', 'Needs approval', {
        type: 'edit',
        edit: {
          path: 'README.md',
          oldText: 'Intro.',
          newText: 'Revised.',
          kind: 'howto',
          value: 'Explain the change',
          sources: ['file:README.md'],
        },
      });
      const head = await repo.git.head();
      const command = repo.session.prompt('/clio review');
      await until(() => ui.draw().includes('Translated · French'));
      assert.match(ui.draw(), /\+ Révisé\. ⟦U\+001B⟧\[31m⟦U\+202E⟧新しい説明/);
      assert.doesNotMatch(ui.draw(), /\x1b|\u202e/);
      ui.terminal.rows = 20;
      const lines = ui.draw(24).split('\n');
      assert.ok(lines.length <= ui.terminal.rows);
      const pages = [lines];
      for (let i = 0; i < 5; i++) {
        ui.press(' ');
        pages.push(ui.draw(24).split('\n'));
      }
      assert.ok(pages.flat().every((line) => visibleWidth(line) <= 24));
      assert.match(lines.join('\n'), /→ Skip/);
      ui.terminal.rows = 8;
      assert.match(ui.draw(), /Enlarge the terminal/);
      ui.press('\r');
      assert.ok(
        ui.isInline(),
        'a blind confirmation in a too-small terminal must not close the review',
      );
      ui.press('\x1b');
      await command;
      assert.equal(await repo.git.head(), head);
      assert.deepEqual(await inbox.list(), [item]);
      assert.deepEqual(repo.errors, []);
    } finally {
      ui.press('\x1b');
      repo.session.dispose();
      await rm(repo.root, { recursive: true, force: true });
    }
  },
);

const workerReply = [
  fauxAssistantMessage([fauxToolCall('clio_read', { action: 'read', path: 'README.md' })], {
    stopReason: 'toolUse',
  }),
  fauxAssistantMessage(
    JSON.stringify({
      edits: [
        {
          path: 'README.md',
          oldText: 'Intro.',
          newText: 'Intro.\n\nWalkthroughs live in src/flow.json.',
          kind: 'interface',
          value: 'Where walkthrough data lives.',
          sources: ['file:src/flow.json'],
        },
      ],
      unresolved: [],
    }),
  ),
];

test('after the agent settles with a new commit, Clio documents it in the background without a main-model turn', async () => {
  const t = await start();
  try {
    // First settle only places the cursor.
    t.faux.setResponses([fauxAssistantMessage('Hello.')]);
    await t.session.prompt('Hi');
    await until(async () => (await t.git.readCursor('main')) !== undefined);
    assert.match(t.results().join('\n'), /watching main/);

    // The agent's work lands as a commit; the next settle captures it.
    await t.write('src/flow.json', '{"version":1}\n');
    await t.commit('feat(guide): walkthroughs in json');
    t.faux.setResponses([fauxAssistantMessage('Committed the JSON format.'), ...workerReply]);
    const before = t.faux.state.callCount;
    await t.session.prompt('Store walkthroughs as JSON. Yes, do it.');
    await until(() => t.results().some((r) => r.includes('to review')));
    // One main-model call for the turn plus two worker calls; no scheduling turn in between.
    assert.equal(t.faux.state.callCount - before, 3);
    assert.ok(
      !t.session.messages.some((m) => m.role === 'toolResult' && m.toolName === 'clio_capture'),
    );
    // No classifier in this runtime, so the change waits for review instead of being committed.
    const items = await new Inbox(await t.git.clioDir()).list();
    assert.equal(items.length, 1);
    assert.equal(items[0].change.type === 'edit' && items[0].change.edit.path, 'README.md');
    assert.deepEqual(t.errors, []);
  } finally {
    t.session.dispose();
    await rm(t.root, { recursive: true, force: true });
  }
});

test('Plan mode and child sessions never trigger a run', async () => {
  for (const options of [{ plan: true }, { child: true }]) {
    const t = await start(options);
    try {
      t.faux.setResponses([fauxAssistantMessage('Hello.')]);
      await t.session.prompt('Hi');
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(await t.git.readCursor('main'), undefined, JSON.stringify(options));
      assert.deepEqual(t.results(), []);
    } finally {
      t.session.dispose();
      await rm(t.root, { recursive: true, force: true });
    }
  }
});

test('/clio --help and /clio status answer without calling a model', async () => {
  const t = await start();
  try {
    await t.session.prompt('/clio --help');
    await t.session.prompt('/clio status');
    await t.session.prompt('/clio status --probe');
    const text = t.results().join('\n');
    assert.match(text, /Usage: \/clio/);
    assert.match(text, /status --probe/);
    assert.match(text, /Clio status · branch main/);
    assert.match(
      text,
      /Classifier: unavailable \(no classifier configured\); nothing is auto-committed, every change goes to the inbox/,
    );
    assert.match(text, /Config: autoCommit on · limits 5m 0s and \$0\.5 per run/);
    assert.match(
      text,
      /Worker: this session's model \(clio-test\/test, thinking off\)\. Set "model" and "thinking": "low"/,
    );
    assert.equal(t.faux.state.callCount, 0);
  } finally {
    t.session.dispose();
    await rm(t.root, { recursive: true, force: true });
  }
});

test('progress line and elapsed time format', async () => {
  const { formatElapsed, progressLine } = await import('../extensions/index.ts');
  assert.equal(formatElapsed(41_900), '41s');
  assert.equal(formatElapsed(70_000), '1m 10s');
  assert.equal(
    progressLine(
      { range: 'a90c9cb..bdaca7a', step: 'drafting, request 3 of 16', startedAt: 0 },
      41_000,
    ),
    'Clio · a90c9cb..bdaca7a · drafting, request 3 of 16 · 41s',
  );
});
