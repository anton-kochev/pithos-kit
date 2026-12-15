import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Check } from 'typebox/value';
import {
  buildTask,
  resultSchema,
  validateInput,
  validateResult,
  validateTask,
} from '../src/protocol.ts';

const red = { id: 'tdd', policy: 'required', phase: 'red' } as const;
const check = {
  behavior: 'Empty input yields zero',
  test: 'empty input',
  paths: ['examples/empty.spec.ts'],
  fixtures: ['examples/empty.json'],
  stubs: [],
  command: 'npm test -- --test-name-pattern=empty',
  cwd: '/project',
  configuration: 'default',
};
const green = { ...red, phase: 'green' as const, redRunId: 'red-run', check };
const input = { role: 'coder', profile: 'general', task: 'Empty input yields zero' } as const;
const workspace = { cwd: '/project', projectTrusted: true, sessionId: 'session' };
const failure = {
  command: check.command,
  outcome: 'expected-failure',
  exitCode: 1,
  observed: 'Expected 0, got 1',
  evidence: ['examples/empty.spec.ts:5'],
};
const pass = { ...failure, outcome: 'passed', exitCode: 0, observed: 'empty input passed' };

function redTask() {
  return buildTask({ ...input, runId: 'red-run', taskId: 'red-task', practices: [red] });
}
function greenTask() {
  return buildTask({ ...input, runId: 'green-run', taskId: 'green-task', practices: [green] });
}
function phaseReport(task: ReturnType<typeof buildTask>, phase: 'red' | 'green') {
  const { protocol, version, role, profile, runId, taskId } = task;
  return {
    protocol,
    version,
    role,
    profile,
    runId,
    taskId,
    taskOutcome: 'succeeded',
    blockers: [],
    limitations: [],
    summary: 'Phase completed',
    payload: { changes: [], verification: [] },
    compliance: [
      {
        id: 'tdd',
        policy: 'required',
        phase,
        status: 'satisfied',
        reason: '',
        limitations: [],
        check,
        observation: phase === 'red' ? failure : pass,
      },
    ],
  };
}

it('requires a single explicit TDD phase and preserves its binding through the task envelope', () => {
  assert.deepEqual(validateTask(redTask()).practices, [red]);
  assert.deepEqual(validateTask(greenTask()).practices, [green]);
  for (const practice of [
    { id: 'tdd', policy: 'required' }, // Old full-cycle request.
    { ...red, phase: 'refactor' },
    { ...red, redRunId: 'red-run' },
    { ...green, redRunId: '' },
    { ...red, phase: 'green', check },
    { ...green, check: { ...check, paths: [] } },
  ])
    assert.throws(() => validateInput({ ...input, practices: [practice] }));
});

it('accepts a RED-only successful phase report, not a pass or a full cycle', () => {
  const task = redTask();
  const report = phaseReport(task, 'red');
  assert.equal(Check(resultSchema(task), report), true);
  assert.deepEqual(validateResult(report, task), report);
  const claim = report.compliance[0];
  for (const patch of [
    { observation: pass },
    { observation: { ...failure, exitCode: 0 } },
    { observation: { ...failure, command: 'other' } },
    { phase: 'green' },
    { cycles: [{ behavior: check.behavior, test: check.test, red: failure, green: pass }] },
  ])
    assert.throws(() => validateResult({ ...report, compliance: [{ ...claim, ...patch }] }, task));
  const legacy = {
    id: 'tdd',
    policy: 'required',
    status: 'satisfied',
    reason: '',
    limitations: [],
    cycles: [{ behavior: check.behavior, test: check.test, red: failure, green: pass }],
  };
  assert.throws(() => validateResult({ ...report, compliance: [legacy] }, task));
});

it('binds explicit check configuration and stub declarations to the accepted phase', () => {
  const reviewed = {
    ...check,
    configuration: 'Debug; default fixtures',
    stubs: [
      {
        path: 'Billing.cs',
        symbol: 'Billing.Total',
        reason: 'Missing signature prevents the test from compiling',
      },
    ],
  };
  const task = buildTask({
    ...input,
    runId: 'green-run',
    taskId: 'green-task',
    practices: [{ ...green, check: reviewed }],
  });
  assert.deepEqual(validateTask(task).practices, [{ ...green, check: reviewed }]);
  const report = phaseReport(task, 'green');
  const claim = { ...report.compliance[0], check: reviewed };
  assert.doesNotThrow(() => validateResult({ ...report, compliance: [claim] }, task));
  assert.throws(() =>
    validateResult(
      { ...report, compliance: [{ ...claim, check: { ...reviewed, configuration: 'Release' } }] },
      task,
    ),
  );
  for (const invalid of [
    { configuration: '' },
    { configuration: undefined },
    { stubs: ['Billing.cs'] },
    { stubs: [{ path: 'Billing.cs', symbol: '', reason: 'needed' }] },
    { stubs: [{ ...reviewed.stubs[0], logic: true }] },
  ]) {
    assert.throws(() =>
      validateInput({ ...input, practices: [{ ...green, check: { ...reviewed, ...invalid } }] }),
    );
  }
});

it('leaves enough input budget for every accepted RED check to be carried into GREEN', async () => {
  const { TddPhaseTracker } = await import('../src/tdd-phase.ts');
  const tracker = new TddPhaseTracker(),
    task = redTask(),
    owner = 'parent-session';
  const base = { ...check, fixtures: ['a'.repeat(2048), 'b'.repeat(2048), 'c'.repeat(2048)] };
  const remaining = 8 * 1024 - Buffer.byteLength(JSON.stringify(base)) - 3;
  assert.ok(remaining > 0 && remaining < 2048);
  const accepted = { ...base, fixtures: [...base.fixtures, 'd'.repeat(remaining)] };
  assert.equal(Buffer.byteLength(JSON.stringify(accepted)), 8 * 1024);
  const oversized = { ...base, fixtures: [...base.fixtures, 'd'.repeat(remaining + 1)] };
  const report = phaseReport(task, 'red');
  const withCheck = (check: typeof accepted) => ({
    ...report,
    compliance: [{ ...report.compliance[0], check }],
  });
  assert.throws(() => validateResult(withCheck(oversized), task), /TDD check byte limit/);
  tracker.reserve(owner, task, workspace);
  tracker.collect(owner, withCheck(accepted), workspace);
  tracker.review(
    owner,
    task.runId,
    { verdict: 'accept', evidence: 'Reviewed explicit artifacts', check: accepted },
    workspace,
  );
  const next = buildTask({
    ...input,
    task: 'Implement the accepted behavior using the named test and check',
    runId: 'green-run',
    taskId: 'green-task',
    practices: [{ ...green, check: accepted }],
  });
  tracker.reserve(owner, next, workspace);
  assert.equal(tracker.status, 'reserved');
});

it('accepts only a passing GREEN observation of the accepted RED check', () => {
  const task = greenTask();
  const report = phaseReport(task, 'green');
  assert.equal(Check(resultSchema(task), report), true);
  assert.deepEqual(validateResult(report, task), report);
  const claim = report.compliance[0];
  for (const patch of [
    { observation: failure },
    { observation: { ...pass, exitCode: 1 } },
    { observation: { ...pass, command: 'other' } },
    { phase: 'red' },
    { check: { ...check, cwd: '/other' } },
    { check: { ...check, test: 'different case' } },
    { check: { ...check, paths: ['other.spec.ts'] } },
  ])
    assert.throws(() => validateResult({ ...report, compliance: [{ ...claim, ...patch }] }, task));
});

// Proposed in-memory gate: one current slice per tracker. Only the host calls
// collect after actual result collection; review is a separate parent decision.
// Reserve is synchronous, so both launch transports can share the same gate.
it('requires collection and parent acceptance before exactly one bound GREEN reservation', async () => {
  const { TddPhaseTracker } = await import('../src/tdd-phase.ts');
  const tracker = new TddPhaseTracker();
  const owner = 'parent-session';
  const r = redTask(),
    g = greenTask();
  const accept = {
    verdict: 'accept' as const,
    evidence: 'Independently ran the named check',
    check,
  };
  assert.throws(() => tracker.reserve(owner, g, workspace));
  tracker.reserve(owner, r, workspace);
  assert.throws(() => tracker.reserve(owner, r, workspace));
  assert.throws(() => tracker.review(owner, r.runId, accept, workspace));
  assert.throws(() => tracker.reserve(owner, g, workspace));
  const report = phaseReport(r, 'red');
  assert.throws(() => tracker.collect(owner, { ...report, taskId: 'wrong' }, workspace));
  assert.throws(() => tracker.collect('other-owner', report, workspace));
  tracker.collect(owner, report, workspace);
  assert.throws(() => tracker.collect(owner, report, workspace));
  assert.throws(() => tracker.reserve(owner, g, workspace));
  assert.throws(() => tracker.review('other-owner', r.runId, accept, workspace));
  assert.throws(() => tracker.review(owner, 'wrong-run', accept, workspace));
  tracker.review(owner, r.runId, accept, workspace);
  assert.throws(() => tracker.review(owner, r.runId, accept, workspace));
  assert.throws(() => tracker.reserve('other-owner', g, workspace));
  assert.throws(() =>
    tracker.reserve(owner, { ...g, practices: [{ ...green, redRunId: 'stale' }] }, workspace),
  );
  assert.throws(() =>
    tracker.reserve(
      owner,
      { ...g, practices: [{ ...green, check: { ...check, command: 'other' } }] },
      workspace,
    ),
  );
  tracker.reserve(owner, g, workspace);
  assert.throws(() =>
    tracker.reserve(owner, { ...g, runId: 'duplicate-green', taskId: 'duplicate-task' }, workspace),
  );
  assert.throws(() => tracker.review(owner, g.runId, accept, workspace));
  tracker.collect(owner, phaseReport(g, 'green'), workspace);
  tracker.review(owner, g.runId, accept, workspace);
  assert.throws(() =>
    tracker.reserve(owner, { ...g, runId: 'late-green', taskId: 'late-task' }, workspace),
  );
});

it('does not discard a still-reserved phase on a competing start in another workspace', async () => {
  const { TddPhaseTracker } = await import('../src/tdd-phase.ts');
  const tracker = new TddPhaseTracker();
  const owner = 'parent-session',
    task = redTask();
  tracker.reserve(owner, task, workspace);
  const other = { ...task, runId: 'other-red', taskId: 'other-task' };
  assert.throws(() => tracker.reserve(owner, other, { ...workspace, cwd: '/other' }));
  assert.equal(tracker.status, 'reserved');
  assert.throws(() => tracker.reserve(owner, other, workspace));
  tracker.collect(owner, phaseReport(task, 'red'), workspace);
  assert.equal(tracker.status, 'collected');
});

it('does not let a collected blocked RED authorize GREEN', async () => {
  const { TddPhaseTracker } = await import('../src/tdd-phase.ts');
  const tracker = new TddPhaseTracker();
  const owner = 'parent-session',
    task = redTask();
  tracker.reserve(owner, task, workspace);
  const report = phaseReport(task, 'red');
  tracker.collect(
    owner,
    {
      ...report,
      taskOutcome: 'blocked',
      blockers: ['Cannot reproduce failure'],
      compliance: [
        {
          id: 'tdd',
          policy: 'required',
          phase: 'red',
          status: 'blocked',
          reason: 'Cannot reproduce failure',
          limitations: [],
        },
      ],
    },
    workspace,
  );
  assert.throws(() =>
    tracker.review(
      owner,
      task.runId,
      { verdict: 'accept', evidence: 'Reviewed', check },
      workspace,
    ),
  );
  assert.throws(() => tracker.reserve(owner, greenTask(), workspace));
});

it('rejects review decisions with missing or contradictory conditional fields', async () => {
  const { TddPhaseTracker } = await import('../src/tdd-phase.ts');
  const tracker = new TddPhaseTracker();
  const owner = 'parent-session',
    task = redTask();
  tracker.reserve(owner, task, workspace);
  tracker.collect(owner, phaseReport(task, 'red'), workspace);
  for (const decision of [
    { verdict: 'accept', check },
    { verdict: 'accept', evidence: 'Reviewed' },
    { verdict: 'accept', evidence: 'Reviewed', check, reason: 'Stop' },
    { verdict: 'stop' },
    { verdict: 'stop', reason: 'Stop', check },
    { verdict: 'request-changes', reason: 'Retry', evidence: 'Reviewed' },
  ])
    assert.throws(() => tracker.review(owner, task.runId, decision, workspace));
  assert.equal(tracker.status, 'collected');
  tracker.review(owner, task.runId, { verdict: 'stop', reason: 'Cannot verify' }, workspace);
  assert.equal(tracker.status, 'stopped');
});

for (const retry of [false, true])
  it(`can abandon an accepted RED${retry ? ' after a rejected GREEN attempt' : ''} without another dispatch`, async () => {
    const { TddPhaseTracker } = await import('../src/tdd-phase.ts');
    const tracker = new TddPhaseTracker();
    const owner = 'parent-session',
      r = redTask(),
      g = greenTask();
    const accept = { verdict: 'accept', evidence: 'Independently checked RED', check };
    tracker.reserve(owner, r, workspace);
    tracker.collect(owner, phaseReport(r, 'red'), workspace);
    tracker.review(owner, r.runId, accept, workspace);
    if (retry) {
      tracker.reserve(owner, g, workspace);
      tracker.fail(owner, g.runId);
      tracker.review(
        owner,
        g.runId,
        { verdict: 'request-changes', reason: 'Implementation needs changes' },
        workspace,
      );
    }
    tracker.review(
      owner,
      retry ? g.runId : r.runId,
      { verdict: 'stop', reason: 'Requirement changed; reconcile before a new RED' },
      workspace,
    );
    assert.equal(tracker.status, 'stopped');
    assert.throws(
      () => tracker.reserve(owner, { ...g, runId: 'other-green', taskId: 'other-task' }, workspace),
      /accepted RED/,
    );
    tracker.reserve(owner, { ...r, runId: 'next-red', taskId: 'next-task' }, workspace);
    assert.equal(tracker.status, 'reserved');
  });
