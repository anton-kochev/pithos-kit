import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { notifyPlanReviewManualMutation } from './plan-review.ts';
import {
  discoverInputTranslator,
  INPUT_TRANSLATION_NOTICE,
  INPUT_TRANSLATION_UNAVAILABLE,
  translateComment,
} from './input-translation.ts';
import {
  captureTaskSession,
  loadSessionTasks,
  runSessionOperation,
  type TaskSession,
} from './session-store.ts';
import { commentUnavailableReason, filterTasks, validateCommentText, type Task } from './tasks.ts';
import type { CommentPublisher, PreparedCommentPost } from './ui.ts';

type InputTranslator = ReturnType<typeof discoverInputTranslator>;

export function createUserCommentPublisher(
  events: ExtensionAPI['events'],
  ctx: ExtensionCommandContext,
  session: TaskSession,
  onTasks?: (tasks: Task[]) => void,
): CommentPublisher {
  function preparePost(translator: InputTranslator): PreparedCommentPost {
    return {
      notice: translator ? INPUT_TRANSLATION_NOTICE : undefined,
      async publish(id, draft, signal, onProgress) {
        const assertCurrent = () => {
          if (signal.aborted) throw new Error('Comment posting cancelled');
          let current: TaskSession;
          try {
            current = captureTaskSession(ctx);
          } catch {
            throw new Error('Comment task session is no longer current');
          }
          if (
            session.cwd !== current.cwd ||
            session.sessionId !== current.sessionId ||
            session.sessionFile !== current.sessionFile
          ) {
            throw new Error('Comment task session is no longer current');
          }
        };
        assertCurrent();
        let text = validateCommentText(draft);
        const { artifact } = await loadSessionTasks(session);
        assertCurrent();
        const task = artifact.tasks.find((entry) => entry.id === id);
        if (!task) throw new Error('The original task is no longer available');
        const unavailable = commentUnavailableReason(task);
        if (unavailable) throw new Error(unavailable);

        if (translator) {
          onProgress('Translating comment into English…');
          assertCurrent();
          text = validateCommentText(await translateComment(translator, text, signal));
        }
        assertCurrent();
        onProgress('Saving comment…');
        assertCurrent();
        // Invalidate Plan review only when actually submitting a manual
        // write. The queued operation rechecks eligibility and ownership.
        notifyPlanReviewManualMutation(events, session);
        const result = await runSessionOperation(
          session,
          { action: 'comment', id, text, author: 'user' },
          { assertCurrent },
        );
        try {
          onTasks?.(result.artifact.tasks);
        } catch {
          /* The comment is already committed. */
        }
        return filterTasks(result.artifact.tasks, 'all');
      },
    };
  }

  return {
    prepare() {
      // The composer can inspect the notice without sending any text. On
      // submit, the same capture selects the provider and the disclosure;
      // there must be no second discovery or fallback after that boundary.
      try {
        return preparePost(discoverInputTranslator(events));
      } catch (error) {
        return {
          notice: INPUT_TRANSLATION_UNAVAILABLE,
          async publish() {
            throw error;
          },
        };
      }
    },
  };
}
