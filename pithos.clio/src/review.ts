import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import {
  Text,
  truncateToWidth,
  type Component,
  type Focusable,
  type KeybindingsManager,
  type TUI,
} from '@earendil-works/pi-tui';
import { changePath, changePurpose } from './gate.ts';
import type { InboxItem } from './inbox.ts';
import type { Git } from './git.ts';
import { redactSensitive } from './redact.ts';
import { MAX_FILE_BYTES, readProjectFile } from './paths.ts';

const ACTIONS = [
  { id: 'commit', label: 'Commit it' },
  { id: 'drop', label: 'Drop it' },
  { id: 'skip', label: 'Skip' },
  { id: 'stop', label: 'Stop' },
] as const;
type Action = (typeof ACTIONS)[number]['id'];
const INBOX_TITLE = 'Clio inbox';
const DIFF_LINES = 40;
const REVIEW_CHROME_ROWS = ACTIONS.length + 4;
const TRANSLATION_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// Translate mirrors this optional protocol; pass the review text only to the discovered function.
const DISPLAY_TRANSLATION_CHANNEL = 'pithos.translate.display';
interface MarkdownExcerpt {
  document: string;
  start: number;
  end: number;
}
type MarkdownSection = string | MarkdownExcerpt;
type ReviewFieldName = 'reason' | 'why' | 'removed' | 'added';
type ReviewField = [name: ReviewFieldName, section: MarkdownSection];
type TranslatedFields = Partial<Record<ReviewFieldName, string>>;
interface ReadingCopy {
  language: string;
  fields: TranslatedFields;
}
interface DisplayTranslation {
  language: string;
  sections: string[];
}
interface DisplayTranslator {
  version: 1;
  translate(
    sections: readonly MarkdownSection[],
    signal: AbortSignal,
  ): Promise<DisplayTranslation | undefined>;
}

function discoverTranslator(events: ExtensionAPI['events']): DisplayTranslator | undefined {
  const replies: unknown[] = [];
  let open = true;
  try {
    events.emit(DISPLAY_TRANSLATION_CHANNEL, {
      version: 1,
      reply(provider: unknown) {
        if (open) replies.push(provider);
      },
    });
    const provider = replies[0] as Partial<DisplayTranslator> | undefined;
    if (
      replies.length === 1 &&
      provider?.version === 1 &&
      typeof provider.translate === 'function'
    ) {
      return { version: 1, translate: provider.translate.bind(provider) };
    }
  } catch {
    /* An optional provider must not block review. */
  } finally {
    open = false;
  }
}

function preview(item: InboxItem) {
  const removed = item.change.type === 'edit' ? item.change.edit.oldText.split('\n') : [];
  const added = (
    item.change.type === 'edit' ? item.change.edit.newText : item.change.create.content
  ).split('\n');
  const shownRemoved = removed.slice(0, DIFF_LINES);
  const shownAdded = added.slice(0, DIFF_LINES - shownRemoved.length);
  return {
    path: changePath(item.change),
    reason: item.reason,
    why: changePurpose(item.change),
    removed: shownRemoved,
    added: shownAdded,
    omitted: removed.length + added.length - shownRemoved.length - shownAdded.length,
  };
}

type ReviewPreview = ReturnType<typeof preview>;

function reviewBlocks(preview: ReviewPreview, fields: TranslatedFields = {}): string[] {
  const diff = (marker: string, original: string[], translated: string | undefined) =>
    (translated?.split('\n') ?? original).map((line) => `${marker} ${line}`).join('\n');
  return [
    `${preview.path} · ${fields.reason ?? preview.reason}`,
    `Why: ${fields.why ?? preview.why}\n`,
    diff('-', preview.removed, fields.removed),
    diff('+', preview.added, fields.added),
    preview.omitted ? `… ${preview.omitted} more lines` : '',
  ];
}

function reviewBody(preview: ReviewPreview): string {
  return reviewBlocks(preview).filter(Boolean).join('\n');
}

function reflowOffset(
  offset: number,
  previous: readonly number[],
  next: readonly number[],
): number {
  // Keep the first visible section and its relative position as wrapped row counts change.
  let oldStart = 0;
  let newStart = 0;
  for (const [index, oldSize] of previous.entries()) {
    const newSize = next[index];
    if (offset < oldStart + oldSize)
      return newStart + Math.floor(((offset - oldStart) * newSize) / oldSize);
    oldStart += oldSize;
    newStart += newSize;
  }
  return offset;
}

const lf = (text: string) => text.replace(/\r\n?/g, '\n');

function excerpt(
  document: string,
  start: number,
  previewText: string,
): MarkdownExcerpt | undefined {
  const visible = lf(previewText);
  if (visible.trim() && document.startsWith(visible, start))
    return { document, start, end: start + visible.length };
}

async function capturedDocument(
  repo: Git,
  range: string,
  path: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const sha = /^[a-f0-9]{7}\.\.([a-f0-9]{7})$/.exec(range)?.[1];
  if (!sha || signal.aborted) return;
  const object = `${sha}:./${path}`;
  const size = Number((await repo.tryRun(['cat-file', '-s', object], signal))?.trim());
  if (!(size > 0 && size <= MAX_FILE_BYTES) || signal.aborted) return;
  const raw = await repo.tryRun(['cat-file', 'blob', object], signal);
  if (
    raw &&
    Buffer.byteLength(raw) === size &&
    !/[\0\uFFFD]/.test(raw) &&
    redactSensitive(raw) === raw
  )
    return lf(raw);
}

async function reviewSections(
  repo: Git,
  item: InboxItem,
  preview: ReviewPreview,
  signal: AbortSignal,
): Promise<ReviewField[]> {
  const fields: ReviewField[] = [];
  if (preview.reason.trim()) fields.push(['reason', preview.reason]);
  if (preview.why.trim()) fields.push(['why', preview.why]);
  let removed: MarkdownExcerpt | undefined;
  let added: MarkdownExcerpt | undefined;
  if (item.change.type === 'create') {
    added = excerpt(lf(item.change.create.content), 0, preview.added.join('\n'));
  } else {
    const { path, oldText, newText } = item.change.edit;
    const file = path.endsWith('.md')
      ? await readProjectFile(repo.cwd, path).catch(() => undefined)
      : undefined;
    // Context is only for local Markdown protection. If it's unreliable, leave the doc text original.
    if (file && !file.redacted) {
      let document = lf(file.text);
      const old = lf(oldText);
      let start = document.indexOf(old);
      if (start < 0) {
        document =
          (await capturedDocument(repo, item.range, path, signal).catch(() => undefined)) ?? '';
        start = document.indexOf(old);
      }
      if (old && start >= 0 && start === document.lastIndexOf(old)) {
        removed = excerpt(document, start, preview.removed.join('\n'));
        const revised = document.slice(0, start) + lf(newText) + document.slice(start + old.length);
        added = excerpt(revised, start, preview.added.join('\n'));
      }
    }
  }
  if (removed) fields.push(['removed', removed]);
  if (added) fields.push(['added', added]);
  return fields;
}

function terminalText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(
      /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/gu,
      (character) => `⟦U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟧`,
    );
}

function safeLabel(label: string): boolean {
  return label.length <= 120 && !/[\n\t]/.test(label) && terminalText(label) === label;
}

function readingCopy(
  result: DisplayTranslation,
  fields: readonly ReviewField[],
): ReadingCopy | undefined {
  if (
    typeof result.language !== 'string' ||
    !result.language.trim() ||
    !safeLabel(result.language) ||
    !Array.isArray(result.sections) ||
    result.sections.length !== fields.length
  )
    return undefined;
  const translated: TranslatedFields = {};
  for (const [index, [name]] of fields.entries()) {
    const text = result.sections[index];
    if (typeof text !== 'string' || !text.trim()) return undefined;
    translated[name] = text;
  }
  return { language: result.language.trim(), fields: translated };
}

type TranslateReview = (
  signal: AbortSignal,
  onStart: () => void,
) => Promise<ReadingCopy | undefined>;

function componentChildren(component: Component): readonly Component[] {
  const children = (component as Component & { children?: Component[] }).children;
  return Array.isArray(children) ? children : [];
}

function inlineOwner(tui: TUI, view: Component): Component | undefined {
  return tui.children?.slice(1).find((component) => componentChildren(component).includes(view));
}

function isMounted(tui: TUI, target: Component): boolean {
  const contains = (component: Component): boolean =>
    component === target || componentChildren(component).some(contains);
  return tui.children?.some(contains) ?? false;
}

function focusedComponent(tui: TUI): Component | null | undefined {
  // The concrete Pi renderers expose this getter, although the TUI interface omits it.
  const focus = tui as TUI & { getFocusedComponent?: () => Component | null };
  return typeof focus.getFocusedComponent === 'function' ? focus.getFocusedComponent() : undefined;
}

function availableReviewRows(tui: TUI, view: Component, width: number): number {
  // Pi mounts the transcript first, followed by the input dock containers. Measure only the
  // dock siblings so fullscreen layout does not shrink the review and clip its action rows.
  const dock = tui.children?.slice(1) ?? [];
  const owner = inlineOwner(tui, view);
  let reserved = 4;
  if (owner) {
    const siblings = dock.flatMap((component) =>
      component === owner
        ? componentChildren(component).filter((child) => child !== view)
        : [component],
    );
    reserved = Math.max(
      reserved,
      1 + siblings.reduce((rows, component) => rows + component.render(width).length, 0),
    );
  }
  return Math.max(0, tui.terminal.rows - reserved);
}

type ReviewMenu = Component & Focusable & { dispose(): void; capturesViewportInput: true };

function reviewMenu(
  position: string,
  preview: ReviewPreview,
  translate: TranslateReview,
  tui: TUI,
  theme: Theme,
  keys: KeybindingsManager,
  signal: AbortSignal,
  close: (action?: Action) => void,
): ReviewMenu {
  const content = reviewBlocks(preview).map((text) => new Text(terminalText(text), 1, 0));
  const lifetime = new AbortController();
  const translationSignal = AbortSignal.any([signal, lifetime.signal]);
  const key = (binding: Parameters<KeybindingsManager['getKeys']>[0]) =>
    keys.getKeys(binding)[0] ?? '?';
  const help = `${key('tui.select.pageUp')}/${key('tui.select.pageDown')} or b/space scroll · ${key('tui.select.up')}/${key('tui.select.down')} choose · ${key('tui.select.confirm')} select · ${key('tui.select.cancel')} cancel`;
  let language: string | undefined;
  let focused = false;
  let owner: Component | undefined;
  let selected = ACTIONS.findIndex((choice) => choice.id === 'skip');
  let offset = 0;
  let maxOffset = 0;
  let page = 0;
  let renderedWidth = 0;
  let renderedHeight = 0;
  let renderedCounts: number[] | undefined;
  let translationStarted = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let frame = 0;
  const redraw = () => {
    if (translationSignal.aborted) return;
    try {
      tui.requestRender();
    } catch {
      /* The UI may be closing. */
    }
  };
  const stopProgress = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const startProgress = () => {
    if (translationSignal.aborted || timer !== undefined) return;
    timer = setInterval(() => {
      frame = (frame + 1) % TRANSLATION_FRAMES.length;
      redraw();
    }, 120);
    timer.unref();
    redraw();
  };
  const dispose = () => {
    stopProgress();
    lifetime.abort();
  };

  const loadCopy = async () => {
    // Show the original before doing any work for the optional provider.
    await Promise.resolve();
    if (translationSignal.aborted) return;
    try {
      const copy = await translate(translationSignal, startProgress);
      if (!copy || translationSignal.aborted) return;
      for (const [index, text] of reviewBlocks(preview, copy.fields).entries())
        content[index].setText(terminalText(text));
      language = copy.language;
    } catch {
      /* Translation must not interrupt the review. */
    } finally {
      stopProgress();
      redraw();
    }
  };
  const menu: ReviewMenu = {
    capturesViewportInput: true,
    get focused() {
      return focused;
    },
    set focused(value) {
      focused = value;
      if (!value) return;
      if (!lifetime.signal.aborted) {
        owner = inlineOwner(tui, menu) ?? owner;
        return;
      }
      // An overlay opened over this review may remember it as its previous focus. On close,
      // return to the editor slot's current child rather than the disposed review or an old editor.
      const target =
        owner &&
        tui.children?.includes(owner) &&
        componentChildren(owner).find((child) => child !== menu);
      if (target) tui.setFocus(target);
    },
    render(width) {
      const line = (text: string) => truncateToWidth(text, width, '…', true);
      renderedWidth = width;
      page =
        width >= 24 ? Math.max(0, availableReviewRows(tui, menu, width) - REVIEW_CHROME_ROWS) : 0;
      if (!page) return [line('Enlarge the terminal to review')];
      if (!translationStarted && !translationSignal.aborted) {
        translationStarted = true;
        void loadCopy();
      }
      const blocks = content.map((block) => block.render(width));
      const counts = blocks.map((rows) => rows.length);
      if (renderedCounts) offset = reflowOffset(offset, renderedCounts, counts);
      renderedCounts = counts;
      const rows = blocks.flat();
      maxOffset = Math.max(0, rows.length - page);
      offset = Math.min(offset, maxOffset);
      const visible = rows.slice(offset, offset + page);
      renderedHeight = visible.length + REVIEW_CHROME_ROWS;
      const status =
        timer !== undefined
          ? `${TRANSLATION_FRAMES[frame]} Translating review…`
          : language
            ? `Translated · ${language}`
            : '';
      return [
        theme.fg('accent', line(` ${INBOX_TITLE} ${position}`)),
        status ? theme.fg('dim', line(` ${status}`)) : '',
        // Text wrapping can retain a single grapheme wider than the terminal.
        ...visible.map(line),
        theme.fg(
          'dim',
          line(` ${offset + 1}–${Math.min(rows.length, offset + page)}/${rows.length} · ${help}`),
        ),
        '',
        ...ACTIONS.map(({ label }, index) =>
          theme.fg(
            index === selected ? 'accent' : 'text',
            line(`${index === selected ? ' → ' : '   '}${label}`),
          ),
        ),
      ];
    },
    handleInput(data) {
      if (translationSignal.aborted) return;
      if (keys.matches(data, 'tui.select.cancel')) return close();
      if (!page) return;
      if (keys.matches(data, 'tui.select.confirm')) {
        // A resize or widget update can arrive before Pi draws the next frame.
        if (
          tui.terminal.columns < renderedWidth ||
          availableReviewRows(tui, menu, renderedWidth) < renderedHeight
        )
          return redraw();
        return close(ACTIONS[selected].id);
      }
      if (keys.matches(data, 'tui.select.up')) selected = Math.max(0, selected - 1);
      else if (keys.matches(data, 'tui.select.down'))
        selected = Math.min(ACTIONS.length - 1, selected + 1);
      // Pi 1.0.3 fullscreen consumes Page Up/Down for transcript scrolling; b/space also work there.
      else if (keys.matches(data, 'tui.select.pageUp') || data === 'b')
        offset = Math.max(0, offset - page);
      else if (keys.matches(data, 'tui.select.pageDown') || data === ' ')
        offset = Math.min(maxOffset, offset + page);
      else return;
      redraw();
    },
    invalidate() {
      for (const block of content) block.invalidate();
    },
    dispose,
  };
  return menu;
}

async function showReview(
  events: ExtensionAPI['events'],
  ctx: ExtensionContext,
  item: InboxItem,
  preview: ReviewPreview,
  position: string,
  signal: AbortSignal,
  repo: Git,
): Promise<Action | undefined> {
  const translate: TranslateReview = async (signal, onStart) => {
    const translator = discoverTranslator(events);
    if (!translator || signal.aborted) return undefined;
    onStart();
    const fields = await reviewSections(repo, item, preview, signal);
    if (signal.aborted || !fields.length) return undefined;
    const result = await translator.translate(
      fields.map(([, section]) => section),
      signal,
    );
    return result && !signal.aborted ? readingCopy(result, fields) : undefined;
  };
  let menu: ReturnType<typeof reviewMenu> | undefined;
  let cleanup = () => {};
  // Pi includes select titles in UI prompt events. Keep review text inside the custom component.
  try {
    return await ctx.ui.custom<Action | undefined>((tui, theme, keys, done) => {
      let completed = false;
      const complete = (action?: Action) => {
        if (completed) return;
        completed = true;
        cleanup();
        menu?.dispose();
        const previousFocus = focusedComponent(tui);
        const overlayFocus =
          previousFocus &&
          previousFocus !== menu &&
          tui.hasOverlay?.() &&
          !isMounted(tui, previousFocus)
            ? previousFocus
            : undefined;
        done(signal.aborted ? undefined : action);
        // Pi 1.0.3's inline done() restores editor focus even under a newer fullscreen overlay.
        if (overlayFocus && tui.hasOverlay() && focusedComponent(tui) !== overlayFocus) {
          tui.setFocus(overlayFocus);
          tui.requestRender();
        }
      };
      const cancel = () => queueMicrotask(() => complete());
      menu = reviewMenu(position, preview, translate, tui, theme, keys, signal, complete);
      // Pi can dispose the dialog before session_shutdown without calling done().
      // Keep the completion binding alive until the command settles, not just while the view is mounted.
      cleanup = () => signal.removeEventListener('abort', cancel);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      return menu;
    });
  } finally {
    cleanup();
    menu?.dispose();
  }
}

export async function selectReviewAction(
  events: ExtensionAPI['events'],
  ctx: ExtensionContext,
  item: InboxItem,
  index: number,
  total: number,
  signal: AbortSignal,
  repo: Git,
): Promise<Action | undefined> {
  if (signal.aborted) return undefined;
  const position = `${index + 1}/${total}`;
  const original = preview(item);
  if (ctx.mode === 'tui' && typeof ctx.ui.custom === 'function') {
    return showReview(events, ctx, item, original, position, signal, repo);
  }
  const choice = await ctx.ui.select(
    `${INBOX_TITLE} ${position}\n\n${terminalText(reviewBody(original))}`,
    ACTIONS.map(({ label }) => label),
    { signal },
  );
  return signal.aborted ? undefined : ACTIONS.find(({ label }) => label === choice)?.id;
}
