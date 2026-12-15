import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyTaskOperation,
  assertTaskHistoryPreserved,
  createEmptyArtifact,
  validateArtifact,
  type TaskArtifact,
  type TaskStatus,
  type TaskOperation,
} from '../src/tasks';

const now1 = () => new Date('2026-06-02T12:00:00.000Z');
const now2 = () => new Date('2026-06-02T13:00:00.000Z');

function createdArtifact(): TaskArtifact {
  return applyTaskOperation(
    createEmptyArtifact(),
    { action: 'create', title: 'Write tests' },
    now1,
    () => 'abc123ef',
  ).artifact;
}

describe('task operations', () => {
  it('creates tasks with stable sequence IDs, defaults, ISO timestamps, and empty notes and comments', () => {
    const hashes = ['abc123ef', 'fed456ba'];
    const nextHash = () => hashes.shift()!;
    const first = applyTaskOperation(
      createEmptyArtifact(),
      { action: 'create', title: 'Write tests' },
      now1,
      nextHash,
    );
    const second = applyTaskOperation(
      first.artifact,
      { action: 'create', title: 'Implement Telos', priority: 'high' },
      now2,
      nextHash,
    );

    assert.equal(first.task?.id, 'TSK-abc123ef');
    assert.equal(first.task?.status, 'todo');
    assert.equal(first.task?.priority, 'medium');
    assert.equal(first.task?.notes, '');
    assert.deepEqual(first.task?.dependencies, []);
    assert.deepEqual(first.task?.comments, []);
    assert.equal(first.task?.created, '2026-06-02T12:00:00.000Z');
    assert.equal(first.task?.updated, '2026-06-02T12:00:00.000Z');
    assert.equal(second.task?.id, 'TSK-fed456ba');
    assert.equal(second.task?.priority, 'high');
  });

  it('creates tasks with dependencies on existing tasks', () => {
    const first = applyTaskOperation(
      createEmptyArtifact(),
      { action: 'create', title: 'Foundation' },
      now1,
      () => 'abc123ef',
    );
    const second = applyTaskOperation(
      first.artifact,
      { action: 'create', title: 'Build on foundation', dependencies: ['TSK-abc123ef'] },
      now2,
      () => 'fed456ba',
    );

    assert.deepEqual(second.task?.dependencies, ['TSK-abc123ef']);
  });

  it('rejects dependencies on missing tasks and self', () => {
    const artifact = createdArtifact();
    assert.throws(
      () =>
        applyTaskOperation(
          artifact,
          { action: 'create', title: 'Blocked', dependencies: ['TSK-missing1'] },
          now2,
          () => 'fed456ba',
        ),
      /does not exist/,
    );
    assert.throws(
      () =>
        applyTaskOperation(
          artifact,
          { action: 'update', id: 'TSK-abc123ef', dependencies: ['TSK-abc123ef'] },
          now2,
        ),
      /cannot depend on itself/,
    );
  });

  it('updates only requested fields while preserving id and created timestamp', () => {
    const artifact = createdArtifact();
    const result = applyTaskOperation(
      artifact,
      { action: 'update', id: 'TSK-abc123ef', notes: 'Some notes', dependencies: [] },
      now2,
    );

    const task = result.task!;
    assert.equal(task.id, 'TSK-abc123ef');
    assert.equal(task.title, 'Write tests');
    assert.equal(task.priority, 'medium');
    assert.equal(task.notes, 'Some notes');
    assert.deepEqual(task.dependencies, []);
    assert.equal(task.created, '2026-06-02T12:00:00.000Z');
    assert.equal(task.updated, '2026-06-02T13:00:00.000Z');
  });

  it('supports lifecycle status changes and archived filtering', () => {
    let artifact = createdArtifact();
    artifact = applyTaskOperation(
      artifact,
      { action: 'create', title: 'Keep active' },
      now1,
      () => 'fed456ba',
    ).artifact;
    artifact = applyTaskOperation(
      artifact,
      { action: 'archive', id: 'TSK-abc123ef' },
      now2,
    ).artifact;

    const active = applyTaskOperation(artifact, { action: 'list' }, now2);
    const archived = applyTaskOperation(artifact, { action: 'list', scope: 'archived' }, now2);
    const all = applyTaskOperation(artifact, { action: 'list', scope: 'all' }, now2);

    assert.deepEqual(
      active.tasks?.map((task) => task.id),
      ['TSK-fed456ba'],
    );
    assert.deepEqual(
      archived.tasks?.map((task) => task.id),
      ['TSK-abc123ef'],
    );
    assert.deepEqual(
      all.tasks?.map((task) => task.id),
      ['TSK-fed456ba', 'TSK-abc123ef'],
    );
  });

  it('groups lists by status while preserving stored order within each group', () => {
    const statuses: TaskStatus[] = [
      'archived',
      'done',
      'todo',
      'blocked',
      'in_progress',
      'todo',
      'in_progress',
      'blocked',
      'done',
      'archived',
    ];
    const artifact: TaskArtifact = {
      telos_version: 2,
      tasks: statuses.map((status, index) => ({
        ...createdArtifact().tasks[0],
        id: `TSK-${index.toString().padStart(8, '0')}`,
        status,
        priority: index < 5 ? 'low' : 'urgent',
      })),
    };
    const original = structuredClone(artifact);
    for (const [scope, indices] of [
      ['active', [4, 6, 3, 7, 2, 5, 1, 8]],
      ['all', [4, 6, 3, 7, 2, 5, 1, 8, 0, 9]],
      ['archived', [0, 9]],
    ] as const) {
      const result = applyTaskOperation(artifact, { action: 'list', scope }, now2);
      const expectedIds = indices.map((index) => artifact.tasks[index].id);
      assert.deepEqual(
        result.tasks?.map((task) => task.id),
        expectedIds,
        scope,
      );
      assert.deepEqual(
        result.text.split('\n').map((line) => line.split(' ')[0]),
        expectedIds,
        scope,
      );
      assert.deepEqual(result.artifact, original);
      assert.deepEqual(artifact, original);
    }
  });

  it('lists completed active tasks after incomplete active tasks', () => {
    let artifact = createdArtifact();
    artifact = applyTaskOperation(
      artifact,
      { action: 'complete', id: 'TSK-abc123ef' },
      now2,
    ).artifact;
    artifact = applyTaskOperation(
      artifact,
      { action: 'create', title: 'New open task' },
      now1,
      () => 'fed456ba',
    ).artifact;

    const active = applyTaskOperation(artifact, { action: 'list' }, now2);

    assert.deepEqual(
      active.tasks?.map((task) => task.id),
      ['TSK-fed456ba', 'TSK-abc123ef'],
    );
    assert.deepEqual(
      active.artifact.tasks.map((task) => task.id),
      ['TSK-abc123ef', 'TSK-fed456ba'],
    );
  });

  it('rejects physical delete without removing the task', () => {
    const artifact = createdArtifact();
    const result = applyTaskOperation(artifact, { action: 'delete', id: 'TSK-abc123ef' }, now2);

    assert.equal(result.artifact.tasks.length, 1);
    assert.equal(result.artifact.tasks[0].status, 'todo');
    assert.match(result.text, /not supported/i);
  });

  it('appends a comment with exact text, author and UTC timestamp without reopening a done task', () => {
    const completed = applyTaskOperation(
      createdArtifact(),
      { action: 'complete', id: 'TSK-abc123ef' },
      now1,
    ).artifact;
    const original = structuredClone(completed);
    const text = '  Verified café 😀\r\nIn staging.  ';
    const added = applyTaskOperation(
      completed,
      { action: 'comment', id: 'TSK-abc123ef', author: 'user', text },
      now2,
    );
    assert.deepEqual(added.task, {
      ...original.tasks[0],
      updated: now2().toISOString(),
      comments: [{ created: now2().toISOString(), author: 'user', text }],
    });
    assert.deepEqual(completed, original, 'a prior snapshot must remain detached');
    assert.match(added.text, /comment/i);
    const correction = applyTaskOperation(
      added.artifact,
      {
        action: 'comment',
        id: 'TSK-abc123ef',
        author: 'agent',
        text: 'Correction: staging and local.',
      },
      now2,
    );
    assert.deepEqual(correction.task!.comments, [
      ...added.task!.comments,
      { created: now2().toISOString(), author: 'agent', text: 'Correction: staging and local.' },
    ]);
    assert.equal(added.task!.comments.length, 1);
    assert.equal(correction.task!.status, 'done');
  });

  it('requires every old comment to survive any commit, including changes to a different task', () => {
    const before = applyTaskOperation(
      createdArtifact(),
      { action: 'create', title: 'Other task' },
      now1,
      () => 'fed456ba',
    ).artifact;
    before.tasks[0].comments = [
      { created: now1().toISOString(), author: 'user', text: 'Original' },
      { created: now2().toISOString(), author: 'agent', text: 'Correction' },
    ];
    const update: TaskOperation = { action: 'update', id: 'TSK-fed456ba', notes: 'New notes' };
    const append: TaskOperation = {
      action: 'comment',
      id: 'TSK-abc123ef',
      author: 'user',
      text: 'New comment',
    };
    assert.doesNotThrow(() =>
      assertTaskHistoryPreserved(before, applyTaskOperation(before, update).artifact, update),
    );
    assert.doesNotThrow(() =>
      assertTaskHistoryPreserved(before, applyTaskOperation(before, append).artifact, append),
    );
    for (const mutate of [
      (next: TaskArtifact) => {
        next.tasks[0].comments.pop();
      },
      (next: TaskArtifact) => {
        next.tasks[0].comments.reverse();
      },
      (next: TaskArtifact) => {
        next.tasks[0].comments[0] = { ...next.tasks[0].comments[0], author: 'agent' };
      },
      (next: TaskArtifact) => {
        next.tasks[0].comments[0] = { ...next.tasks[0].comments[0], text: 'Replaced' };
      },
      (next: TaskArtifact) => {
        next.tasks[0].comments[0] = { ...next.tasks[0].comments[0], created: now2().toISOString() };
      },
      (next: TaskArtifact) => {
        next.tasks[0].comments.push({
          created: now2().toISOString(),
          author: 'agent',
          text: 'Sneaked in',
        });
      },
      (next: TaskArtifact) => {
        next.tasks.pop();
      },
    ]) {
      const after = structuredClone(before);
      mutate(after);
      assert.throws(() => assertTaskHistoryPreserved(before, after, update), /history|remove/i);
    }
  });

  it('validates bounded, non-blank Unicode comments and rejects an archived target', () => {
    let artifact = createdArtifact();
    const append = (text: string, source = artifact) =>
      applyTaskOperation(
        source,
        { action: 'comment', id: 'TSK-abc123ef', author: 'agent', text },
        now2,
      );
    for (const text of ['', ' \n\t ', '😀'.repeat(1001)]) {
      assert.throws(() => append(text), /comment text/i);
      assert.deepEqual(artifact.tasks[0].comments, []);
    }
    artifact = append('😀'.repeat(1000)).artifact;
    assert.equal(artifact.tasks[0].comments[0].text, '😀'.repeat(1000));
    const archived = applyTaskOperation(
      artifact,
      { action: 'archive', id: 'TSK-abc123ef' },
      now2,
    ).artifact;
    assert.throws(() => append('No', archived), /archived/i);
    assert.deepEqual(archived.tasks[0].comments, artifact.tasks[0].comments);
    for (const comments of [
      undefined,
      {},
      [null],
      [{ created: 'yesterday', author: 'user', text: 'Valid' }],
      [{ created: now1().toISOString(), author: 'forged', text: 'Valid' }],
      [{ created: now1().toISOString(), author: 'user', text: '😀'.repeat(1001) }],
      Array.from({ length: 101 }, () => artifact.tasks[0].comments[0]),
    ]) {
      assert.throws(
        () => validateArtifact({ ...artifact, tasks: [{ ...artifact.tasks[0], comments }] }),
        /comments|comment text/i,
      );
    }
  });

  it('rejects invalid priority without mutating the original artifact', () => {
    const artifact = createdArtifact();
    assert.throws(
      () =>
        applyTaskOperation(
          artifact,
          { action: 'update', id: 'TSK-abc123ef', priority: 'extreme' as never },
          now2,
        ),
      /Invalid priority/,
    );
    assert.equal(artifact.tasks[0].priority, 'medium');
    assert.equal(artifact.tasks[0].updated, '2026-06-02T12:00:00.000Z');
  });
});
