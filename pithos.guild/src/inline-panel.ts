import type { Theme, TerminalInputHandler } from '@earendil-works/pi-coding-agent';
import { getKeybindings, isKeyRelease, matchesKey, type Component } from '@earendil-works/pi-tui';
import {
  createLiveTranscriptInspector,
  latestActivity,
  type LiveTranscriptInspector,
} from './live-transcript-ui.ts';
import type { LiveTranscriptStore } from './live-transcript.ts';
import {
  createGuildPanel,
  guildPanelAnsi,
  guildPanelRow,
  SPINNER_INTERVAL_MS,
  spinnerFrame,
} from './ui.ts';
import { taskPreview } from './visibility.ts';

interface PanelTui {
  requestRender(): void;
  terminal: { rows: number };
}
export interface InlineGuildPanel extends Component {
  update(lines: string[], ids: string[]): void;
  readonly navigating: boolean;
  dispose(): void;
}

// Logical capture leaves the actual editor component, draft and cursor untouched.
// Only panel actions are consumed. Any other input returns immediately to editor.
export function createInlineGuildPanel(
  store: LiveTranscriptStore,
  tui: PanelTui,
  theme: Theme,
  listen: (handler: TerminalInputHandler) => () => void,
  changed: () => void,
  getEditorText: () => string,
  eligible: () => boolean,
  root?: string,
): InlineGuildPanel {
  let lines: string[] = [];
  let ids: string[] = [];
  let selected: string | undefined;
  let focused = false;
  let disposed = false;
  let unsubscribe: (() => void) | undefined;
  let detail: LiveTranscriptInspector | undefined;
  let mouseRows = new Map<number, string>();
  let detailHeight = 1;
  let rosterTaskVisible = false;
  // Repaint-only timer; lives only while a listed run is running.
  let spinner: ReturnType<typeof setInterval> | undefined;
  const keys = getKeybindings();
  const roster = () => ids;
  const render = () => {
    if (!disposed) {
      tui.requestRender();
      changed();
    }
  };
  const collapse = () => {
    detail?.dispose();
    detail = undefined;
  };
  const release = () => {
    focused = false;
  };
  const stopSpinner = () => {
    if (spinner) clearInterval(spinner);
    spinner = undefined;
  };
  const syncSpinner = () => {
    const running = !disposed && ids.some((id) => store.get(id)?.phase === 'running');
    if (!running) {
      stopSpinner();
      return;
    }
    if (spinner) return;
    spinner = setInterval(() => {
      if (!disposed) tui.requestRender();
    }, SPINNER_INTERVAL_MS);
    spinner.unref?.();
  };
  const expand = () => {
    if (!selected || detail) return;
    collapse();
    detail = createLiveTranscriptInspector(
      store,
      {
        requestRender: () => {
          if (!disposed) tui.requestRender();
        },
        terminal: {
          get rows() {
            return detailHeight + 2;
          },
        },
      },
      theme,
      keys,
      () => {},
      selected,
      true,
      true,
      () => rosterTaskVisible,
      root,
    );
  };
  const capture: TerminalInputHandler = (data) => {
    // Input listeners see Kitty release events unfiltered; a release also matches its key,
    // so acting on it would move twice per press. Pass it on for pi-tui to drop.
    if (disposed || isKeyRelease(data)) return;
    if (!eligible() || getEditorText() !== '') {
      if (focused) {
        release();
        render();
      }
      return;
    }
    if (!focused) {
      if (!ids.length || !matchesKey(data, 'up')) return;
      if (selected !== ids.at(-1)) collapse();
      selected = ids.at(-1);
      focus();
      render();
      return { consume: true };
    }
    if (keys.matches(data, 'tui.select.cancel')) {
      if (detail) collapse();
      else release();
    } else if (matchesKey(data, 'left')) {
      collapse();
    } else if (matchesKey(data, 'right') || keys.matches(data, 'tui.select.confirm')) {
      if (!detail) expand();
    } else if (keys.matches(data, 'tui.select.up') || keys.matches(data, 'tui.select.down')) {
      if (detail) detail.handleInput(data);
      else {
        const available = roster();
        const index = available.indexOf(selected ?? '');
        if (keys.matches(data, 'tui.select.down') && index === available.length - 1) release();
        else
          selected =
            available[
              Math.max(
                0,
                Math.min(
                  available.length - 1,
                  index + (keys.matches(data, 'tui.select.up') ? -1 : 1),
                ),
              )
            ];
      }
    } else if (
      detail &&
      (keys.matches(data, 'tui.select.pageUp') ||
        keys.matches(data, 'tui.select.pageDown') ||
        matchesKey(data, 'home') ||
        matchesKey(data, 'end') ||
        matchesKey(data, 'tab'))
    ) {
      detail.handleInput(data);
    } else {
      release();
      render();
      return;
    }
    render();
    return { consume: true };
  };
  const focus = () => {
    if (disposed || focused) return;
    selected ??= ids[0];
    focused = true;
  };
  unsubscribe = listen(capture);
  return {
    get navigating() {
      return !disposed && focused;
    },
    update(nextLines, nextIds) {
      if (disposed) return;
      const previousIndex = ids.indexOf(selected ?? '');
      if (selected && !nextIds.includes(selected)) {
        collapse();
        // Prefer the next row at the old position, or the preceding final row.
        // Moving selection never opens a neighboring session automatically.
        selected = nextIds[Math.max(0, Math.min(previousIndex, nextIds.length - 1))];
      }
      lines = nextLines;
      ids = nextIds;
      mouseRows.clear();
      selected ??= ids[0];
      if (!ids.length) release();
      syncSpinner();
      tui.requestRender();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopSpinner();
      unsubscribe?.();
      unsubscribe = undefined;
      release();
      collapse();
      mouseRows.clear();
      lines = [];
      ids = [];
      selected = undefined;
    },
    invalidate() {
      detail?.invalidate();
    },
    handleMouse(event) {
      if (disposed || event.type !== 'click' || event.button !== 'left') return;
      const id = mouseRows.get(event.y);
      if (!id || !ids.includes(id)) return;
      if (selected !== id) collapse();
      selected = id;
      focus();
      expand();
      render();
      // Do not request actual TUI focus: editor keeps its exact cursor/IME state.
      return { handled: true, render: false };
    },
    render(width) {
      if (disposed || width <= 0) return [];
      // Expanded sessions borrow space only when the editor still has six rows.
      const rows = tui.terminal.rows;
      const budget =
        detail && rows >= 18
          ? Math.max(1, Math.min(40, Math.floor((rows * 2) / 3), rows - 6))
          : Math.max(1, Math.min(24, Math.floor(rows / 2)));
      const available = roster();
      const selectedIndex = Math.max(0, available.indexOf(selected ?? ''));
      // On tiny screens prioritize the detail's collapse control over roster chrome.
      // A session beside the roster needs its rule, one log row and its footer (6 roster rows + 3).
      const detailOnly = !!detail && budget < 9;
      rosterTaskVisible = !detailOnly;
      if (detail && detailOnly) {
        mouseRows.clear();
        detailHeight = budget;
        return detail.render(width);
      }
      // Up to three rows per run: identity, task and current activity.
      const count = Math.max(
        1,
        Math.min(available.length, Math.floor((budget - 3 - (detail ? 8 : 0)) / 3)),
      );
      const top = Math.max(0, Math.min(selectedIndex, available.length - count));
      const shown = available.slice(top, top + count);
      const rowLines = shown.map((id) => {
        const index = ids.indexOf(id);
        const run = store.get(id);
        const line =
          index >= 0
            ? lines[index + 1]
            : run
              ? `⏳ ${run.role}/${run.profile} · ${run.phase} · ${taskPreview(run.task) ?? ''}`
              : 'Selected run unavailable (evicted)';
        return line ?? 'Selected run unavailable (evicted)';
      });
      const hint = detail
        ? '← collapse · Esc back'
        : focused
          ? '↑↓ select · → expand · Esc editor'
          : '↑ select · → expand';
      // Only spin while the repaint timer runs; otherwise running shows a static dot.
      const frame = spinner ? spinnerFrame() : undefined;
      // An open session needs the room; delivery status stays on the collapsed panel.
      const title = (lines[0] ?? 'Guild · 0 active').replace(
        detail ? / · Automatic parent continuation .*$/ : /$^/,
        '',
      );
      const compact = createGuildPanel(
        [title, ...rowLines],
        theme,
        undefined,
        hint,
        focused ? shown.indexOf(selected ?? '') : undefined,
        frame,
      ).render(width);
      mouseRows.clear();
      const nowRows = shown.map((id) => {
        // An expanded run's session already shows its activity; keep the rows for the session.
        if (detail && id === selected) return undefined;
        const activity = latestActivity(store.get(id), root);
        const text = taskPreview(activity?.text);
        return activity && text
          ? guildPanelRow(
              theme.fg('accent', '  Now: ') + theme.fg(activity.color, text),
              theme,
              width,
            )
          : undefined;
      });
      // Now rows are extras: drop them before they push the panel's bottom edge out of budget.
      if (
        compact.length + shown.length + nowRows.filter(Boolean).length + (detail ? 4 : 0) >
        budget
      )
        nowRows.fill(undefined);
      const nowCount = nowRows.filter((row) => row !== undefined).length;
      // On the smallest collapsed panels even Task rows give way to the bottom edge.
      const taskRows = compact.length + shown.length + (detail ? 4 : 0) <= budget;
      // Insert detail immediately below its row. Later row coordinates include it.
      const output = compact.slice(0, 2);
      shown.forEach((id, index) => {
        mouseRows.set(output.length, id);
        output.push(compact[index + 2]);
        const run = store.get(id);
        const task = taskPreview(run?.taskSummary) ?? taskPreview(run?.task);
        const taskRow = createGuildPanel(['', `  Task: ${task ?? 'unavailable'}`], theme).render(
          width,
        )[2];
        if (taskRows) output.push(taskRow);
        if (nowRows[index]) output.push(nowRows[index]);
        if (detail && id === selected) {
          detailHeight = Math.max(1, budget - compact.length - shown.length - nowCount - 1);
          output.push(
            `${guildPanelAnsi(theme).background}${' '.repeat(width)}\x1b[49m`,
            ...detail.render(width),
          );
        }
      });
      output.push(compact.at(-1)!);
      return output.slice(0, budget);
    },
  };
}
