import { BorderedLoader, type ExtensionAPI, type ExtensionContext, type Theme } from '@earendil-works/pi-coding-agent';
import { Text, truncateToWidth, type Component, type KeybindingsManager, type OverlayHandle, type TUI } from '@earendil-works/pi-tui';
import { changePath, changePurpose } from './gate.ts';
import type { InboxItem } from './inbox.ts';
import { readProjectFile } from './paths.ts';

const ACTIONS = [
  { id: 'commit', label: 'Commit it' },
  { id: 'drop', label: 'Drop it' },
  { id: 'skip', label: 'Skip' },
  { id: 'stop', label: 'Stop' },
] as const;
type Action = (typeof ACTIONS)[number]['id'];
const INBOX_TITLE = 'Clio inbox';
const READING_COPY = 'Translated reading copy';
const DIFF_LINES = 40;

// Translate mirrors this optional protocol; pass the review text only to the discovered function.
const DISPLAY_TRANSLATION_CHANNEL = 'pithos.translate.display';
interface MarkdownExcerpt { document: string; start: number; end: number }
type MarkdownSection = string | MarkdownExcerpt;
type ReviewField = [name: string, section: MarkdownSection];
interface DisplayTranslation { language: string; sections: string[] }
interface DisplayTranslator {
  version: 1;
  translate(sections: readonly MarkdownSection[], signal: AbortSignal): Promise<DisplayTranslation | undefined>;
}

function discoverTranslator(events: ExtensionAPI['events']): DisplayTranslator | undefined {
  const replies: unknown[] = [];
  let open = true;
  try {
    events.emit(DISPLAY_TRANSLATION_CHANNEL, {
      version: 1,
      reply(provider: unknown) { if (open) replies.push(provider); },
    });
    const provider = replies[0] as Partial<DisplayTranslator> | undefined;
    if (replies.length === 1 && provider?.version === 1 && typeof provider.translate === 'function') {
      return { version: 1, translate: provider.translate.bind(provider) };
    }
  } catch { /* An optional provider must not block review. */ }
  finally { open = false; }
}

function preview(item: InboxItem) {
  const removed = item.change.type === 'edit' ? item.change.edit.oldText.split('\n') : [];
  const added = (item.change.type === 'edit' ? item.change.edit.newText : item.change.create.content).split('\n');
  const shownRemoved = removed.slice(0, DIFF_LINES);
  const shownAdded = added.slice(0, DIFF_LINES - shownRemoved.length);
  const omitted = removed.length + added.length - shownRemoved.length - shownAdded.length;
  const why = `Why: ${changePurpose(item.change)}`;
  const original = [
    `${changePath(item.change)} · ${item.reason}`, why, '',
    ...shownRemoved.map(line => `- ${line}`), ...shownAdded.map(line => `+ ${line}`),
    ...(omitted ? [`… ${omitted} more lines`] : []),
  ].join('\n');
  return { original, why, reason: item.reason, removed: shownRemoved.join('\n'), added: shownAdded.join('\n') };
}

type ReviewPreview = ReturnType<typeof preview>;

const lf = (text: string) => text.replace(/\r\n?/g, '\n');

function excerpt(document: string, start: number, previewText: string): MarkdownExcerpt | undefined {
  const visible = lf(previewText);
  if (visible.trim() && document.startsWith(visible, start)) return { document, start, end: start + visible.length };
}

async function reviewSections(cwd: string, item: InboxItem, preview: ReviewPreview): Promise<ReviewField[]> {
  const fields: ReviewField[] = [['inbox', INBOX_TITLE], ['readingCopy', READING_COPY], ['why', preview.why]];
  if (preview.reason.trim()) fields.push(['reason', preview.reason]);
  let removed: MarkdownExcerpt | undefined;
  let added: MarkdownExcerpt | undefined;
  if (item.change.type === 'create') {
    added = excerpt(lf(item.change.create.content), 0, preview.added);
  } else {
    const { path, oldText, newText } = item.change.edit;
    const file = path.endsWith('.md') ? await readProjectFile(cwd, path).catch(() => undefined) : undefined;
    // Context is only for local Markdown protection. If it's unreliable, leave the doc text original.
    if (file && !file.redacted) {
      const document = lf(file.text);
      const old = lf(oldText);
      const start = document.indexOf(old);
      if (old && start >= 0 && start === document.lastIndexOf(old)) {
        removed = excerpt(document, start, preview.removed);
        const revised = document.slice(0, start) + lf(newText) + document.slice(start + old.length);
        added = excerpt(revised, start, preview.added);
      }
    }
  }
  if (removed) fields.push(['removedLabel', 'Removed text'], ['removed', removed]);
  if (added) fields.push(['addedLabel', 'Added text'], ['added', added]);
  return [...fields, ...ACTIONS.map(({ id, label }): ReviewField => [id, label])];
}

function bilingual(original: string, gloss: string | undefined): string {
  return gloss && gloss !== original ? `${original} · ${gloss}` : original;
}

function terminalText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/gu,
    character => `⟦U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟧`);
}

function safeLabel(label: string): boolean {
  return label.length <= 120 && !/[\n\t]/.test(label) && terminalText(label) === label;
}

function readingCopy(result: DisplayTranslation, fields: readonly ReviewField[]) {
  if (typeof result.language !== 'string' || !result.language.trim() || !safeLabel(result.language) ||
    !Array.isArray(result.sections) || result.sections.length !== fields.length) return undefined;
  const translated = new Map<string, string>();
  for (const [index, [name]] of fields.entries()) {
    const text = result.sections[index];
    const label = ['inbox', 'readingCopy', 'removedLabel', 'addedLabel'].includes(name) || ACTIONS.some(({ id }) => id === name);
    if (typeof text !== 'string' || !text.trim() || (label && !safeLabel(text))) return undefined;
    translated.set(name, label ? text.trim() : text);
  }
  const glosses = ACTIONS.map(({ id }) => translated.get(id)!);
  const normalize = (label: string) => label.normalize('NFKC').toLowerCase();
  const originals = ACTIONS.map(({ label }) => normalize(label));
  const normalized = glosses.map(normalize);
  if (new Set(normalized).size !== ACTIONS.length || normalized.some((gloss, index) =>
    originals.some((original, other) => other !== index && original === gloss))) return undefined;

  const removed = translated.get('removed');
  const added = translated.get('added');
  return {
    title: bilingual(INBOX_TITLE, translated.get('inbox')),
    choices: ACTIONS.map(({ id, label }, index) => ({ id, label: bilingual(label, glosses[index]) })),
    body: [
      `${bilingual(READING_COPY, translated.get('readingCopy'))} · ${result.language}`,
      '', translated.get('reason') ?? '', translated.get('why')!,
      ...(removed ? ['', `- ${bilingual('Removed text', translated.get('removedLabel'))}`, removed] : []),
      ...(added ? ['', `+ ${bilingual('Added text', translated.get('addedLabel'))}`, added] : []),
    ].join('\n'),
  };
}

function reviewMenu(
  title: string, body: string, choices: readonly { id: Action; label: string }[],
  tui: TUI, theme: Theme, keys: KeybindingsManager, close: (action?: Action) => void,
): Component {
  const content = new Text(terminalText(body), 1, 0);
  const key = (binding: Parameters<KeybindingsManager['getKeys']>[0]) => keys.getKeys(binding)[0] ?? '?';
  const help = `${key('tui.select.pageUp')}/${key('tui.select.pageDown')} scroll · ${key('tui.select.up')}/${key('tui.select.down')} choose · ${key('tui.select.confirm')} select · ${key('tui.select.cancel')} cancel`;
  let selected = choices.findIndex(choice => choice.id === 'skip');
  let offset = 0;
  let maxOffset = 0;
  let page = 0;
  return {
    render(width) {
      const line = (text: string) => truncateToWidth(text, width, '…', true);
      page = width >= 24 ? Math.max(0, tui.terminal.rows - 2 - choices.length - 4) : 0;
      if (!page) return [line('Enlarge the terminal to review')];
      const rows = content.render(width);
      maxOffset = Math.max(0, rows.length - page);
      offset = Math.min(offset, maxOffset);
      return [
        theme.fg('accent', line(` ${terminalText(title)}`)), '',
        ...rows.slice(offset, offset + page),
        theme.fg('dim', line(` ${offset + 1}–${Math.min(rows.length, offset + page)}/${rows.length} · ${help}`)), '',
        ...choices.map(({ label }, index) => theme.fg(index === selected ? 'accent' : 'text', line(`${index === selected ? ' → ' : '   '}${label}`))),
      ].map(row => theme.bg('customMessageBg', line(row)));
    },
    handleInput(data) {
      if (keys.matches(data, 'tui.select.cancel')) return close();
      if (!page) return;
      if (keys.matches(data, 'tui.select.confirm')) return close(choices[selected]?.id);
      if (keys.matches(data, 'tui.select.up')) selected = Math.max(0, selected - 1);
      else if (keys.matches(data, 'tui.select.down')) selected = Math.min(choices.length - 1, selected + 1);
      else if (keys.matches(data, 'tui.select.pageUp')) offset = Math.max(0, offset - page);
      else if (keys.matches(data, 'tui.select.pageDown')) offset = Math.min(maxOffset, offset + page);
      else return;
      tui.requestRender();
    },
    invalidate() { content.invalidate(); },
  };
}

function showTranslatedReview(
  ctx: ExtensionContext, translator: DisplayTranslator, item: InboxItem, preview: ReviewPreview, position: string, signal: AbortSignal,
): Promise<Action | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const cwd = ctx.cwd;
  let overlay: OverlayHandle | undefined;
  let cancelMounted: (() => void) | undefined;
  // Pi includes select titles in UI prompt events. Render the translated text inside a custom component instead.
  return ctx.ui.custom<Action | undefined>((tui, theme, keys, done) => {
    const loader = new BorderedLoader(tui, theme, 'Clio · Translating review…');
    let displayed: Component = loader;
    let closed = false;
    const dispose = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', cancel);
      loader.dispose();
    };
    const close = (decision?: Action) => {
      if (closed || !overlay) return;
      dispose();
      // Pi 1.0.3's custom done() pops the top overlay. Give it an invisible stand-in so
      // cancelling our review never closes a newer overlay (e.g. fullscreen search).
      const standIn = tui.showOverlay({ render: () => [], invalidate() {} }, { nonCapturing: true, visible: () => false });
      try { overlay.hide(); done(decision); } finally { standIn.hide(); }
    };
    const cancel = () => close();
    const combined = AbortSignal.any([signal, loader.signal]);
    cancelMounted = cancel;
    loader.onAbort = cancel;
    signal.addEventListener('abort', cancel, { once: true });
    const requestCopy = async () => {
      if (combined.aborted) return undefined;
      try {
        const fields = await reviewSections(cwd, item, preview);
        if (combined.aborted) return undefined;
        const result = await translator.translate(fields.map(([, section]) => section), combined);
        return result && readingCopy(result, fields);
      } catch { return undefined; }
    };
    void Promise.resolve().then(requestCopy).then(copy => {
      if (closed) return;
      if (combined.aborted) return cancel();
      loader.dispose();
      // A failure only changes the contents, not focus or the overlay stack.
      displayed = reviewMenu(`${copy?.title ?? INBOX_TITLE} ${position}`,
        copy ? `${preview.original}\n\n${copy.body}` : preview.original, copy?.choices ?? ACTIONS, tui, theme, keys, close);
      tui.requestRender();
    }).catch(cancel);
    return {
      render: width => displayed.render(width),
      handleInput: data => displayed.handleInput?.(data),
      invalidate: () => displayed.invalidate(),
      dispose,
    };
  }, {
    overlay: true, overlayOptions: { width: '95%', margin: 1 },
    onHandle(handle) { overlay = handle; if (signal.aborted) cancelMounted?.(); },
  });
}

export async function selectReviewAction(
  events: ExtensionAPI['events'], ctx: ExtensionContext, item: InboxItem, index: number, total: number, signal: AbortSignal,
): Promise<Action | undefined> {
  if (signal.aborted) return undefined;
  const position = `${index + 1}/${total}`;
  const original = preview(item);
  if (ctx.mode === 'tui' && typeof ctx.ui.custom === 'function') {
    const translator = discoverTranslator(events);
    if (translator) return showTranslatedReview(ctx, translator, item, original, position, signal);
  }
  const choice = await ctx.ui.select(`${INBOX_TITLE} ${position}\n\n${original.original}`, ACTIONS.map(({ label }) => label), { signal });
  return signal.aborted ? undefined : ACTIONS.find(({ label }) => label === choice)?.id;
}
