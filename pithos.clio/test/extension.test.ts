import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type ExtensionContext, type ExtensionFactory, type ExtensionUIContext, type KeybindingsManager, type Theme } from '@earendil-works/pi-coding-agent';
import { getKeybindings, type Component, type TUI } from '@earendil-works/pi-tui';
import clio from '../extensions/index.ts';
import { Inbox } from '../src/inbox.ts';
import { makeRepo } from './helpers.ts';

const until = async (check: () => Promise<boolean> | boolean, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};

async function start(options: { plan?: boolean; child?: boolean; mode?: ExtensionContext['mode']; ui?: Partial<ExtensionUIContext>; extensions?: ExtensionFactory[]; paths?: string[] } = {}) {
  const repo = await makeRepo({ 'README.md': '# Guide\n\nIntro.\n', 'src/flow.js': 'export const steps = [];\n' });
  await mkdir(join(repo.root, 'agent'));
  // Keep Pi's own files out of the work tree, as a real project would.
  await repo.write('.gitignore', 'agent/\n');
  await repo.commit('ignore agent dir');
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, defaultProjectTrust: 'always' });
  const runtime = await ModelRuntime.create({ authPath: join(repo.root, 'agent/auth.json'), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const faux = fauxProvider({ provider: 'clio-test', models: [{ id: 'test', reasoning: false }], tokensPerSecond: Infinity });
  runtime.registerNativeProvider(faux.provider);
  await runtime.getAvailable();
  const fixtures: ExtensionFactory = pi => {
    pi.on('session_start', () => { if (options.plan) pi.appendEntry('plan-theme-state', { active: true }); });
  };
  const loader = new DefaultResourceLoader({ cwd: repo.root, agentDir: join(repo.root, 'agent'), settingsManager: settings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [fixtures, ...(options.paths ? [] : [clio]), ...(options.extensions ?? [])], additionalExtensionPaths: options.paths });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const manager = SessionManager.inMemory(repo.root);
  if (options.child) manager.newSession({ parentSession: '/parent/session.jsonl' });
  const session: AgentSession = (await createAgentSession({ cwd: repo.root, agentDir: join(repo.root, 'agent'), modelRuntime: runtime, model: faux.getModel(), thinkingLevel: 'off', settingsManager: settings, sessionManager: manager, resourceLoader: loader, tools: ['read'] })).session;
  const errors: string[] = [];
  await session.bindExtensions({ mode: options.mode ?? 'json', uiContext: options.ui as ExtensionUIContext | undefined, onError: e => errors.push(e.error) });
  const results = () => manager.getBranch().filter(e => e.type === 'custom_message' && e.customType === 'clio-result').map(e => String((e as { content: unknown }).content));
  return { ...repo, faux, session, manager, errors, results };
}

function reviewUi(rows = 24, select: ExtensionUIContext['select'] = async () => undefined) {
  initTheme();
  type View = Component & { dispose?(): void };
  const terminal = { rows, columns: 110 };
  const overlays: Array<{ view: View; visible: boolean }> = [];
  let inline: View | undefined;
  const focused = () => overlays.filter(entry => entry.visible).at(-1)?.view ?? inline;
  const showOverlay: TUI['showOverlay'] = (view, options) => {
    const entry = { view, visible: options?.visible?.(terminal.columns, terminal.rows) ?? true };
    overlays.push(entry);
    return {
      hide() { const index = overlays.indexOf(entry); if (index >= 0) overlays.splice(index, 1); },
    } as ReturnType<TUI['showOverlay']>;
  };
  const tui = { terminal, requestRender() {}, showOverlay } as TUI;
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
  type CustomOptions = Parameters<ExtensionUIContext['custom']>[1];
  const custom: ExtensionUIContext['custom'] = <T>(factory: (tui: TUI, theme: Theme, keys: KeybindingsManager, done: (result: T) => void) => View | Promise<View>, options?: CustomOptions) => new Promise<T>((resolve, reject) => {
    let closed = false;
    let view: View | undefined;
    const done = (result: T) => {
      if (closed) return;
      closed = true;
      if (options?.overlay) overlays.pop(); else inline = undefined;
      view?.dispose?.();
      resolve(result);
    };
    Promise.resolve(factory(tui, theme, getKeybindings() as KeybindingsManager, done)).then(next => {
      view = next;
      if (closed) next.dispose?.();
      else if (options?.overlay) {
        const layout = typeof options.overlayOptions === 'function' ? options.overlayOptions() : options.overlayOptions;
        const handle = showOverlay(next, layout);
        options.onHandle?.(handle);
      } else inline = next;
    }, reject);
  });
  const notifications: string[] = [];
  return {
    ui: { custom, select, notify(message: string) { notifications.push(message); } }, terminal, notifications,
    draw: (width = 110) => focused()?.render(width).join('\n') ?? '',
    press: (key: string) => focused()?.handleInput?.(key),
    showOverlay: (title: string) => showOverlay({ render: () => [title], invalidate() {} }),
  };
}

type TranslateSections = (sections: readonly string[], signal: AbortSignal) => Promise<{ language: string; sections: string[] } | undefined>;

function reviewTranslator(translate: TranslateSections): ExtensionFactory {
  return pi => {
    pi.events.on('pithos.translate.display', data => {
      const request = data as { version: number; reply(provider: unknown): void };
      type Section = string | { document: string; start: number; end: number };
      if (request.version === 1) request.reply({
        version: 1,
        translate: (sections: Section[], signal: AbortSignal) => translate(sections.map(section =>
          typeof section === 'string' ? section : section.document.slice(section.start, section.end)), signal),
      });
    });
  };
}

test('review displays the translated visible edit but commits the original proposal and never adds either view to the session', { timeout: 15_000 }, async () => {
  const ui = reviewUi(120);
  const submitted: Array<readonly string[]> = [];
  const promptTitles: string[] = [];
  const dictionary: Record<string, string> = {
    'Clio inbox': 'Boîte Clio',
    'Translated reading copy': 'Copie traduite',
    'Needs approval': 'À approuver',
    'Why: Safer upgrades': 'Pourquoi : mises à jour plus sûres',
    'Removed text': 'Texte retiré',
    'Added text': 'Texte ajouté',
    'Intro.': 'Introduction.',
    'Commit it': 'Valider',
  };
  const translator = reviewTranslator(async sections => {
    submitted.push(sections);
    return { language: 'French', sections: sections.map(text => dictionary[text] ?? text.replace('Back up before upgrading.', 'Sauvegardez avant la mise à jour.')) };
  });
  const observe: ExtensionFactory = pi => { pi.on('ui_prompt_start', event => { if (event.title) promptTitles.push(event.title); }); };
  const t = await start({ mode: 'tui', ui: ui.ui, extensions: [translator, observe] });
  try {
    const inbox = new Inbox(await t.git.clioDir());
    const newText = ['Back up before upgrading.', ...Array.from({ length: 38 }, (_, i) => `Line ${i + 1}`), 'NOT IN PREVIEW'].join('\n');
    await inbox.add('range', 'Needs approval', { type: 'edit', edit: { path: 'README.md', oldText: 'Intro.', newText, kind: 'howto', value: 'Safer upgrades', sources: ['file:README.md'] } });
    const entries = structuredClone(t.manager.getEntries());
    const messages = structuredClone(t.session.messages);
    let finished = false;
    const command = t.session.prompt('/clio review').finally(() => { finished = true; });
    await until(() => finished || ui.draw().includes('Copie traduite'));
    assert.equal(submitted.length, 1, 'one display request for the item being reviewed');
    assert.doesNotMatch(submitted[0].join('\n'), /NOT IN PREVIEW|README\.md/);
    const dialog = ui.draw();
    assert.match(dialog, /README\.md · Needs approval/);
    assert.match(dialog, /- Intro\./);
    assert.match(dialog, /\+ Back up before upgrading\./);
    assert.match(dialog, /… 1 more lines/);
    assert.match(dialog, /À approuver/);
    assert.match(dialog, /Pourquoi : mises à jour plus sûres/);
    assert.match(dialog, /Texte retiré[\s\S]*Introduction\.[\s\S]*Texte ajouté[\s\S]*Sauvegardez avant la mise à jour\./);
    assert.match(dialog, /Commit it · Valider/);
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
});

test('review scrolls the original and translated new-page preview and translates later items only after Skip', { timeout: 15_000 }, async () => {
  const ui = reviewUi();
  const submitted: string[] = [];
  const translator = reviewTranslator(async sections => {
    submitted.push(sections.join('\n'));
    return { language: 'French', sections: sections.map(text => text === 'Drop it' ? 'Écarter' : text.replace('New proposal', 'Nouvelle proposition')) };
  });
  const t = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
  try {
    const inbox = new Inbox(await t.git.clioDir());
    const names = new Map<string, string>();
    for (const name of ['Alpha', 'Beta']) {
      const content = [`New proposal ${name}`, ...Array.from({ length: 39 }, (_, i) => `Details ${i + 1}`), `Hidden ${name}`].join('\n');
      const item = await inbox.add('range', 'Needs approval', { type: 'create', create: { path: `docs/${name}.md`, content, kind: 'howto', value: 'Provide instructions', sources: ['file:README.md'] } });
      names.set(item.id, name);
    }
    const [first, second] = await inbox.list();
    const firstName = names.get(first.id)!;
    const secondName = names.get(second.id)!;
    const head = await t.git.head();
    const command = t.session.prompt('/clio review');
    await until(() => ui.draw().includes('Drop it · Écarter'));
    assert.equal(submitted.length, 1);
    assert.ok(submitted[0].includes(`New proposal ${firstName}`));
    assert.ok(!submitted[0].includes(secondName));
    assert.doesNotMatch(submitted[0], /Hidden|Removed text/);
    const original = ui.draw();
    assert.ok(original.includes(`docs/${firstName}.md`));
    assert.ok(original.includes(`+ New proposal ${firstName}`));
    assert.ok(original.split('\n').length <= ui.terminal.rows);
    const pages = [original];
    for (let i = 0; i < 9; i++) {
      ui.press('\x1b[6~');
      pages.push(ui.draw());
    }
    assert.ok(pages.join('\n').includes(`Nouvelle proposition ${firstName}`));
    assert.match(pages.join('\n'), /… 1 more lines/);
    assert.doesNotMatch(pages.join('\n'), /Removed text|Hidden/);
    ui.press('\r'); // Skip is the default in the translated dialog.
    await until(() => ui.draw().includes('Clio inbox 2/2'));
    assert.equal(submitted.length, 2);
    assert.ok(submitted[1].includes(`New proposal ${secondName}`));
    ui.press('\x1b[A');
    ui.press('\r'); // Drop the second item only.
    await command;
    assert.deepEqual((await inbox.list()).map(item => item.id), [first.id]);
    assert.equal(await t.git.head(), head);
    assert.deepEqual(t.errors, []);
  } finally {
    ui.press('\x1b');
    t.session.dispose();
    await rm(t.root, { recursive: true, force: true });
  }
});

test('review falls back to original labels and never commits for an unknown selection', async t => {
  let requests = 0;
  const failedTranslator = reviewTranslator(async () => {
    requests++;
    throw new Error('PRIVATE provider details');
  });
  const outdated: ExtensionFactory = pi => {
    pi.events.on('pithos.translate.display', data => {
      (data as { reply(provider: unknown): void }).reply({ version: 0, translate() { requests++; } });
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
      const ui = reviewUi(24, async (text, choices) => { title = text; labels = choices; return 'unexpected'; });
      const repo = await start({ mode: scenario.mode ?? 'tui', ui: ui.ui, extensions: scenario.extensions });
      try {
        const inbox = new Inbox(await repo.git.clioDir());
        const item = await inbox.add('range', 'Needs approval', { type: 'edit', edit: { path: 'README.md', oldText: 'Intro.', newText: 'Revised.', kind: 'howto', value: 'Explain the change', sources: ['file:README.md'] } });
        const head = await repo.git.head();
        const before = requests;
        let finished = false;
        const command = repo.session.prompt('/clio review').finally(() => { finished = true; });
        await until(() => finished || ui.draw().includes('→ Skip'));
        if (!finished) ui.press('\x1b');
        await command;
        assert.equal(requests - before, scenario.requests);
        assert.match(title, /README\.md · Needs approval[\s\S]*- Intro\.[\s\S]*\+ Revised\./);
        assert.deepEqual(labels, ['Commit it', 'Drop it', 'Skip', 'Stop']);
        assert.equal(await repo.git.head(), head);
        assert.deepEqual(await inbox.list(), [item]);
        assert.deepEqual(repo.errors, []);
      } finally {
        repo.session.dispose();
        await rm(repo.root, { recursive: true, force: true });
      }
    });
  }
});

test('provider failures and invalid labels keep an original preview open without reopening the picker', async t => {
  for (const [name, translate] of [
    ['provider error', () => { throw new Error('PRIVATE provider details'); }],
    ['conflicting action label', (text: string) => text === 'Commit it' ? 'Drop it' : text],
    ['multiline title', (text: string) => text === 'Clio inbox' ? 'Boîte\nInjected row' : text],
  ] as const) {
    await t.test(name, async () => {
      let reopened = 0;
      const ui = reviewUi(24, async () => { reopened++; return 'Stop'; });
      const translator = reviewTranslator(async sections => ({ language: 'French', sections: sections.map(translate) }));
      const repo = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
      try {
        const inbox = new Inbox(await repo.git.clioDir());
        const item = await inbox.add('range', 'Needs approval', { type: 'edit', edit: { path: 'README.md', oldText: 'Intro.', newText: 'Revised.', kind: 'howto', value: 'Explain the change', sources: ['file:README.md'] } });
        const head = await repo.git.head();
        let finished = false;
        const command = repo.session.prompt('/clio review').finally(() => { finished = true; });
        await until(() => finished || ui.draw().includes('→ Skip'));
        assert.equal(reopened, 0);
        assert.match(ui.draw(), /README\.md · Needs approval[\s\S]*- Intro\.[\s\S]*\+ Revised\./);
        assert.doesNotMatch(ui.draw(), /Translated reading copy|PRIVATE|Injected row/);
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
    });
  }
});

test('Escape and reload abort a pending review translation and ignore late results', async t => {
  for (const cancel of ['escape', 'reload', 'reload with another overlay'] as const) {
    await t.test(cancel, { timeout: 15_000 }, async () => {
      let requestSignal: AbortSignal | undefined;
      let finish: (() => void) | undefined;
      let fallback = 0;
      const ui = reviewUi(24, async () => { fallback++; return 'Commit it'; });
      const translator = reviewTranslator((sections, signal) => {
        requestSignal = signal;
        return new Promise(resolve => { finish = () => resolve({ language: 'French', sections: [...sections] }); });
      });
      const repo = await start({ mode: 'tui', ui: ui.ui, extensions: [translator] });
      try {
        const inbox = new Inbox(await repo.git.clioDir());
        const item = await inbox.add('range', 'Needs approval', { type: 'edit', edit: { path: 'README.md', oldText: 'Intro.', newText: 'Revised.', kind: 'howto', value: 'Explain the change', sources: ['file:README.md'] } });
        const head = await repo.git.head();
        const command = repo.session.prompt('/clio review');
        await until(() => requestSignal !== undefined && ui.draw().includes('Translating review'));
        const other = cancel === 'reload with another overlay' ? ui.showOverlay('Transcript search') : undefined;
        if (cancel === 'escape') ui.press('\x1b');
        else await repo.session.reload();
        await command;
        assert.equal(requestSignal?.aborted, true);
        finish?.();
        await new Promise(resolve => setImmediate(resolve));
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
const translatePath = fileURLToPath(new URL('../../pithos.translate/extensions/index.ts', import.meta.url));

async function enableOutput(repo: Awaited<ReturnType<typeof start>>, ui: ReturnType<typeof reviewUi>) {
  const boot = repo.session.prompt('/translate output-on');
  await until(() => ui.draw().includes('Target language'));
  for (const letter of 'French') ui.press(letter);
  ui.press('\r');
  await boot;
  assert.match(ui.notifications.at(-1) ?? '', /Automatic translation is on/, repo.errors.join('\n'));
}

test('Clio and Translate work together in either load order and follow output-off', { timeout: 15_000 }, async () => {
  for (const paths of [[clioPath, translatePath], [translatePath, clioPath]]) {
    const ui = reviewUi(40, async (_title, choices) => choices.includes('Stop') ? 'Stop' : choices[0]);
    const repo = await start({ mode: 'tui', ui: ui.ui, paths });
    try {
      const inbox = new Inbox(await repo.git.clioDir());
      await inbox.add('range', 'Needs approval', { type: 'edit', edit: { path: 'README.md', oldText: 'Intro.', newText: 'Back up first.', kind: 'howto', value: 'Explain the change', sources: ['file:README.md'] } });
      await enableOutput(repo, ui);
      let request = '';
      repo.faux.setResponses([context => {
        const source = context.messages.find(message => message.role === 'user')?.content;
        request = typeof source === 'string' ? source : (source ?? []).map(block => block.type === 'text' ? block.text : '').join('\n');
        return fauxAssistantMessage(request.replace('Back up first.', 'Sauvegardez d’abord.'));
      }]);
      const entries = structuredClone(repo.manager.getEntries());
      let finished = false;
      const command = repo.session.prompt('/clio review').finally(() => { finished = true; });
      await until(() => finished || ui.draw().includes('Translated reading copy'));
      assert.match(request, /Back up first\./, repo.errors.join('\n'));
      assert.match(ui.draw(), /Back up first\.[\s\S]*Sauvegardez d’abord\./);
      ui.press('\x1b[B');
      ui.press('\r'); // Stop, without touching the item.
      await command;
      assert.deepEqual(repo.manager.getEntries(), entries);
      assert.deepEqual(repo.session.messages, []);
      assert.equal(repo.faux.state.callCount, 1);
      assert.equal((await inbox.list()).length, 1);
      await repo.session.prompt('/translate output-off');
      await repo.session.prompt('/clio review');
      assert.equal(repo.faux.state.callCount, 1);
      assert.equal((await inbox.list()).length, 1);
      assert.deepEqual(repo.errors, []);
    } finally {
      ui.press('\x1b');
      repo.session.dispose();
      await rm(repo.root, { recursive: true, force: true });
    }
  }
});

test('review does not send code cut by proposal boundaries or the 40-line preview', async t => {
  for (const scenario of ['edit', 'create', 'stale edit'] as const) {
    await t.test(scenario, { timeout: 15_000 }, async () => {
      const ui = reviewUi(120, async (_title, choices) => choices.includes('Stop') ? 'Stop' : choices[0]);
      const repo = await start({ mode: 'tui', ui: ui.ui, paths: [clioPath, translatePath] });
      try {
        await repo.write('README.md', 'Your commands:\n\n```sh\nPRIVATE_OLD_COMMAND\n```\n\nAFTER_EXISTING_EDIT\n');
        await repo.commit('fixture: fenced command');
        const inbox = new Inbox(await repo.git.clioDir());
        const evidence = { kind: 'howto' as const, value: 'Explain the change', sources: ['file:README.md'] };
        const content = ['Page opening', ...Array.from({ length: 37 }, () => 'Some detail'), 'Command `PRIVATE_INLINE_OPEN', 'PRIVATE_INLINE_END', 'HIDDEN_CODE_BOUNDARY`', 'AFTER_NEW_PAGE'].join('\n');
        const oldText = scenario === 'stale edit' ? 'PRIVATE_STALE_COMMAND' : 'PRIVATE_OLD_COMMAND';
        await inbox.add('range', 'Needs approval', scenario === 'create'
          ? { type: 'create', create: { ...evidence, path: 'docs/Page.md', content } }
          : { type: 'edit', edit: { ...evidence, path: 'README.md', oldText, newText: 'PRIVATE_NEW_COMMAND' } });
        await enableOutput(repo, ui);
        let request = '';
        repo.faux.setResponses([context => {
          const source = context.messages.find(message => message.role === 'user')?.content;
          request = typeof source === 'string' ? source : (source ?? []).map(block => block.type === 'text' ? block.text : '').join('\n');
          return fauxAssistantMessage(request.replace('Explain the change', 'Expliquez le changement'));
        }]);
        let finished = false;
        const command = repo.session.prompt('/clio review').finally(() => { finished = true; });
        await until(() => finished || ui.draw().includes('Expliquez le changement'));
        assert.match(request, /Explain the change/);
        assert.doesNotMatch(request, /PRIVATE_|HIDDEN_CODE_BOUNDARY|AFTER_EXISTING_EDIT|AFTER_NEW_PAGE/);
        if (scenario === 'stale edit') {
          assert.match(ui.draw(), /- PRIVATE_STALE_COMMAND/);
          assert.doesNotMatch(ui.draw(), /Removed text|Added text/);
        } else {
          assert.match(ui.draw(), scenario === 'edit' ? /Removed text[\s\S]*PRIVATE_OLD_COMMAND[\s\S]*Added text[\s\S]*PRIVATE_NEW_COMMAND/ : /Added text[\s\S]*PRIVATE_INLINE_END/);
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

const workerReply = [
  fauxAssistantMessage([fauxToolCall('clio_read', { action: 'read', path: 'README.md' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage(JSON.stringify({ edits: [{ path: 'README.md', oldText: 'Intro.', newText: 'Intro.\n\nWalkthroughs live in src/flow.json.', kind: 'interface', value: 'Where walkthrough data lives.', sources: ['file:src/flow.json'] }], unresolved: [] })),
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
    await until(() => t.results().some(r => r.includes('to review')));
    // One main-model call for the turn plus two worker calls; no scheduling turn in between.
    assert.equal(t.faux.state.callCount - before, 3);
    assert.ok(!t.session.messages.some(m => m.role === 'toolResult' && m.toolName === 'clio_capture'));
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
      await new Promise(resolve => setTimeout(resolve, 200));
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
    assert.match(text, /Classifier: unavailable \(no classifier configured\); nothing is auto-committed, every change goes to the inbox/);
    assert.match(text, /Config: autoCommit on · limits 5m 0s and \$0\.5 per run/);
    assert.match(text, /Worker: this session's model \(clio-test\/test, thinking off\)\. Set "model" and "thinking": "low"/);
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
  assert.equal(progressLine({ range: 'a90c9cb..bdaca7a', step: 'drafting, request 3 of 16', startedAt: 0 }, 41_000), 'Clio · a90c9cb..bdaca7a · drafting, request 3 of 16 · 41s');
});
