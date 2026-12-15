import type { TaskSession } from './session-store.ts';

export type RecoveredCommentDraft = { id: string; title: string; text: string };
type Recovery = { draft: RecoveredCommentDraft; outcome?: Promise<boolean> };
type RecoverySlot = { recovery?: Recovery };
const recoveryKey = Symbol.for('pithos.telos.comment-drafts.v1');
const shared = globalThis as typeof globalThis & { [recoveryKey]?: Map<string, RecoverySlot> };
const slots = (shared[recoveryKey] ??= new Map<string, RecoverySlot>());

function key(session: TaskSession): string {
  return JSON.stringify([session.cwd, session.sessionId, session.sessionFile ?? null]);
}

export function commentDraftsFor(session: TaskSession) {
  const sessionKey = key(session);
  const slot = slots.get(sessionKey) ?? {};
  slots.set(sessionKey, slot);
  const current = () => slots.get(sessionKey) === slot;
  return {
    // Drafts only live in this process. If an interrupted submission has
    // issued its rename, wait for the real outcome before offering a retry.
    retain(draft: RecoveredCommentDraft, outcome?: Promise<boolean>): void {
      if (!draft.text || !current()) return;
      const recovery = { draft: { ...draft }, outcome };
      slot.recovery = recovery;
      if (outcome)
        void outcome.then((posted) => {
          if (slot.recovery !== recovery) return;
          if (posted) slot.recovery = undefined;
          else recovery.outcome = undefined;
        });
    },
    async take(
      signal: AbortSignal,
      onWait: () => void,
    ): Promise<RecoveredCommentDraft | undefined> {
      const recovery = slot.recovery;
      if (signal.aborted || !current() || !recovery) return;
      if (recovery.outcome) {
        onWait();
        let abort: (() => void) | undefined;
        try {
          const stopped = new Promise<undefined>((resolve) => {
            abort = () => resolve(undefined);
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
          });
          if ((await Promise.race([recovery.outcome, stopped])) !== false) return;
        } finally {
          if (abort) signal.removeEventListener('abort', abort);
        }
      }
      if (signal.aborted || !current() || slot.recovery !== recovery) return;
      slot.recovery = undefined;
      return recovery.draft;
    },
  };
}

export function forgetCommentDraft(session: TaskSession): void {
  slots.delete(key(session));
}
