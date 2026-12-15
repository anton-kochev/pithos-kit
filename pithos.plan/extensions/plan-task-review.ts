import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, types } from 'node:util';
import type { ExtensionAPI, TurnEndEvent } from '@earendil-works/pi-coding-agent';
import { TELOS_TASK_TOOL_NAME } from './plan-policy.ts';
import type { PlanTaskReview } from './plan-state.ts';

// Private v1 contract, shared structurally with Telos without a package dependency.
export const PLAN_TASK_REVIEW_CHANNEL = 'pithos.telos.plan-review';
export type TaskReviewOutcome = Exclude<PlanTaskReview['outcome'], 'pending'>;

const TASK_STATUSES = ['todo', 'in_progress', 'blocked', 'done', 'archived'] as const;
const TASK_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;

type ReviewComment = Readonly<{ created: string; author: 'user' | 'agent'; text: string }>;

type ReviewTask = {
  id: string;
  title: string;
  status: (typeof TASK_STATUSES)[number];
  priority: (typeof TASK_PRIORITIES)[number];
  notes: string;
  dependencies: readonly string[];
  created: string;
  updated: string;
  // Legacy session-owned Telos tools have no comment field. Current Telos
  // supplies complete history only through a local result-evidence handoff.
  comments?: readonly ReviewComment[];
};

export function isReviewRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length !== 0;
}

function isTaskStatus(value: unknown): value is ReviewTask['status'] {
  return TASK_STATUSES.includes(value as ReviewTask['status']);
}

function isTaskPriority(value: unknown): value is ReviewTask['priority'] {
  return TASK_PRIORITIES.includes(value as ReviewTask['priority']);
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function readComments(value: unknown): ReviewComment[] | undefined {
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const comments: ReviewComment[] = [];
  for (const comment of value) {
    if (
      !isReviewRecord(comment) ||
      !keysAllowed(comment, ['created', 'author', 'text']) ||
      !isTimestamp(comment.created) ||
      (comment.author !== 'user' && comment.author !== 'agent') ||
      !nonEmptyString(comment.text) ||
      [...comment.text].length > 1000
    )
      return undefined;
    comments.push({ created: comment.created, author: comment.author, text: comment.text });
  }
  return comments;
}

function readTask(value: unknown, local = false): ReviewTask | undefined {
  if (
    !isReviewRecord(value) ||
    !nonEmptyString(value.id) ||
    !nonEmptyString(value.title) ||
    !isTaskStatus(value.status) ||
    !isTaskPriority(value.priority) ||
    typeof value.notes !== 'string' ||
    !Array.isArray(value.dependencies) ||
    !value.dependencies.every(nonEmptyString) ||
    !isTimestamp(value.created) ||
    !isTimestamp(value.updated) ||
    Object.hasOwn(value, 'commentCount')
  )
    return undefined;
  const comments = local ? readComments(value.comments) : undefined;
  if (local ? comments === undefined : Object.hasOwn(value, 'comments')) return undefined;
  return {
    id: value.id,
    title: value.title,
    status: value.status,
    priority: value.priority,
    notes: value.notes,
    dependencies: [...value.dependencies],
    created: value.created,
    updated: value.updated,
    ...(comments === undefined ? {} : { comments }),
  };
}

function projectTask({ comments, ...task }: ReviewTask) {
  return comments === undefined ? task : { ...task, commentCount: comments.length };
}

function validTaskSnapshot(tasks: readonly ReviewTask[]): boolean {
  const ids = new Set(tasks.map((task) => task.id));
  return (
    ids.size === tasks.length &&
    tasks.every(
      (task) =>
        !task.dependencies.includes(task.id) &&
        new Set(task.dependencies).size === task.dependencies.length &&
        task.dependencies.every((id) => ids.has(id)),
    )
  );
}

function readTasks(value: unknown, local = false): ReviewTask[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tasks: ReviewTask[] = [];
  for (const raw of value) {
    const task = readTask(raw, local);
    if (!task) return undefined;
    tasks.push(task);
  }
  return validTaskSnapshot(tasks) ? tasks : undefined;
}

type MutableTaskFields = Pick<ReviewTask, 'title' | 'notes' | 'priority' | 'dependencies'>;
type ReviewMutation =
  | ({ action: 'create'; title: string; status?: 'todo' } & Partial<MutableTaskFields>)
  | ({ action: 'update'; id: string } & Partial<MutableTaskFields>);
type ReviewOperation =
  | ReviewMutation
  | { action: 'list'; scope: 'all' }
  | { action: 'show'; id: string; commentPage?: number };

function keysAllowed(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

// Match the actual Telos operation, not raw model JSON or its human-readable
// result. Telos trims IDs/titles/dependencies and prunes undefined parameters.
function readOperation(value: unknown): ReviewOperation | undefined {
  if (!isReviewRecord(value)) return undefined;
  if (value.action === 'list')
    return value.scope === 'all' && keysAllowed(value, ['action', 'scope'])
      ? { action: 'list', scope: 'all' }
      : undefined;
  if (value.action === 'show')
    return nonEmptyString(value.id) &&
      keysAllowed(value, ['action', 'id', 'commentPage']) &&
      (value.commentPage === undefined ||
        (typeof value.commentPage === 'number' &&
          Number.isSafeInteger(value.commentPage) &&
          value.commentPage > 0))
      ? {
          action: 'show',
          id: value.id.trim(),
          ...(value.commentPage === undefined ? {} : { commentPage: value.commentPage }),
        }
      : undefined;
  if (value.action !== 'create' && value.action !== 'update') return undefined;
  if (
    !keysAllowed(value, [
      'action',
      'title',
      'notes',
      'priority',
      'dependencies',
      value.action === 'create' ? 'status' : 'id',
    ])
  )
    return undefined;
  const fields: Partial<MutableTaskFields> = {};
  if (value.title !== undefined) {
    if (!nonEmptyString(value.title)) return undefined;
    fields.title = value.title.trim();
  }
  if (value.notes !== undefined) {
    if (typeof value.notes !== 'string') return undefined;
    fields.notes = value.notes;
  }
  if (value.priority !== undefined) {
    if (!isTaskPriority(value.priority)) return undefined;
    fields.priority = value.priority;
  }
  if (value.dependencies !== undefined) {
    if (!Array.isArray(value.dependencies) || !value.dependencies.every(nonEmptyString))
      return undefined;
    fields.dependencies = value.dependencies.map((id) => id.trim());
  }
  if (value.action === 'create') {
    if (!fields.title || (value.status !== undefined && value.status !== 'todo')) return undefined;
    return {
      action: 'create',
      ...fields,
      title: fields.title,
      ...(value.status === 'todo' ? { status: 'todo' } : {}),
    };
  }
  return nonEmptyString(value.id) && Object.keys(fields).length > 0
    ? { action: 'update', id: value.id.trim(), ...fields }
    : undefined;
}

function sameOperation(left: ReviewOperation, right: ReviewOperation): boolean {
  // readOperation emits a canonical field order and normalized values.
  return JSON.stringify(left) === JSON.stringify(right);
}

function isMutation(operation: ReviewOperation): operation is ReviewMutation {
  return operation.action === 'create' || operation.action === 'update';
}

function sameTask(left: ReviewTask, right: ReviewTask): boolean {
  return (
    left.id === right.id &&
    left.title === right.title &&
    left.status === right.status &&
    left.priority === right.priority &&
    left.notes === right.notes &&
    left.created === right.created &&
    left.updated === right.updated &&
    left.dependencies.length === right.dependencies.length &&
    left.dependencies.every((id, index) => id === right.dependencies[index]) &&
    isDeepStrictEqual(left.comments, right.comments)
  );
}

function mutationMatches(
  task: ReviewTask,
  operation: ReviewMutation,
  previous?: ReviewTask,
): boolean {
  return (
    task.status === (previous?.status ?? 'todo') &&
    task.created === (previous?.created ?? task.updated) &&
    task.title === (operation.title ?? previous?.title) &&
    task.priority === (operation.priority ?? previous?.priority ?? 'medium') &&
    task.notes === (operation.notes ?? previous?.notes ?? '') &&
    JSON.stringify(task.dependencies) ===
      JSON.stringify(operation.dependencies ?? previous?.dependencies ?? []) &&
    (previous
      ? isDeepStrictEqual(task.comments, previous.comments)
      : task.comments === undefined || task.comments.length === 0)
  );
}

export function supportsGuardedTaskReviewWrites(
  bus: Pick<ExtensionAPI['events'], 'emit'>,
): boolean {
  let open = true;
  const replies: unknown[] = [];
  try {
    bus.emit(PLAN_TASK_REVIEW_CHANNEL, {
      version: 1,
      kind: 'capability',
      reply(value: unknown) {
        if (open) replies.push(value);
      },
    });
  } catch {
    return false;
  } finally {
    open = false;
  }
  if (replies.length !== 1) return false;
  const reply = replies[0];
  if (!isReviewRecord(reply) || types.isProxy(reply)) return false;
  const prototype = Object.getPrototypeOf(reply);
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(reply).length !== 1)
    return false;
  const version = Object.getOwnPropertyDescriptor(reply, 'version');
  return version !== undefined && 'value' in version && version.value === 1;
}

type ReviewResult = { tasks: ReviewTask[] } | { task: ReviewTask };

function readResult(
  operation: ReviewOperation,
  details: unknown,
  local: boolean,
): ReviewResult | undefined {
  if (!isReviewRecord(details) || details.rejected !== false) return undefined;
  if (operation.action === 'list') {
    const tasks = readTasks(details.tasks, local);
    return tasks === undefined ? undefined : { tasks };
  }
  const task = readTask(details.task, local);
  return task === undefined ? undefined : { task };
}

function matchesProjectedResult(result: ReviewResult, details: Record<string, unknown>): boolean {
  return 'tasks' in result
    ? isDeepStrictEqual(result.tasks.map(projectTask), details.tasks)
    : isDeepStrictEqual(projectTask(result.task), details.task);
}

type AdmittedReviewOperation = {
  toolCallId: string;
  operation: ReviewOperation;
  isCurrent: () => boolean;
  claimed: boolean;
  evidence?: ReviewResult;
};

/** Evidence lives only in this run. Persist no list, task edits, or challenge. */
export class PlanTaskReviewAttempt {
  readonly challenge = randomUUID();
  private readonly owner: Readonly<{ sessionId: string; cwd: string }>;
  private tasks: ReviewTask[] | undefined;
  private requiresLocalEvidence = false;
  private admitted: AdmittedReviewOperation | undefined;
  private failed = false;
  private changes = 0;
  completion: TaskReviewOutcome | undefined;

  constructor(owner: { sessionId: string; cwd: string }) {
    this.owner = Object.freeze({ ...owner });
  }

  get failure(): boolean {
    return this.failed;
  }

  get taskSnapshotJson(): string | undefined {
    return this.failed || this.tasks === undefined
      ? undefined
      : JSON.stringify(this.tasks.map(projectTask));
  }

  invalidate(): void {
    this.failed = true;
    this.completion = undefined;
  }

  admit(
    toolCallId: string,
    name: string,
    input: unknown,
    isCurrent: () => boolean,
    supportsWrites: () => boolean,
  ): string | undefined {
    const reject = (reason: string) => {
      this.invalidate();
      return reason;
    };
    if (this.failed || this.completion)
      return reject(
        'The task review attempt cannot continue; retry the published plan review explicitly.',
      );
    if (this.admitted || name !== TELOS_TASK_TOOL_NAME) {
      return reject('During task review, use only one telos_tasks operation per response.');
    }
    const operation = readOperation(input);
    if (!operation)
      return reject(
        'Task review permits list scope all, show, create todo, and update unfinished tasks without status changes. No other actions or fields are allowed.',
      );
    if (operation.action === 'list' && this.tasks !== undefined)
      return reject(
        'The full checklist was already listed. Review stopped; retry with /plan save or /plan exit.',
      );
    if (operation.action !== 'list' && !this.tasks)
      return reject(
        'List all tasks and wait for its successful result before any other review operation.',
      );
    if (operation.action === 'show' || operation.action === 'update') {
      const task = this.tasks?.find((task) => task.id === operation.id);
      if (
        !task ||
        (operation.action === 'update' && (task.status === 'done' || task.status === 'archived'))
      ) {
        return reject(
          'Only known tasks may be inspected; completed and archived tasks cannot be changed during review.',
        );
      }
    }
    if (isMutation(operation)) {
      if (
        operation.dependencies &&
        (new Set(operation.dependencies).size !== operation.dependencies.length ||
          operation.dependencies.some(
            (id) =>
              !this.tasks?.some((task) => task.id === id) ||
              (operation.action === 'update' && operation.id === id),
          ))
      ) {
        return reject(
          'Task dependencies must refer to distinct known task IDs other than the task itself.',
        );
      }
      if (!supportsWrites())
        return reject(
          'Telos lacks compatible guarded task writes. Update Telos or adjust the checklist manually via /tasks, then retry /plan save or /plan exit; do not bypass review.',
        );
    }
    // Synchronous capability discovery can itself observe a manual mutation.
    if (!isCurrent() || this.failed || this.completion)
      return reject('Task review authorization was superseded; retry the review.');
    this.admitted = { toolCallId, operation, isCurrent, claimed: false };
    return undefined;
  }

  // Telos offers the exact operation result off the bus, not in serialized
  // tool metadata. This receipt is usable only for the current admission.
  captureResultEvidence(request: unknown): ((details: unknown) => void) | undefined {
    const admitted = this.admitted;
    if (
      !admitted ||
      !isReviewRecord(request) ||
      request.toolCallId !== admitted.toolCallId ||
      request.sessionId !== this.owner.sessionId ||
      request.cwd !== this.owner.cwd
    )
      return undefined;
    const current = () =>
      !this.failed && !this.completion && this.admitted === admitted && admitted.isCurrent();
    if (!current()) return undefined;
    return (details) => {
      if (!current() || this.admitted !== admitted || this.failed) return;
      const evidence = readResult(admitted.operation, details, true);
      if (admitted.evidence || !evidence) this.invalidate();
      else admitted.evidence = evidence;
    };
  }

  captureAuthorization() {
    // A discovery is bound to the operation admitted at that instant, never
    // to a later admission (even one reusing the same tool-call ID).
    const admitted = this.admitted;
    return (request: unknown) =>
      admitted && this.admitted === admitted ? this.authorize(admitted, request) : undefined;
  }

  private authorize(
    admitted: AdmittedReviewOperation,
    request: unknown,
  ): { version: 1; expectedTasks: readonly ReviewTask[]; isCurrent: () => boolean } | undefined {
    if (
      admitted.claimed ||
      !isMutation(admitted.operation) ||
      !this.tasks ||
      !isReviewRecord(request) ||
      request.toolCallId !== admitted.toolCallId ||
      request.sessionId !== this.owner.sessionId ||
      request.cwd !== this.owner.cwd
    )
      return undefined;
    const operation = readOperation(request.operation);
    const ownsAdmission = () => !this.failed && !this.completion && this.admitted === admitted;
    const isCurrent = () => ownsAdmission() && admitted.isCurrent() && ownsAdmission();
    if (!operation || !sameOperation(operation, admitted.operation) || !isCurrent())
      return undefined;
    admitted.claimed = true;
    // Guard consumers compare a complete, immutable snapshot under the Telos
    // mutation queue. Never authorize from a list observed in the same batch.
    const expectedTasks = Object.freeze(
      this.tasks.map((task) =>
        Object.freeze({
          ...task,
          dependencies: Object.freeze([...task.dependencies]),
          ...(task.comments === undefined
            ? {}
            : {
                comments: Object.freeze(
                  task.comments.map((comment) => Object.freeze({ ...comment })),
                ),
              }),
        }),
      ),
    );
    return { version: 1, expectedTasks, isCurrent };
  }

  finishTurn(event: Pick<TurnEndEvent, 'message' | 'toolResults'>): void {
    const hadCompletion = this.completion !== undefined;
    this.completion = undefined;
    const admitted = this.admitted;
    this.admitted = undefined;
    if (hadCompletion || this.failed || event.message.role !== 'assistant') {
      this.failed = true;
      return;
    }
    const calls = event.message.content.filter((part) => part.type === 'toolCall');
    if (admitted) {
      const result = event.toolResults.length === 1 ? event.toolResults[0] : undefined;
      // Admission uses Pi's validated tool input. The assistant transcript can
      // retain the raw arguments (including coerced or omitted optional fields).
      // Match call identity here; acceptResult checks the admitted operation.
      if (
        event.message.stopReason !== 'toolUse' ||
        calls.length !== 1 ||
        calls[0]?.id !== admitted.toolCallId ||
        calls[0].name !== TELOS_TASK_TOOL_NAME ||
        !result ||
        result.toolCallId !== admitted.toolCallId ||
        result.toolName !== TELOS_TASK_TOOL_NAME ||
        result.isError !== false ||
        !isReviewRecord(result.details) ||
        result.details.rejected !== false ||
        !this.acceptResult(admitted, result.details)
      )
        this.failed = true;
      return;
    }
    // An acknowledgement must be the final line of a normal, tool-free
    // assistant stop in a later turn than the finalized list result.
    if (
      event.message.stopReason !== 'stop' ||
      calls.length ||
      event.toolResults.length ||
      !this.tasks
    ) {
      this.failed = true;
      return;
    }
    const text = event.message.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('')
      .trimEnd();
    const newline = text.lastIndexOf('\n');
    const expected = this.changes > 0 ? 'updated' : 'already-covered';
    if (
      newline >= 0 &&
      text.slice(0, newline).trim() &&
      text.slice(newline + 1) === `PLAN_TASK_REVIEW ${this.challenge} ${expected}`
    ) {
      this.completion = expected;
    } else this.failed = true;
  }

  private acceptResult(
    admitted: AdmittedReviewOperation,
    details: Record<string, unknown>,
  ): boolean {
    const operation = admitted.operation;
    const evidence = admitted.evidence;
    // A v2 result must be backed by local evidence, even for an empty
    // checklist. Never downgrade a review to legacy metadata mid-attempt.
    if (this.tasks !== undefined && this.requiresLocalEvidence !== (evidence !== undefined))
      return false;
    if (
      evidence
        ? details.taskFormat !== 2 || !matchesProjectedResult(evidence, details)
        : details.taskFormat !== undefined
    )
      return false;
    const result = evidence ?? readResult(operation, details, false);
    if (!result) return false;
    if (operation.action === 'list') {
      if (!('tasks' in result)) return false;
      this.tasks = result.tasks;
      this.requiresLocalEvidence = evidence !== undefined;
      return true;
    }
    if (!('task' in result) || !this.tasks) return false;
    const { task } = result;
    if (operation.action === 'show') {
      const known = this.tasks.find((known) => known.id === operation.id);
      return known !== undefined && sameTask(known, task);
    }
    if (!admitted.claimed) return false;
    const previous =
      operation.action === 'update'
        ? this.tasks.find((known) => known.id === operation.id)
        : undefined;
    if (
      operation.action === 'update'
        ? !previous || task.id !== previous.id
        : this.tasks.some((known) => known.id === task.id)
    )
      return false;
    if (!mutationMatches(task, operation, previous)) return false;
    const next = previous
      ? this.tasks.map((known) => (known.id === task.id ? task : known))
      : [...this.tasks, task];
    if (!validTaskSnapshot(next)) return false;
    this.tasks = next;
    this.changes += 1;
    return true;
  }
}
