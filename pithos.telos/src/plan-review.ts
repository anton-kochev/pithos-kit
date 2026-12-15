import { isDeepStrictEqual } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { TaskSession } from './session-store.ts';
import {
  TELOS_ARTIFACT_VERSION,
  validateArtifact,
  type Task,
  type TaskOperation,
  type TaskOperationResult,
} from './tasks.ts';

const PLAN_REVIEW_CHANNEL = 'pithos.telos.plan-review';
type ReviewBus = ExtensionAPI['events'];

export class PlanReviewError extends Error {
  constructor(message: string) {
    super(`Plan review: ${message}`);
    this.name = 'PlanReviewError';
  }
}

export type PlanReviewPermit = Readonly<{
  expectedTasks: readonly Task[];
  assertCurrent: () => void;
}>;

export function registerPlanReviewCapability(
  events: ReviewBus | undefined,
): (() => void) | undefined {
  return events?.on(PLAN_REVIEW_CHANNEL, (request) => {
    if (
      !isRecord(request) ||
      request.version !== 1 ||
      request.kind !== 'capability' ||
      typeof request.reply !== 'function'
    )
      return;
    request.reply({ version: 1 });
  });
}

export function notifyPlanReviewManualMutation(
  events: ReviewBus | undefined,
  session: TaskSession,
): void {
  try {
    events?.emit(PLAN_REVIEW_CHANNEL, {
      version: 1,
      kind: 'manual-mutation',
      sessionId: session.sessionId,
      cwd: session.cwd,
    });
  } catch {
    // Manual user commands are not subject to Plan authorization, even if notification fails.
  }
}

export function requestPlanReviewPermit(
  events: ReviewBus | undefined,
  toolCallId: string,
  session: TaskSession,
  operation: TaskOperation,
  signal?: AbortSignal,
): PlanReviewPermit | undefined {
  // All non-read tool actions need review, including the otherwise non-mutating delete rejection.
  if (!events || operation.action === 'list' || operation.action === 'show') return;
  let candidate: unknown;
  let replies = 0;
  let accepting = true;
  try {
    // Discovery is synchronous and carries no task data. Authorize only after emission returns.
    events.emit(PLAN_REVIEW_CHANNEL, {
      version: 1,
      kind: 'guard',
      reply(provider: unknown) {
        if (accepting && ++replies === 1) candidate = provider;
        // Even a discarded late reply must not leave a rejected Promise unhandled.
        ignoreAsyncRejection(provider);
      },
    });
  } catch {
    throw new PlanReviewError('guard discovery failed');
  } finally {
    accepting = false;
  }
  if (replies === 0) return;
  if (replies !== 1) throw new PlanReviewError('ambiguous guard response');

  let permit: unknown;
  try {
    if (!isRecord(candidate)) throw new Error();
    const { version, authorize } = candidate;
    if (version !== 1 || typeof authorize !== 'function') throw new Error();
    // Authorize the same normalized operation that will run, detached from the caller's params.
    if ('dependencies' in operation && Array.isArray(operation.dependencies)) {
      operation.dependencies = [...operation.dependencies];
      Object.freeze(operation.dependencies);
    }
    Object.freeze(operation);
    permit = authorize.call(candidate, {
      toolCallId,
      sessionId: session.sessionId,
      cwd: session.cwd,
      operation,
    });
    ignoreAsyncRejection(permit);
  } catch {
    throw new PlanReviewError('invalid or failed guard authorization');
  }
  if (permit === undefined) throw new PlanReviewError('task mutation was not authorized');
  try {
    if (!isRecord(permit)) throw new Error();
    const { version, expectedTasks, isCurrent } = permit;
    if (version !== 1 || typeof isCurrent !== 'function') throw new Error();
    // Copy the validated list now; later changes to the provider's snapshot must not alter the queued precondition.
    const snapshot = validateArtifact({
      telos_version: TELOS_ARTIFACT_VERSION,
      tasks: expectedTasks,
    }).tasks;
    const checkCurrent = isCurrent.bind(permit);
    return { expectedTasks: snapshot, assertCurrent: () => assertCurrent(checkCurrent, signal) };
  } catch {
    throw new PlanReviewError('invalid task mutation permit');
  }
}

// Pi may serialize tool-result details to a provider. Deliver full history
// only off the bus to the local reviewer of this exact operation result. A
// missing or ambiguous recipient never turns an already committed write into
// a tool error; Plan will reject an attempt lacking the required evidence.
export function offerPlanReviewResult(
  events: ReviewBus | undefined,
  toolCallId: string,
  session: TaskSession,
  operation: TaskOperation,
  result: TaskOperationResult,
  permit?: PlanReviewPermit,
): void {
  if (
    !events ||
    result.rejected ||
    !(
      permit ||
      operation.action === 'show' ||
      (operation.action === 'list' && operation.scope === 'all')
    )
  )
    return;
  let accepting = true;
  let recipient: unknown;
  let replies = 0;
  try {
    events.emit(PLAN_REVIEW_CHANNEL, {
      version: 1,
      kind: 'result-evidence',
      toolCallId,
      sessionId: session.sessionId,
      cwd: session.cwd,
      reply(value: unknown) {
        if (accepting && ++replies === 1) recipient = value;
        ignoreAsyncRejection(value);
      },
    });
    accepting = false;
    if (replies === 1 && typeof recipient === 'function') {
      ignoreAsyncRejection(
        recipient(
          structuredClone({
            rejected: false,
            ...(result.tasks ? { tasks: result.tasks } : { task: result.task }),
          }),
        ),
      );
    }
  } catch {
    /* The evidence is optional for ordinary execution, not for Plan review. */
  } finally {
    accepting = false;
  }
}

function assertCurrent(check: () => unknown, signal?: AbortSignal): void {
  if (signal?.aborted) throw new PlanReviewError('task mutation cancelled');
  let current: unknown;
  try {
    current = check();
    ignoreAsyncRejection(current);
  } catch {
    throw new PlanReviewError('task mutation authorization check failed');
  }
  if (signal?.aborted) throw new PlanReviewError('task mutation cancelled');
  if (current !== true)
    throw new PlanReviewError('task mutation authorization is no longer current');
}

export function assertReviewSnapshot(permit: PlanReviewPermit, tasks: readonly Task[]): void {
  // The tool presents tasks grouped by status, not in their persisted order. Compare every field by ID.
  const expected = new Map(permit.expectedTasks.map((task) => [task.id, task]));
  if (
    tasks.length !== permit.expectedTasks.length ||
    tasks.some((task) => !isDeepStrictEqual(task, expected.get(task.id)))
  ) {
    throw new PlanReviewError('task snapshot changed; list all tasks again');
  }
}

const REVIEW_MUTABLE_FIELDS = new Set(['title', 'notes', 'priority', 'dependencies']);

export function assertReviewOperation(operation: TaskOperation, tasks: readonly Task[]): void {
  const fields = Object.keys(operation);
  if (
    operation.action === 'create' &&
    (operation.status === undefined || operation.status === 'todo') &&
    fields.every(
      (field) => field === 'action' || field === 'status' || REVIEW_MUTABLE_FIELDS.has(field),
    )
  )
    return;
  if (
    operation.action === 'update' &&
    typeof operation.id === 'string' &&
    !('status' in operation) &&
    fields.every(
      (field) => field === 'action' || field === 'id' || REVIEW_MUTABLE_FIELDS.has(field),
    )
  ) {
    const id = operation.id.trim();
    const target = tasks.find((task) => task.id === id);
    if (target && target.status !== 'done' && target.status !== 'archived') return;
  }
  throw new PlanReviewError(
    'only new todo tasks and updates of unfinished tasks without status changes are allowed',
  );
}

// A Promise result is invalid for this synchronous protocol. Avoid an unhandled rejection as well.
function ignoreAsyncRejection(value: unknown): void {
  if (value instanceof Promise) void value.catch(() => undefined);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Promise)
  );
}
