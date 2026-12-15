import { stripTerminalSequences } from '@earendil-works/pi-tui';
import * as path from 'node:path';
import { StringEnum, type Usage } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import {
  GUILD_MEMBER_ALIASES,
  GUILD_PROFILES,
  GUILD_PROFILE_LIST,
  GUILD_PROFILE_DEFINITIONS,
  GUILD_ROLES,
  GUILD_ROLE_DEFINITIONS,
  GUILD_ROLE_PROFILES,
  createGuildTarget,
  type GuildProfile,
  type GuildRole,
} from './agents';
import {
  GuildCleanupError,
  cloneProviderUsage,
  getRunFailure,
  rememberUserWords,
  runGuildRole,
  truncateUtf8,
  type GuildRoleRunResult,
  type GuildParsedEvent,
  type RunGuildRoleOptions,
} from './runner';
import { randomUUID } from 'node:crypto';
import {
  TddPhaseTracker,
  TDD_PARENT_GUIDELINES,
  phaseReviewSchema,
  type PhaseWorkspace,
} from './tdd-phase.ts';
import {
  childTools,
  validateInput,
  buildTask,
  practiceSchema,
  validText,
  LIMITS,
  type GuildInput,
} from './protocol.ts';
import {
  captureRepoState,
  repoStateName,
  type CaptureRepoStateOptions,
  type RepoStateSummary,
} from './repo-state.ts';
import {
  createGuildTraceRecorder,
  type GuildTraceBinding,
  type GuildTraceRecorder,
} from './trace-recorder.ts';
import type { GuildSkillReceipt } from './resources.ts';
import { readPersistedPlanState } from './background-admission.ts';
import {
  createSemanticInterruptBinding,
  type SemanticInterruptBinding,
} from './semantic-interrupt.ts';
import { createBackgroundContinuation } from './background-continuation.ts';
import { createBackgroundNotifications } from './background-notifications.ts';
import { taskPreview as safePreview } from './visibility.ts';
import { createBackgroundObservationSession } from './background-observation-session.ts';
import { createBackgroundToolRegistration } from './background-tools.ts';
import { createBlockingAdmission } from './blocking-admission.ts';
import type { GuildOwner } from './execution-authority.ts';
import {
  createGuildBackgroundRuntime,
  type GuildExecutionRuntime,
  type BackgroundChange,
  type BackgroundRunMetadata,
  type BackgroundRunSummary,
} from './background-runtime.ts';
import { discoverPlan, revalidatePlan, type CoordinationBus } from './plan-coordination.ts';
import { LiveTranscriptStore } from './live-transcript.ts';
import { createInlineGuildPanel, type InlineGuildPanel } from './inline-panel.ts';
import { planBoundaryFor, admitGuildHandover } from './safety';
import { renderGuildCall, renderGuildLifecycleMessage, renderGuildResult } from './ui';
import { GuildRunTracker, USAGE_SEPARATOR, type GuildRunPhase } from './visibility';
import { createPithosLogger, errorMetadata, usageMetadata } from './logging';

const MAX_MODEL_OUTPUT_BYTES = 50 * 1024;
const GUILD_HANDOVER_MESSAGE_TYPE = 'guild-handover';
const GUILD_SOURCE = 'package' as const;
const GUILD_HELP = `Usage: /guild

List the canonical Guild roles, profiles, permissions, and legacy aliases (no arguments).

Manual background controls:
  /guild status [runId]  Inspect runs and pending question previews
  /guild cancel <runId>  Request cancellation and join cleanup
  /guild cancel-all      Close admission and join all cleanup

Automatic parent continuation unavailable; use /guild status or submit fresh input.
Question previews are untrusted; guild_wait provides exact question text on qualified hosts only.

Options:
  --help, -h  Show this help`;
const GUILD_HANDOVER_PARAMETERS = Type.Object(
  {
    role: StringEnum(GUILD_ROLES, {
      description: 'Canonical Guild role that owns permissions and workflow',
    }),
    profile: StringEnum(GUILD_PROFILES, {
      description: 'Canonical Guild profile; writer supports only general',
    }),
    taskSummary: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 512,
        description: 'Short objective sentence for display only; full task remains authoritative',
      }),
    ),
    task: Type.String({
      minLength: 1,
      description:
        'Self-contained delegated task, including relevant scope and acceptance criteria',
    }),
    practices: Type.Optional(
      Type.Array(practiceSchema, { maxItems: 1, description: 'Coder-only required TDD' }),
    ),
  },
  { additionalProperties: false },
);

type GuildHandoverStatus = GuildRunPhase | 'started' | 'completed' | 'failed' | 'cancelled';

export interface GuildDependencies {
  /** Transfer a fresh, inactive synchronous runtime exclusively to this registration. */
  createExecutionRuntime?: (
    options: Parameters<typeof createGuildBackgroundRuntime>[0],
  ) => GuildExecutionRuntime;
  /** Session-owned observational store shared by dashboard and focused handovers. */
  createTranscriptStore?: () => LiveTranscriptStore;
  run: (options: RunGuildRoleOptions) => Promise<GuildRoleRunResult>;
  /** Per-session child trace recorder; the default is enabled only by PITHOS_GUILD_TRACE=1. */
  createTraceRecorder?: () => GuildTraceRecorder | undefined;
  /** Snapshot of the starting repository state for traced runs. */
  captureRepoState?: (options: CaptureRepoStateOptions) => Promise<RepoStateSummary>;
}

const defaultDependencies: GuildDependencies = {
  run: runGuildRole,
};

interface PreparedHandover {
  taskSummary?: string;
  role: GuildRole;
  profile: GuildProfile;
  task: string;
  practices: GuildInput['practices'];
  projectTrusted: boolean;
}

interface GuildHandoverDetails {
  status: GuildHandoverStatus;
  phase: GuildRunPhase;
  role: GuildRole;
  profile: GuildProfile;
  source: typeof GUILD_SOURCE;
  tools: string[];
  task: string;
  model: string;
  inheritedModel: string;
  thinkingLevel: string;
  startedAt: number;
  elapsedMs: number;
  usage: GuildRoleRunResult['usage'];
  usageKnown?: boolean;
  usageFields?: GuildRoleRunResult['usageFields'];
  report?: GuildRoleRunResult['report'];
  practices?: GuildInput['practices'];
  selectedSkills?: GuildSkillReceipt[];
  taskOutcome?: 'succeeded' | 'blocked';
  activity: string;
  activityTool?: string;
  stopReason?: string;
  exitCode?: number;
  stderr?: string;
  output?: string;
  error?: string;
  runId?: string;
  taskId?: string;
}

interface HandoverExecutionResult {
  content: Array<{ type: 'text'; text: string }>;
  details: GuildHandoverDetails;
  /** Complete child provider usage, persisted by Pi on tool results and counted in session totals. */
  usage?: Usage;
}

interface ExecuteHandoverOptions {
  /** Captured at entry; never reacquired after a host wait or callback. */
  scope: Readonly<{ owner: GuildOwner }>;
  runId: string;
  prepared: PreparedHandover;
  signal?: AbortSignal;
  onUpdate?: (update: HandoverExecutionResult) => void;
  ctx: ExtensionContext;
}

const EMPTY_USAGE: GuildRoleRunResult['usage'] = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  contextTokens: 0,
  turns: 0,
});

/**
 * Children run on the parent's model. Mirrors pi's footer: a subscription provider's catalog
 * prices are not charges, so their costs are labelled "(sub)".
 */
function usingSubscription(ctx: ExtensionContext | undefined): boolean {
  try {
    const model = ctx?.model;
    if (!model) return false;
    if (model.provider === 'kimi-coding') return true;
    const registry = ctx.modelRegistry as unknown as {
      isUsingOAuth(model: unknown): boolean;
      getProvider(id: string): { auth?: { oauth?: { isSubscription?: boolean } } } | undefined;
    };
    return (
      registry.isUsingOAuth(model) === true &&
      registry.getProvider(model.provider)?.auth?.oauth?.isSubscription === true
    );
  } catch {
    return false;
  }
}

function modelName(ctx: ExtensionContext): string | undefined {
  return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
}

function rolePermission(role: GuildRole): string {
  if (role === 'coder') return 'write-enabled';
  if (role === 'writer') return 'write-enabled (no shell)';
  if (role === 'reviewer') return 'read-only review';
  return 'read-only';
}

function prepareLegacyArguments(raw: unknown): GuildInput {
  return validateInput(raw);
}

function prepareHandover(input: unknown, ctx: ExtensionContext): PreparedHandover {
  const canonical = validateInput(input);
  const admission = admitGuildHandover(ctx);
  return { ...canonical, projectTrusted: admission.projectTrusted };
}

function baseDetails(
  prepared: PreparedHandover,
  status: GuildHandoverStatus,
  phase: GuildRunPhase,
  inheritedModel: string,
  thinkingLevel: string,
  startedAt: number,
): GuildHandoverDetails {
  return {
    status,
    phase,
    role: prepared.role,
    profile: prepared.profile,
    source: GUILD_SOURCE,
    tools: childTools(prepared.role),
    task: prepared.task,
    model: inheritedModel,
    inheritedModel,
    thinkingLevel,
    startedAt,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    usage: { ...EMPTY_USAGE },
    usageKnown: false,
    usageFields: [],
    practices: prepared.practices.map((practice) => ({ ...practice })),
    activity: phase === 'queued' ? 'Queued for handover' : 'Starting handover',
  };
}

function resultDetails(
  result: GuildRoleRunResult,
  prepared: PreparedHandover,
  status: GuildHandoverStatus,
  phase: GuildRunPhase,
  inheritedModel: string,
  thinkingLevel: string,
  startedAt: number,
): GuildHandoverDetails {
  return {
    ...baseDetails(prepared, status, phase, inheritedModel, thinkingLevel, startedAt),
    role: result.role,
    profile: result.profile,
    runId: result.runId,
    taskId: result.taskId,
    tools: childTools(result.role),
    task: result.task,
    model: result.model ?? inheritedModel,
    stopReason: result.stopReason,
    exitCode: result.exitCode,
    usage: { ...result.usage },
    usageKnown: result.usageKnown,
    usageFields: result.usageFields?.slice(),
    report: result.report,
    taskOutcome: result.report?.taskOutcome,
    selectedSkills: result.selectedSkills?.map((receipt) => ({ ...receipt })),
    stderr: result.stderr,
    output: result.output,
    activity: result.activity,
    activityTool: result.activityTool,
  };
}

function phaseUpdate(
  prepared: PreparedHandover,
  phase: GuildRunPhase,
  inheritedModel: string,
  thinkingLevel: string,
  startedAt: number,
): HandoverExecutionResult {
  const target = createGuildTarget(prepared.role, prepared.profile);
  return {
    content: [
      { type: 'text', text: phase === 'queued' ? `Queued ${target}…` : `Running ${target}…` },
    ],
    details: baseDetails(prepared, phase, phase, inheritedModel, thinkingLevel, startedAt),
  };
}

function isHelpRequest(args: string): boolean {
  const normalized = args.trim();
  return normalized === '--help' || normalized === '-h';
}

function emitCommandText(ctx: ExtensionContext, text: string): void {
  if (ctx.hasUI) ctx.ui.notify(text, 'info');
  else console.log(text);
}

function formatRoster(): string {
  const lines = ['Guild roles:'];
  for (const role of GUILD_ROLES) {
    lines.push(`- ${role} [${rolePermission(role)}] — ${GUILD_ROLE_DEFINITIONS[role].description}`);
  }
  lines.push('', 'Guild profiles:');
  for (const profile of GUILD_PROFILES) {
    lines.push(`- ${profile} — ${GUILD_PROFILE_DEFINITIONS[profile].description}`);
  }
  lines.push(
    '',
    'Supported pairs: writer/general only for writer; all listed profiles for other roles.',
  );
  lines.push('', 'Legacy aliases:');
  for (const [alias, target] of Object.entries(GUILD_MEMBER_ALIASES)) {
    lines.push(`- ${alias} → ${target}`);
  }
  return lines.join('\n');
}

/** Omits unknown child usage instead of reporting partial totals to Pi. */
function providerUsage(result: GuildRoleRunResult | undefined): { usage?: Usage } {
  const usage = cloneProviderUsage(result?.providerUsage);
  return usage ? { usage } : {};
}

function traceBinding(
  ctx: ExtensionContext,
  model: string | undefined,
  thinkingLevel: string,
): GuildTraceBinding | undefined {
  const sessionManager = ctx.sessionManager as
    | {
        getSessionDir?: () => string;
        getSessionId?: () => string;
        getSessionFile?: () => string | undefined;
      }
    | undefined;
  const sessionDir = sessionManager?.getSessionDir?.();
  const sessionId = sessionManager?.getSessionId?.();
  if (!sessionDir || !sessionId) return undefined;
  const sessionFile = sessionManager?.getSessionFile?.();
  return {
    sessionDir,
    sessionId,
    ...(sessionFile ? { sessionFile } : {}),
    ...(model ? { model } : {}),
    thinkingLevel,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function registerGuild(
  pi: ExtensionAPI,
  dependencies: GuildDependencies = defaultDependencies,
): void {
  const log = createPithosLogger();
  log.info('extension.register');
  const createTraceRecorder =
    dependencies.createTraceRecorder ?? (() => createGuildTraceRecorder({ log }));
  let traceRecorder: GuildTraceRecorder | undefined;

  // Session-local observation; inspection never owns child execution.
  const transcriptStore = (
    dependencies.createTranscriptStore ?? (() => new LiveTranscriptStore())
  )();
  const observeTranscript = (observe: () => void) => {
    try {
      observe();
    } catch {
      /* Observation must never own execution. */
    }
  };
  const events = pi.events;
  const parentEnvironment = Object.freeze({
    PITHOS_GUILD_PLAN_MODE: process.env.PITHOS_GUILD_PLAN_MODE,
  });
  const bus: CoordinationBus = {
    emit: (channel, request) => {
      events.emit(channel, request);
    },
  };
  let stateInitialized = false;
  const executionRuntime = (dependencies.createExecutionRuntime ?? createGuildBackgroundRuntime)({
    bus,
    parentEnvironment,
    beforePlanHold: (owner) => {
      // The coordinator is acquiring: discovery here would reenter its transaction.
      if (!stateInitialized) return false;
      if (state.kind === 'active')
        return state.scope.owner === owner && state.scope.beforePlanHold();
      return state.kind === 'retired' && !cleanupFault;
    },
    afterPlanHold: (owner) => {
      if (stateInitialized && state.kind === 'active' && state.scope.owner === owner)
        state.scope.invalidatePhases();
    },
    onRunStart: (metadata) => {
      if (stateInitialized && state.kind === 'active' && state.scope.owner === metadata.owner)
        return state.scope.onBackgroundStart(metadata);
    },
    onEvent: (metadata, event) => {
      if (stateInitialized && state.kind === 'active' && state.scope.owner === metadata.owner)
        state.scope.onBackgroundEvent(metadata, event);
    },
    onUpdate: (metadata, summary) => {
      if (stateInitialized && state.kind === 'active' && state.scope.owner === metadata.owner)
        state.scope.onBackgroundUpdate(metadata, summary);
    },
    onChange: (change) => {
      if (!stateInitialized) return;
      if (state.kind === 'active' && state.scope.owner === change.owner)
        state.scope.onBackgroundChange(change);
      else if (change.kind === 'terminal' && terminalScope?.owner === change.owner)
        terminalScope.onBackgroundChange(change);
    },
  });
  const blockingAdmission = createBlockingAdmission(executionRuntime, bus);
  type Scope = ReturnType<typeof createScope>;
  // Only one owner can drain at a time. Local terminal observation outlives UI
  // authority, including shutdown; the drain joins deferred terminal callbacks.
  let terminalScope: Scope | undefined;
  type State =
    | { kind: 'active'; scope: Scope }
    | { kind: 'retiring'; scope: Scope; join: Promise<{ cancel: true } | undefined> }
    | { kind: 'retired'; epoch: object }
    | { kind: 'failed' }
    | { kind: 'closed' };
  let state: State;
  // Retain ownership failure after the settled execution tail leaves its scope.
  let cleanupFault: Error | undefined;
  let semanticFault = false;
  let backgroundFault = false;
  let observationSession: ReturnType<typeof createBackgroundObservationSession> | undefined;
  let shutdownJoin: Promise<void> | undefined;
  const isClosed = () => state.kind === 'closed';
  const continuationText = (): string => {
    const status = state.kind === 'active' ? state.scope.deliveryStatus() : 'unavailable';
    return `Automatic parent continuation ${status}; use /guild status or submit fresh input. Delivery is not evidence of model reading or usage collection.`;
  };
  const staleResult = (runId: string, prepared: PreparedHandover): HandoverExecutionResult => ({
    content: [{ type: 'text', text: 'Guild handover cancelled: Guild owner has shut down.' }],
    details: {
      ...baseDetails(prepared, 'cancelled', 'queued', 'default model', 'off', Date.now()),
      runId,
      error: 'Guild owner has shut down.',
    },
  });

  // Every callback below closes over one immutable owner and its own UI/tail state.
  function createScope(executionOwner: GuildOwner) {
    const activeRuns = new GuildRunTracker();
    const phases = new TddPhaseTracker();
    const phaseOwner = randomUUID();
    const notifications = createBackgroundNotifications(executionOwner);
    let notificationFlushPending = false;
    let ticker: NodeJS.Timeout | undefined;
    let activeUiContext: ExtensionContext | undefined;
    const ownsScope = (): boolean =>
      state.kind === 'active' &&
      state.scope.owner === executionOwner &&
      executionRuntime.isCurrent(executionOwner);
    const current = (): boolean => !cleanupFault && ownsScope();
    const executionTails = new Set<Promise<unknown>>();
    const bindingCleanup = new Set<Promise<void>>();
    let binding: SemanticInterruptBinding | undefined;
    let bindingAttempted = false;
    let registrar: ReturnType<typeof createBackgroundToolRegistration> | undefined;
    const backgroundCurrent = () =>
      !backgroundFault &&
      current() &&
      binding?.isActive() === true &&
      observationSession?.isWritable() === true;
    const backgroundContext = (ctx: ExtensionContext) => {
      const session = observationSession;
      if (!session || !backgroundCurrent()) throw new Error('Background unavailable');
      const epoch = session.getEpoch();
      const cwd = ctx.cwd;
      const projectTrusted = ctx.isProjectTrusted();
      const workspace: PhaseWorkspace = {
        cwd,
        projectTrusted,
        sessionId: ctx.sessionManager.getSessionId(),
      };
      const model = modelName(ctx);
      const thinkingLevel = pi.getThinkingLevel();
      const local = () =>
        backgroundCurrent() && observationSession === session && session.getEpoch() === epoch;
      // Only trusted SDK read-only identity/trust getters belong in this fence.
      const isContextCurrent = () => {
        try {
          return (
            local() &&
            session.isCurrent(ctx) &&
            ctx.cwd === cwd &&
            ctx.isProjectTrusted() === projectTrusted &&
            local()
          );
        } catch {
          return false;
        }
      };
      const getBranch = () => ctx.sessionManager.getBranch();
      const validateCurrent = () => {
        try {
          return (
            isContextCurrent() &&
            readPersistedPlanState({ getBranch }) === 'inactive' &&
            isContextCurrent()
          );
        } catch {
          return false;
        }
      };
      if (!validateCurrent()) throw new Error('Background unavailable');
      return {
        cwd,
        projectTrusted,
        model,
        thinkingLevel,
        getBranch,
        validateCurrent,
        isContextCurrent,
        reservePhase(admission: import('./background-runtime.ts').BackgroundAdmissionObservation) {
          if (admission.input.practices.length)
            return phases.reserve(
              phaseOwner,
              buildTask({ ...admission.input, runId: admission.id, taskId: admission.taskId }),
              workspace,
            );
        },
        rejectPhase(runId: string) {
          // No launch ID was returned to the parent. Do not strand an
          // unreachable review or restore an uncertain permit.
          if (phases.matches(phaseOwner, runId)) phases.invalidate(phaseOwner);
        },
        collectPhase(
          runId: string,
          report: import('./protocol.ts').GuildReport | undefined,
          signal?: AbortSignal,
        ) {
          if (!phases.matches(phaseOwner, runId)) return;
          // A cancelled wait may be repeated; it must not unlock review on its own.
          if (!validateCurrent()) throw new Error('TDD collection context changed');
          signal?.throwIfAborted();
          try {
            phases.assertReserved(phaseOwner, runId, workspace);
            if (report) phases.collect(phaseOwner, report, workspace);
            else phases.fail(phaseOwner, runId);
            return 'reviewable' as const;
          } catch {
            // Observation ownership was already checked. Revoking the phase
            // must not discard a valid report or its once-only usage receipt.
            if (phases.matches(phaseOwner, runId)) phases.invalidate(phaseOwner);
            return 'invalidated' as const;
          }
        },
      };
    };
    let delivery: ReturnType<typeof createBackgroundContinuation> | undefined;
    let deliveryIdentity: object | undefined;
    // Registry snapshots omit task metadata. Pair their live run IDs with the
    // immutable task identity supplied by that same runtime's lifecycle events.
    const notificationTasks = new Map<string, string>();
    let deliveryOpening = false;
    let deliveryPaused = false;
    const deliveryStatus = (): string =>
      deliveryPaused
        ? 'paused'
        : delivery?.status === 'closed'
          ? 'paused'
          : (delivery?.status ?? 'unavailable');
    const beforePlanHold = () => {
      if (deliveryOpening || !current()) return false;
      const adapter = delivery;
      if (!adapter) return true;
      if (adapter.hasInFlight) return false;
      deliveryIdentity = undefined;
      const closed = adapter.closeForPlan();
      if (!current() || delivery !== adapter) return false;
      deliveryPaused = closed;
      return closed;
    };
    const deliveryCleanup = new Set<Promise<void>>();
    const closeDelivery = () => {
      deliveryIdentity = undefined;
      if (delivery) return delivery.close();
      return Promise.resolve();
    };
    const openDelivery = (ctx: ExtensionContext) => {
      if (!backgroundCurrent() || registrar?.isActive() !== true || deliveryOpening) return;
      if (delivery && (!deliveryPaused || deliveryCleanup.size)) return;
      // Reopening requires actual idle admission capacity, but is not Plan
      // entry and must not revoke work accepted after Plan exit.
      if (delivery && !executionRuntime.isQuiescent(executionOwner)) return;
      deliveryOpening = true;
      // A capability getter/open may synchronously retire us before returning its lease.
      // Publish the cleanup slot before that callout so the outer lifecycle owns it.
      let settle!: (join?: Promise<void>) => void;
      const pending = new Promise<void>((resolve) => {
        settle = (join) => resolve(join);
      });
      deliveryCleanup.add(pending);
      void pending.then(
        () => deliveryCleanup.delete(pending),
        () => {},
      );
      try {
        const captured = backgroundContext(ctx);
        const validate = () => {
          if (!captured.validateCurrent()) return false;
          const mode = parentEnvironment.PITHOS_GUILD_PLAN_MODE ?? 'required';
          if (mode !== 'required' && mode !== 'standalone') return false;
          const readiness = discoverPlan(
            bus,
            planBoundaryFor(mode, readPersistedPlanState(captured)),
            executionRuntime.planParticipant,
          );
          return (
            readiness.kind === 'ready' &&
            captured.isContextCurrent() &&
            revalidatePlan(readiness) &&
            captured.validateCurrent() &&
            current()
          );
        };
        if (!validate()) return;
        const capability = (
          ctx as ExtensionContext & { parentContinuation?: { protocol?: unknown; open?: unknown } }
        ).parentContinuation;
        if (
          !capability ||
          capability.protocol !== 'pi-parent-continuation-v1' ||
          typeof capability.open !== 'function' ||
          !validate()
        )
          return;
        const identity = (deliveryIdentity = {});
        const adapter = createBackgroundContinuation({
          epoch: executionOwner,
          context: { parentContinuation: capability },
          isCurrent: () => current() && deliveryIdentity === identity,
          validateContextAndPlan: validate,
          canDeliver: (batch) => {
            const stale = batch.items.filter((item) => {
              try {
                const snapshot = executionRuntime.status(executionOwner, item.runId);
                return (
                  notificationTasks.get(item.runId) !== item.taskId ||
                  (item.kind === 'question'
                    ? snapshot.question?.id !== item.questionId
                    : snapshot.status !== item.status ||
                      !['completed', 'failed', 'cancelled'].includes(snapshot.status))
                );
              } catch {
                return true;
              }
            });
            if (!current() || deliveryIdentity !== identity) return false;
            return stale.length ? { stale } : true;
          },
        });
        delivery = adapter;
        deliveryPaused = false;
        settle(adapter.closed);
        if (!current() || deliveryIdentity !== identity) void adapter.close();
      } catch {
        /* Optional capability failure does not disable background controls. */
      } finally {
        deliveryOpening = false;
        settle();
      }
    };
    const canActivateBackground = (ctx: ExtensionContext) => {
      try {
        return backgroundContext(ctx).validateCurrent();
      } catch {
        return false;
      }
    };
    const showBackground = (ctx: ExtensionContext) => {
      if (!canActivateBackground(ctx)) registrar?.hide();
      else registrar?.show(ctx);
    };
    let backgroundUiContext: ExtensionContext | undefined;
    let backgroundIdentity:
      | {
          manager: ExtensionContext['sessionManager'];
          sessionId: string;
          cwd: string;
          trusted: boolean;
        }
      | undefined;
    const disposeBackground = () => {
      backgroundUiContext = undefined;
      notifications.reset(executionOwner);
      registrar?.dispose();
    };
    const bind = (ctx: ExtensionContext) => {
      if (bindingAttempted || !current()) return;
      bindingAttempted = true;
      let resolve!: (tail: Promise<void>) => void;
      const placeholder = new Promise<void>((yes) => {
        resolve = yes;
      });
      // Registration may synchronously retire this owner before returning its cleanup.
      bindingCleanup.add(placeholder);
      void placeholder.then(() => bindingCleanup.delete(placeholder));
      const result = createSemanticInterruptBinding(ctx, {
        onInterrupt: () => {
          retireScope(scope, ctx);
        },
        onRetire: () => {
          retireScope(scope, ctx, true);
        },
        onError: (reason) => {
          semanticFault = true;
          cleanupFault ??= new Error(`Guild semantic interrupt ${reason}`);
        },
      });
      resolve(result.cleanup);
      if (result.kind === 'bound') {
        binding = result.binding;
        if (!current()) binding.dispose();
        if (!current() || !binding.isActive() || backgroundFault) return;
        try {
          observationSession ??= createBackgroundObservationSession({
            pi,
            context: ctx,
            runtime: executionRuntime,
            onFault: (reason) => {
              backgroundFault = true;
              cleanupFault ??= new Error(reason);
              if (state.kind === 'active') void retireScope(state.scope, ctx);
            },
          });
        } catch {
          backgroundFault = true;
          return;
        }
        if (!backgroundCurrent() || !observationSession.isCurrent(ctx)) return;
        registrar = createBackgroundToolRegistration(pi, {
          controls: observationSession.service.bind(executionOwner),
          context: backgroundContext,
          isCurrent: backgroundCurrent,
          canActivate: canActivateBackground,
          onRetire: () => {
            void retireScope(scope, ctx, true);
          },
          onFault: () => {
            backgroundFault = true;
            cleanupFault ??= new Error(
              'Guild atomic owned tools unavailable: cleanup or registration failed',
            );
            void retireScope(scope, ctx);
          },
        });
        try {
          const captured = fence(ctx);
          const manager = captured.sessionManager;
          const sessionId = fence(manager).getSessionId();
          const cwd = captured.cwd;
          const trusted = captured.isProjectTrusted();
          guard();
          backgroundIdentity = { manager, sessionId, cwd, trusted };
          backgroundUiContext = ctx;
        } catch {
          return;
        }
        showBackground(ctx);
      }
    };
    const disposeBinding = () => binding?.dispose();
    const dashboardRunIds = new Set<string>();
    const backgroundRunIds = new Set<string>();
    let panel: InlineGuildPanel | undefined;
    let panelMounted = false;
    let panelGeneration = 0;
    let panelLines: string[] = [];
    let panelIds: string[] = [];
    let localRevocation = false;

    const clearVisibility = (ctx: ExtensionContext) => {
      panelGeneration++;
      panel?.dispose();
      panel = undefined;
      panelMounted = false;
      panelLines = [];
      panelIds = [];
      if (!current() || !ctx.hasUI) return;
      ctx.ui.setWidget('guild-dashboard', undefined);
      if (!current()) return;
      ctx.ui.setStatus('guild-dashboard', undefined);
    };

    const refreshVisibility = (ctx: ExtensionContext) => {
      if (backgroundRunIds.size && !backgroundUi()) {
        // Plan hides the panel without releasing occupied slots. Identity loss
        // grants no native UI cleanup authority; retirement handles local disposal.
        const owned = backgroundUi(true);
        if (owned) clearVisibility(fence(owned, true));
        return;
      }
      ctx = fence(ctx, true);
      if (!current() || !ctx.hasUI) return;
      if (activeRuns.size === 0) {
        clearVisibility(ctx);
        return;
      }
      panelLines = activeRuns.formatLines();
      if (backgroundRunIds.size)
        panelLines[0] += ` · Automatic parent continuation ${deliveryStatus()}`;
      panelIds = [...dashboardRunIds];
      if (ctx.mode === 'tui') {
        if (!panelMounted) {
          panelMounted = true;
          const generation = ++panelGeneration;
          ctx.ui.setWidget('guild-dashboard', (tui, theme) => {
            const empty = { render: () => [], invalidate() {} };
            return visibilityCallback(() => {
              if (generation !== panelGeneration) return empty;
              panel?.dispose();
              const created = createInlineGuildPanel(
                transcriptStore,
                tui,
                theme,
                (handler) => {
                  const unsubscribe = ctx.ui.onTerminalInput((data) =>
                    visibilityCallback(() => handler(data), undefined),
                  );
                  // Host retirement owns native listener disposal; only revoke local access.
                  return () => {
                    if (!localRevocation) unsubscribe();
                  };
                },
                () => visibilityCallback(() => refreshVisibility(ctx), undefined),
                () => visibilityCallback(() => ctx.ui.getEditorText(), ''),
                () =>
                  visibilityCallback(
                    () => ctx.mode === 'tui' && ctx.hasUI && guildEditorOwnsInput(tui),
                    false,
                  ),
                visibilityCallback(() => ctx.cwd, undefined),
              );
              // Listener registration can close the owner before the panel is assigned.
              if (!current() || generation !== panelGeneration) {
                created.dispose();
                return empty;
              }
              panel = created;
              created.update(panelLines, panelIds);
              return created;
            }, empty);
          });
        } else panel?.update(panelLines, panelIds);
      } else
        ctx.ui.setWidget(
          'guild-dashboard',
          panelLines.map((line) => line.replaceAll(USAGE_SEPARATOR, ' • ')),
        );
      if (!current()) return;
      ctx.ui.setStatus(
        'guild-dashboard',
        activeRuns.size ? `guild: ${activeRuns.size} active` : undefined,
      );
    };

    const ensureTicker = (ctx: ExtensionContext) => {
      if (!current()) return;
      activeUiContext = ctx;
      refreshVisibility(ctx);
      if (!current() || !fence(ctx, true).hasUI || ticker) return;
      const created = setInterval(() => {
        if (activeUiContext)
          visibilityCallback(() => refreshVisibility(activeUiContext!), undefined);
      }, 1000);
      if (!current()) {
        clearInterval(created);
        return;
      }
      ticker = created;
      ticker.unref?.();
    };

    const finishVisibleRun = (runId: string, ctx?: ExtensionContext) => {
      activeRuns.finish(runId);
      dashboardRunIds.delete(runId);
      if (activeRuns.size === 0 && ticker) {
        clearInterval(ticker);
        ticker = undefined;
      }
      if (ctx) refreshVisibility(ctx);
    };

    const disposeVisibility = (
      ctx: ExtensionContext,
      cleanup: (action: () => void) => void,
      localOnly = false,
    ) => {
      localRevocation = localOnly;
      if (ticker) clearInterval(ticker);
      ticker = undefined;
      const previousUiContext = activeUiContext;
      activeUiContext = undefined;
      const oldPanel = panel;
      panel = undefined;
      panelMounted = false;
      panelGeneration++;
      panelLines = [];
      panelIds = [];
      cleanup(() => oldPanel?.dispose());
      activeRuns.clear();
      dashboardRunIds.clear();
      if (localOnly) return;
      for (const uiContext of new Set([previousUiContext, ctx])) {
        if (!uiContext) continue;
        cleanup(() => {
          if (uiContext.hasUI) uiContext.ui.setWidget('guild-dashboard', undefined);
        });
        cleanup(() => {
          if (uiContext.hasUI) uiContext.ui.setStatus('guild-dashboard', undefined);
        });
      }
    };

    class StaleHostAccess extends Error {}

    // Fence each host property/method boundary, including synchronous reentry.
    // Methods retain their native receiver; callers check promise settlement separately.
    // An empty proxy target also permits frozen host contexts and UI objects.
    const guard = () => {
      if (!current()) throw new StaleHostAccess('Guild owner has shut down.');
    };
    const fencedHosts = new WeakSet<object>();
    const fence = <T extends object>(host: T, contextRoot = false): T => {
      if (fencedHosts.has(host)) return host;
      const proxy = new Proxy({} as T, {
        get(_target, key) {
          guard();
          const value = Reflect.get(host, key, host);
          guard();
          if (typeof value === 'function')
            return (...values: unknown[]) => {
              guard();
              return Reflect.apply(value, host, values);
            };
          if (contextRoot && (key === 'ui' || key === 'sessionManager' || key === 'model') && value)
            return fence(value);
          return value;
        },
      });
      fencedHosts.add(proxy);
      return proxy;
    };

    let parentWatch: { signal: AbortSignal; abort: () => void } | undefined;
    const clearParentWatch = () => {
      const watch = parentWatch;
      parentWatch = undefined;
      if (watch) watch.signal.removeEventListener('abort', watch.abort);
    };
    const watchParentAbort = (ctx: ExtensionContext) => {
      if (!current()) return;
      if (binding?.isActive()) {
        clearParentWatch();
        return;
      }
      let signal: AbortSignal | undefined;
      try {
        signal = fence(ctx).signal;
      } catch {
        return;
      }
      if (!current() || parentWatch?.signal === signal) return;
      clearParentWatch();
      if (!signal) return;
      // Stock hosts can still expose their active parent operation signal.
      // Do not substitute a tool/wait-specific cancellation signal for it.
      const watch = {
        signal,
        abort: () => {
          if (parentWatch !== watch) return;
          clearParentWatch();
          if (current() && phases.isOpen) void retireScope(scope, ctx);
        },
      };
      parentWatch = watch;
      signal.addEventListener('abort', watch.abort, { once: true });
      if (signal.aborted) watch.abort();
    };

    const endParentWatch = (ctx: ExtensionContext) => {
      if (!parentWatch || !current()) return;
      try {
        const signal = fence(ctx).signal;
        if (signal === undefined || signal === parentWatch?.signal) clearParentWatch();
      } catch {
        /* A retired context does not own the newer watch. */
      }
    };

    const readPhaseWorkspace = (ctx: ExtensionContext): PhaseWorkspace => {
      const workspace = {
        cwd: ctx.cwd,
        projectTrusted: ctx.isProjectTrusted(),
        sessionId: ctx.sessionManager.getSessionId?.(),
      };
      guard();
      return workspace;
    };

    // Detached UI callbacks have no execution tail to normalize lifecycle interruption.
    const visibilityCallback = <T>(action: () => T, fallback: T): T => {
      if (!current()) return fallback;
      try {
        return action();
      } catch (error) {
        if (error instanceof StaleHostAccess) return fallback;
        throw error;
      }
    };

    const backgroundUi = (allowPlan = false) => {
      const raw = backgroundUiContext;
      const identity = backgroundIdentity;
      if (!raw || !identity || !backgroundCurrent()) return;
      try {
        // Preserve native manager identity while fencing each subsequent read/call.
        const ctx = fence(raw);
        if (ctx.sessionManager !== identity.manager) return;
        const manager = fence(identity.manager);
        if (manager.getSessionId() !== identity.sessionId) return;
        if (ctx.cwd !== identity.cwd || ctx.isProjectTrusted() !== identity.trusted) return;
        const getBranch = manager.getBranch;
        if (
          !allowPlan &&
          readPersistedPlanState({ getBranch: () => Reflect.apply(getBranch, manager, []) }) !==
            'inactive'
        )
          return;
        if (backgroundCurrent()) return raw;
      } catch {
        /* Unsafe host reads revoke this callback's UI access. */
      }
    };
    const startBackground = (
      metadata: Pick<
        BackgroundRunMetadata,
        'runId' | 'role' | 'profile' | 'taskPreview' | 'taskSummary'
      >,
      phase: GuildRunPhase,
    ) => {
      if (backgroundRunIds.has(metadata.runId)) return;
      backgroundRunIds.add(metadata.runId);
      const run = {
        id: metadata.runId,
        role: metadata.role,
        profile: metadata.profile,
        task: metadata.taskPreview,
        taskSummary: metadata.taskSummary,
        phase,
        startedAt: Date.now(),
      };
      dashboardRunIds.add(run.id);
      activeRuns.start({ ...run, subscription: usingSubscription(backgroundUi()) });
      observeTranscript(() => transcriptStore.start(run));
    };
    const onBackgroundStart = (metadata: BackgroundRunMetadata) => {
      const ctx = backgroundUi();
      if (!ctx) return;
      startBackground(metadata, 'running');
      const recorder = traceRecorder;
      if (!recorder) return;
      try {
        const binding = traceBinding(
          fence(ctx, true),
          metadata.model,
          metadata.thinkingLevel ?? 'off',
        );
        if (binding && current()) {
          const unbind = recorder.bind(metadata.runId, binding);
          return () => {
            try {
              unbind();
            } catch (error) {
              // Runtime observers are non-owning; retain trace cleanup faults
              // here so the extension lifecycle join still reports them.
              cleanupFault =
                error instanceof Error
                  ? error
                  : new Error('Guild trace cleanup failed.', { cause: error });
              throw cleanupFault;
            }
          };
        }
      } catch {
        /* Trace observation cannot fail child execution. */
      }
    };
    const onBackgroundEvent = (metadata: BackgroundRunMetadata, event: GuildParsedEvent) => {
      if (!backgroundUi() || !backgroundRunIds.has(metadata.runId)) return;
      observeTranscript(() => transcriptStore.ingest(metadata.runId, event));
    };
    const onBackgroundUpdate = (metadata: BackgroundRunMetadata, summary: BackgroundRunSummary) => {
      const ctx = backgroundUi();
      if (!ctx || !backgroundRunIds.has(metadata.runId)) return;
      const turns = summary.usage.turns;
      activeRuns.update(metadata.runId, {
        turns:
          typeof turns === 'number' && Number.isFinite(turns) && turns >= 0 ? turns : undefined,
        contextUsage: summary.contextUsage,
        output: summary.usage.output,
        cost: summary.usage.cost,
      });
      refreshVisibility(ctx);
    };

    const scheduleBackgroundNotifications = () => {
      if (notificationFlushPending) return;
      notificationFlushPending = true;
      queueMicrotask(() => {
        notificationFlushPending = false;
        const batch = notifications.reserveBatch();
        try {
          const raw = backgroundUi();
          if (!raw || (!batch.items.length && !batch.omitted)) return;
          const ctx = fence(raw, true);
          if (!ctx.hasUI || !backgroundUi()) return;
          const ui = ctx.ui;
          if (!backgroundUi()) return;
          const notify = ui.notify;
          if (!backgroundUi()) return;
          const lines = batch.items.map(
            (item) =>
              `${item.runId}: ${
                item.kind === 'question'
                  ? `question (untrusted): ${safePreview(item.textPreview) ?? ''}`
                  : `${item.status}; report available (untrusted)`
              }`,
          );
          if (batch.omitted) lines.push('Notifications omitted; use /guild status for recovery.');
          lines.push(continuationText());
          Reflect.apply(notify, ui, [lines.join('\n'), 'info']);
          if (!backgroundUi()) return;
          notifications.ack(batch.token);
          for (const item of batch.items)
            if (item.kind === 'terminal') notifications.remove(item.runId);
          // Drain bounded batches, not canonical history; no polling or parent turn.
          const next = notifications.reserveBatch();
          notifications.release(next.token);
          if (next.items.length) scheduleBackgroundNotifications();
        } catch {
          /* UI delivery is best effort and never owns execution. */
        } finally {
          notifications.release(batch.token);
        }
      });
    };

    const onBackgroundChange = (change: BackgroundChange) => {
      if (change.kind === 'terminal' && !ownsScope()) {
        if (backgroundRunIds.delete(change.runId)) {
          const phase = change.status;
          if (phase === 'completed' || phase === 'failed' || phase === 'cancelled')
            observeTranscript(() => transcriptStore.finish(change.runId, phase));
        }
        return;
      }
      if (!current()) return;
      const retained = new Set(executionRuntime.list(executionOwner).map((run) => run.id));
      for (const id of notificationTasks.keys())
        if (!retained.has(id)) notificationTasks.delete(id);
      notificationTasks.set(change.runId, change.taskId);
      const event = {
        runId: change.runId,
        taskId: change.taskId,
        role: change.role,
        profile: change.profile,
        revision: change.revision,
        taskPreview: change.taskPreview,
        ...(change.kind === 'terminal'
          ? { kind: 'terminal', eventId: `${change.runId}:terminal`, status: change.status }
          : change.question
            ? {
                kind: 'question',
                questionId: change.question.id,
                textPreview: change.question.text,
              }
            : { kind: 'clear-question' }),
      };
      notifications.observe(executionOwner, event);
      delivery?.observe(executionOwner, event);
      scheduleBackgroundNotifications();
      const ctx = backgroundUi();
      if (change.kind === 'terminal') {
        if (!backgroundRunIds.delete(change.runId)) return;
        const phase = change.status;
        if (phase === 'completed' || phase === 'failed' || phase === 'cancelled') {
          observeTranscript(() => transcriptStore.finish(change.runId, phase));
          finishVisibleRun(change.runId, ctx);
          if (!ctx) {
            const owned = backgroundUi(true);
            if (owned) clearVisibility(fence(owned, true));
          }
        }
      } else {
        if (!ctx) return;
        const phase = change.status;
        if (
          phase !== 'queued' &&
          phase !== 'running' &&
          phase !== 'waiting' &&
          phase !== 'stopping'
        )
          return;
        startBackground(change, phase);
        activeRuns.update(change.runId, { phase });
        observeTranscript(() => transcriptStore.updatePhase(change.runId, phase));
        ensureTicker(ctx);
      }
    };

    const executeHandover = (options: ExecuteHandoverOptions): Promise<HandoverExecutionResult> => {
      if (!current()) return Promise.resolve(staleResult(options.runId, options.prepared));
      let resolve!: (value: HandoverExecutionResult) => void;
      let reject!: (error: unknown) => void;
      const tail = new Promise<HandoverExecutionResult>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      // Track before invoking any context getters or synchronous observer callbacks.
      executionTails.add(tail);
      void tail.then(
        () => executionTails.delete(tail),
        () => executionTails.delete(tail),
      );
      void executeHandoverBody(options).then(resolve, (error) => {
        // No result carrying this host run ID reached the caller. Its
        // review-only state must not block a reconciled fresh RED.
        if (options.prepared.practices.length) phases.discardUndelivered(phaseOwner, options.runId);
        // Only fence interruptions are cancellation; real cleanup faults must
        // still reject the tracked tail and the shutdown join.
        if (error instanceof StaleHostAccess) resolve(staleResult(options.runId, options.prepared));
        else reject(error);
      });
      return tail;
    };

    const executeHandoverBody = async ({
      scope,
      runId,
      prepared,
      signal,
      onUpdate,
      ctx,
    }: ExecuteHandoverOptions): Promise<HandoverExecutionResult> => {
      const startedAt = Date.now();
      let live = true;
      const publishing = () => live && current();
      // Keep the original context for owned shutdown cleanup; fence ordinary host access.
      const captureContext = fence(ctx, true);
      const cwd = captureContext.cwd;
      const taskId = randomUUID();
      let reserved = false;
      let phaseContext: string | undefined;
      const model = modelName(captureContext);
      const inheritedModel = model ?? 'default model';
      const thinkingLevel = captureContext.thinkingLevel ?? 'off';
      const sessionId = (
        captureContext.sessionManager as { getSessionId?: () => string } | undefined
      )?.getSessionId?.();
      const binding = traceBinding(captureContext, model, thinkingLevel);
      const recorder = binding ? traceRecorder : undefined;
      let unbindTrace: (() => void) | undefined;
      let phase: GuildRunPhase = 'queued';
      let latest: GuildRoleRunResult | undefined;
      let cancelled = false;
      let terminalPhase: 'completed' | 'failed' | 'cancelled' = 'failed';
      let terminalDiagnostic: string | undefined;
      let finished = false;
      const finishRun = () => {
        if (finished) return;
        finished = true;
        live = false;
        observeTranscript(() =>
          transcriptStore.finish(
            runId,
            current() ? terminalPhase : 'cancelled',
            terminalDiagnostic,
          ),
        );
        if (current()) finishVisibleRun(runId, ctx);
      };
      if (publishing())
        observeTranscript(() =>
          transcriptStore.start({
            id: runId,
            role: prepared.role,
            profile: prepared.profile,
            task: prepared.task,
            taskSummary: prepared.taskSummary,
            phase,
            startedAt,
          }),
        );
      log.info('handover.start', {
        runId,
        sessionId,
        role: prepared.role,
        profile: prepared.profile,
        model,
        thinkingLevel,
      });

      try {
        if (publishing()) {
          dashboardRunIds.add(runId);
          activeRuns.start({
            taskSummary: prepared.taskSummary,
            id: runId,
            task: prepared.task,
            role: prepared.role,
            profile: prepared.profile,
            phase,
            startedAt,
            subscription: usingSubscription(ctx),
          });
          ensureTicker(ctx);
        }

        const capturePlanReader = () => {
          guard();
          const manager = captureContext.sessionManager;
          const getBranch = manager.getBranch;
          return { getBranch: () => getBranch.call(manager) };
        };
        const runQueued = async (queueSignal: AbortSignal): Promise<HandoverExecutionResult> => {
          try {
            const guard = () => {
              queueSignal.throwIfAborted();
              if (!publishing()) throw new Error('Guild owner has shut down.');
              blockingAdmission(
                scope.owner,
                capturePlanReader,
                () => {},
                () => {
                  if (reserved)
                    phases.assertReserved(phaseOwner, runId, readPhaseWorkspace(captureContext));
                  queueSignal.throwIfAborted();
                },
              );
            };
            guard();
            if (recorder && binding) {
              // Captured after queueing so earlier handovers' edits are part of the starting state.
              const repoState = await (dependencies.captureRepoState ?? captureRepoState)({
                cwd,
                directory: path.join(
                  binding.sessionDir,
                  'guild',
                  binding.sessionId,
                  repoStateName(runId),
                ),
              });
              guard();
              unbindTrace = recorder.bind(runId, { ...binding, repoState });
            }
            guard();
            const result = await dependencies
              .run({
                phaseContext,
                runId,
                taskId,
                role: prepared.role,
                profile: prepared.profile,
                task: prepared.task,
                practices: prepared.practices.map((practice) => ({ ...practice })),
                cwd,
                model,
                thinkingLevel,
                projectTrusted: prepared.projectTrusted,
                signal: queueSignal,
                onEvent: (event) => {
                  if (!publishing()) return;
                  observeTranscript(() => transcriptStore.ingest(runId, event));
                },
                onUpdate: (partial) => {
                  if (!publishing()) return;
                  latest = partial;
                  if (publishing()) {
                    activeRuns.update(runId, {
                      phase,
                      turns: partial.usage.turns,
                      contextUsage: partial.contextUsage,
                      output: partial.usage.output,
                      cost: partial.usage.cost,
                    });
                    refreshVisibility(ctx);
                  }
                  if (!publishing()) return;
                  onUpdate?.({
                    content: [
                      {
                        type: 'text',
                        text: truncateUtf8(
                          partial.output ||
                            `Running ${createGuildTarget(prepared.role, prepared.profile)}…`,
                          MAX_MODEL_OUTPUT_BYTES,
                        ),
                      },
                    ],
                    details: resultDetails(
                      partial,
                      prepared,
                      'running',
                      phase,
                      inheritedModel,
                      thinkingLevel,
                      startedAt,
                    ),
                  });
                },
              })
              .catch((error) => {
                // Latch before the scheduler can synchronously admit a queued writer.
                if (error instanceof GuildCleanupError) cleanupFault = error;
                throw error;
              });

            latest = result;
            cancelled = queueSignal.aborted || result.status === 'cancelled';
            queueSignal.throwIfAborted();
            const target = createGuildTarget(prepared.role, prepared.profile);
            const failure = getRunFailure(result);
            if (failure) throw new Error(`${target} failed: ${failure}`);
            if (result.status !== 'completed' || !result.report || !result.output.trim())
              throw new Error(`${target} completed without a validated protocol result.`);
            log.info('handover.complete', {
              runId,
              sessionId,
              role: result.role,
              profile: result.profile,
              model: result.model ?? inheritedModel,
              stopReason: result.stopReason,
              exitCode: result.exitCode,
              durationMs: Date.now() - startedAt,
              usage: usageMetadata(result.usage),
            });

            terminalPhase = 'completed';
            return {
              content: [
                { type: 'text', text: truncateUtf8(result.output.trim(), MAX_MODEL_OUTPUT_BYTES) },
              ],
              details: resultDetails(
                result,
                prepared,
                'completed',
                phase,
                inheritedModel,
                thinkingLevel,
                startedAt,
              ),
              ...providerUsage(result),
            };
          } finally {
            live = false;
            // Release trace ownership before the scheduler can admit another writer.
            const unbind = unbindTrace;
            unbindTrace = undefined;
            try {
              unbind?.();
            } catch (error) {
              cleanupFault =
                error instanceof Error
                  ? error
                  : new Error('Guild trace cleanup failed.', { cause: error });
              throw cleanupFault;
            }
          }
        };
        const observeQueuePhase = (nextPhase: GuildRunPhase) => {
          if (!publishing()) return;
          phase = nextPhase;
          observeTranscript(() => transcriptStore.updatePhase(runId, phase));
          if (publishing()) {
            activeRuns.update(runId, { phase });
            refreshVisibility(ctx);
          }
          if (!publishing()) return;
          onUpdate?.(phaseUpdate(prepared, phase, inheritedModel, thinkingLevel, startedAt));
        };
        let workspaceAtAdmission: PhaseWorkspace | undefined;
        const response = await blockingAdmission(
          scope.owner,
          capturePlanReader,
          () => {
            // Reserve before enqueue: an early GREEN cannot wait in the queue
            // for a later parent approval to make its request valid.
            if (workspaceAtAdmission) {
              signal?.throwIfAborted();
              phaseContext = phases.reserve(
                phaseOwner,
                buildTask({
                  role: prepared.role,
                  profile: prepared.profile,
                  task: prepared.task,
                  practices: prepared.practices,
                  runId,
                  taskId,
                }),
                workspaceAtAdmission,
              );
              reserved = true;
              if (
                workspaceAtAdmission.cwd !== cwd ||
                workspaceAtAdmission.projectTrusted !== prepared.projectTrusted ||
                workspaceAtAdmission.sessionId !== sessionId
              ) {
                phases.invalidate(phaseOwner);
                throw new Error('TDD workspace changed during admission');
              }
            }
            return executionRuntime.runExclusive(scope.owner, runQueued, signal, observeQueuePhase);
          },
          () => {
            workspaceAtAdmission = prepared.practices.length
              ? readPhaseWorkspace(captureContext)
              : undefined;
            signal?.throwIfAborted();
          },
        );
        if (reserved) {
          // Final UI callouts can fail or retire the owner. They must finish
          // before a report becomes reviewable by the parent.
          finishRun();
          if (!current() || signal?.aborted) throw new Error('TDD phase interrupted');
          let workspace!: PhaseWorkspace;
          blockingAdmission(
            scope.owner,
            capturePlanReader,
            () => {
              if (response.details.runId !== runId || response.details.taskId !== taskId)
                throw new Error('Mismatched TDD result identity');
              phases.collect(phaseOwner, response.details.report, workspace);
            },
            () => {
              workspace = readPhaseWorkspace(captureContext);
              signal?.throwIfAborted();
            },
          );
          const prefix = `TDD run ID: ${runId}\nTDD phase: ${prepared.practices[0].phase}; awaiting parent review\n\n`;
          response.content[0].text =
            prefix +
            truncateUtf8(
              response.content[0].text,
              MAX_MODEL_OUTPUT_BYTES - Buffer.byteLength(prefix),
            );
        }
        return response;
      } catch (error) {
        if (reserved) phases.fail(phaseOwner, runId);
        if (
          error instanceof GuildCleanupError ||
          (cleanupFault !== undefined && error === cleanupFault)
        ) {
          cleanupFault = error as Error;
          throw error;
        }
        log.error('handover.error', {
          runId,
          sessionId,
          role: prepared.role,
          profile: prepared.profile,
          durationMs: Date.now() - startedAt,
          error: errorMetadata(error),
        });
        const status =
          !current() || cancelled || signal?.aborted || latest?.status === 'cancelled'
            ? 'cancelled'
            : 'failed';
        const details = latest
          ? resultDetails(latest, prepared, status, phase, inheritedModel, thinkingLevel, startedAt)
          : baseDetails(prepared, status, phase, inheritedModel, thinkingLevel, startedAt);
        details.runId = runId;
        details.error = truncateUtf8(errorText(error), 4096);
        terminalPhase = status;
        terminalDiagnostic = details.error;
        const prefix = prepared.practices.length
          ? `TDD run ID: ${runId}\nTDD phase: ${prepared.practices[0].phase}; ${reserved ? phases.status : 'not admitted'}\n`
          : '';
        return {
          content: [{ type: 'text', text: `${prefix}Guild handover ${status}: ${details.error}` }],
          details,
          ...providerUsage(latest),
        };
      } finally {
        finishRun();
      }
    };

    const executeTool = async (
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: ExecuteHandoverOptions['onUpdate'],
      ctx: ExtensionContext,
    ) => {
      const canonical = validateInput(params);
      if (canonical.practices.length) watchParentAbort(ctx);
      if (!current()) return staleResult(toolCallId, { ...canonical, projectTrusted: false });
      let prepared: PreparedHandover;
      try {
        prepared = prepareHandover(canonical, fence(ctx, true));
      } catch (error) {
        if (error instanceof StaleHostAccess)
          return staleResult(toolCallId, { ...canonical, projectTrusted: false });
        throw error;
      }
      return executeHandover({
        scope,
        runId: prepared.practices.length ? randomUUID() : toolCallId,
        prepared,
        signal,
        onUpdate,
        ctx,
      });
    };
    const reviewPhase = (
      runId: string,
      decision: unknown,
      ctx: ExtensionContext,
      signal?: AbortSignal,
    ) => {
      watchParentAbort(ctx);
      const captured = fence(ctx, true);
      let workspace!: PhaseWorkspace;
      return blockingAdmission(
        executionOwner,
        () => ({ getBranch: () => captured.sessionManager.getBranch() }),
        () => {
          phases.review(phaseOwner, runId, decision, workspace);
          const status = phases.status;
          const next =
            status === 'red-accepted'
              ? 'Start a fresh GREEN bound to this RED run and accepted check.'
              : status === 'closed'
                ? 'Behavior accepted; choose the next RED if needed.'
                : status === 'retry'
                  ? 'Reconcile the files and retry the rejected phase with a fresh coder.'
                  : 'Stopped; reconcile actual files before starting fresh RED.';
          return {
            content: [
              {
                type: 'text' as const,
                text: `TDD run ID: ${runId}\nTDD phase status: ${status}\n${next}`,
              },
            ],
            details: { status, runId },
          };
        },
        () => {
          workspace = readPhaseWorkspace(captured);
          signal?.throwIfAborted();
        },
      );
    };
    const scope = Object.freeze({
      owner: executionOwner,
      invalidatePhases: () => {
        if (phases.status !== 'idle') phases.invalidate(phaseOwner);
      },
      reviewPhase,
      watchParentAbort,
      endParentWatch,
      clearParentWatch,
      onBackgroundChange,
      onBackgroundStart,
      onBackgroundEvent,
      onBackgroundUpdate,
      executeTool,
      disposeVisibility,
      executionTails,
      bindingCleanup,
      deliveryCleanup,
      closeDelivery,
      openDelivery,
      beforePlanHold,
      deliveryStatus,
      bind,
      disposeBinding,
      showBackground,
      disposeBackground,
      backgroundAvailable: () => registrar?.isActive() === true,
    });
    return scope;
  }
  state = { kind: 'active', scope: createScope(executionRuntime.activate()) };
  stateInitialized = true;

  pi.on('session_start', (_event, ctx) => {
    if (state.kind === 'active') state.scope.bind(ctx);
    if (state.kind !== 'closed' && state.kind !== 'failed') traceRecorder ??= createTraceRecorder();
  });
  pi.on('agent_start', (_event, ctx) => {
    if (state.kind === 'active') state.scope.watchParentAbort(ctx);
  });
  pi.on('agent_end', (_event, ctx) => {
    if (state.kind === 'active') state.scope.endParentWatch(ctx);
  });

  let rearming = false;
  let reentered = false;
  let activationCleanup:
    | {
        join: Promise<{ cancel: true } | undefined>;
        resolve: (value: { cancel: true } | undefined) => void;
      }
    | undefined;
  const rearm = (ctx: ExtensionContext): Scope | undefined => {
    if (rearming) {
      reentered = true;
      return;
    }
    if (cleanupFault || state.kind !== 'retired') return;
    const retired = state;
    rearming = true;
    reentered = false;
    const unchanged = () => state === retired && !reentered;
    const idle = () => {
      try {
        const isIdle = ctx.isIdle;
        return (
          unchanged() && typeof isIdle === 'function' && isIdle.call(ctx) === true && unchanged()
        );
      } catch {
        return false;
      }
    };
    const inactive = () => {
      try {
        const sessionManager = ctx.sessionManager;
        if (!unchanged()) return false;
        const getBranch = sessionManager.getBranch;
        return (
          unchanged() &&
          typeof getBranch === 'function' &&
          readPersistedPlanState({ getBranch: () => getBranch.call(sessionManager) }) ===
            'inactive' &&
          unchanged()
        );
      } catch {
        return false;
      }
    };
    try {
      if (!idle() || !inactive() || !idle() || !inactive()) return;
      if (observationSession && (!observationSession.resume(ctx) || !unchanged())) return;
      let resolve!: (value: { cancel: true } | undefined) => void;
      const join = new Promise<{ cancel: true } | undefined>((yes) => {
        resolve = yes;
      });
      activationCleanup = { join, resolve };
      const owner = executionRuntime.activate();
      const scope = createScope(owner);
      if (!unchanged() || !idle() || !inactive()) {
        // Activation can invoke transferred factory/hold callbacks. Reentrant
        // navigation joins cleanup even though this token was never published.
        const retiring: State = { kind: 'retiring', scope, join };
        if (!isClosed()) state = retiring;
        let drain: Promise<void>;
        try {
          drain = executionRuntime.retire(owner);
        } catch (error) {
          drain = Promise.reject(error);
        }
        void drain.then(
          () => {
            if (state === retiring) {
              state = { kind: 'retired', epoch: {} };
              resolve(undefined);
            } else resolve({ cancel: true });
          },
          () => {
            if (state === retiring) state = { kind: 'failed' };
            resolve({ cancel: true });
          },
        );
        return;
      }
      state = { kind: 'active', scope };
      resolve(undefined);
      scope.bind(ctx);
      return state.kind === 'active' && state.scope === scope && !cleanupFault ? scope : undefined;
    } catch {
      if (activationCleanup) {
        if (!isClosed()) state = { kind: 'failed' };
        activationCleanup.resolve({ cancel: true });
      }
      return;
    } finally {
      rearming = false;
      activationCleanup = undefined;
    }
  };

  pi.on('input', (event, ctx) => {
    if (event.source === 'interactive' || event.source === 'rpc') {
      rememberUserWords(event.text);
      rearm(ctx);
      if (state.kind === 'active') {
        const scope = state.scope;
        scope.bind(ctx);
        scope.showBackground(ctx);
        scope.openDelivery(ctx);
      }
    }
    return { action: 'continue' };
  });

  const retireScope = (
    scope: Scope,
    ctx: ExtensionContext,
    localOnly = false,
    explicitVeto = false,
  ) => {
    if (state.kind === 'retiring' && state.scope === scope) return state.join;
    if (state.kind !== 'active' || state.scope !== scope) return;
    let resolve!: (result: { cancel: true } | undefined) => void;
    const join = new Promise<{ cancel: true } | undefined>((yes) => {
      resolve = yes;
    });
    const retiring: State = { kind: 'retiring', scope, join };
    state = retiring;
    terminalScope = scope;
    const failures: unknown[] = cleanupFault ? [cleanupFault] : [];
    const cleanup = (action: () => void) => {
      try {
        action();
      } catch (error) {
        failures.push(error);
      }
    };
    let drain: Promise<void>;
    cleanup(scope.clearParentWatch);
    cleanup(() => {
      void scope.closeDelivery();
    });
    cleanup(scope.disposeBackground);
    try {
      drain = executionRuntime.retire(scope.owner);
    } catch (error) {
      drain = Promise.reject(error);
    }
    cleanup(scope.disposeBinding);
    scope.disposeVisibility(ctx, cleanup, localOnly);
    void Promise.allSettled([
      drain,
      ...scope.executionTails,
      ...scope.bindingCleanup,
      ...scope.deliveryCleanup,
    ]).then((results) => {
      // BackgroundRuns queues terminal observation before settling each done
      // promise, so all callbacks have run before this all-settled continuation.
      if (terminalScope === scope) terminalScope = undefined;
      for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
      if (cleanupFault) failures.push(cleanupFault);
      // Semantic retirement has no host veto consumer; retain its bounded fault
      // for shutdown, including when shutdown took ownership during this drain.
      if (failures.length && (!explicitVeto || state !== retiring)) {
        semanticFault = true;
        cleanupFault ??= new Error('Guild owner retirement cleanup failed');
      }
      if (state !== retiring) {
        resolve({ cancel: true });
        return;
      }
      state = failures.length ? { kind: 'failed' } : { kind: 'retired', epoch: {} };
      // Trace cleanup has been joined and reported by this explicit veto. The
      // failed state keeps admission closed without reporting it again at shutdown.
      if (cleanupFault && !semanticFault && !(cleanupFault instanceof GuildCleanupError))
        cleanupFault = undefined;
      resolve(failures.length ? { cancel: true } : undefined);
    });
    return join;
  };

  const navigationJoins = new WeakMap<
    Promise<{ cancel: true } | undefined>,
    Promise<{ cancel: true } | undefined>
  >();
  pi.on('session_before_tree', (_event, ctx) => {
    let join: Promise<{ cancel: true } | undefined> | undefined;
    if (state.kind === 'retiring') join = state.join;
    else if (state.kind === 'failed' || state.kind === 'closed') return { cancel: true };
    else if (state.kind === 'retired') {
      state = { kind: 'retired', epoch: {} };
      join = activationCleanup?.join;
    } else join = retireScope(state.scope, ctx, false, true);
    const finish = (result?: { cancel: true }): { cancel: true } | undefined => {
      if (result?.cancel || cleanupFault || state.kind !== 'retired') return { cancel: true };
      // Terminal observers retain the original writable epoch until the full drain.
      observationSession?.pause();
      return undefined;
    };
    if (!join) return finish();
    let navigation = navigationJoins.get(join);
    if (!navigation) {
      navigation = join.then(finish);
      navigationJoins.set(join, navigation);
    }
    return navigation;
  });

  pi.on('session_tree', (_event, ctx) => {
    if (state.kind === 'retired' && !cleanupFault) observationSession?.resume(ctx);
  });

  pi.on('session_shutdown', (_event, ctx) => {
    if (shutdownJoin) return shutdownJoin;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    shutdownJoin = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const recorder = traceRecorder;
    traceRecorder = undefined;
    const previous = state;
    if (previous.kind === 'active' || previous.kind === 'retiring') terminalScope = previous.scope;
    state = { kind: 'closed' };
    const failures: unknown[] = cleanupFault ? [cleanupFault] : [];
    const cleanup = (action: () => void) => {
      try {
        action();
      } catch (error) {
        failures.push(error);
      }
    };
    let drain: Promise<void>;
    if (previous.kind === 'active' || previous.kind === 'retiring') {
      cleanup(previous.scope.clearParentWatch);
      cleanup(() => {
        void previous.scope.closeDelivery();
      });
      cleanup(previous.scope.disposeBackground);
    }
    try {
      drain = executionRuntime.shutdown();
    } catch (error) {
      drain = Promise.reject(error);
    }
    if (previous.kind === 'active') {
      cleanup(previous.scope.disposeBinding);
      previous.scope.disposeVisibility(ctx, cleanup);
    }
    observeTranscript(() => transcriptStore.dispose());
    const tails =
      previous.kind === 'active' || previous.kind === 'retiring'
        ? [
            ...previous.scope.executionTails,
            ...previous.scope.bindingCleanup,
            ...previous.scope.deliveryCleanup,
            ...(previous.kind === 'retiring' ? [previous.join] : []),
          ]
        : [];
    void Promise.allSettled([drain, ...tails]).then((results) => {
      terminalScope = undefined;
      for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
      if (cleanupFault) failures.push(cleanupFault);
      // Child cleanup and run unbinding must finish before the recorder closes
      // its subscriptions/files. Reentrant shutdown already owns this join.
      try {
        cleanup(() => recorder?.dispose());
      } finally {
        cleanup(() => observationSession?.close());
      }
      if (failures.length) reject(new AggregateError(failures, 'Guild shutdown cleanup failed'));
      else resolve();
    });
    return shutdownJoin;
  });

  pi.registerMessageRenderer(GUILD_HANDOVER_MESSAGE_TYPE, (message, options, theme) =>
    renderGuildLifecycleMessage(message, options, theme),
  );

  pi.on('tool_result', (event) => {
    if (event.toolName !== 'guild_handover') return;
    const status = (event.details as GuildHandoverDetails | undefined)?.status;
    if (status === 'failed' || status === 'cancelled') return { isError: true };
  });

  pi.registerTool({
    name: 'guild_handover',
    label: 'Guild',
    description: [
      'Blocking handover: hand one task to an isolated canonical Guild role/profile target and wait for completion. Prefer guild_start for background delegation when available.',
      'Roles own permissions: explorer, architect, and reviewer are read-only; coder is write-enabled; writer can edit writing artifacts without shell or web access.',
      `Profiles select expertise: ${GUILD_PROFILE_LIST}. Writer supports only general.`,
    ].join(' '),
    promptSnippet:
      'Blocking delegation to a Guild role/profile; prefer guild_start for background work when available',
    promptGuidelines: [
      'Supply guild_handover taskSummary as a short objective sentence for display; keep the full authoritative instructions in task.',
      'Use guild_start for normal background delegation when available. Use guild_handover only for explicitly blocking delegation or on hosts without background tools; guild_handover keeps the parent busy until completion and serializes children. Never describe it as background execution.',
      'Use guild_handover with a canonical role, profile, and self-contained task with scope and acceptance criteria.',
      'Use explorer for repository fact-finding, architect for contracts and implementation handoffs, coder for implementation and verification, reviewer for evidence-based review, and writer/general for writing artifacts.',
      'For guild_handover writer/general, supply audience, purpose, format, tone, length, local source material, an explicit output path, and acceptance criteria. Clarify and research in the parent; blocking children have no web or question tools.',
      'For reviewer, supply the original requirement preferably verbatim, user constraints and decisions quoted verbatim, separately from implementer assumptions and anything else agent-proposed, exact scope and comparison, optional plan/rationale, and actual verification evidence and limitations. A plan is optional. Use explicit local file paths for longer context and instruct the child to read those files; preserve material requirements, omit unrelated context and secrets. Reviewers independently challenge plan and implementation, not just plan conformance.',
      'Blocking guild_handover children do not inherit the parent conversation and cannot ask questions. Close review context gaps and request another review; ask the user only when information is unavailable. Never present a limited review as complete. Run at most two review rounds per increment; after the second, report the remaining findings to the user and let them decide instead of reviewing again. Do not edit files while a review of them is running.',
      ...TDD_PARENT_GUIDELINES,
      `Choose the profile from the stack of the files the task will change: ${GUILD_PROFILE_LIST}; use general when no single stack fits. Split work that changes several stacks into one handover per stack.`,
    ],
    parameters: GUILD_HANDOVER_PARAMETERS,
    prepareArguments: prepareLegacyArguments,
    renderCall(args, theme) {
      return renderGuildCall(args, theme);
    },
    renderResult(result, options, theme, context) {
      return renderGuildResult(result, options, theme, context);
    },

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const scope = state.kind === 'active' ? state.scope : undefined;
      if (!scope)
        return staleResult(toolCallId, { ...validateInput(params), projectTrusted: false });
      return scope.executeTool(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  pi.on('tool_call', (event) => {
    if (event.toolName === 'guild_review_phase' && event.parentToolCallId !== undefined)
      return { block: true, reason: 'Parent-only review' };
  });
  pi.registerTool({
    name: 'guild_review_phase',
    label: 'Review TDD phase',
    description:
      'Parent decision on a collected TDD phase, or stop an accepted RED or retry. Does not launch work.',
    parameters: phaseReviewSchema,
    exposure: 'direct',
    async execute(_id, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (!Check(phaseReviewSchema, args) || !validText(args.runId, LIMITS.id))
        throw new Error('Invalid TDD review input');
      if (state.kind !== 'active') throw new Error('No active Guild owner');
      return state.scope.reviewPhase(args.runId, args.decision, ctx, signal);
    },
  });
  pi.registerCommand('guild', {
    description: 'List Guild roster; inspect status and cancel background runs',
    handler: async (args, ctx) => {
      const command = args.trim().split(/\s+/, 1)[0];
      const session = observationSession;
      const entry = state;
      const epoch = session?.getEpoch();
      // Only local reads after the last SDK getter: isCurrent itself can reenter.
      const local = () =>
        state === entry && observationSession === session && session?.getEpoch() === epoch;
      const current = () => local() && (!session || session.isCurrent(ctx)) && local();
      const output = (text: string) => {
        if (!current()) return;
        const hasUI = ctx.hasUI;
        if (!current()) return;
        const plain = stripTerminalSequences(text);
        const safe =
          Buffer.byteLength(plain, 'utf8') <= 8192 ? plain : truncateUtf8(plain, 8192 - 80);
        if (hasUI) {
          const ui = ctx.ui;
          if (!current()) return;
          const notify = ui.notify;
          if (!current() || !local()) return;
          Reflect.apply(notify, ui, [safe, 'info']);
        } else {
          const log = console.log;
          if (current() && local()) Reflect.apply(log, console, [safe]);
        }
      };
      if (command === 'cancel-all') {
        if (!session || !current()) return;
        if (args.trim() !== 'cancel-all') {
          output('Use /guild cancel-all without arguments.');
          return;
        }
        try {
          output(
            entry.kind === 'active'
              ? 'Cancellation requested; joining cleanup.'
              : entry.kind === 'retiring'
                ? 'Already draining; joining cleanup.'
                : 'No active owner.',
          );
          // Notification is a host callout: never acquire a replacement owner afterward.
          if (!current()) return;
          // Retirement closes admission atomically; individual cancels could launch queued siblings.
          if (entry.kind === 'active') await retireScope(entry.scope, ctx);
          else if (entry.kind === 'retiring') await entry.join;
        } catch {
          if (current()) output('Cancellation unavailable for this session branch.');
        }
        // No delayed UI write: navigation may have replaced this command's output authority.
        return;
      }
      if (command === 'status' || command === 'cancel') {
        const parts = args.trim().split(/\s+/);
        const id = parts[1];
        if (
          args.length > 512 ||
          parts.length > 2 ||
          (command === 'cancel' && !id) ||
          (id !== undefined && !/^[A-Za-z0-9_.:|\-]{1,256}$/.test(id))
        ) {
          output('Invalid run ID. Use /guild status [runId] or /guild cancel <runId>.');
          return;
        }
        try {
          if (!current()) return;
          const observations = session?.service.list() ?? [];
          const selected = id
            ? observations.filter((item) => item.identity.runId === id)
            : observations;
          if (id && !selected.length) {
            const historical = session?.service.inspect(id);
            if (historical?.report) {
              const report = historical.report;
              output(
                command === 'cancel'
                  ? `${id} · ${report.status} (already terminal)`
                  : `${id} · ${report.role}/${report.profile} · ${report.status}\n${continuationText()}`,
              );
            } else output('Unknown run ID in this session branch.');
            return;
          }
          const live = entry.kind === 'active' ? executionRuntime.list(entry.scope.owner) : [];
          if (command === 'cancel') {
            if (!current()) return;
            const snapshot = live.find((run) => run.id === id);
            if (
              snapshot &&
              ['queued', 'running', 'waiting', 'stopping'].includes(snapshot.status) &&
              entry.kind === 'active' &&
              executionRuntime.isCurrent(entry.scope.owner)
            ) {
              if (!current()) return;
              await executionRuntime.cancel(entry.scope.owner, id!);
              if (!current()) return;
              const final = executionRuntime.status(entry.scope.owner, id!);
              output(`${id} · ${final.status}`);
            } else if (selected[0]?.report)
              output(`${id} · ${selected[0].report.status} (already terminal)`);
            else output('Run is not cancellable by the current owner.');
            return;
          }
          const lines = selected.slice(0, 16).map((item) => {
            const snapshot = live.find((run) => run.id === item.identity.runId);
            const question = snapshot?.question;
            const preview = question
              ? truncateUtf8(
                  stripTerminalSequences(question.text).replace(/[\r\n\t]/g, ' '),
                  512 - 80,
                ).replace(/\n/g, ' ')
              : '';
            return (
              `${item.identity.runId} · ${item.identity.role}/${item.identity.profile} · ${snapshot?.status ?? item.report?.status ?? (entry.kind === 'retiring' ? 'stopping' : 'interrupted')}` +
              (question
                ? `\nQuestion ${question.id} · untrusted preview: ${preview}\nExact question text: guild_wait (qualified hosts only).`
                : '')
            );
          });
          const unavailable = state.kind !== 'active' || !state.scope.backgroundAvailable();
          const qualification = unavailable
            ? '\nBackground tools unavailable: require live semanticInterrupt-v1 and atomic-owned-tools-v1 bindings and inactive Plan.' +
              (backgroundFault ? ' Registration/withdrawal fault; admission closed.' : '')
            : '';
          output(
            `${lines.join('\n') || 'No background runs.'}${qualification}${selected.length > 16 ? '\n[Additional runs omitted; use /guild status <runId>.]' : ''}\n${continuationText()}`,
          );
        } catch {
          output('Background status unavailable for this session branch.');
        }
        return;
      }
      if (isHelpRequest(args))
        return emitCommandText(
          ctx,
          GUILD_HELP.replace(
            'Automatic parent continuation unavailable; use /guild status or submit fresh input.',
            continuationText(),
          ),
        );
      emitCommandText(ctx, formatRoster());
    },
  });
}

export default function guild(pi: ExtensionAPI): void {
  registerGuild(pi);
}

// Pi 1.0.4 TuiBase exposes this public getter at runtime, but TUI's
// interface omits it. Check capability locally; never import runtime internals.
// CustomEditor's public app-action/shortcut hooks distinguish it from dialog
// Inputs/Editors. Unknown replacement editors fail closed rather than steal keys.
function guildEditorOwnsInput(tui: { hasOverlay(): boolean }): boolean {
  if (tui.hasOverlay()) return false;
  const focusApi = tui as { getFocusedComponent?: () => unknown };
  if (typeof focusApi.getFocusedComponent !== 'function') return false;
  const owner = focusApi.getFocusedComponent();
  if (!owner || typeof owner !== 'object') return false;
  const editor = owner as { getText?: unknown; onAction?: unknown; onExtensionShortcut?: unknown };
  return (
    typeof editor.getText === 'function' &&
    typeof editor.onAction === 'function' &&
    'onExtensionShortcut' in editor
  );
}
