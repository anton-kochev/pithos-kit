import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import {
  stripTerminalSequences,
  type Component,
  type TUI,
  type TuiMainScreenRenderState,
} from '@earendil-works/pi-tui';

type FocusableView = Component & { focused: boolean };
type FocusReader = TUI & { getFocusedComponent?(): Component | null };

function focusedComponent(tui: TUI): Component | null | undefined {
  return (tui as FocusReader).getFocusedComponent?.();
}

export function componentChildren(component: Component): readonly Component[] {
  const children = (component as Component & { children?: Component[] }).children;
  return Array.isArray(children) ? children : [];
}

export function inlineSlot(tui: TUI, view: Component): Component | undefined {
  return tui.children?.slice(1).find((component) => componentChildren(component).includes(view));
}

export function availableInlineRows(tui: TUI, view: Component, width: number): number {
  const rows = tui.terminal?.rows;
  if (!rows) return 40;
  // Pi mounts the transcript first, followed by the input dock. Reserve a
  // transcript row and the actual space used by the other dock components;
  // the fullscreen layout otherwise clips an oversized inline component.
  const dock = tui.children?.slice(1) ?? [];
  const owner = inlineSlot(tui, view);
  if (!owner) return Array.isArray(tui.children) ? 0 : Math.max(1, rows - 4);
  const siblings = dock.flatMap((component) =>
    component === owner
      ? componentChildren(component).filter((child) => child !== view)
      : [component],
  );
  return Math.max(
    0,
    rows - 1 - siblings.reduce((sum, component) => sum + component.render(width).length, 0),
  );
}

export type PaintedInlineDisclosure = {
  width: number;
  lineCount: number;
  topOffset: number;
  top: readonly string[];
  controls: readonly string[];
};

export function hasPaintedDisclosure(
  tui: TUI,
  view: Component,
  disclosure: PaintedInlineDisclosure,
): boolean {
  const reader = tui as TUI & {
    getScreenLines?(): string[];
    captureRenderState?(): TuiMainScreenRenderState;
  };
  let screen: readonly string[] | undefined;
  let visibleStart = 0;
  const terminal = tui.terminal;
  if (terminal?.columns !== undefined && disclosure.width !== terminal.columns) return false;
  if (tui.mode === 'fullscreen') {
    screen = reader.getScreenLines?.();
    if (screen && screen.length !== terminal.rows) return false;
  } else if (reader.captureRenderState) {
    const frame = reader.captureRenderState();
    if (frame.previousWidth !== terminal.columns || frame.previousHeight !== terminal.rows)
      return false;
    screen = frame.previousLines;
    visibleStart = frame.previousViewportTop;
  }
  // Hosts without a frame probe still require measured, focused inline
  // ownership. Do not trust an unobservable covering overlay.
  if (!screen) return !tui.hasOverlay?.();
  const slot = inlineSlot(tui, view);
  if (!slot) return false;
  const below = tui.children
    .slice(tui.children.indexOf(slot) + 1)
    .reduce((sum, sibling) => sum + sibling.render(disclosure.width).length, 0);
  // The measured dock fits without shrinking. Its footer anchors the owned
  // editor rows; identical notice text elsewhere in the transcript is not evidence.
  const end = screen.length - below;
  const start = end - disclosure.lineCount;
  if (start < visibleStart || end > visibleStart + terminal.rows) return false;
  // Pi expands Thai/Lao AM vowels before terminal output. Compare display-
  // equivalent Unicode without depending on the host's internal normalizer.
  const normalize = (line: string) => stripTerminalSequences(line).normalize('NFKD').trimEnd();
  const matches = (block: readonly string[], offset: number) =>
    block.every((line, index) => {
      const painted = screen![offset + index];
      return painted !== undefined && normalize(painted) === normalize(line);
    });
  return (
    matches(disclosure.top, start + disclosure.topOffset) &&
    matches(disclosure.controls, end - disclosure.controls.length)
  );
}

export function ownsInlineFocus(tui: TUI, view: FocusableView): boolean {
  const focus = focusedComponent(tui);
  const slot = inlineSlot(tui, view);
  return (
    view.focused &&
    (!Array.isArray(tui.children) || (!!slot && componentChildren(slot).length === 1)) &&
    (focus === undefined || focus === view)
  );
}

export function inlineRetirement(
  tui: TUI,
  ui: ExtensionUIContext,
  done: () => void,
  onDisplaced: () => void,
  isCurrent: () => boolean,
) {
  const originalEditor = focusedComponent(tui);
  const originalSlot = originalEditor && inlineSlot(tui, originalEditor);
  const pristineEditor =
    !!originalSlot &&
    !tui.hasOverlay?.() &&
    typeof ui.getEditorComponent === 'function' &&
    ui.getEditorComponent() === undefined &&
    ui.getEditorText?.() === '';
  let slot: Component | undefined;
  let retired = false;
  let settled = false;
  let stopInput: (() => void) | undefined;

  function settle(): void {
    if (settled || !isCurrent()) return;
    settled = true;
    stopInput?.();
    // The host restores the text saved at custom() entry. Preserve an
    // intervening edit to the underlying chat editor, if there was one.
    const text = ui.getEditorText?.();
    done();
    if (text !== undefined && ui.getEditorText?.() !== text) ui.setEditorText?.(text);
  }

  function finishWhenOwned(view: FocusableView): void {
    if (!retired) return;
    if (ownsInlineFocus(tui, view)) {
      settle();
    } else if (focusedComponent(tui) === view && slot && tui.children.includes(slot)) {
      // An unrelated overlay can remember a retired view as its previous
      // focus. Return to the live slot child, not to the old chat editor.
      const current = componentChildren(slot)[0];
      if (current && current !== view) tui.setFocus(current);
    }
  }

  return {
    isMounted(view: FocusableView): boolean {
      return !retired && (!Array.isArray(tui.children) || !!inlineSlot(tui, view));
    },
    focusChanged(view: FocusableView, focused: boolean): void {
      if (focused) slot = inlineSlot(tui, view) ?? slot;
      queueMicrotask(() => {
        if (retired) finishWhenOwned(view);
        else if (slot && !view.focused && !inlineSlot(tui, view)) onDisplaced();
      });
    },
    retire(view: FocusableView): void {
      if (retired) return;
      retired = true;
      // Container replacement and host reset can be in progress inside a
      // focus/dispose callback. Do not mutate the host's dialog stack there.
      queueMicrotask(() => {
        finishWhenOwned(view);
        if (settled || !pristineEditor || !isCurrent()) return;
        // Before Pi 1.4, a newer inline dialog permanently displaced the
        // old custom view. Calling its done() while displaced destroys the
        // newer dialog. Drain only on a safe, synchronous dismissal back to
        // the original empty stock editor. Otherwise leave the host callback
        // alone; Telos has already released its local interaction.
        stopInput = ui.onTerminalInput?.((): undefined => {
          const before = focusedComponent(tui);
          if (!isCurrent() || before === originalEditor) {
            // We did not observe the successor dismissing. Do not reset
            // a live editor that may already have new editing state.
            stopInput?.();
            stopInput = undefined;
            return undefined;
          }
          if (!before || before === view) return undefined;
          queueMicrotask(() => {
            if (settled || focusedComponent(tui) !== originalEditor) return;
            stopInput?.();
            stopInput = undefined;
            if (
              isCurrent() &&
              tui.children.includes(originalSlot!) &&
              componentChildren(originalSlot!).length === 1 &&
              componentChildren(originalSlot!)[0] === originalEditor &&
              !tui.hasOverlay?.() &&
              ui.getEditorComponent?.() === undefined &&
              ui.getEditorText?.() === ''
            )
              settle();
          });
          return undefined;
        });
      });
    },
  };
}
