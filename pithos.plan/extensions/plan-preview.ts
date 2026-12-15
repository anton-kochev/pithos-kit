import './runtime-compat.ts';
import { DynamicBorder, type Theme } from '@earendil-works/pi-coding-agent';
import {
  Key,
  Markdown,
  Text,
  TruncatedText,
  matchesKey,
  truncateToWidth,
  type Component,
  type KeybindingsManager,
} from '@earendil-works/pi-tui';
import type { PlanPreviewTranslator } from './plan-display-translation.ts';

type PlanPreviewTheme = Pick<Theme, 'bold' | 'fg' | 'italic' | 'strikethrough' | 'underline'>;

function makeDraftTerminalSafe(content: string): string {
  return content.replace(/[\p{Cc}\p{Cf}]/gu, (character) => {
    if (character === '\n') return character;
    const codePoint =
      character.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0') ?? '0000';
    return `⟦U+${codePoint}⟧`;
  });
}

function createMarkdownTheme(theme: PlanPreviewTheme) {
  return {
    heading: (text: string) => theme.fg('mdHeading', text),
    link: (text: string) => theme.fg('mdLink', text),
    linkUrl: (text: string) => theme.fg('mdLinkUrl', text),
    code: (text: string) => theme.fg('mdCode', text),
    codeBlock: (text: string) => theme.fg('mdCodeBlock', text),
    codeBlockBorder: (text: string) => theme.fg('mdCodeBlockBorder', text),
    quote: (text: string) => theme.fg('mdQuote', text),
    quoteBorder: (text: string) => theme.fg('mdQuoteBorder', text),
    hr: (text: string) => theme.fg('mdHr', text),
    listBullet: (text: string) => theme.fg('mdListBullet', text),
    bold: (text: string) => theme.bold(text),
    italic: (text: string) => theme.italic(text),
    strikethrough: (text: string) => theme.strikethrough(text),
    underline: (text: string) => theme.underline(text),
  };
}

function createPreviewMarkdown(content: string, theme: PlanPreviewTheme): Component {
  const safeContent = makeDraftTerminalSafe(content);
  const markdown = new Markdown(safeContent, 1, 0, createMarkdownTheme(theme));
  return {
    render: (width) =>
      width < 3
        ? safeContent.split('\n').map((line) => truncateToWidth(line, Math.max(0, width), ''))
        : markdown.render(width),
    invalidate: () => markdown.invalidate(),
  };
}

type PlanPreviewKeybindings = Pick<KeybindingsManager, 'getKeys' | 'matches'>;

export type PlanPreviewOptions = {
  content: string;
  translate?: PlanPreviewTranslator;
  signal?: AbortSignal;
  planPath: string;
  terminalRows: () => number;
  theme: PlanPreviewTheme;
  keybindings: PlanPreviewKeybindings;
  onClose: () => void;
  onRender: () => void;
};

const CHROME_ROWS = 7;
const TRANSLATION_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const TRANSLATION_FRAME_INTERVAL_MS = 120;
const KEY_LABELS: Record<string, string> = {
  up: '↑',
  down: '↓',
  pageUp: 'PgUp',
  pageDown: 'PgDn',
  enter: 'Enter',
  return: 'Return',
  escape: 'Esc',
};

export class PlanPreview implements Component {
  private readonly original: Component;
  private readonly translationLifetime = new AbortController();
  private readonly translationSignal: AbortSignal;
  private translationStarted = false;
  private translationTimer?: ReturnType<typeof setInterval>;
  private translationFrame = 0;
  private readingCopy?: {
    language: string;
    markdown: Component;
    leadingRows: number;
    layout?: { width: number; lines: string[] };
  };
  private readonly topBorder: DynamicBorder;
  private readonly sectionBorder: DynamicBorder;
  private readonly bottomBorder: DynamicBorder;
  private title: TruncatedText;
  private targetText = '';
  private readonly status: Text;
  private help: TruncatedText;
  private readonly options: PlanPreviewOptions;
  private scrollOffset = 0;
  private viewportRows = 1;
  private maxOffset = 0;

  constructor(options: PlanPreviewOptions) {
    this.options = options;
    this.translationSignal = options.signal
      ? AbortSignal.any([options.signal, this.translationLifetime.signal])
      : this.translationLifetime.signal;
    const { theme } = options;
    const borderColor = (text: string) => theme.fg('borderAccent', text);
    this.original = createPreviewMarkdown(options.content, theme);
    this.topBorder = new DynamicBorder(borderColor);
    this.sectionBorder = new DynamicBorder((text: string) => theme.fg('borderMuted', text));
    this.bottomBorder = new DynamicBorder(borderColor);
    this.title = new TruncatedText('', 1, 0);
    this.status = new Text('', 1, 0);
    this.help = new TruncatedText('', 1, 0);
    this.refreshThemedText();
  }

  private keyLabel(
    action:
      | 'tui.select.up'
      | 'tui.select.down'
      | 'tui.select.pageUp'
      | 'tui.select.pageDown'
      | 'tui.select.confirm'
      | 'tui.select.cancel',
  ): string {
    const key = String(this.options.keybindings.getKeys(action)[0] ?? '');
    return KEY_LABELS[key] ?? key;
  }

  private refreshThemedText(): void {
    const { theme } = this.options;
    const confirm = this.keyLabel('tui.select.confirm');
    const cancel = this.keyLabel('tui.select.cancel');
    const up = this.keyLabel('tui.select.up');
    const down = this.keyLabel('tui.select.down');
    const pageUp = this.keyLabel('tui.select.pageUp');
    const pageDown = this.keyLabel('tui.select.pageDown');
    this.title = new TruncatedText(theme.fg('accent', theme.bold('Review plan draft')), 1, 0);
    this.targetText = theme.fg('muted', `Target: ${this.options.planPath}`);
    this.help = new TruncatedText(
      theme.fg(
        'dim',
        `${confirm}/${cancel}: confirmation • ${up}/${down} line • ${pageUp}/${pageDown} page • Home/End bounds`,
      ),
      1,
      0,
    );
  }

  private fit(lines: string[], width: number, availableRows: number): string[] {
    return lines
      .slice(0, availableRows)
      .map((line) => truncateToWidth(line, Math.max(0, width), ''));
  }

  private renderTarget(width: number): string[] {
    let text = this.targetText;
    if (this.translationTimer !== undefined) {
      const { theme } = this.options;
      try {
        text =
          theme.fg('accent', TRANSLATION_FRAMES[this.translationFrame]!) +
          theme.fg('text', ' Translating plan…') +
          ` · ${text}`;
      } catch {
        // If the optional indicator cannot be styled, keep the target visible.
      }
    }
    return new TruncatedText(text, 1, 0).render(width);
  }

  private startTranslationProgress = (): void => {
    if (this.translationSignal.aborted || this.translationTimer !== undefined) return;
    this.translationTimer = setInterval(() => {
      this.translationFrame = (this.translationFrame + 1) % TRANSLATION_FRAMES.length;
      this.requestTranslationRender();
    }, TRANSLATION_FRAME_INTERVAL_MS);
    this.translationTimer.unref();
    // Closing the dialog must stop animation even if the provider never settles.
    this.translationSignal.addEventListener('abort', this.stopTranslationProgress, { once: true });
    this.requestTranslationRender();
  };

  private stopTranslationProgress = (): void => {
    if (this.translationTimer === undefined) return;
    clearInterval(this.translationTimer);
    this.translationTimer = undefined;
    this.translationSignal.removeEventListener('abort', this.stopTranslationProgress);
  };

  private requestTranslationRender(): void {
    if (this.translationSignal.aborted) return;
    try {
      this.options.onRender();
    } catch {
      // A failed redraw must not interrupt the provider or escape an animation tick.
    }
  }

  private async loadTranslation(translate: PlanPreviewTranslator): Promise<void> {
    // Let the first render show the original before discovering and calling an optional provider.
    await Promise.resolve();
    const signal = this.translationSignal;
    if (signal.aborted) return;
    try {
      const copy = await translate(this.options.content, signal, this.startTranslationProgress);
      if (!copy || signal.aborted) return;
      this.readingCopy = {
        language: makeDraftTerminalSafe(copy.language),
        markdown: createPreviewMarkdown(copy.markdown, this.options.theme),
        leadingRows: 0,
      };
    } catch {
      // A failed translation must leave the original viewer and its close actions available.
    } finally {
      const needsRender = this.translationTimer !== undefined || this.readingCopy !== undefined;
      this.stopTranslationProgress();
      if (needsRender) this.requestTranslationRender();
    }
  }

  private renderDraft(width: number): string[] {
    const copy = this.readingCopy;
    if (copy?.layout?.width === width) return copy.layout.lines;
    const original = this.original.render(width);
    if (!copy) return original;
    const { theme } = this.options;
    let leading: string[];
    try {
      leading = [
        theme.fg('accent', ` Translated reading copy · ${copy.language}`),
        ...copy.markdown.render(width),
        '',
        theme.fg('accent', ' Original checkpoint'),
      ];
    } catch {
      this.readingCopy = undefined;
      this.scrollOffset = Math.max(0, this.scrollOffset - copy.leadingRows);
      return original;
    }
    // Put the copy first without displacing someone already reading further into the original.
    if (this.scrollOffset > 0 && this.scrollOffset >= copy.leadingRows) {
      this.scrollOffset += leading.length - copy.leadingRows;
    }
    copy.leadingRows = leading.length;
    const lines = leading.concat(original);
    copy.layout = { width, lines };
    return lines;
  }

  render(width: number): string[] {
    const availableRows = Math.max(1, Math.floor(this.options.terminalRows()) - 1);
    if (availableRows < 4) {
      const confirm = this.keyLabel('tui.select.confirm');
      const cancel = this.keyLabel('tui.select.cancel');
      this.status.setText(
        this.options.theme.fg(
          'warning',
          `${confirm}/${cancel}: confirmation; terminal too short for preview`,
        ),
      );
      return this.fit(
        [...this.status.render(width), ...this.renderTarget(width), ...this.help.render(width)],
        width,
        availableRows,
      );
    }

    if (
      width > 0 &&
      this.options.translate &&
      !this.translationStarted &&
      !this.translationSignal.aborted
    ) {
      this.translationStarted = true;
      void this.loadTranslation(this.options.translate);
    }
    const markdownLines = this.renderDraft(width);
    const compact = availableRows < CHROME_ROWS + 1;
    this.viewportRows = compact ? availableRows - 2 : availableRows - CHROME_ROWS;
    this.maxOffset = Math.max(0, markdownLines.length - this.viewportRows);
    this.scrollOffset = Math.min(this.scrollOffset, this.maxOffset);
    const visibleDraft = markdownLines.slice(
      this.scrollOffset,
      this.scrollOffset + this.viewportRows,
    );
    while (visibleDraft.length < this.viewportRows) visibleDraft.push('');

    if (compact) {
      return this.fit(
        [...this.renderTarget(width), ...visibleDraft, ...this.help.render(width)],
        width,
        availableRows,
      );
    }

    const firstVisible = markdownLines.length === 0 ? 0 : this.scrollOffset + 1;
    const lastVisible = Math.min(markdownLines.length, this.scrollOffset + this.viewportRows);
    this.status.setText(
      this.options.theme.fg(
        'dim',
        `Draft lines ${firstVisible}–${lastVisible} of ${markdownLines.length}`,
      ),
    );

    return this.fit(
      [
        ...this.topBorder.render(width),
        ...this.title.render(width),
        ...this.renderTarget(width),
        ...this.sectionBorder.render(width),
        ...visibleDraft,
        ...this.status.render(width),
        ...this.help.render(width),
        ...this.bottomBorder.render(width),
      ],
      width,
      availableRows,
    );
  }

  handleInput(data: string): void {
    const { keybindings, onClose, onRender } = this.options;
    if (
      keybindings.matches(data, 'tui.select.cancel') ||
      keybindings.matches(data, 'tui.select.confirm')
    ) {
      this.dispose();
      onClose();
      return;
    }
    if (keybindings.matches(data, 'tui.select.up')) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      onRender();
      return;
    }
    if (keybindings.matches(data, 'tui.select.down')) {
      this.scrollOffset = Math.min(this.maxOffset, this.scrollOffset + 1);
      onRender();
      return;
    }
    if (keybindings.matches(data, 'tui.select.pageUp') || data === 'b') {
      this.scrollOffset = Math.max(0, this.scrollOffset - this.viewportRows);
      onRender();
      return;
    }
    if (keybindings.matches(data, 'tui.select.pageDown') || data === ' ') {
      this.scrollOffset = Math.min(this.maxOffset, this.scrollOffset + this.viewportRows);
      onRender();
      return;
    }
    if (matchesKey(data, Key.home)) {
      this.scrollOffset = 0;
      onRender();
      return;
    }
    if (matchesKey(data, Key.end)) {
      this.scrollOffset = this.maxOffset;
      onRender();
    }
  }

  dispose(): void {
    this.translationLifetime.abort();
  }

  invalidate(): void {
    this.original.invalidate();
    if (this.readingCopy) {
      this.readingCopy.markdown.invalidate();
      this.readingCopy.layout = undefined;
    }
    this.topBorder.invalidate();
    this.sectionBorder.invalidate();
    this.bottomBorder.invalidate();
    this.status.invalidate();
    this.refreshThemedText();
  }
}
