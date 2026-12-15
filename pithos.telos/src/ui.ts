import { isDeepStrictEqual } from 'node:util';
import type { ExtensionCommandContext, Theme } from '@earendil-works/pi-coding-agent';
import {
  CURSOR_MARKER,
  Editor,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type KeybindingsManager,
  type TUI,
} from '@earendil-works/pi-tui';
import { formatArtifactList } from './artifact';
import {
  loadSessionTasks,
  captureTaskSession,
  EPHEMERAL_NOTICE,
  type TaskSession,
} from './session-store';
import { CONFIG_CHECK_INTERVAL_MS, DEFAULT_VISIBLE_TASK_COUNT, loadTelosConfig } from './config';
import { startTaskListRefresh } from './task-list-refresh';
import {
  availableInlineRows,
  hasPaintedDisclosure,
  inlineRetirement,
  ownsInlineFocus,
  type PaintedInlineDisclosure,
} from './inline-view.ts';
import { commentDraftsFor, type RecoveredCommentDraft } from './comment-drafts.ts';
import {
  commentUnavailableReason,
  displayCommentText,
  filterTasks,
  MAX_COMMENT_LENGTH,
  MAX_TASK_COMMENTS,
  validateCommentText,
  type Task,
} from './tasks';

export type PreparedCommentPost = {
  notice: string | undefined;
  publish(
    id: string,
    text: string,
    signal: AbortSignal,
    onProgress: (message: string) => void,
  ): Promise<Task[]>;
};
export type CommentPublisher = { prepare(): PreparedCommentPost };

export async function showTaskList(
  ctx: ExtensionCommandContext,
  session: TaskSession = captureTaskSession(ctx),
  openViews?: Set<() => void>,
  onTasks?: (tasks: Task[]) => void,
  commentPublisher?: CommentPublisher,
): Promise<void> {
  let closed = false;
  const lifetime = new AbortController();
  const drafts = commentDraftsFor(session);
  let recovered: RecoveredCommentDraft | undefined;
  let failure: { error: unknown } | undefined;
  let component: TaskListComponent | undefined;
  let refresh: ReturnType<typeof startTaskListRefresh> | undefined;
  let finish: (() => void) | undefined;
  const retired = Promise.withResolvers<void>();
  const isCurrent = () => {
    try {
      const current = captureTaskSession(ctx);
      return (
        current.cwd === session.cwd &&
        current.sessionId === session.sessionId &&
        current.sessionFile === session.sessionFile
      );
    } catch {
      return false;
    }
  };
  const retainRecovery = () => {
    if (recovered) drafts.retain(recovered);
    recovered = undefined;
  };
  const close = () => {
    if (closed) return;
    closed = true;
    lifetime.abort();
    refresh?.stop();
    retainRecovery();
    component?.dispose();
    finish?.();
    retired.resolve();
  };
  openViews?.add(close);
  try {
    // Claim the inline slot before any asynchronous read/recovery. A late
    // result must never mount a new dialog over an intervening approval.
    const interaction = ctx.ui.custom<void>((tui, theme, keybindings, done) => {
      const retirement = inlineRetirement(tui, ctx.ui, done, close, isCurrent);
      let started = false;
      const live = () => {
        if (closed) return false;
        if (!isCurrent() || !retirement.isMounted(view)) {
          close();
          return false;
        }
        return true;
      };
      const initialize = async () => {
        // Recovery can wait for an issued commit before normal refresh starts.
        // Check slot ownership during that wait, even if focus was already lost.
        const watch = setInterval(live, CONFIG_CHECK_INTERVAL_MS);
        watch.unref();
        const stopWatch = () => clearInterval(watch);
        lifetime.signal.addEventListener('abort', stopWatch, { once: true });
        try {
          if (commentPublisher)
            recovered = await drafts.take(lifetime.signal, () =>
              view.setLoadingMessage('Waiting for interrupted comment submission to settle…'),
            );
          if (!live()) return;
          view.setLoadingMessage('Loading tasks…');
          // Recovery may have waited for an issued commit; read after it settles.
          const loaded = await loadSessionTasks(session);
          if (!live()) return;
          onTasks?.(loaded.artifact.tasks);
          if (!live()) return;
          if (view.finishLoading(filterTasks(loaded.artifact.tasks, 'all'), recovered))
            recovered = undefined;
          if (!live()) return;
          refresh = startTaskListRefresh({
            initial: loaded,
            isCurrent: live,
            loadTasks: () => loadSessionTasks(session),
            loadConfig: () => loadTelosConfig(session.cwd),
            onTasks: (tasks) => {
              view.updateTasks(tasks);
              onTasks?.(tasks);
            },
            onWarnings: (warnings) => view.setWarnings(warnings),
            onConfig: (config) => view.setVisibleTaskCount(config.visibleTaskCount),
          });
        } catch (error) {
          if (!closed) {
            failure = { error };
            close();
          }
        } finally {
          stopWatch();
          lifetime.signal.removeEventListener('abort', stopWatch);
          retainRecovery();
        }
      };
      const view: TaskListComponent = new TaskListComponent(
        [],
        theme,
        close,
        () => tui.requestRender(),
        {
          ephemeral: session.ephemeral,
          onDispose: close,
          loading: 'Loading tasks…',
          onFocusChanged: (focused) => {
            retirement.focusChanged(view, focused);
            if (focused && !started && !closed) {
              started = true;
              void initialize();
            }
          },
          ownsFocus: () => ownsInlineFocus(tui, view),
          disclosureVisible: (disclosure) => hasPaintedDisclosure(tui, view, disclosure),
          viewportHeight: (width) => availableInlineRows(tui, view, width),
          onCommentPosted: () => refresh?.refresh(),
          comments: commentPublisher && { tui, keybindings, publisher: commentPublisher },
          onRetainDraft: drafts.retain,
        },
      );
      component = view;
      finish = () => retirement.retire(view);
      if (closed) {
        view.dispose();
        finish();
      }
      return view;
    });
    // A host may replace an inline view without calling its done(). Local
    // retirement must release the command even while safe host settlement waits.
    await Promise.race([interaction, retired.promise]);
    if (failure) throw failure.error;
  } finally {
    close();
    openViews?.delete(close);
  }
}

export async function activeTaskListText(session: TaskSession): Promise<string> {
  const loaded = await loadSessionTasks(session);
  const text = formatArtifactList(loaded.artifact, 'active');
  return session.ephemeral ? `${text}\n\n${EPHEMERAL_NOTICE}` : text;
}

export function taskFooterText(
  tasks: readonly Task[],
  theme: Pick<Theme, 'fg'>,
): string | undefined {
  const counts = { todo: 0, in_progress: 0, blocked: 0, done: 0, archived: 0 };
  for (const { status } of tasks) counts[status]++;
  if (counts.archived === tasks.length) return undefined;

  return [
    'Tasks',
    theme.fg('muted', `${statusGlyph('todo')} ${counts.todo}`),
    theme.fg('accent', `${statusGlyph('in_progress')} ${counts.in_progress}`),
    theme.fg('success', `${statusGlyph('done')} ${counts.done}`),
  ].join(' · ');
}

type TaskListMode = 'list' | 'detail';
const DEFAULT_VIEWPORT_HEIGHT = 40;

type CommentDraft = {
  id: string;
  title: string;
  editor: Editor;
  pending?: AbortController;
  outcome?: Promise<boolean>;
  recovered?: boolean;
  progress?: string;
  pendingNotice?: string;
  error?: string;
  disclosure?: PaintedInlineDisclosure & {
    notice: string | undefined;
    height: number;
    rows: number | undefined;
    columns: number | undefined;
  };
};

type TaskListOptions = {
  ephemeral?: boolean;
  onDispose?: () => void;
  comments?: { tui: TUI; keybindings: KeybindingsManager; publisher: CommentPublisher };
  viewportHeight?: (width: number) => number;
  onFocusChanged?: (focused: boolean) => void;
  ownsFocus?: () => boolean;
  disclosureVisible?: (disclosure: PaintedInlineDisclosure) => boolean;
  loading?: string;
  onRetainDraft?: (draft: RecoveredCommentDraft, outcome?: Promise<boolean>) => void;
  onCommentPosted?: () => void;
};

// A line window keeps its own position. Only the comment window follows the
// end of an append-only thread until the reader scrolls back in history.
class LineWindow {
  private start?: number;
  private maxStart = 0;
  private pageSize = 1;

  constructor(private readonly followEnd: boolean) {
    this.reset();
  }

  reset(): void {
    this.start = this.followEnd ? undefined : 0;
    this.maxStart = 0;
    this.pageSize = 1;
  }

  scroll(delta: number, pages = false): boolean {
    const start = Math.min(this.start ?? this.maxStart, this.maxStart);
    const next = Math.max(0, Math.min(start + delta * (pages ? this.pageSize : 1), this.maxStart));
    if (next === start) return false;
    this.start = this.followEnd && next === this.maxStart ? undefined : next;
    return true;
  }

  visible(
    lines: string[],
    available: number,
    range: (first: number, last: number, total: number) => string,
  ): string[] {
    const scrolling = lines.length > available;
    this.pageSize = Math.max(1, available - Number(scrolling));
    this.maxStart = Math.max(0, lines.length - this.pageSize);
    if (this.start !== undefined) this.start = Math.min(this.start, this.maxStart);
    const start = this.start ?? this.maxStart;
    const visible = lines.slice(start, start + this.pageSize);
    if (scrolling) visible.push(range(start + 1, start + visible.length, lines.length));
    return visible;
  }
}

export class TaskListComponent {
  readonly capturesViewportInput = true;
  private cachedWidth?: number;
  private layoutWidth = 120;
  private cachedHeight?: number;
  private cachedRows?: number;
  private cachedColumns?: number;
  private cachedNotice?: string;
  private cachedLines?: string[];
  private selectedIndex = 0;
  private viewportStart = 0;
  private visibleTaskCount = DEFAULT_VISIBLE_TASK_COUNT;
  private availableListRows = DEFAULT_VIEWPORT_HEIGHT;
  private disposed = false;
  private mode: TaskListMode = 'list';
  private scope: 'active' | 'archived' = 'active';
  private allTasks: Task[];
  private tasks: Task[];
  private commentsExpanded = false;
  private readonly metadataWindow = new LineWindow(false);
  private readonly commentWindow = new LineWindow(true);
  private warnings: { task?: string; config?: string } = {};
  private loading?: string;
  private draft?: CommentDraft;
  private hasFocus = false;

  get focused(): boolean {
    return this.hasFocus;
  }
  set focused(value: boolean) {
    if (this.hasFocus === value) return;
    this.hasFocus = value;
    const draft = this.draft;
    if (draft) {
      if (!value) draft.disclosure = undefined;
      draft.editor.focused = value && !draft.pending;
      if (!value && draft.pending) {
        // Pi can refocus the same component synchronously. Cancel only
        // when another dialog actually takes over, keeping the draft.
        queueMicrotask(() => {
          if (
            this.disposed ||
            this.hasFocus ||
            this.draft !== draft ||
            !draft.pending ||
            draft.pending.signal.aborted
          )
            return;
          draft.pending.abort();
          draft.progress = 'Cancelling…';
          this.refresh();
        });
      }
    }
    this.invalidate();
    this.options.onFocusChanged?.(value);
  }

  constructor(
    tasks: Task[],
    private readonly theme: Theme,
    private readonly onClose: () => void,
    private readonly requestRender: () => void = () => {},
    private readonly options: TaskListOptions = {},
  ) {
    this.allTasks = structuredClone(tasks);
    this.tasks = this.visibleTasks();
    this.loading = options.loading;
  }

  setLoadingMessage(message: string): void {
    if (this.disposed || this.loading === message) return;
    this.loading = message;
    this.refresh();
  }

  finishLoading(tasks: Task[], recovered?: RecoveredCommentDraft): boolean {
    if (this.disposed) return false;
    this.loading = undefined;
    this.updateTasks(tasks);
    if (this.disposed) return false;
    if (recovered && this.options.comments) {
      const index = this.tasks.findIndex((task) => task.id === recovered.id);
      if (index >= 0) {
        this.selectedIndex = index;
        this.mode = 'detail';
        this.clampViewport();
      }
      this.startCommentEditor(recovered, true);
    }
    this.refresh();
    return true;
  }

  private visibleTasks(): Task[] {
    return this.allTasks.filter((task) =>
      this.scope === 'archived' ? task.status === 'archived' : task.status !== 'archived',
    );
  }

  updateTasks(tasks: Task[]): void {
    if (this.disposed || isDeepStrictEqual(tasks, this.allTasks)) return;
    const selectedId = this.tasks[this.selectedIndex]?.id;
    this.allTasks = structuredClone(tasks);
    this.tasks = this.visibleTasks();
    if (this.draft) this.draft.disclosure = undefined;
    const nextIndex = this.tasks.findIndex((task) => task.id === selectedId);
    if (nextIndex >= 0) {
      this.selectedIndex = nextIndex;
    } else {
      this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.tasks.length - 1));
      this.mode = 'list';
      this.resetDetails();
    }
    this.clampViewport();
    this.invalidate();
    this.requestRender();
  }

  setVisibleTaskCount(count: number): void {
    if (this.disposed || this.visibleTaskCount === count) return;
    this.visibleTaskCount = count;
    this.clampViewport();
    this.invalidate();
    this.requestRender();
  }

  setWarnings(warnings: { task?: string; config?: string }): void {
    if (this.disposed) return;
    if (this.warnings.task === warnings.task && this.warnings.config === warnings.config) return;
    this.warnings = { ...warnings };
    if (this.draft) this.draft.disclosure = undefined;
    this.invalidate();
    this.requestRender();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const draft = this.draft;
    if (draft) {
      this.options.onRetainDraft?.(
        { id: draft.id, title: draft.title, text: draft.editor.getExpandedText() },
        draft.outcome,
      );
      draft.pending?.abort();
      draft.editor.focused = false;
    }
    this.draft = undefined;
    this.options.onDispose?.();
  }

  handleInput(data: string): void {
    if (this.disposed || this.options.ownsFocus?.() === false) return;
    if (this.draft) {
      this.handleDraftInput(data, this.draft);
      return;
    }
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c')) || matchesKey(data, 'q')) {
      this.dispose();
      this.onClose();
      return;
    }
    if (this.loading) return;

    if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) {
      this.toggleDetails();
      return;
    }

    if (this.mode === 'detail') {
      if (matchesKey(data, 'c')) this.openCommentEditor();
      else if (matchesKey(data, Key.tab)) {
        this.commentsExpanded = !this.commentsExpanded;
        if (this.commentsExpanded) this.commentWindow.reset();
        this.refresh();
      } else if (matchesKey(data, Key.up)) this.scrollDetails(-1);
      else if (matchesKey(data, Key.down)) this.scrollDetails(1);
      else if (matchesKey(data, Key.pageUp)) this.scrollDetails(-1, true);
      else if (matchesKey(data, Key.pageDown)) this.scrollDetails(1, true);
      return;
    }

    if (matchesKey(data, 'a')) {
      this.scope = this.scope === 'active' ? 'archived' : 'active';
      this.tasks = this.visibleTasks();
      this.selectedIndex = this.viewportStart = 0;
      this.invalidate();
      this.requestRender();
      return;
    }

    if (matchesKey(data, Key.up)) {
      this.moveSelection(-1);
      return;
    }

    if (matchesKey(data, Key.down)) {
      this.moveSelection(1);
    }
  }

  private get viewportHeight(): number {
    return Math.max(1, this.options.viewportHeight?.(this.layoutWidth) ?? DEFAULT_VIEWPORT_HEIGHT);
  }

  private get noticeRows(): number {
    return (
      Number(!!this.options.ephemeral) +
      Number(!!this.warnings.task) +
      Number(!!this.warnings.config)
    );
  }

  private get visibleRows(): number {
    return Math.min(this.visibleTaskCount, this.availableListRows);
  }

  private listHints(width: number): string[] {
    return wrapTextWithAnsi(
      this.theme.fg(
        'dim',
        'Use ↑/↓ to navigate, Enter/Space for details, a for archive view. Esc, Ctrl+C, or q closes.',
      ),
      Math.max(1, width - 2),
    ).map((line) => `  ${line}`);
  }

  render(width: number): string[] {
    if (this.disposed) return [];
    this.layoutWidth = width;
    const height = this.viewportHeight;
    const notice = this.draft?.pending
      ? this.draft.pendingNotice
      : this.draft
        ? this.options.comments!.publisher.prepare().notice
        : undefined;
    const terminal = this.options.comments?.tui.terminal;
    if (
      this.cachedLines &&
      this.cachedWidth === width &&
      this.cachedHeight === height &&
      this.cachedRows === terminal?.rows &&
      this.cachedColumns === terminal?.columns &&
      this.cachedNotice === notice
    )
      return this.cachedLines;
    const th = this.theme;
    const lines: string[] = [];
    const add = (line = '') => lines.push(truncateToWidth(line, width));

    if (this.loading) {
      if (height >= 3) {
        add(headerLine('Telos Tasks', width, th));
        add(`  ${th.fg('accent', this.loading)}`);
        add(`  ${th.fg('dim', 'Esc, Ctrl+C, or q closes.')}`);
      } else add(th.fg('accent', 'Loading tasks… Esc closes.'));
      return this.cache(width, height, lines);
    }
    if (this.draft) {
      this.renderCommentEditor(this.draft, add, width, height, notice);
      return this.cache(width, height, lines, notice);
    }
    if (this.mode === 'detail' && this.tasks[this.selectedIndex]) {
      this.renderTaskDetails(add, width, height);
      return this.cache(width, height, lines);
    }

    const hints = this.listHints(width);
    const capacity = height - 7 - this.noticeRows - hints.length;
    const needsRange = this.tasks.length > Math.min(this.visibleTaskCount, capacity);
    this.availableListRows = capacity - Number(needsRange);
    if (this.availableListRows < 1) {
      this.availableListRows = 1;
      add(th.fg('warning', 'Resize terminal to view tasks. Esc closes.'));
      return this.cache(width, height, lines);
    }
    this.clampViewport();
    const activeCount = this.tasks.length;
    const doneCount = this.tasks.filter((task) => task.status === 'done').length;
    const blockedCount = this.tasks.filter((task) => task.status === 'blocked').length;

    add('');
    add(headerLine(this.scope === 'active' ? 'Telos Tasks' : 'Archived Telos Tasks', width, th));
    this.renderNotices(add);
    add('');
    add(
      `  ${th.fg('muted', this.scope === 'active' ? `${doneCount}/${activeCount} done · ${blockedCount} blocked` : `${activeCount} archived`)}`,
    );
    add('');

    if (this.tasks.length === 0) {
      add(
        `  ${th.fg('dim', this.scope === 'active' ? 'No active tasks. Create one with /tasks create "Task title".' : 'No archived tasks.')}`,
      );
    } else {
      for (
        let index = this.viewportStart;
        index < Math.min(this.tasks.length, this.viewportStart + this.visibleRows);
        index++
      ) {
        const task = this.tasks[index];
        const selected = index === this.selectedIndex;
        const isDone = task.status === 'done';
        const pointer = selected ? th.fg('accent', '›') : ' ';
        const status = isDone ? th.fg('dim', statusGlyph(task.status)) : statusGlyph(task.status);
        const id = th.fg(isDone ? 'dim' : 'accent', singleLine(task.id));
        const priority = isDone
          ? th.fg('dim', priorityGlyph(task.priority))
          : priorityColor(task.priority, th);
        const title = isDone
          ? th.fg('dim', th.strikethrough(singleLine(task.title)))
          : th.fg('text', singleLine(task.title));
        const markers = [dependencyIndicator(task, th), commentIndicator(task, th)]
          .filter(Boolean)
          .join(' ');
        const prefix = `${pointer} ${status} ${id} ${priority} `;
        const suffix = markers ? `  ${markers}` : '';
        const titleWidth = Math.max(0, width - visibleWidth(prefix) - visibleWidth(suffix));
        add(`${prefix}${truncateToWidth(title, titleWidth, '…')}${suffix}`);
      }
    }

    if (activeCount > this.visibleRows) {
      add(
        `  ${th.fg('muted', `${this.viewportStart + 1}–${Math.min(activeCount, this.viewportStart + this.visibleRows)} of ${activeCount}`)}`,
      );
    }

    add('');
    for (const hint of hints) add(hint);
    add('');

    return this.cache(width, height, lines);
  }

  private cache(width: number, height: number, lines: string[], notice?: string): string[] {
    this.cachedWidth = width;
    this.cachedHeight = height;
    this.cachedRows = this.options.comments?.tui.terminal?.rows;
    this.cachedColumns = this.options.comments?.tui.terminal?.columns;
    this.cachedNotice = notice;
    this.cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  private renderNotices(add: (line?: string) => void): void {
    if (this.options.ephemeral)
      add(`  ${this.theme.fg('warning', 'Ephemeral session · tasks are lost on exit')}`);
    for (const warning of [this.warnings.task, this.warnings.config]) {
      if (warning) add(`  ${this.theme.fg('warning', warning)}`);
    }
  }

  private renderTaskDetails(add: (line?: string) => void, width: number, height: number): void {
    const task = this.tasks[this.selectedIndex];
    const th = this.theme;
    const wrap = (text: string, indent = '  ') =>
      wrapTextWithAnsi(text, Math.max(1, width - visibleWidth(indent))).map(
        (line) => indent + line,
      );
    let head = ['', headerLine(task.id, width, th)];
    this.renderNotices((line = '') => head.push(line));
    head.push(
      '',
      `  ${th.fg('text', singleLine(task.title))}`,
      `  ${statusGlyph(task.status)} ${task.status} · ${priorityGlyph(task.priority)} ${task.priority}`,
    );

    let metadata: string[] = [];
    const description = displayCommentText(task.notes).trim();
    if (description) metadata.push(`  ${detailLabel('Description', th)}`, ...wrap(description));
    if (task.dependencies.length) {
      if (metadata.length) metadata.push('');
      metadata.push(`  ${detailLabel('Dependencies', th)}`);
      for (const id of task.dependencies)
        metadata.push(`  ${formatDependency(id, this.allTasks, th)}`);
    }
    let metadataGap = metadata.length ? [''] : [];
    let datesAndHeading = [
      '',
      `  ${detailLabel('Created', th)}  ${formatTaskDate(task.created)}`,
      `  ${detailLabel('Updated', th)}  ${formatTaskDate(task.updated)}`,
      '',
      `  ${detailLabel(`${this.commentsExpanded ? '▾' : '▸'} Comments · ${task.comments.length}/${MAX_TASK_COMMENTS}`, th)}`,
    ];
    if ([head.at(-1)!, ...datesAndHeading].some((line) => visibleWidth(line) > width)) {
      add(th.fg('warning', 'Resize terminal to view details. Esc closes.'));
      return;
    }
    let history: string[] = [];
    if (this.commentsExpanded) {
      if (!task.comments.length) history.push(`    ${th.fg('dim', 'No comments yet.')}`);
      for (const [index, comment] of task.comments.entries()) {
        if (index) history.push('');
        history.push(
          ...wrap(th.fg('muted', `${comment.author} · ${formatTaskDate(comment.created)}`), '    '),
          ...wrap(displayCommentText(comment.text), '    '),
        );
      }
    }
    const unavailable = commentUnavailableReason(task);
    const commentAction = !unavailable && this.options.comments ? ', c to add a comment' : '';
    const actions = (label: string) => [
      ...wrap(th.fg('dim', `${label}${commentAction}.`)),
      ...(unavailable ? wrap(th.fg('dim', unavailable)) : []),
    ];
    const toggleHint = `Press Tab to ${this.commentsExpanded ? 'collapse' : 'expand'} comments`;
    const compactBack = wrap(th.fg('dim', 'Enter/Space to return. Esc/Ctrl+C/q closes.'));
    let foot = [
      '',
      ...actions(toggleHint),
      ...wrap(th.fg('dim', 'Press Enter/Space to return. Press Esc, Ctrl+C, or q to close.')),
      '',
    ];
    const remaining = () =>
      height - head.length - metadataGap.length - datesAndHeading.length - foot.length;
    const minimumMetadata = Math.min(2, metadata.length);
    const minimumHistory = Math.min(2, history.length);
    const preferredHistory = Math.min(3, history.length);
    if (remaining() < minimumMetadata + preferredHistory) {
      // Keep the original spacing whenever possible. On a short dock,
      // remove decorative blank lines before making either section smaller.
      head = head.filter(Boolean);
      metadataGap = [];
      metadata = metadata.filter(Boolean);
      datesAndHeading = datesAndHeading.filter(Boolean);
      history = history.filter(Boolean);
      foot = [...actions(toggleHint), ...compactBack];
    }
    const hideMetadata =
      this.commentsExpanded &&
      metadata.length > 0 &&
      remaining() < minimumMetadata + minimumHistory;
    if (hideMetadata) {
      // Even the compact view cannot show both windows. Keep the task
      // identity, dates and thread readable; Tab returns to the notes.
      foot = [...actions('Tab to collapse for details'), ...compactBack];
    }
    const available = remaining();
    if (width < 20 || available < (hideMetadata ? 0 : minimumMetadata) + minimumHistory) {
      add(th.fg('warning', 'Resize terminal to view details. Esc closes.'));
      return;
    }
    // Metadata gets priority over the thread. Only on constrained screens
    // do notes/dependencies need their own window; collapse comments to
    // scroll that window. Timestamps and the Comments row stay pinned.
    const historyReserve = Math.min(
      preferredHistory,
      available - (hideMetadata ? 0 : minimumMetadata),
    );
    const metadataRows = hideMetadata ? 0 : Math.min(metadata.length, available - historyReserve);
    const historyRows = available - metadataRows;
    const metadataLines = hideMetadata
      ? []
      : this.metadataWindow.visible(
          metadata,
          metadataRows,
          (first, last, total) =>
            `  ${th.fg('dim', `${first}–${last} of ${total} detail lines · ${this.commentsExpanded ? 'Tab, then ↑/↓' : '↑/↓ scroll'}`)}`,
        );
    const commentLines = this.commentWindow.visible(
      history,
      historyRows,
      (first, last, total) =>
        `    ${th.fg('dim', `${first}–${last} of ${total} lines · ↑/↓ scroll`)}`,
    );
    for (const line of [
      ...head,
      ...metadataGap,
      ...metadataLines,
      ...datesAndHeading,
      ...commentLines,
      ...foot,
    ])
      add(line);
  }

  private openCommentEditor(): void {
    const task = this.tasks[this.selectedIndex];
    if (!task || !this.options.comments || commentUnavailableReason(task)) return;
    this.startCommentEditor({ id: task.id, title: task.title, text: '' });
    this.refresh();
  }

  private startCommentEditor(draft: RecoveredCommentDraft, recovered = false): void {
    const th = this.theme;
    const editor = new Editor(this.options.comments!.tui, {
      borderColor: (text) => th.fg('accent', text),
      selectList: {
        selectedPrefix: (text) => th.fg('accent', text),
        selectedText: (text) => th.fg('accent', text),
        description: (text) => th.fg('muted', text),
        scrollInfo: (text) => th.fg('dim', text),
        noMatch: (text) => th.fg('warning', text),
      },
    });
    // Editor's normal submit clears and trims its buffer. An immutable append
    // needs the exact expanded draft, retained until a write actually commits.
    editor.disableSubmit = true;
    editor.focused = this.hasFocus;
    if (draft.text) editor.setText(draft.text);
    this.draft = { id: draft.id, title: draft.title, editor, recovered };
  }

  private handleDraftInput(data: string, draft: CommentDraft): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c'))) {
      if (draft.pending) {
        draft.pending.abort();
        draft.progress = 'Cancelling…';
      } else {
        draft.editor.focused = false;
        this.draft = undefined;
      }
      this.refresh();
      return;
    }
    if (draft.pending) return;
    const controls = this.options.comments!;
    const keybindings = controls.keybindings;
    // Legacy terminals report Ctrl+J as LF, which also matches Enter. The
    // stock Editor gives newline precedence; do not post a partial draft.
    if (
      data !== '\n' &&
      !keybindings.matches(data, 'tui.input.newLine') &&
      keybindings.matches(data, 'tui.input.submit')
    ) {
      const submission = controls.publisher.prepare();
      const shown = draft.disclosure;
      // Input bursts can arrive before a render. Permission to post is
      // tied to the disclosure actually drawn for this viewport, not to
      // a default or a previous setting. Use this same provider capture.
      if (
        !shown ||
        shown.notice !== submission.notice ||
        shown.height !== this.viewportHeight ||
        shown.rows !== controls.tui.terminal?.rows ||
        shown.columns !== controls.tui.terminal?.columns ||
        this.options.disclosureVisible?.(shown) === false
      ) {
        if (shown && shown.notice !== submission.notice)
          draft.error =
            submission.notice === undefined
              ? 'Input translation is no longer active. Submit again to post the original.'
              : 'Input translation changed. Review the current notice before posting.';
        draft.disclosure = undefined;
        this.refresh();
        return;
      }
      void this.submitComment(draft, submission);
      return;
    }
    draft.editor.handleInput(data);
    draft.error = undefined;
    this.refresh();
  }

  private unavailableForDraft(draft: CommentDraft): string | undefined {
    const task = this.allTasks.find((candidate) => candidate.id === draft.id);
    return task ? commentUnavailableReason(task) : 'The original task is no longer available';
  }

  private async submitComment(draft: CommentDraft, submission: PreparedCommentPost): Promise<void> {
    if (draft.pending || this.disposed || this.draft !== draft) return;
    draft.disclosure = undefined;
    let settle: ((posted: boolean) => void) | undefined;
    try {
      const unavailable = this.unavailableForDraft(draft);
      if (unavailable) throw new Error(unavailable);
      const text = validateCommentText(draft.editor.getExpandedText());
      const controller = new AbortController();
      const outcome = Promise.withResolvers<boolean>();
      settle = outcome.resolve;
      draft.outcome = outcome.promise;
      draft.pending = controller;
      draft.pendingNotice = submission.notice;
      draft.progress = 'Posting comment…';
      draft.error = undefined;
      draft.editor.focused = false;
      this.refresh();
      const tasks = await submission.publish(draft.id, text, controller.signal, (message) => {
        if (this.disposed || this.draft !== draft || controller.signal.aborted) return;
        draft.progress = message;
        this.refresh();
      });
      settle(true);
      if (this.disposed || this.draft !== draft) return;
      this.draft = undefined;
      this.updateTasks(tasks);
      const index = this.tasks.findIndex((task) => task.id === draft.id);
      if (index >= 0) {
        this.selectedIndex = index;
        this.mode = 'detail';
        this.commentsExpanded = true;
        this.commentWindow.reset();
        this.clampViewport();
      }
      this.options.onCommentPosted?.();
    } catch (error) {
      settle?.(false);
      if (this.disposed || this.draft !== draft) return;
      draft.error = draft.pending?.signal.aborted
        ? 'Comment not posted: cancelled. Draft kept.'
        : `Comment not posted: ${error instanceof Error ? error.message : 'unknown error'}`;
      draft.pending = undefined;
      draft.pendingNotice = undefined;
      draft.outcome = undefined;
      draft.progress = undefined;
      draft.editor.focused = this.hasFocus;
    }
    this.refresh();
  }

  private renderCommentEditor(
    draft: CommentDraft,
    add: (line?: string) => void,
    width: number,
    height: number,
    notice: string | undefined,
  ): void {
    draft.disclosure = undefined;
    const th = this.theme;
    const controls = this.options.comments!;
    // Consent, outcome and submit/cancel controls take priority over editor
    // lines. Never hide the translation notice and still permit submission.
    const top: string[] = [
      headerLine(`Comment on ${draft.id}`, width, th),
      `  ${singleLine(draft.title)}`,
    ];
    this.renderNotices((line = '') => top.push(line));
    const footer: string[] = [];
    const wrapped = (target: string[], text: string) =>
      target.push(...wrapTextWithAnsi(text, Math.max(1, width - 2)).map((line) => `  ${line}`));
    wrapped(top, th.fg('muted', 'Comments cannot be changed or removed once posted.'));
    if (draft.recovered) top.push(`  ${th.fg('muted', 'Recovered draft from this session.')}`);
    if (notice) wrapped(top, th.fg('muted', notice));
    const text = draft.editor.getExpandedText();
    const containsControls = displayCommentText(text) !== text;
    const count = [...text].length;
    footer.push(
      `  ${th.fg(count > MAX_COMMENT_LENGTH ? 'warning' : 'muted', `${count}/${MAX_COMMENT_LENGTH} characters`)}`,
    );
    const unavailable = this.unavailableForDraft(draft);
    if (unavailable) wrapped(footer, th.fg('warning', unavailable));
    if (draft.error) wrapped(footer, th.fg('warning', displayCommentText(draft.error)));
    const actionRows: string[] = [];
    if (draft.pending)
      wrapped(actionRows, th.fg('accent', `${draft.progress} · Esc cancels before commit`));
    else {
      const submit = controls.keybindings.getKeys('tui.input.submit').join('/');
      const newline = controls.keybindings.getKeys('tui.input.newLine').join('/');
      wrapped(actionRows, th.fg('dim', `${submit} posts · ${newline} adds a line · Esc cancels`));
    }
    footer.push(...actionRows);
    const available = height - top.length - footer.length;
    const leadingGap = available > 3 ? 1 : 0;
    const editorRows = available - leadingGap;
    if (width < 20 || editorRows < 1) {
      if (draft.pending) {
        const detailed = `${draft.progress} · Esc cancels`;
        const compact = draft.pending.signal.aborted ? 'Cancelling…' : 'Posting…';
        if (visibleWidth(detailed) <= width) add(th.fg('accent', detailed));
        else if (height > 1) {
          add(th.fg('accent', compact));
          add(th.fg('dim', 'Esc cancels'));
        } else add(th.fg('accent', `Esc · ${compact}`));
      } else add(th.fg('warning', 'Resize terminal to post. Esc discards draft.'));
      return;
    }
    if (leadingGap) add('');
    for (const line of top) add(line);
    const editorLines = draft.editor.render(width);
    const cursor = editorLines.findIndex((line) => line.includes(CURSOR_MARKER));
    const start = Math.max(
      0,
      Math.min(
        cursor < 0 ? editorLines.length - editorRows : cursor - Math.floor(editorRows / 2),
        editorLines.length - editorRows,
      ),
    );
    const visibleEditor = editorLines.slice(start, start + editorRows);
    // A pasted/recovered draft can contain terminal control bytes. Strip
    // them from the display (not the stored draft) so they cannot hide the
    // disclosure or action rows. Ordinary editor styling remains unchanged.
    for (const line of visibleEditor)
      add(containsControls ? line.split(CURSOR_MARKER).map(singleLine).join(CURSOR_MARKER) : line);
    for (const line of footer) add(line);
    if (!draft.pending && this.options.ownsFocus?.() !== false) {
      draft.disclosure = {
        notice,
        height,
        rows: controls.tui.terminal?.rows,
        columns: controls.tui.terminal?.columns,
        width,
        lineCount: leadingGap + top.length + visibleEditor.length + footer.length,
        topOffset: leadingGap,
        top: top.map((line) => truncateToWidth(line, width)),
        controls: actionRows.map((line) => truncateToWidth(line, width)),
      };
    }
  }

  private refresh(): void {
    this.invalidate();
    this.requestRender();
  }

  private scrollDetails(delta: number, pages = false): void {
    const window = this.commentsExpanded ? this.commentWindow : this.metadataWindow;
    if (window.scroll(delta, pages)) this.refresh();
  }

  private moveSelection(delta: number): void {
    if (this.tasks.length === 0) return;

    const nextIndex = Math.max(0, Math.min(this.tasks.length - 1, this.selectedIndex + delta));
    if (nextIndex === this.selectedIndex) return;

    this.selectedIndex = nextIndex;
    this.clampViewport();
    this.invalidate();
    this.requestRender();
  }

  private clampViewport(): void {
    this.viewportStart = Math.max(
      0,
      Math.min(this.viewportStart, this.tasks.length - this.visibleRows),
    );
    if (this.selectedIndex < this.viewportStart) this.viewportStart = this.selectedIndex;
    if (this.selectedIndex >= this.viewportStart + this.visibleRows)
      this.viewportStart = this.selectedIndex - this.visibleRows + 1;
  }

  private toggleDetails(): void {
    if (this.tasks.length === 0) return;
    this.mode = this.mode === 'list' ? 'detail' : 'list';
    this.resetDetails();
    this.refresh();
  }

  private resetDetails(): void {
    this.commentsExpanded = false;
    this.metadataWindow.reset();
    this.commentWindow.reset();
  }
}

function singleLine(text: string): string {
  return displayCommentText(text).replace(/[\n\t]/g, ' ');
}

function headerLine(label: string, width: number, theme: Theme): string {
  const left = theme.fg('borderMuted', '─'.repeat(3));
  const title = theme.fg('accent', ` ${singleLine(label)} `);
  const rightWidth = Math.max(0, width - visibleWidth(left) - visibleWidth(title));
  return left + title + theme.fg('borderMuted', '─'.repeat(rightWidth));
}

function detailLabel(label: string, theme: Theme): string {
  return theme.fg('muted', label);
}

function formatTaskDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;

  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes} UTC`;
}

function formatDependency(dependencyId: string, tasks: Task[], theme: Theme): string {
  const dependency = tasks.find((entry) => entry.id === dependencyId);
  if (!dependency) return theme.fg('dim', singleLine(dependencyId));

  return `${statusGlyph(dependency.status)} ${singleLine(dependency.id)}  ${priorityGlyph(dependency.priority)}  ${singleLine(dependency.title)}`;
}

function statusGlyph(status: Task['status']): string {
  switch (status) {
    case 'todo':
      return '□';
    case 'in_progress':
      return '▣';
    case 'blocked':
      return '▧';
    case 'done':
      return '■';
    case 'archived':
      return '▫';
  }
}

function dependencyIndicator(task: Task, theme: Theme): string {
  if (task.dependencies.length === 0) return '';
  return theme.fg('dim', `◂${task.dependencies.length}`);
}

function commentIndicator(task: Task, theme: Theme): string {
  if (task.comments.length === 0) return '';
  return theme.fg('dim', `❝${task.comments.length}`);
}

function priorityColor(priority: Task['priority'], theme: Theme): string {
  const glyph = priorityGlyph(priority);
  switch (priority) {
    case 'urgent':
      return theme.fg('error', glyph);
    case 'high':
      return theme.fg('warning', glyph);
    case 'medium':
      return theme.fg('muted', glyph);
    case 'low':
      return theme.fg('dim', glyph);
  }
}

function priorityGlyph(priority: Task['priority']): string {
  switch (priority) {
    case 'urgent':
      return '●●●';
    case 'high':
      return '●●○';
    case 'medium':
      return '●○○';
    case 'low':
      return '○○○';
  }
}
