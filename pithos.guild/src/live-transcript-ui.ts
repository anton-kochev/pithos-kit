import { homedir } from 'node:os';
import type { Theme } from '@earendil-works/pi-coding-agent';
import {
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from '@earendil-works/pi-tui';
import type { LiveTranscriptStore, LiveEntry, LiveRunSnapshot } from './live-transcript.ts';
import { guildPanelAnsi } from './ui.ts';
import { taskPreview } from './visibility.ts';

interface InspectorTui {
  requestRender(): void;
  terminal: { rows: number };
}
interface InspectorKeys {
  matches(
    data: string,
    binding:
      | 'tui.select.up'
      | 'tui.select.down'
      | 'tui.select.confirm'
      | 'tui.select.cancel'
      | 'tui.select.pageUp'
      | 'tui.select.pageDown',
  ): boolean;
}
export interface LiveTranscriptInspector extends Component {
  handleInput(data: string): void;
  close(): void;
  dispose(): void;
}

// The viewer owns IDs and offsets, never snapshots. Its only effect is rendering.
export function createLiveTranscriptInspector(
  store: LiveTranscriptStore,
  tui: InspectorTui,
  theme: Theme,
  keys: InspectorKeys,
  done: () => void,
  initialId?: string,
  initialExpanded = false,
  inline = false,
  taskVisible: () => boolean = () => false,
  root?: string,
): LiveTranscriptInspector {
  let selected: string | undefined = initialId ?? store.list().active[0]?.id;
  let expanded = initialExpanded;
  let raw = false;
  let disposed = false;
  let follow = true;
  let offset = 0;
  let maximum = 0;
  let page = 1;
  let scrollPage = 1;
  type Position = { id: string; part: string; line: number; character: number };
  let anchor: Position | undefined;
  let renderedPositions: Position[] = [];
  let anchorNotice = '';
  let mouseRows: (string | undefined)[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const request = () => {
    if (disposed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed) tui.requestRender();
    }, 100);
    timer.unref?.();
  };
  const unsubscribe = store.subscribe(request);
  const ids = () => {
    const active = store.list().active.map((run) => run.id);
    if (selected && !active.includes(selected)) active.push(selected);
    return active;
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    if (timer) clearTimeout(timer);
    timer = undefined;
    selected = undefined;
    anchor = undefined;
    renderedPositions = [];
    mouseRows = [];
  };
  const close = () => {
    if (disposed) return;
    dispose();
    done();
  };
  const select = (id: string | undefined) => {
    if (id !== selected) {
      selected = id;
      follow = true;
      offset = 0;
      anchor = undefined;
      renderedPositions = [];
      anchorNotice = '';
    }
  };
  const safe = (text: string) =>
    stripTerminalSequences(text)
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
      .replace(/\t/g, '  ');
  return {
    invalidate() {},
    dispose,
    close,
    handleMouse(event) {
      if (disposed || expanded || event.type !== 'click' || event.button !== 'left') return;
      const id = mouseRows[event.y];
      if (!id) return;
      select(id);
      request();
      return { handled: true, focus: true, render: false };
    },
    handleInput(data) {
      if (disposed) return;
      if (matchesKey(data, 'f6')) {
        close();
        return;
      }
      if (keys.matches(data, 'tui.select.cancel')) {
        if (expanded) expanded = false;
        else {
          close();
          return;
        }
      } else if (expanded && matchesKey(data, 'tab')) {
        raw = !raw;
        follow = true;
        anchor = undefined;
        anchorNotice = '';
      } else if (keys.matches(data, 'tui.select.confirm')) expanded = true;
      else if (!expanded) {
        const roster = ids();
        const index = roster.indexOf(selected ?? '');
        if (keys.matches(data, 'tui.select.up')) select(roster[Math.max(0, index - 1)]);
        if (keys.matches(data, 'tui.select.down'))
          select(roster[Math.min(roster.length - 1, index + 1)]);
      } else {
        if (matchesKey(data, 'end')) {
          follow = true;
          anchor = undefined;
          anchorNotice = '';
        } else if (matchesKey(data, 'home')) {
          follow = false;
          offset = 0;
          anchor = renderedPositions[offset];
          anchorNotice = '';
        } else {
          const delta = keys.matches(data, 'tui.select.up')
            ? -1
            : keys.matches(data, 'tui.select.down')
              ? 1
              : keys.matches(data, 'tui.select.pageUp')
                ? -scrollPage
                : keys.matches(data, 'tui.select.pageDown')
                  ? scrollPage
                  : 0;
          // Moving down while live stays live: output that arrived since the last paint
          // makes `maximum` stale, and a stale bottom must not pause the view.
          if (delta > 0 && follow) {
            anchor = undefined;
            anchorNotice = '';
          } else if (delta) {
            follow = false;
            offset = Math.max(0, Math.min(maximum, offset + delta));
            anchor = renderedPositions[offset];
            anchorNotice = '';
          }
        }
      }
      request();
    },
    render(width) {
      if (disposed || width <= 0) return [];
      if (!inline) width = Math.min(width, 108);
      // Inline sessions sit on the Guild panel itself: no frame, text aligned with the Task row.
      const height = Math.max(1, Math.min(inline ? 40 : 24, tui.terminal.rows - 2));
      // Narrow or one-row views spend every column on text.
      const indent = inline && width >= 20 && height > 1 ? 3 : 0;
      const padding = 1;
      const contentWidth = inline
        ? Math.max(1, width - indent - 1)
        : Math.max(1, width - 2 - padding * 2);
      const listing = store.list();
      const truncated = [...listing.active, ...listing.recent].filter(
        (run) => run.truncated,
      ).length;
      const notice = !expanded
        ? [
            ...(listing.omittedRuns ? [`${listing.omittedRuns} runs omitted/evicted`] : []),
            ...(truncated ? [`${truncated} transcripts truncated`] : []),
          ].join(' · ')
        : '';
      const run = selected ? store.get(selected) : undefined;
      const header = theme.fg(
        'accent',
        `Guild${expanded && run ? ` · ${safe(run.role)}/${safe(run.profile)} · ${run.phase}` : ' inspector'}`,
      );
      const preview =
        expanded && run && height >= 5 && !taskVisible()
          ? theme.fg('accent', 'Task · ') +
            theme.fg('text', taskPreview(run.taskSummary) ?? taskPreview(run.task) ?? 'unavailable')
          : undefined;
      // Spare rows go to breathing room first; short terminals give it back to the log.
      const spacious = inline && height >= 7;
      page = inline
        ? Math.max(0, height - 2 - (preview ? 1 : 0) - (spacious ? 2 : 0))
        : Math.max(0, height - 2 - (notice ? 1 : 0) - (preview ? 1 : 0));
      const stepGaps = inline && page >= 8;
      let status = 'live';
      let topSpacer = spacious;
      let body: string[];
      mouseRows = [];
      if (expanded) {
        const wrapped: string[] = [];
        const positions: Position[] = [];
        const runningRows: string[] = [];
        // Folded tool rows answer for every tool they count, so anchors on those tools survive the fold.
        const aliases = new Map<string, number>();
        const add = (
          id: string,
          part: string,
          text: string,
          color: Parameters<Theme['fg']>[0] = part === 'header'
            ? 'accent'
            : part === 'args'
              ? 'muted'
              : 'text',
          prefix = '',
          maxRows = Infinity,
        ) => {
          // A marker leads the first row; wrapped rows hang under the text, not the marker.
          // When the marker would leave too little room for words, drop it.
          if (contentWidth < visibleWidth(prefix) + 10) prefix = '';
          const hang = ' '.repeat(visibleWidth(prefix));
          const wrapWidth = Math.max(1, contentWidth - hang.length);
          let lead = prefix ? theme.fg(part === 'why' ? 'accent' : 'dim', prefix) : '';
          let added = 0;
          safe(text)
            .split('\n')
            .forEach((line, logicalLine) => {
              let character = 0;
              const rows = wrapTextWithAnsi(line, wrapWidth);
              if (added + rows.length > maxRows) {
                rows.splice(Math.max(0, maxRows - added));
                if (rows.length)
                  rows[rows.length - 1] = truncateToWidth(`${rows.at(-1)}…`, wrapWidth, '…');
              }
              added += rows.length;
              rows.forEach((row) => {
                // Wrapping may discard boundary whitespace; locate each plain row in
                // the logical line rather than assuming terminal columns equal characters.
                const start = row ? line.indexOf(row, character) : character;
                const column = Math.max(character, start);
                wrapped.push(lead + theme.fg(color, row));
                positions.push({ id, part, line: logicalLine, character: column });
                lead = hang;
                character = column + row.length;
              });
            });
        };
        if (run) {
          if (raw) add('', 'identity', `Run ID: ${run.id}`);
          const executing =
            !raw && !['completed', 'failed', 'cancelled'].includes(run.phase)
              ? run.entries.filter((entry) => entry.kind === 'tool' && entry.status === 'running')
              : [];
          if (!raw)
            for (const row of activityRows(run, executing, root)) {
              if (stepGaps && row.part === 'why' && wrapped.length) add(row.id, 'gap', '');
              for (const member of row.members ?? []) aliases.set(member, wrapped.length);
              // Narration is prose: allow a few wrapped rows, never a wall of text.
              add(
                row.id,
                row.part,
                row.text,
                row.color,
                row.prefix,
                row.part === 'why' ? 3 : Infinity,
              );
            }
          else
            for (const entry of run.entries) {
              if (entry !== run.entries[0]) add(entry.id, 'spacing', '');
              if (entry.kind === 'tool') {
                const submission = entry.toolName === 'guild_submit_result';
                add(
                  entry.id,
                  'header',
                  submission
                    ? 'Submission · child report'
                    : `Tool · ${entry.toolName ?? 'tool'} · ${entry.status ?? 'running'}`,
                );
                if (entry.args) add(entry.id, 'args', `Input · ${entry.args}`);
                if (entry.content)
                  add(entry.id, 'content', `${submission ? '' : 'Output · '}${entry.content}`);
              } else {
                add(entry.id, 'header', entry.kind === 'reasoning' ? 'Reasoning' : 'Assistant');
                add(entry.id, 'content', entry.content);
              }
            }
          if (!raw) {
            const current =
              run.phase === 'running' && executing.length ? undefined : currentActivity(run);
            if (current && stepGaps && wrapped.length) add('', 'gap', '');
            if (current)
              add(
                '',
                'current',
                truncateToWidth(safe(current), contentWidth, '…'),
                run.phase === 'failed'
                  ? 'error'
                  : run.phase === 'completed'
                    ? 'success'
                    : ['queued', 'cancelled'].includes(run.phase)
                      ? 'muted'
                      : 'warning',
              );
            // Running rows are a pinned, single-line group, not scrollable history.
            // Reserve a history row where possible; overflow counts never claim completion.
            if (executing.length && page) {
              const budget = Math.max(1, page - 1);
              const separator = budget >= 3 ? 1 : 0;
              const slots = budget - separator;
              const shown = executing.length <= slots ? executing.length : Math.max(0, slots - 1);
              if (separator) runningRows.push('');
              for (const entry of executing.slice(0, shown))
                runningRows.push(
                  theme.fg(
                    activityColor(entry, run),
                    truncateToWidth(safe(activityLine(entry, run, root)), contentWidth, '…'),
                  ),
                );
              if (shown < executing.length)
                runningRows.push(
                  theme.fg(
                    'warning',
                    truncateToWidth(
                      `${executing.length - shown} more executing · Tab details`,
                      contentWidth,
                      '…',
                    ),
                  ),
                );
            }
          }
          if (run.diagnostic) add('', 'diagnostic', run.diagnostic, 'error');
          if (run.truncated) add('', 'truncated', '[transcript truncated]', 'muted');
        } else add('', 'unavailable', 'Selected run unavailable (evicted)');
        const historyPage = Math.max(0, page - runningRows.length);
        // Page navigation follows the last visible history, excluding pinned work.
        scrollPage = Math.max(1, historyPage);
        maximum = Math.max(0, wrapped.length - historyPage);
        if (follow) {
          offset = maximum;
          anchor = positions[offset];
        } else {
          let found = anchor ? -1 : offset;
          if (anchor)
            positions.forEach((position, index) => {
              if (
                position.id === anchor!.id &&
                position.part === anchor!.part &&
                position.line === anchor!.line &&
                position.character <= anchor!.character
              )
                found = index;
            });
          // A tool that folded into a count line lives on as that line.
          if (anchor && found < 0 && aliases.has(anchor.id)) found = aliases.get(anchor.id)!;
          // Step gaps come and go with height; a vanished gap hands over to the row it led.
          if (anchor && found < 0 && anchor.part === 'gap')
            found = positions.findIndex(
              (position) => position.id === anchor!.id && position.part !== 'gap',
            );
          if (anchor && found < 0) {
            const id = anchor.id;
            const evicted =
              id &&
              !run?.entries.some(
                (entry) => entry.id === id || (id.endsWith(':') && entry.id.startsWith(id)),
              );
            anchorNotice = `${evicted ? 'anchor evicted' : 'anchor unavailable'} · remaining start`;
          }
          // Wider or taller views can leave the old row past the new bottom; never slice past it.
          offset = Math.min(maximum, Math.max(0, found));
          // Keep the original character across resize round trips, even if a wider
          // row starts before it. Only explicit navigation establishes a new anchor.
          if (!anchor || found < 0 || positions[offset]?.id !== anchor.id)
            anchor = positions[offset];
          // Scrolling back down to the end resumes following.
          if (offset >= maximum && !anchorNotice) {
            follow = true;
            anchor = positions[offset];
          }
        }
        const below = maximum - offset;
        status = follow
          ? 'live'
          : anchorNotice || `↓ ${below} ${below === 1 ? 'line' : 'lines'} below`;
        // Navigation uses only IDs/numbers from the last displayed layout, never
        // snapshots or old text, so updates between input and render cannot shift it.
        renderedPositions = positions;
        // A blank separator at the top would double the rule's own spacer row. Spend that
        // row on history instead: show the line above it and drop the spacer, same height.
        const blankTop =
          spacious &&
          offset > 0 &&
          historyPage > 0 &&
          ['gap', 'spacing'].includes(positions[offset]?.part ?? '');
        if (blankTop) topSpacer = false;
        body = [
          ...wrapped.slice(blankTop ? offset - 1 : offset, offset + historyPage),
          ...runningRows,
        ];
      } else {
        const roster = ids();
        const index = roster.indexOf(selected ?? '');
        const top = Math.max(0, index - page + 1);
        const visibleIds = roster.slice(top, top + page);
        mouseRows = [undefined, ...visibleIds];
        body = visibleIds.map((id) => {
          const item = store.get(id);
          const preview = taskPreview(item?.task);
          return `${id === selected ? '›' : ' '} ${truncateToWidth(safe(id), 16, '…')} · ${item ? `${safe(item.role)}/${safe(item.profile)} · ${item.phase}${preview ? ` · ${preview}` : ''}` : 'unavailable (evicted)'}`;
        });
        if (!roster.length && page) body = ['No active Guild runs'];
      }
      const footer = theme.fg(
        'dim',
        expanded
          ? `${status} · Tab ${raw ? 'activity' : 'details'} · ↑↓/Pg scroll · End live · Esc back · F6 ${initialExpanded ? 'back' : 'close'}`
          : '↑↓ select · Enter inspect · Esc close · F6 close',
      );
      const { background } = guildPanelAnsi(theme);
      const pad = (text: string, columns: number) => {
        const clipped = truncateToWidth(text, Math.max(0, columns), '…');
        return clipped + ' '.repeat(Math.max(0, columns - visibleWidth(clipped)));
      };
      const border = (text: string) => theme.fg('borderAccent', text);
      const frame = (text: string) =>
        width >= 4
          ? border('│') +
            ' '.repeat(padding) +
            pad(text, width - 2 - padding * 2) +
            ' '.repeat(padding) +
            border('│')
          : pad(text, width);
      const edge = (left: string, text: string, right: string) =>
        width >= 4 ? border(left) + pad(text, width - 2) + border(right) : pad(text, width);
      const shortFooter = theme.fg(
        'dim',
        `${expanded ? status : 'Enter inspect'} · Esc ${expanded ? 'back' : 'close'} · F6 ${initialExpanded ? 'back' : 'close'}`,
      );
      const compactControl = theme.fg(
        'dim',
        `Esc ${expanded ? 'back' : 'close'} · F6 ${initialExpanded ? 'back' : 'close'}`,
      );
      if (inline) {
        // One section rule replaces a nested frame; it carries the scroll state.
        const label = theme.fg('accent', raw ? 'Details' : 'Activity');
        const rule =
          width -
          indent -
          1 -
          visibleWidth(raw ? 'Details' : 'Activity') -
          visibleWidth(status) -
          2;
        const section =
          rule >= 3
            ? `${label} ${theme.fg('borderMuted', '─'.repeat(rule))} ${theme.fg('dim', status)}`
            : `${label} · ${theme.fg('dim', status)}`;
        const hints = `Tab ${raw ? 'activity' : 'details'} · ↑↓/Pg scroll · End live`;
        // The panel header carries the collapse hint when it has room; short or narrow
        // layouts may hide or clip that header, so the footer keeps the control.
        const footer = theme.fg(
          'dim',
          spacious && width >= 80
            ? hints
            : contentWidth < 14
              ? '← collapse'
              : `← collapse · ${hints}`,
        );
        const rows =
          height === 1
            ? [footer]
            : [
                ...(preview ? [preview] : []),
                section,
                ...(topSpacer ? [''] : []),
                ...body,
                ...(spacious ? [''] : []),
                footer,
              ];
        return rows.map(
          (row) => `${background}${pad(' '.repeat(Math.max(0, indent)) + row, width)}\x1b[49m`,
        );
      }
      const fittedFooter =
        visibleWidth(footer) <= contentWidth
          ? footer
          : contentWidth < 28
            ? compactControl
            : shortFooter;
      const lines =
        height === 1
          ? [frame(notice ? `${notice} · Esc/F6 close` : fittedFooter)]
          : height === 2 && notice
            ? [frame(notice), frame(fittedFooter)]
            : [
                edge('╭', header, '╮'),
                ...(preview ? [frame(preview)] : []),
                ...body.map(frame),
                ...(notice && height > 2 ? [frame(theme.fg('muted', notice))] : []),
                edge('╰', fittedFooter, '╯'),
              ];
      return lines.map((line) => `${background}${pad(line, width)}\x1b[49m`);
    },
  };
}

type ActivityDescription = [requested: string, running: string, completed: string];

function commandDescription(command: unknown, root?: string): ActivityDescription | undefined {
  if (typeof command !== 'string' || command.length > 4096) return undefined;
  // Only simple, unconditional inspection lists qualify. Shell syntax is not parsed
  // speculatively: conditionals, substitutions and scripts must not become claimed work.
  const parts = command.trim().split(/;\s*/);
  if (parts.length === 1) {
    if (/^npm (?:test|run test)(?: -- [\w./= -]+)?$/.test(command))
      return ['Run tests.', 'Running tests.', 'Finished running tests.'];
    if (/^npm run typecheck$/.test(command))
      return ['Run the type check.', 'Running the type check.', 'Finished running the type check.'];
    if (/^git diff(?: --(?:stat|shortstat|cached|staged|name-only))*$/.test(command))
      return ['Inspect changes.', 'Inspecting changes.', 'Inspected changes.'];
    if (/^git log(?: --oneline)?(?: -\d+)?$/.test(command))
      return toolDescription('git_read', { subcommand: 'log' }, root);
    if (/^ls(?: -[la]+)?$/.test(command)) return toolDescription('ls', {}, root);
    const read = /^cat ([\w./-]+)$/.exec(command);
    if (
      read &&
      !read[1].startsWith('-') &&
      !/^(?:\.\/)?(?:AGENTS\.md|package\.json)$/.test(read[1])
    )
      return fileDescription('read', taskPreview(displayPath(read[1], root)));
  }
  if (parts.length > 3) return undefined;
  const subjects: string[] = [];
  for (const part of parts) {
    if (/^cat (?:\.\/)?AGENTS\.md$/.test(part)) subjects.push('repository instructions');
    else if (/^git status(?: --short)?$/.test(part)) subjects.push('the working tree');
    else if (/^cat (?:\.\/)?package\.json$/.test(part)) subjects.push('package metadata');
    else return undefined;
  }
  const subject =
    subjects.length < 3
      ? subjects.join(' and ')
      : `${subjects[0]}, ${subjects[1]}, and ${subjects[2]}`;
  // A successful semicolon list only establishes the final command's exit status.
  return [
    `Inspect ${subject}.`,
    `Inspecting ${subject}.`,
    parts.length > 1 ? 'Finished inspection commands.' : `Inspected ${subject}.`,
  ];
}

function fileDescription(name: string, path: string | undefined): ActivityDescription {
  const target = path
    ? /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\./.test(path)
      ? `tests in ${path}`
      : path
    : 'a file';
  if (name === 'edit') return [`Update ${target}.`, `Updating ${target}.`, `Updated ${target}.`];
  if (name === 'write') return [`Write ${target}.`, `Writing ${target}.`, `Wrote ${target}.`];
  return [`Read ${target}.`, `Reading ${target}.`, `Read ${target}.`];
}

/** Paths read better relative to the workspace, and home as `~`. */
export function displayPath(path: string, root?: string): string {
  if (/^\.\/*$/.test(path)) return './';
  const base = root?.replace(/\/+$/, '');
  if (base && path.startsWith(`${base}/`))
    return path.slice(base.length).replace(/^\/+/, '') || './';
  if (base && path === base) return './';
  const home = homeDirectory();
  if (home && (path === home || path.startsWith(`${home}/`)))
    return `~/${path.slice(home.length).replace(/^\/+/, '')}`.replace(/\/$/, '');
  return path;
}

let home: string | undefined;
/** Rendering must not fail where the OS has no home directory for the user. */
function homeDirectory(): string {
  if (home === undefined) {
    try {
      home = homedir().replace(/\/+$/, '');
    } catch {
      home = '';
    }
  }
  return home;
}

function toolDescription(
  name: string | undefined,
  args: Record<string, unknown>,
  root?: string,
): ActivityDescription {
  const shown = typeof args.path === 'string' ? displayPath(args.path, root) : undefined;
  const path = shown === './' ? 'the workspace root' : taskPreview(shown);
  if (name === 'bash') {
    const description = commandDescription(args.command, root);
    if (description) return description;
    const command = typeof args.command === 'string' ? taskPreview(args.command) : undefined;
    return command
      ? [
          `Run shell command: ${command}`,
          `Running shell command: ${command}`,
          `Finished shell command: ${command}`,
        ]
      : ['Run a shell command.', 'Running a shell command.', 'Finished a shell command.'];
  }
  if (name === 'read') {
    const offset =
      typeof args.offset === 'number' && Number.isSafeInteger(args.offset) && args.offset > 0
        ? args.offset
        : 1;
    const limit =
      typeof args.limit === 'number' && Number.isSafeInteger(args.limit) && args.limit > 0
        ? args.limit
        : undefined;
    const end = limit === undefined ? undefined : offset + limit - 1;
    const range =
      end !== undefined && Number.isSafeInteger(end)
        ? `lines ${offset}–${end}`
        : offset > 1
          ? `from line ${offset}`
          : undefined;
    const description = fileDescription(name, path);
    return range
      ? (description.map((label) => `${label.slice(0, -1)} (${range}).`) as ActivityDescription)
      : description;
  }
  if (name === 'edit' || name === 'write') return fileDescription(name, path);
  const location = path ? ` in ${path}` : '';
  if (name === 'grep')
    return [
      `Search file contents${location}.`,
      `Searching file contents${location}.`,
      `Searched file contents${location}.`,
    ];
  if (name === 'find')
    return [
      `Find files${location}.`,
      `Finding files${location}.`,
      `Searched for files${location}.`,
    ];
  if (name === 'ls')
    return [`List files${location}.`, `Listing files${location}.`, `Listed files${location}.`];
  if (name === 'git_read') {
    if (args.subcommand === 'status')
      return ['Check the working tree.', 'Checking the working tree.', 'Checked the working tree.'];
    if (args.subcommand === 'log')
      return ['Inspect commit history.', 'Inspecting commit history.', 'Inspected commit history.'];
    return [
      'Inspect repository information.',
      'Inspecting repository information.',
      'Inspected repository information.',
    ];
  }
  if (name === 'guild_ask_parent')
    return [
      'Ask the parent for clarification.',
      'Asking the parent for clarification.',
      'Finished the parent exchange.',
    ];
  return ['Use a tool.', 'Using a tool.', 'Finished a tool call.'];
}

// Lifecycle comes from events; supplied intent remains a separate, unverified label.
function activityLine(entry: LiveEntry, run: LiveRunSnapshot, root?: string): string {
  if (entry.kind === 'text') return `Assistant: ${taskPreview(entry.content) ?? '[empty text]'}`;
  if (entry.toolName === 'guild_submit_result')
    return taskPreview(entry.content) ?? 'Report submission · not host-validated';
  const intent = taskPreview(entry.shellIntent);
  let description: ActivityDescription;
  if (intent) description = [intent, intent, `Finished: ${intent}`];
  else {
    let args: Record<string, unknown> = {};
    try {
      const value = JSON.parse(entry.args ?? '{}');
      if (value && typeof value === 'object' && !Array.isArray(value)) args = value;
    } catch {
      /* Truncated/malformed arguments stay available in raw details. */
    }
    description = toolDescription(entry.toolName, args, root);
  }
  // Failure and unfinished states describe the attempted action, never completed substeps.
  if (entry.status === 'failed')
    return intent
      ? `✗ Failed: ${intent}`
      : `✗ Failed to ${description[0][0].toLowerCase()}${description[0].slice(1)}`;
  if (entry.status === 'completed') return `✓ ${description[2]}`;
  if (['completed', 'failed', 'cancelled'].includes(run.phase))
    return `— Unfinished: ${description[0]}`;
  return entry.status === 'requested' ? `○ Requested: ${description[0]}` : `→ ${description[1]}`;
}
function currentActivity(run: LiveRunSnapshot): string {
  if (run.phase === 'queued') return '○ Queued; no child execution yet';
  if (run.phase === 'waiting') return '→ Waiting for parent';
  if (run.phase === 'stopping') return '→ Stopping; awaiting cleanup';
  if (run.phase !== 'running') return `— Run ${run.phase} (transport state)`;
  return run.entries.length ? '→ Awaiting next activity' : '→ Awaiting child events';
}

/**
 * One-line "what is this run doing" for the collapsed panel. Tool actions only:
 * assistant text streams token by token and would flicker in a single row.
 * Queued runs have no activity; their marker already says so.
 */
export function latestActivity(
  run: LiveRunSnapshot | undefined,
  root?: string,
): { text: string; color: Parameters<Theme['fg']>[0] } | undefined {
  if (!run || run.phase === 'queued') return undefined;
  if (run.phase !== 'running')
    return { text: currentActivity(run), color: run.phase === 'waiting' ? 'accent' : 'muted' };
  const tools = run.entries.filter((entry) => entry.kind === 'tool');
  const entry = [...tools].reverse().find((tool) => tool.status === 'running') ?? tools.at(-1);
  if (!entry) return { text: currentActivity(run), color: 'muted' };
  return { text: activityLine(entry, run, root), color: activityColor(entry, run) };
}

/** `prefix` is a dim marker on the first row; wrapped rows hang under the text. */
type ActivityRow = {
  id: string;
  part: 'why' | 'activity' | 'fold';
  text: string;
  color: Parameters<Theme['fg']>[0];
  prefix?: string;
  members?: readonly string[];
};

/** Narration is markdown-ish; a terminal row shows its words, not its markers. */
function plainProse(text: string): string {
  return text
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/\*\*(.+?)\*\*/gs, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Reasoning summaries open with a bold heading; fall back to the first sentence. */
export function reasoningTitle(content: string): string | undefined {
  const text = content.trim();
  const heading = plainProse(/^\*\*(.+?)\*\*/s.exec(text)?.[1] ?? '');
  if (heading) return heading;
  // The first line with words, without list or heading markers.
  const line =
    text
      .split('\n')
      .map((row) => row.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/, ''))
      .find((row) => plainProse(row)) ?? '';
  // A sentence ends at punctuation after a word, so "Hmm..." does not end it.
  return plainProse(/^(.+?[^.\s][.!?])(?:\s|$)/.exec(line)?.[1] ?? line) || undefined;
}

/**
 * Activity reads as steps: the agent's own why (its text, else its reasoning title)
 * followed by the tools it ran. Under a why, two or more completed tools fold into one count line;
 * failures, requests, unfinished work and parent exchanges always keep their own line.
 */
function activityRows(
  run: LiveRunSnapshot,
  executing: readonly LiveEntry[],
  root?: string,
): ActivityRow[] {
  const rows: ActivityRow[] = [];
  const message = (entry: LiveEntry) => entry.id.slice(0, entry.id.indexOf(':') + 1);
  const why = new Map<string, { id: string; first: string; text?: string; reasoning?: string }>();
  for (const entry of run.entries) {
    if (entry.kind === 'tool') continue;
    const key = message(entry);
    // Steps anchor on their message, not a block: blocks come and go while a message streams.
    const step = why.get(key) ?? { id: key, first: entry.id };
    const content = plainProse(entry.content);
    if (entry.kind === 'text' && content)
      step.text = step.text ? `${step.text} ${content}` : content;
    if (entry.kind === 'reasoning')
      step.reasoning = reasoningTitle(entry.content) ?? step.reasoning;
    why.set(key, step);
  }
  let group: LiveEntry[] = [];
  // Without a why line there is nothing to summarize under; keep today's per-tool history.
  let narrated = false;
  let step = '';
  let turn: number | undefined;
  const flush = () => {
    const folded = narrated ? group.filter(foldable) : [];
    let placed = false;
    const push = (entry: LiveEntry, text: string) => {
      const color = activityColor(entry, run);
      // Tools sit under the why that introduced them, so steps read as an outline.
      // Settled work recedes; failures and live work keep their color.
      rows.push(
        narrated
          ? {
              id: entry.id,
              part: 'activity',
              text,
              color: color === 'success' ? 'muted' : color,
              prefix: rows.at(-1)?.part === 'why' ? '  ⎿ ' : '    ',
            }
          : { id: entry.id, part: 'activity', text, color },
      );
    };
    for (const entry of group) {
      if (!folded.includes(entry)) {
        push(entry, activityLine(entry, run, root));
        continue;
      }
      if (placed) continue;
      placed = true;
      if (folded.length === 1) push(entry, activityLine(entry, run, root));
      else
        rows.push({
          id: step,
          part: 'fold',
          text: `✓ ${foldTools(folded, root)}`,
          color: 'muted',
          prefix: rows.at(-1)?.part === 'why' ? '  ⎿ ' : '    ',
          members: folded.map((tool) => tool.id),
        });
    }
    group = [];
  };
  for (const entry of run.entries) {
    if (executing.includes(entry)) continue;
    if (entry.kind === 'tool') {
      // A turn that gave no why of its own must not borrow the previous turn's.
      if (entry.turn !== undefined && entry.turn !== turn) {
        flush();
        narrated = false;
        turn = entry.turn;
      }
      group.push(entry);
      continue;
    }
    const found = why.get(message(entry));
    if (found?.first !== entry.id) continue;
    const text = found.text ?? found.reasoning;
    if (!text) continue;
    flush();
    narrated = true;
    step = found.id;
    turn = Number(found.id.slice(1, -1));
    rows.push({ id: found.id, part: 'why', text, color: 'text', prefix: '● ' });
  }
  flush();
  return rows;
}

function foldable(entry: LiveEntry): boolean {
  return (
    entry.kind === 'tool' &&
    entry.status === 'completed' &&
    entry.toolName !== 'guild_submit_result' &&
    entry.toolName !== 'guild_ask_parent'
  );
}

function foldTools(entries: readonly LiveEntry[], root?: string): string {
  const read = new Set<string>();
  let readCalls = 0;
  const counts = { searched: 0, edited: new Set<string>(), commands: 0, git: 0, other: 0 };
  for (const entry of entries) {
    let path: string | undefined;
    try {
      const value = JSON.parse(entry.args ?? '{}');
      if (typeof value?.path === 'string') path = displayPath(value.path, root);
    } catch {
      /* Malformed arguments still count. */
    }
    if (entry.toolName === 'read') {
      readCalls++;
      read.add(path ?? `#${readCalls}`);
    } else if (['grep', 'find', 'ls'].includes(entry.toolName ?? '')) counts.searched++;
    else if (entry.toolName === 'edit' || entry.toolName === 'write')
      counts.edited.add(path ?? entry.id);
    else if (entry.toolName === 'bash') counts.commands++;
    else if (entry.toolName === 'git_read') counts.git++;
    else counts.other++;
  }
  const plural = (count: number, one: string, many: string) =>
    `${count} ${count === 1 ? one : many}`;
  const parts = [
    read.size ? `Read ${plural(read.size, 'file', 'files')}` : '',
    counts.searched ? `searched ${plural(counts.searched, 'time', 'times')}` : '',
    counts.edited.size ? `edited ${plural(counts.edited.size, 'file', 'files')}` : '',
    counts.commands ? `ran ${plural(counts.commands, 'command', 'commands')}` : '',
    counts.git ? `checked git ${plural(counts.git, 'time', 'times')}` : '',
    counts.other ? `used ${plural(counts.other, 'tool', 'tools')}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return parts.charAt(0).toUpperCase() + parts.slice(1);
}

// Completion colors describe tool execution, not host validation of the task.
function activityColor(entry: LiveEntry, run: LiveRunSnapshot): Parameters<Theme['fg']>[0] {
  if (entry.kind !== 'tool') return 'text';
  if (entry.status === 'failed') return 'error';
  if (entry.toolName === 'guild_submit_result') return 'muted';
  if (entry.status === 'completed') return 'success';
  if (entry.status === 'requested' || ['completed', 'failed', 'cancelled'].includes(run.phase))
    return 'muted';
  return 'warning';
}
