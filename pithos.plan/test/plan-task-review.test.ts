import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PlanTaskReviewAttempt } from '../extensions/plan-task-review.ts';

const owner = { sessionId: 'test-session', cwd: '/project' };
const task = {
  id: 'task-a',
  title: 'Existing work',
  status: 'in_progress',
  priority: 'medium',
  notes: 'Progress',
  dependencies: [],
  created: '2026-01-01T00:00:00.000Z',
  updated: '2026-01-01T00:00:00.000Z',
};
const list = { action: 'list', scope: 'all' };
function call(id: string, args: unknown) {
  return { type: 'toolCall', id, name: 'telos_tasks', arguments: args };
}
function result(id: string, details: unknown) {
  return { role: 'toolResult', toolCallId: id, toolName: 'telos_tasks', details, isError: false };
}
function finish(attempt: PlanTaskReviewAttempt, calls: unknown[], results: unknown[]) {
  attempt.finishTurn({
    message: { role: 'assistant', stopReason: 'toolUse', content: calls },
    toolResults: results,
  } as never);
}
function acknowledge(attempt: PlanTaskReviewAttempt, outcome: 'already-covered' | 'updated') {
  attempt.finishTurn({
    message: {
      role: 'assistant',
      stopReason: 'stop',
      content: [
        {
          type: 'text',
          text: `Reviewed the checklist.\nPLAN_TASK_REVIEW ${attempt.challenge} ${outcome}`,
        },
      ],
    },
    toolResults: [],
  } as never);
}
function admit(attempt: PlanTaskReviewAttempt, id: string, input: unknown) {
  assert.equal(
    attempt.admit(
      id,
      'telos_tasks',
      input,
      () => true,
      () => true,
    ),
    undefined,
  );
}

function captureEvidence(attempt: PlanTaskReviewAttempt, toolCallId: string, details: unknown) {
  const receive = attempt.captureResultEvidence({ ...owner, toolCallId });
  assert.ok(receive, 'the current admission must offer a local evidence receiver');
  receive(details);
}
function compact<T extends { comments: unknown[] }>(full: T) {
  const { comments, ...metadata } = full;
  return { ...metadata, commentCount: comments.length };
}

function attemptWithList() {
  const attempt = new PlanTaskReviewAttempt(owner);
  admit(attempt, 'list', list);
  finish(attempt, [call('list', list)], [result('list', { rejected: false, tasks: [task] })]);
  assert.equal(attempt.failure, false);
  return attempt;
}

describe('Plan task review finalized operations', () => {
  it('accepts a full-list when Pi removes an optional null field from the admitted arguments', () => {
    const attempt = new PlanTaskReviewAttempt(owner);
    admit(attempt, 'list', list);
    finish(
      attempt,
      [call('list', { ...list, id: null })],
      [result('list', { rejected: false, tasks: [task] })],
    );
    acknowledge(attempt, 'already-covered');
    assert.equal(attempt.completion, 'already-covered');
  });

  it('accepts a guarded mutation matching the validated operation rather than raw assistant arguments', () => {
    const attempt = attemptWithList();
    const operation = { action: 'update', id: task.id, notes: '42' };
    admit(attempt, 'update', operation);
    const permit = attempt.captureAuthorization()({ ...owner, toolCallId: 'update', operation });
    assert.ok(permit?.isCurrent());
    finish(
      attempt,
      [call('update', { ...operation, notes: 42 })],
      [
        result('update', {
          rejected: false,
          task: { ...task, notes: operation.notes, updated: '2026-01-01T00:00:01.000Z' },
        }),
      ],
    );
    assert.equal(permit.isCurrent(), false);
    acknowledge(attempt, 'updated');
    assert.equal(attempt.completion, 'updated');
  });

  it('requires one matching finalized call and successful structured result', () => {
    const admittedCall = call('list', list);
    const admittedResult = result('list', { rejected: false, tasks: [task] });
    for (const [calls, results] of [
      [[call('other', list)], [admittedResult]],
      [[{ ...admittedCall, name: 'other' }], [admittedResult]],
      [[admittedCall, admittedCall], [admittedResult]],
      [[admittedCall], [admittedResult, admittedResult]],
      [[admittedCall], [{ ...admittedResult, toolCallId: 'other' }]],
      [[admittedCall], [{ ...admittedResult, toolName: 'other' }]],
      [[admittedCall], [{ ...admittedResult, isError: true }]],
      [[admittedCall], [result('list', { rejected: true, tasks: [task] })]],
      [[admittedCall], [result('list', { rejected: false })]],
    ]) {
      const attempt = new PlanTaskReviewAttempt(owner);
      admit(attempt, 'list', list);
      finish(attempt, calls, results);
      acknowledge(attempt, 'already-covered');
      assert.equal(attempt.completion, undefined, JSON.stringify({ calls, results }));
      assert.equal(attempt.failure, true);
    }
  });

  it('uses exact local history for guarded review without exposing a thread hash or body in the projection', () => {
    const attempt = new PlanTaskReviewAttempt(owner);
    const full = {
      ...task,
      comments: [{ created: task.created, author: 'user', text: 'Private comment history' }],
    };
    const listed = structuredClone(full);
    admit(attempt, 'list', list);
    captureEvidence(attempt, 'list', { rejected: false, tasks: [listed] });
    listed.comments[0].text = 'Provider mutated the offered snapshot';
    finish(
      attempt,
      [call('list', list)],
      [result('list', { rejected: false, taskFormat: 2, tasks: [compact(full)] })],
    );
    assert.ok(attempt.taskSnapshotJson);
    assert.deepEqual(JSON.parse(attempt.taskSnapshotJson), [compact(full)]);
    assert.doesNotMatch(attempt.taskSnapshotJson, /Private comment history|commentDigest/);
    const show = { action: 'show', id: task.id, commentPage: 1 };
    admit(attempt, 'page', show);
    captureEvidence(attempt, 'page', { rejected: false, task: full });
    finish(
      attempt,
      [call('page', show)],
      [result('page', { rejected: false, taskFormat: 2, task: compact(full) })],
    );
    assert.equal(attempt.failure, false);
    const operation = { action: 'update', id: task.id, notes: 'Keep history' };
    admit(attempt, 'update', operation);
    const permit = attempt.captureAuthorization()({ ...owner, toolCallId: 'update', operation });
    assert.deepEqual(permit?.expectedTasks, [full]);
    assert.ok(Object.isFrozen(permit?.expectedTasks[0]));
    assert.ok(Object.isFrozen(permit?.expectedTasks[0].comments));
    assert.ok(Object.isFrozen(permit?.expectedTasks[0].comments?.[0]));
    const updated = { ...full, notes: operation.notes };
    captureEvidence(attempt, 'update', { rejected: false, task: updated });
    finish(
      attempt,
      [call('update', operation)],
      [result('update', { rejected: false, taskFormat: 2, task: compact(updated) })],
    );
    acknowledge(attempt, 'updated');
    assert.equal(attempt.completion, 'updated');
  });

  it('rejects a review mutation result whose local evidence drops, rewrites, adds or reorders comments', () => {
    const history = [
      { created: task.created, author: 'user', text: 'First' },
      { created: task.updated, author: 'agent', text: 'Second' },
    ];
    for (const comments of [
      [],
      [{ ...history[0], text: 'Different' }, history[1]],
      [{ ...history[0], author: 'agent' }, history[1]],
      [...history, history[0]],
      [...history].reverse(),
    ]) {
      const full = { ...task, comments: history };
      const attempt = new PlanTaskReviewAttempt(owner);
      admit(attempt, 'list', list);
      captureEvidence(attempt, 'list', { rejected: false, tasks: [full] });
      finish(
        attempt,
        [call('list', list)],
        [result('list', { rejected: false, taskFormat: 2, tasks: [compact(full)] })],
      );
      const operation = { action: 'update', id: task.id, notes: 'Reviewed' };
      admit(attempt, 'update', operation);
      assert.ok(
        attempt
          .captureAuthorization()({ ...owner, toolCallId: 'update', operation })
          ?.isCurrent(),
      );
      const changed = { ...full, notes: operation.notes, comments };
      captureEvidence(attempt, 'update', { rejected: false, task: changed });
      finish(
        attempt,
        [call('update', operation)],
        [result('update', { rejected: false, taskFormat: 2, task: compact(changed) })],
      );
      acknowledge(attempt, 'updated');
      assert.equal(attempt.completion, undefined);
      assert.equal(attempt.failure, true);
    }
  });

  it('cannot finish a v2 checklist review from compact metadata without local evidence', () => {
    for (const tasks of [[], [compact({ ...task, comments: [] })]]) {
      const attempt = new PlanTaskReviewAttempt(owner);
      admit(attempt, 'list', list);
      finish(
        attempt,
        [call('list', list)],
        [result('list', { rejected: false, taskFormat: 2, tasks })],
      );
      acknowledge(attempt, 'already-covered');
      assert.equal(attempt.completion, undefined);
      assert.equal(attempt.failure, true);
    }
  });

  it('binds local result evidence to the admitted owner, call and finalized metadata', () => {
    const full = {
      ...task,
      comments: [{ created: task.created, author: 'user', text: 'Private history' }],
    };
    const attempt = new PlanTaskReviewAttempt(owner);
    admit(attempt, 'list', list);
    for (const request of [
      { ...owner, toolCallId: 'other-call' },
      { ...owner, toolCallId: 'list', cwd: '/other' },
      { ...owner, toolCallId: 'list', sessionId: 'other' },
    ]) {
      assert.equal(attempt.captureResultEvidence(request), undefined);
    }
    captureEvidence(attempt, 'list', { rejected: false, tasks: [full] });
    finish(
      attempt,
      [call('list', list)],
      [
        result('list', {
          rejected: false,
          taskFormat: 2,
          tasks: [{ ...compact(full), commentCount: 0 }],
        }),
      ],
    );
    assert.equal(
      attempt.failure,
      true,
      'the finalized details must match the exact local evidence',
    );
  });

  it('does not reuse local evidence across admissions or accept a downgrade to legacy details', () => {
    const full = { ...task, comments: [] };
    for (const duplicate of [false, true]) {
      const attempt = new PlanTaskReviewAttempt(owner);
      admit(attempt, 'reused-id', list);
      const receive = attempt.captureResultEvidence({ ...owner, toolCallId: 'reused-id' });
      assert.ok(receive);
      receive({ rejected: false, tasks: [full] });
      finish(
        attempt,
        [call('reused-id', list)],
        [result('reused-id', { rejected: false, taskFormat: 2, tasks: [compact(full)] })],
      );
      assert.equal(attempt.failure, false);
      const show = { action: 'show', id: task.id };
      admit(attempt, 'reused-id', show);
      receive({ rejected: false, tasks: [full] }); // A receipt from the list cannot authorize this show.
      assert.equal(attempt.failure, false);
      if (duplicate) {
        captureEvidence(attempt, 'reused-id', { rejected: false, task: full });
        captureEvidence(attempt, 'reused-id', { rejected: false, task: full });
        assert.equal(attempt.failure, true);
      } else {
        finish(
          attempt,
          [call('reused-id', show)],
          [result('reused-id', { rejected: false, task })],
        );
        assert.equal(attempt.failure, true);
      }
    }
  });

  it('never admits appending a comment during Plan review', () => {
    const attempt = attemptWithList();
    assert.match(
      attempt.admit(
        'comment',
        'telos_tasks',
        { action: 'comment', id: task.id, text: 'No write' },
        () => true,
        () => true,
      ) ?? '',
      /No other actions/,
    );
    assert.equal(attempt.failure, true);
  });

  it('requires a claimed permit and matching mutation details', () => {
    const operation = { action: 'update', id: task.id, notes: 'More progress' };
    for (const claim of [false, true]) {
      const attempt = attemptWithList();
      admit(attempt, 'update', operation);
      if (claim)
        assert.ok(
          attempt
            .captureAuthorization()({ ...owner, toolCallId: 'update', operation })
            ?.isCurrent(),
        );
      finish(
        attempt,
        [call('update', operation)],
        [
          result('update', {
            rejected: false,
            task: { ...task, notes: claim ? 'Unrelated modification' : operation.notes },
          }),
        ],
      );
      acknowledge(attempt, 'updated');
      assert.equal(attempt.completion, undefined);
      assert.equal(attempt.failure, true);
    }
  });
});
