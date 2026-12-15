import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { StringEnum } from '@earendil-works/pi-ai';
import { isDeepStrictEqual } from 'node:util';
import {
  LIMITS,
  checkSchema,
  validText,
  validateTask,
  validateResult,
  validateTddCheck,
  type GuildTask,
  type GuildReport,
  type TddCheck,
  type TddObservation,
} from './protocol.ts';

export type PhaseDecision =
  | { verdict: 'accept'; evidence: string; check: TddCheck }
  | { verdict: 'request-changes' | 'stop'; reason: string };
const reviewText = Type.String({ minLength: 1, maxLength: LIMITS.string });
export const phaseDecisionSchema = Type.Object(
  {
    verdict: StringEnum(['accept', 'request-changes', 'stop'] as const),
    evidence: Type.Optional(reviewText),
    check: Type.Optional(checkSchema),
    reason: Type.Optional(reviewText),
  },
  { additionalProperties: false },
);
export const phaseReviewSchema = Type.Object(
  { runId: Type.String({ minLength: 1, maxLength: LIMITS.id }), decision: phaseDecisionSchema },
  { additionalProperties: false },
);
export type PhaseStatus =
  | 'idle'
  | 'reserved'
  | 'collected'
  | 'red-accepted'
  | 'closed'
  | 'retry'
  | 'stopped'
  | 'invalidated';
export interface PhaseWorkspace {
  readonly cwd: string;
  readonly projectTrusted: boolean;
  readonly sessionId?: string;
}
export class TddPhaseRejection extends Error {}

/** Live parent-scoped state only. Collection and review are host calls, not child authority. */
export class TddPhaseTracker {
  private owner?: string;
  private task?: GuildTask;
  private report?: GuildReport;
  private workspace?: PhaseWorkspace;
  private redObservation?: TddObservation;
  private redRunId?: string;
  private accepted?: TddCheck;
  private state: PhaseStatus = 'idle';
  private readonly runs = new Set<string>();
  private readonly tasks = new Set<string>();
  private feedback?: string;
  private reviewEvidence?: string;
  get status(): PhaseStatus {
    return this.state;
  }
  get reason(): string | undefined {
    return this.feedback;
  }
  get evidence(): string | undefined {
    return this.reviewEvidence;
  }

  reserve(owner: string, input: unknown, workspace: PhaseWorkspace): string {
    const task = validateTask(input);
    const practice = task.practices[0];
    if (
      !validText(owner, LIMITS.id) ||
      (this.owner !== undefined && this.owner !== owner) ||
      !practice ||
      this.runs.has(task.runId) ||
      task.runId === this.redRunId ||
      this.tasks.has(task.taskId)
    )
      throw new Error('Invalid or replayed TDD reservation identity');
    if (
      !validText(workspace.cwd, LIMITS.task) ||
      typeof workspace.projectTrusted !== 'boolean' ||
      (workspace.sessionId !== undefined && !validText(workspace.sessionId, LIMITS.id))
    )
      throw new Error('Invalid TDD workspace');
    // A competing request cannot revoke a phase that still owns execution.
    if (this.state === 'reserved')
      throw new TddPhaseRejection('TDD slice already active; collect the current phase first');
    if (['collected', 'red-accepted', 'retry'].includes(this.state))
      this.requireWorkspace(owner, workspace);
    if (practice.phase === 'red') {
      if (
        !['idle', 'closed', 'retry', 'stopped', 'invalidated'].includes(this.state) ||
        (this.state === 'retry' && this.task?.practices[0].phase !== 'red')
      )
        throw new TddPhaseRejection(
          'TDD slice already active; review or stop the current phase first',
        );
    } else {
      if (
        !['red-accepted', 'retry'].includes(this.state) ||
        practice.redRunId !== this.redRunId ||
        task.profile !== this.task?.profile ||
        !isDeepStrictEqual(practice.check, this.accepted)
      )
        throw new TddPhaseRejection('GREEN requires matching accepted RED');
    }
    const context = JSON.stringify({
      acceptedRed:
        practice.phase === 'green'
          ? {
              runId: this.redRunId,
              observation: this.redObservation,
              parentEvidence: this.reviewEvidence,
            }
          : undefined,
      retryFeedback: this.state === 'retry' ? this.feedback : undefined,
      reconciliationRequired: this.state === 'invalidated',
    });
    this.owner = owner;
    this.task = task;
    this.workspace = { ...workspace };
    this.runs.add(task.runId);
    this.tasks.add(task.taskId);
    this.report = undefined;
    // Production callers allocate fresh host identities; retain recent replay checks
    // without imposing a lifetime quota on the parent session.
    if (this.runs.size > 256) this.runs.delete(this.runs.values().next().value!);
    if (this.tasks.size > 256) this.tasks.delete(this.tasks.values().next().value!);
    if (practice.phase === 'red') {
      this.accepted = undefined;
      this.redRunId = undefined;
      this.redObservation = undefined;
      this.reviewEvidence = undefined;
    }
    this.feedback = undefined;
    this.state = 'reserved';
    return context;
  }

  private requireWorkspace(owner: string, workspace: PhaseWorkspace): void {
    // The accepted check can run in a package subdirectory. Bind launch context
    // separately so a review in another project or trust context cannot reuse it.
    if (
      this.workspace?.cwd !== workspace.cwd ||
      this.workspace?.projectTrusted !== workspace.projectTrusted ||
      this.workspace?.sessionId !== workspace.sessionId
    ) {
      this.invalidate(owner);
      throw new TddPhaseRejection(
        'TDD workspace changed; reconcile actual files and start a fresh RED',
      );
    }
  }

  assertReserved(owner: string, runId: string, workspace: PhaseWorkspace): void {
    if (!this.matches(owner, runId)) throw new Error('No matching reserved TDD phase');
    this.requireWorkspace(owner, workspace);
  }

  collect(owner: string, value: unknown, workspace: PhaseWorkspace): void {
    if (owner !== this.owner || this.state !== 'reserved' || !this.task)
      throw new Error('No matching reserved TDD phase');
    this.requireWorkspace(owner, workspace);
    const report = validateResult(value, this.task);
    this.report = structuredClone(report);
    this.state = 'collected';
  }

  review(owner: string, runId: string, decision: unknown, workspace: PhaseWorkspace): void {
    if (owner !== this.owner || this.task?.runId !== runId)
      throw new Error('No matching collected TDD phase');
    if (!Check(phaseDecisionSchema, decision)) throw new Error('Invalid TDD decision');
    // A parent may abandon a permit without spending it on an unwanted child.
    if (
      this.state !== 'collected' &&
      !(decision.verdict === 'stop' && ['red-accepted', 'retry'].includes(this.state))
    )
      throw new Error('No matching collected TDD phase');
    const keys =
      decision.verdict === 'accept' ? ['verdict', 'evidence', 'check'] : ['verdict', 'reason'];
    if (
      Object.keys(decision).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(decision, key))
    )
      throw new Error('Invalid TDD decision keys');
    this.requireWorkspace(owner, workspace);
    const claim = this.report?.compliance[0];
    if (decision.verdict === 'accept') {
      const check = validateTddCheck(decision.check);
      if (
        !validText(decision.evidence) ||
        this.report?.taskOutcome !== 'succeeded' ||
        claim?.status !== 'satisfied' ||
        !isDeepStrictEqual(check, claim.check)
      )
        throw new Error('Cannot accept unmatched or unsuccessful TDD phase');
      this.accepted = check;
      if (this.task.practices[0].phase === 'red') {
        this.redRunId = runId;
        this.redObservation = structuredClone({
          ...claim.observation,
          outcome: 'expected-failure' as const,
        });
      }
      this.reviewEvidence = decision.evidence;
      this.state = this.task.practices[0].phase === 'red' ? 'red-accepted' : 'closed';
    } else {
      if (!['request-changes', 'stop'].includes(decision.verdict) || !validText(decision.reason))
        throw new Error('Invalid TDD refusal');
      this.feedback = decision.reason;
      // Retry preserves the accepted RED binding only for the same GREEN assignment.
      this.state = decision.verdict === 'stop' ? 'stopped' : 'retry';
      if (this.state === 'stopped') {
        this.accepted = undefined;
        this.redRunId = undefined;
        this.redObservation = undefined;
        this.reviewEvidence = undefined;
      }
    }
    this.report = undefined;
  }

  fail(owner: string, runId: string): void {
    if (owner === this.owner && this.state === 'reserved' && this.task?.runId === runId)
      this.state = 'collected';
  }
  discardUndelivered(owner: string, runId: string): void {
    if (
      owner === this.owner &&
      this.task?.runId === runId &&
      ['reserved', 'collected'].includes(this.state)
    )
      this.invalidate(owner);
  }
  get isOpen(): boolean {
    return ['reserved', 'collected', 'red-accepted', 'retry'].includes(this.state);
  }
  matches(owner: string, runId: string): boolean {
    return owner === this.owner && this.state === 'reserved' && this.task?.runId === runId;
  }
  invalidate(owner: string): void {
    if (owner !== this.owner) throw new Error('Wrong TDD owner');
    if (['closed', 'stopped', 'invalidated'].includes(this.state)) return;
    this.state = 'invalidated';
    this.task = undefined;
    this.workspace = undefined;
    this.report = undefined;
    this.accepted = undefined;
    this.redRunId = undefined;
    this.redObservation = undefined;
    this.feedback = undefined;
    this.reviewEvidence = undefined;
  }
}

export const TDD_PARENT_GUIDELINES = [
  "Keep small TDD tasks local when delegation adds no value. For delegated required TDD choose one observable behavior: launch a fresh coder with practices [{id:'tdd',policy:'required',phase:'red'}], then independently review the collected report with guild_review_phase (accept with check and evidence, or request-changes/stop with reason). Only after acceptance launch a fresh GREEN of the same profile with practices [{id:'tdd',policy:'required',phase:'green',redRunId,check}] using the exact accepted check. Use the returned host run ID, not the tool-call ID, for decisions and GREEN binding. Review GREEN separately; no automatic launch, full-cycle required mode or ordinary coder bypass. Give each worker the larger goal but only the current phase scope, relevant instructions, permitted edits and stop conditions.",
  'Before each phase launch capture actual phase-start content including staged, unstaged and untracked work and runner/configuration (not just filenames or a diff against HEAD). After collection compare actual content against that baseline including new files; preserve unrelated edits. If attribution or the trusted check is unavailable, refuse acceptance. After interruption reconcile actual files and start a fresh RED; never reuse revoked authority. For request-changes, delegate a fresh run of the rejected phase with bounded feedback and scope. If abandoning an accepted RED or a retry, use stop on the current run ID; reconcile before starting a new RED.',
  'Independently inspect RED assertions, setup, fixtures and each stub path/symbol; allow only minimum declarations or throw-only placeholders needed for the named check (in .NET throw new NotImplementedException()), no implementation, wiring or unrelated production edits. For runtime behavior, compile and run the named test using the trusted command in the check cwd/configuration; confirm it fails for the intended reason, not infrastructure or a vacuous assertion. Compile-only RED is valid only for a deliberate compile-time contract. Refuse acceptance if the runtime test cannot be executed. Accept the exact check (behavior, test case/section, paths, fixtures/snapshots, stubs with path/symbol/reason, command, check cwd and configuration) with your independent diagnostic/evidence; keep the serialized check within 8 KiB and omit secrets.',
  'For GREEN compare against its own phase-start baseline, protect accepted test cases/sections, fixtures, snapshots, runner configuration and discovery; inspect production changes, including mixed files, skips and assertion weakening. Independently rerun the same named check in the same check cwd/configuration, verify the intended pass and relevant broader checks before accepting. If a test change or new behavior is needed, stop for a new RED decision. Never infer protected artifacts from path conventions or accept solely on child claims.',
];
