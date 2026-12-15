import { createHash } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CustomEditor,
  sessionEntryToContextMessages,
  type BuildSystemPromptOptions,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import {
  buildContextSnapshot,
  type ContextMessageLike,
  type ContextSnapshot,
} from './context-model.ts';
import { createContextBarComponent, formatContextStatus, withoutTopEditorBorder } from './ui.ts';
import {
  CodexUsageAuthError,
  CodexUsageError,
  fetchCodexUsage,
  formatCodexUsageDetails,
  formatCodexUsageFooter,
  resolveCodexUsageAuth,
  type CodexUsage,
  type ResolvedCodexUsageAuth,
} from './codex-usage.ts';
import {
  GeminiUsageAuthError,
  GeminiUsageError,
  fetchGeminiUsage,
  formatGeminiUsageDetails,
  formatGeminiUsageFooter,
  resolveGeminiUsageAuth,
  type GeminiUsage,
  type ResolvedGeminiUsageAuth,
} from './gemini-usage.ts';
import { createPithosLogger, errorMetadata } from './logging.ts';
import { ContextBarPreferences } from './preferences.ts';

type EditorFactory = NonNullable<ReturnType<ExtensionContext['ui']['getEditorComponent']>>;

const CONTEXT_BAR_PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WIDGET_KEY = 'context-bar';
const CODEX_USAGE_STATUS_KEY = 'context-bar-codex-usage';
const GEMINI_USAGE_STATUS_KEY = 'context-bar-gemini-usage';
const STATE_ENTRY_TYPE = 'context-bar-enabled';
const LEGACY_CODEX_METER_ENTRY = 'context-bar-openai-codex-meter';
const USAGE_REFRESH_INTERVAL_MS = 60_000;
const USAGE_TIMEOUT_MS = 5_000;
const USAGE_AUTH_POLL_MS = 15_000;

type UsageMeterKind = 'codex' | 'google-ai-ultra';

interface ResolvedUsageAuthLike {
  readonly accountId: string;
}

interface UsageProviderAdapter<
  TUsage = unknown,
  TAuth extends ResolvedUsageAuthLike = ResolvedUsageAuthLike,
> {
  readonly kind: UsageMeterKind;
  readonly authProvider: 'openai-codex' | 'google-ai-ultra';
  readonly statusKey: string;
  readonly unavailableFooter: string;
  readonly refreshedNotification: string;
  readonly unavailableNotification: string;
  readonly unavailableStatusPrefix: string;
  readonly logEventPrefix: string;
  timeoutError(timeoutMs: number): Error;
  isUsageError(error: unknown): boolean;
  isAuthError(error: unknown): boolean;
  safeError(error: unknown): string;
  resolveAuth(options: {
    getProviderAuth: () => ReturnType<ExtensionContext['modelRegistry']['getProviderAuth']>;
    signal: AbortSignal;
    timeoutMs: number;
  }): Promise<TAuth>;
  fetchUsage(options: {
    getProviderAuth: () => ReturnType<ExtensionContext['modelRegistry']['getProviderAuth']>;
    resolvedAuth: TAuth;
    fetch?: typeof globalThis.fetch;
    signal: AbortSignal;
    timeoutMs: number;
    now: () => number;
  }): Promise<TUsage>;
  formatFooter(
    usage: TUsage,
    stale: boolean,
    now: number,
    theme?: ExtensionContext['ui']['theme'],
  ): string;
  formatDetails(usage: TUsage, now: number, stale: boolean): string;
  logFields(usage: TUsage): Record<string, unknown>;
}

const CODEX_USAGE_ADAPTER: UsageProviderAdapter<CodexUsage, ResolvedCodexUsageAuth> = {
  kind: 'codex',
  authProvider: 'openai-codex',
  statusKey: CODEX_USAGE_STATUS_KEY,
  unavailableFooter: 'Codex · usage unavailable',
  refreshedNotification: 'Codex usage refreshed',
  unavailableNotification: 'Codex usage is unavailable',
  unavailableStatusPrefix: 'Codex usage unavailable',
  logEventPrefix: 'codex_usage',
  timeoutError: (timeoutMs) =>
    new CodexUsageError(`Codex usage request timed out after ${timeoutMs}ms`),
  isUsageError: (error) => error instanceof CodexUsageError,
  isAuthError: (error) => error instanceof CodexUsageAuthError,
  safeError: (error) =>
    error instanceof CodexUsageError ? error.message : 'Codex usage refresh failed',
  resolveAuth: (options) => resolveCodexUsageAuth(options),
  fetchUsage: (options) => fetchCodexUsage(options),
  formatFooter: (usage, stale, now) => formatCodexUsageFooter(usage, stale, now),
  formatDetails: (usage, now, stale) => formatCodexUsageDetails(usage, now, stale),
  logFields: (usage) => ({
    plan: usage.plan,
    primary: usage.primary,
    secondary: usage.secondary,
  }),
};

const GEMINI_USAGE_ADAPTER: UsageProviderAdapter<GeminiUsage, ResolvedGeminiUsageAuth> = {
  kind: 'google-ai-ultra',
  authProvider: 'google-ai-ultra',
  statusKey: GEMINI_USAGE_STATUS_KEY,
  unavailableFooter: 'Gemini Ultra · usage unavailable',
  refreshedNotification: 'Gemini Ultra usage refreshed',
  unavailableNotification: 'Gemini Ultra usage is unavailable',
  unavailableStatusPrefix: 'Gemini Ultra usage unavailable',
  logEventPrefix: 'gemini_usage',
  timeoutError: (timeoutMs) =>
    new GeminiUsageError(`Gemini Ultra usage request timed out after ${timeoutMs}ms`),
  isUsageError: (error) => error instanceof GeminiUsageError,
  isAuthError: (error) => error instanceof GeminiUsageAuthError,
  safeError: (error) =>
    error instanceof GeminiUsageError ? error.message : 'Gemini Ultra usage refresh failed',
  resolveAuth: (options) => resolveGeminiUsageAuth(options),
  fetchUsage: (options) => fetchGeminiUsage(options),
  formatFooter: (usage, stale, now, theme) => formatGeminiUsageFooter(usage, stale, now, theme),
  formatDetails: (usage, now, stale) => formatGeminiUsageDetails(usage, now, stale),
  logFields: (usage) => ({
    usedPercent: usage.usedPercent,
    resetAt: usage.resetAt,
    modelCount: usage.modelUsages.length,
  }),
};

const USAGE_ADAPTERS: Record<UsageMeterKind, UsageProviderAdapter<any, any>> = {
  codex: CODEX_USAGE_ADAPTER,
  'google-ai-ultra': GEMINI_USAGE_ADAPTER,
};

export interface ContextBarDependencies {
  agentDir?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  isOffline?: () => boolean;
  codexUsageTimeoutMs?: number;
  codexUsageAuthPollMs?: number;
}
const COMMAND_USAGE = 'Usage: /context-bar [on|off|status|refresh|codex-on|codex-off]';
const CONTEXT_BAR_HELP = `${COMMAND_USAGE}

Toggle the context-window composition bar, set it explicitly on or off, show its current token breakdown and subscription usage, or refresh subscription usage immediately.

Options:
  on           Enable Context Bar
  off          Disable Context Bar
  status       Show context and subscription usage details
  refresh      Refresh subscription usage immediately
  codex-on     Show the separate Codex meter on OpenAI subscription models and remember the choice
  codex-off    Hide that meter on OpenAI subscription models and remember the choice
  --help, -h   Show this help`;

const CONTEXT_BAR_ARGUMENTS = [
  { value: 'on', label: 'on', description: 'Enable Context Bar' },
  { value: 'off', label: 'off', description: 'Disable Context Bar' },
  { value: 'status', label: 'status', description: 'Show context and subscription usage details' },
  { value: 'refresh', label: 'refresh', description: 'Refresh subscription usage immediately' },
  {
    value: 'codex-on',
    label: 'codex-on',
    description: 'Show the Codex account meter on OpenAI subscription models',
  },
  {
    value: 'codex-off',
    label: 'codex-off',
    description: 'Hide the Codex account meter on OpenAI subscription models',
  },
  { value: '--help', label: '--help', description: 'Show command help' },
];

function contextBarArgumentCompletions(prefix: string) {
  const items = CONTEXT_BAR_ARGUMENTS.filter(({ value }) => value.startsWith(prefix));
  return items.length > 0 ? items : null;
}

function emitHelp(ctx: ExtensionCommandContext): void {
  if (ctx.hasUI) ctx.ui.notify(CONTEXT_BAR_HELP, 'info');
  else console.log(CONTEXT_BAR_HELP);
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function requestFingerprint(
  systemPrompt: string,
  tools: ReturnType<ExtensionAPI['getAllTools']>,
): string {
  const hash = createHash('sha256');
  hash.update(systemPrompt);
  for (const tool of [...tools].sort((left, right) => left.name.localeCompare(right.name))) {
    hash.update('\0');
    hash.update(tool.name);
    hash.update('\0');
    hash.update(tool.description ?? '');
    hash.update('\0');
    hash.update(stableJson(tool.parameters));
    hash.update('\0');
    hash.update(stableJson(tool.promptGuidelines));
  }
  return hash.digest('hex');
}

function assistantHasProviderUsage(message: ContextMessageLike): boolean {
  if (
    message.role !== 'assistant' ||
    message.stopReason === 'aborted' ||
    message.stopReason === 'error'
  ) {
    return false;
  }
  if (!message.usage || typeof message.usage !== 'object') return false;
  const usage = message.usage as Record<string, unknown>;
  const fields = ['totalTokens', 'input', 'output', 'cacheRead', 'cacheWrite'];
  return (
    fields.reduce(
      (total, field) => total + (typeof usage[field] === 'number' ? (usage[field] as number) : 0),
      0,
    ) > 0
  );
}

function emptySnapshot(): ContextSnapshot {
  return buildContextSnapshot({
    systemPrompt: '',
    messages: [],
    tools: [],
    contextWindow: 0,
  });
}

function restoreToggle(ctx: ExtensionContext, entryType: string, fallback: boolean): boolean {
  for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
    if (entry.type !== 'custom' || entry.customType !== entryType) continue;
    const data = entry.data as { enabled?: unknown } | undefined;
    if (typeof data?.enabled === 'boolean') return data.enabled;
  }
  return fallback;
}

export default function contextBar(
  pi: ExtensionAPI,
  dependencies: ContextBarDependencies = {},
): void {
  const preferences = new ContextBarPreferences(dependencies.agentDir);
  const now = dependencies.now ?? Date.now;
  const isOffline =
    dependencies.isOffline ??
    (() => ['1', 'true', 'yes'].includes(process.env.PI_OFFLINE?.toLowerCase() ?? ''));
  const usageTimeoutMs = dependencies.codexUsageTimeoutMs ?? USAGE_TIMEOUT_MS;
  const usageAuthPollMs = dependencies.codexUsageAuthPollMs ?? USAGE_AUTH_POLL_MS;
  const log = createPithosLogger();
  log.info('extension.register');
  let enabled = true;
  let openAICodexMeter = false;
  let snapshot = emptySnapshot();
  let messages: ContextMessageLike[] = [];
  let systemPrompt = '';
  let systemPromptOptions: BuildSystemPromptOptions | undefined;
  let providerRequestFingerprint: string | undefined;
  let widgetInstalled = false;
  let requestWidgetRender: (() => void) | undefined;
  let previousEditorFactory: EditorFactory | undefined;
  let editorFactory: EditorFactory | undefined;
  let activeEditor: ReturnType<EditorFactory> | undefined;
  let activeUsageKind: UsageMeterKind | undefined;
  let lastUsageStatusKey = CODEX_USAGE_STATUS_KEY;
  let usageData: unknown;
  let usageAccountId: string | undefined;
  let usageStale = false;
  let usageError: string | undefined;
  let usageRefresh: Promise<void> | undefined;
  let usageAbort: AbortController | undefined;
  let usageForceRequested = false;
  let usageNetworkStarted = false;
  let usageAuthPoll: ReturnType<typeof setInterval> | undefined;
  let argumentAutocompleteInstalled = false;
  let lastUsageAttemptAt = Number.NEGATIVE_INFINITY;

  function restoreCodexMeter(ctx: ExtensionContext): boolean {
    try {
      return preferences.loadCodexMeter() ?? restoreToggle(ctx, LEGACY_CODEX_METER_ENTRY, false);
    } catch {
      const message =
        'Could not read Context Bar preferences. Codex meter for OpenAI subscription models is off; run /context-bar codex-on to save it again.';
      if (ctx.hasUI) ctx.ui.notify(message, 'warning');
      else console.error(message);
      return false;
    }
  }

  function setUsageStatus(ctx: ExtensionContext, key: string, text: string | undefined): void {
    if (!ctx.hasUI) return;
    if (lastUsageStatusKey !== key) {
      ctx.ui.setStatus(lastUsageStatusKey, undefined);
      lastUsageStatusKey = key;
    }
    ctx.ui.setStatus(key, text);
  }

  function clearUsageStatus(ctx: ExtensionContext): void {
    if (ctx.hasUI) ctx.ui.setStatus(lastUsageStatusKey, undefined);
  }

  function resetUsage(
    ctx: ExtensionContext,
    accountId?: string,
    resetAttempt = true,
    clearKind = false,
  ): void {
    usageData = undefined;
    usageAccountId = accountId;
    usageStale = false;
    usageError = undefined;
    if (clearKind) activeUsageKind = undefined;
    if (resetAttempt) lastUsageAttemptAt = Number.NEGATIVE_INFINITY;
    clearUsageStatus(ctx);
  }

  function resolveSupportedUsageAdapter(
    ctx: ExtensionContext,
  ): UsageProviderAdapter<any, any> | undefined {
    const model = ctx.model;
    if (!model || !ctx.modelRegistry.isUsingOAuth(model)) return undefined;
    if (model.provider === 'openai-codex' || (openAICodexMeter && model.provider === 'openai')) {
      return USAGE_ADAPTERS.codex;
    }
    if (model.provider === 'google-ai-ultra') {
      return USAGE_ADAPTERS['google-ai-ultra'];
    }
    return undefined;
  }

  function resolveEligibleUsageAdapter(
    ctx: ExtensionContext,
  ): UsageProviderAdapter<any, any> | undefined {
    if (ctx.mode !== 'tui' || !enabled || isOffline()) return undefined;
    return resolveSupportedUsageAdapter(ctx);
  }

  function stopUsageAuthPoll(): void {
    if (usageAuthPoll) clearInterval(usageAuthPoll);
    usageAuthPoll = undefined;
  }

  function startUsageAuthPoll(ctx: ExtensionContext): void {
    stopUsageAuthPoll();
    if (ctx.mode !== 'tui') return;
    usageAuthPoll = setInterval(() => {
      void refreshUsage(ctx).catch(() => {});
    }, usageAuthPollMs);
    usageAuthPoll.unref?.();
  }

  function invalidateUsage(ctx: ExtensionContext): void {
    usageAbort?.abort();
    usageAbort = undefined;
    usageRefresh = undefined;
    usageForceRequested = false;
    usageNetworkStarted = false;
    resetUsage(ctx, undefined, true, true);
  }

  async function refreshUsage(ctx: ExtensionContext, force = false): Promise<void> {
    const started = now();
    const adapter = resolveEligibleUsageAdapter(ctx);
    if (!adapter) {
      invalidateUsage(ctx);
      return;
    }
    if (activeUsageKind !== undefined && activeUsageKind !== adapter.kind) {
      invalidateUsage(ctx);
    }
    if (usageRefresh) {
      if (!force || usageNetworkStarted) return usageRefresh;
      usageForceRequested = true;
      const joinedRefresh = usageRefresh;
      await joinedRefresh;
      if (usageForceRequested) {
        usageForceRequested = false;
        return refreshUsage(ctx, true);
      }
      if (usageRefresh && usageRefresh !== joinedRefresh) return usageRefresh;
      return;
    }

    activeUsageKind = adapter.kind;
    const controller = new AbortController();
    usageAbort?.abort();
    usageAbort = controller;
    usageNetworkStarted = false;
    let failureAccountRevalidated = false;
    const timeout = setTimeout(
      () => controller.abort(adapter.timeoutError(usageTimeoutMs)),
      usageTimeoutMs,
    );
    timeout.unref?.();
    const refresh = (async () => {
      try {
        const getProviderAuth = () => ctx.modelRegistry.getProviderAuth(adapter.authProvider);
        let resolvedAuth = await adapter.resolveAuth({
          getProviderAuth,
          signal: controller.signal,
          timeoutMs: usageTimeoutMs,
        });
        if (controller.signal.aborted) {
          if (adapter.isUsageError(controller.signal.reason)) throw controller.signal.reason;
          return;
        }
        if (resolveEligibleUsageAdapter(ctx)?.kind !== adapter.kind) {
          if (usageAbort === controller) invalidateUsage(ctx);
          return;
        }
        if (usageAccountId !== resolvedAuth.accountId) {
          resetUsage(ctx, resolvedAuth.accountId);
        }
        const effectiveForce = force || usageForceRequested;
        usageForceRequested = false;
        if (!effectiveForce && now() - lastUsageAttemptAt < USAGE_REFRESH_INTERVAL_MS) {
          if (usageData !== undefined) {
            setUsageStatus(
              ctx,
              adapter.statusKey,
              adapter.formatFooter(usageData, usageStale, now(), ctx.ui.theme),
            );
          }
          return;
        }
        while (true) {
          lastUsageAttemptAt = now();
          usageNetworkStarted = true;
          let nextUsage: unknown;
          try {
            nextUsage = await adapter.fetchUsage({
              getProviderAuth,
              resolvedAuth,
              ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
              signal: controller.signal,
              timeoutMs: usageTimeoutMs,
              now,
            });
          } catch (error) {
            if (controller.signal.aborted) throw error;
            const currentAuth = await adapter.resolveAuth({
              getProviderAuth,
              signal: controller.signal,
              timeoutMs: usageTimeoutMs,
            });
            if (resolveEligibleUsageAdapter(ctx)?.kind !== adapter.kind) {
              if (usageAbort === controller) invalidateUsage(ctx);
              return;
            }
            if (currentAuth.accountId !== resolvedAuth.accountId) {
              resolvedAuth = currentAuth;
              resetUsage(ctx, currentAuth.accountId);
              continue;
            }
            failureAccountRevalidated = true;
            throw error;
          }
          if (controller.signal.aborted) {
            if (adapter.isUsageError(controller.signal.reason)) throw controller.signal.reason;
            return;
          }
          if (resolveEligibleUsageAdapter(ctx)?.kind !== adapter.kind) {
            if (usageAbort === controller) invalidateUsage(ctx);
            return;
          }
          const currentAuth = await adapter.resolveAuth({
            getProviderAuth,
            signal: controller.signal,
            timeoutMs: usageTimeoutMs,
          });
          if (controller.signal.aborted) {
            if (adapter.isUsageError(controller.signal.reason)) throw controller.signal.reason;
            return;
          }
          if (resolveEligibleUsageAdapter(ctx)?.kind !== adapter.kind) {
            if (usageAbort === controller) invalidateUsage(ctx);
            return;
          }
          if (currentAuth.accountId !== resolvedAuth.accountId) {
            resolvedAuth = currentAuth;
            resetUsage(ctx, currentAuth.accountId);
            continue;
          }
          usageData = nextUsage;
          log.info(`${adapter.logEventPrefix}.refresh.complete`, {
            sessionId: (
              ctx.sessionManager as { getSessionId?: () => string } | undefined
            )?.getSessionId?.(),
            durationMs: now() - started,
            force: effectiveForce,
            ...adapter.logFields(nextUsage),
          });
          usageStale = false;
          usageError = undefined;
          setUsageStatus(
            ctx,
            adapter.statusKey,
            adapter.formatFooter(usageData, false, now(), ctx.ui.theme),
          );
          return;
        }
      } catch (error) {
        if (controller.signal.aborted && !adapter.isUsageError(controller.signal.reason)) return;
        const timedOut = adapter.isUsageError(controller.signal.reason);
        const reportableError = timedOut ? controller.signal.reason : error;
        const message = adapter.safeError(reportableError);
        log.warn(`${adapter.logEventPrefix}.refresh.error`, {
          sessionId: (
            ctx.sessionManager as { getSessionId?: () => string } | undefined
          )?.getSessionId?.(),
          durationMs: now() - started,
          force,
          error: errorMetadata(reportableError),
        });
        usageForceRequested = false;
        if (adapter.isAuthError(reportableError)) {
          resetUsage(ctx);
          usageError = message;
          return;
        }
        if (timedOut || !failureAccountRevalidated) {
          resetUsage(ctx, usageAccountId, false);
          usageError = message;
          setUsageStatus(ctx, adapter.statusKey, adapter.unavailableFooter);
          return;
        }
        usageError = message;
        usageStale = usageData !== undefined;
        if (usageData !== undefined) {
          setUsageStatus(
            ctx,
            adapter.statusKey,
            adapter.formatFooter(usageData, true, now(), ctx.ui.theme),
          );
        } else {
          setUsageStatus(ctx, adapter.statusKey, adapter.unavailableFooter);
        }
      }
    })().finally(() => {
      clearTimeout(timeout);
      if (usageRefresh === refresh) {
        usageRefresh = undefined;
        usageNetworkStarted = false;
      }
      if (usageAbort === controller) usageAbort = undefined;
    });
    usageRefresh = refresh;
    return refresh;
  }

  function activeTools() {
    const activeNames = new Set(pi.getActiveTools());
    return pi.getAllTools().filter((tool) => activeNames.has(tool.name));
  }

  function loadSessionMessages(ctx: ExtensionContext): ContextMessageLike[] {
    return ctx.sessionManager
      .buildContextEntries()
      .flatMap(sessionEntryToContextMessages) as ContextMessageLike[];
  }

  function computeSnapshot(ctx: ExtensionContext): void {
    const usage = ctx.getContextUsage();
    const tools = activeTools();
    snapshot = buildContextSnapshot({
      systemPrompt,
      systemPromptOptions,
      messages,
      tools,
      contextWindow: ctx.model?.contextWindow ?? usage?.contextWindow ?? 0,
      cwd: ctx.cwd,
      aggregateTokens: usage?.tokens,
      aggregateMatchesRequest:
        providerRequestFingerprint === requestFingerprint(systemPrompt, tools),
      model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
    });
    log.info('context.snapshot', {
      sessionId: (
        ctx.sessionManager as { getSessionId?: () => string } | undefined
      )?.getSessionId?.(),
      totalTokens: snapshot.tokens,
      contextWindow: snapshot.contextWindow,
      percent: snapshot.percent,
      basis: snapshot.basis,
      messageCount: messages.length,
      toolCount: tools.length,
    });
  }

  function installArgumentAutocomplete(ctx: ExtensionContext): void {
    if (ctx.mode !== 'tui' || argumentAutocompleteInstalled) return;
    const invocationPrefixes = pi
      .getCommands()
      .filter(({ name, sourceInfo }) => {
        if (!/^context-bar(?::\d+)?$/u.test(name)) return false;
        const sourcePath = resolve(ctx.cwd, sourceInfo.path);
        const packageRelativePath = relative(CONTEXT_BAR_PACKAGE_ROOT, sourcePath);
        return (
          packageRelativePath !== '..' &&
          !packageRelativePath.startsWith(`..${sep}`) &&
          !isAbsolute(packageRelativePath)
        );
      })
      .map(({ name }) => `/${name}`);
    if (invocationPrefixes.length === 0) return;
    argumentAutocompleteInstalled = true;

    function argumentTextBeforeCursor(beforeCursor: string): string | undefined {
      const invocation = invocationPrefixes.find(
        (prefix) => beforeCursor.startsWith(`${prefix} `) || beforeCursor.startsWith(`${prefix}\t`),
      );
      return invocation ? beforeCursor.slice(invocation.length + 1) : undefined;
    }

    ctx.ui.addAutocompleteProvider((current) => ({
      async getSuggestions(lines, cursorLine, cursorCol, options) {
        const line = lines[cursorLine] ?? '';
        const beforeCursor = line.slice(0, cursorCol);
        const argumentText = argumentTextBeforeCursor(beforeCursor);
        if (argumentText === undefined) {
          return current.getSuggestions(lines, cursorLine, cursorCol, options);
        }
        if (/\s/u.test(argumentText)) return null;
        const items = contextBarArgumentCompletions(argumentText);
        return items ? { prefix: argumentText, items } : null;
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
      },
      shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
        const line = lines[cursorLine] ?? '';
        const beforeCursor = line.slice(0, cursorCol);
        if (argumentTextBeforeCursor(beforeCursor) !== undefined) return true;
        return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
      },
    }));
  }

  function installEditorIntegration(ctx: ExtensionContext): void {
    if (ctx.mode !== 'tui' || editorFactory) return;
    previousEditorFactory = ctx.ui.getEditorComponent();
    const previous = previousEditorFactory;
    editorFactory = (tui, theme, keybindings) => {
      activeEditor = withoutTopEditorBorder(
        previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings),
      );
      return activeEditor;
    };
    ctx.ui.setEditorComponent(editorFactory);
  }

  function restoreEditor(ctx: ExtensionContext): void {
    if (ctx.mode !== 'tui' || !editorFactory) return;
    if (ctx.ui.getEditorComponent() === editorFactory) {
      ctx.ui.setEditorComponent(previousEditorFactory);
    }
    editorFactory = undefined;
    previousEditorFactory = undefined;
    activeEditor = undefined;
  }

  function clearWidget(ctx: ExtensionContext): void {
    if (ctx.mode !== 'tui') return;
    if (widgetInstalled) {
      widgetInstalled = false;
      requestWidgetRender = undefined;
      ctx.ui.setWidget(WIDGET_KEY, undefined, { placement: 'aboveEditor' });
    }
    restoreEditor(ctx);
  }

  function refresh(ctx: ExtensionContext): void {
    if (ctx.mode !== 'tui') return;
    if (!enabled) {
      clearWidget(ctx);
      return;
    }
    computeSnapshot(ctx);
    installEditorIntegration(ctx);
    if (widgetInstalled) {
      requestWidgetRender?.();
      return;
    }

    widgetInstalled = true;
    ctx.ui.setWidget(
      WIDGET_KEY,
      (tui, theme) => {
        const render = () => tui.requestRender();
        requestWidgetRender = render;
        const component = createContextBarComponent(
          () => snapshot,
          theme,
          () => activeEditor?.borderColor,
        );
        return {
          ...component,
          dispose: () => {
            if (requestWidgetRender === render) {
              requestWidgetRender = undefined;
              widgetInstalled = false;
            }
          },
        };
      },
      { placement: 'aboveEditor' },
    );
  }

  pi.on('session_start', (event, ctx) => {
    log.info('session.start', {
      reason: event.reason,
      sessionId: (
        ctx.sessionManager as { getSessionId?: () => string } | undefined
      )?.getSessionId?.(),
    });
    enabled = restoreToggle(ctx, STATE_ENTRY_TYPE, true);
    openAICodexMeter = restoreCodexMeter(ctx);
    providerRequestFingerprint = undefined;
    if (enabled) {
      systemPrompt = ctx.getSystemPrompt();
      systemPromptOptions = undefined;
      messages = loadSessionMessages(ctx);
    } else {
      systemPrompt = '';
      systemPromptOptions = undefined;
      messages = [];
    }
    installArgumentAutocomplete(ctx);
    refresh(ctx);
    startUsageAuthPoll(ctx);
    void refreshUsage(ctx);
  });

  pi.on('before_agent_start', (event, ctx) => {
    if (!enabled) return;
    systemPrompt = event.systemPrompt;
    systemPromptOptions = event.systemPromptOptions;
    refresh(ctx);
  });

  pi.on('agent_start', (_event, ctx) => {
    if (!enabled) return;
    systemPrompt = ctx.getSystemPrompt();
    refresh(ctx);
  });

  pi.on('context', (event, ctx) => {
    if (!enabled) return;
    messages = event.messages as ContextMessageLike[];
    refresh(ctx);
  });

  pi.on('message_end', (event, ctx) => {
    if (!enabled) return;
    const message = event.message as ContextMessageLike;
    messages = [...messages, message];
    if (assistantHasProviderUsage(message)) {
      providerRequestFingerprint = requestFingerprint(systemPrompt, activeTools());
    }
    refresh(ctx);
  });

  pi.on('agent_settled', (_event, ctx) => {
    refresh(ctx);
    void refreshUsage(ctx);
  });
  pi.on('model_select', (_event, ctx) => {
    refresh(ctx);
    void refreshUsage(ctx);
  });

  pi.on('session_compact', (_event, ctx) => {
    providerRequestFingerprint = undefined;
    if (!enabled) return;
    messages = loadSessionMessages(ctx);
    refresh(ctx);
  });

  pi.on('session_tree', (_event, ctx) => {
    const nextMeter = restoreCodexMeter(ctx);
    if (openAICodexMeter !== nextMeter) {
      openAICodexMeter = nextMeter;
      if (ctx.model?.provider === 'openai') void refreshUsage(ctx);
    }
    if (!enabled) return;
    messages = loadSessionMessages(ctx);
    refresh(ctx);
  });

  pi.on('session_shutdown', (event, ctx) => {
    log.info('session.shutdown', {
      reason: event.reason,
      sessionId: (
        ctx.sessionManager as { getSessionId?: () => string } | undefined
      )?.getSessionId?.(),
    });
    stopUsageAuthPoll();
    messages = [];
    systemPrompt = '';
    systemPromptOptions = undefined;
    providerRequestFingerprint = undefined;
    snapshot = emptySnapshot();
    invalidateUsage(ctx);
    clearWidget(ctx);
  });

  function clearAccountingInputs(): void {
    messages = [];
    systemPrompt = '';
    systemPromptOptions = undefined;
  }

  function loadCommandInputs(ctx: ExtensionCommandContext): void {
    systemPrompt = ctx.getSystemPrompt();
    systemPromptOptions = ctx.getSystemPromptOptions();
    messages = loadSessionMessages(ctx);
  }

  function setEnabled(nextEnabled: boolean, ctx: ExtensionContext): void {
    if (enabled === nextEnabled) {
      if (ctx.hasUI) ctx.ui.notify(`context-bar is already ${enabled ? 'on' : 'off'}`, 'info');
      return;
    }
    enabled = nextEnabled;
    pi.appendEntry(STATE_ENTRY_TYPE, { enabled });
    refresh(ctx);
    if (!enabled) {
      invalidateUsage(ctx);
      clearAccountingInputs();
    }
    if (ctx.hasUI) ctx.ui.notify(`context-bar ${enabled ? 'enabled' : 'disabled'}`, 'info');
  }

  pi.registerCommand('context-bar', {
    description: 'Toggle or inspect context-window composition and subscription usage',
    getArgumentCompletions: (prefix) => {
      if (/\s/u.test(prefix)) return null;
      return contextBarArgumentCompletions(prefix);
    },
    handler: async (args, ctx) => {
      const action = args.trim().toLowerCase();
      log.info('command.context-bar', {
        sessionId: (
          ctx.sessionManager as { getSessionId?: () => string } | undefined
        )?.getSessionId?.(),
        action: action || 'toggle',
      });
      if (action === '--help' || action === '-h') {
        emitHelp(ctx);
      } else if (!action) {
        const nextEnabled = !enabled;
        if (nextEnabled) loadCommandInputs(ctx);
        setEnabled(nextEnabled, ctx);
        if (nextEnabled) await refreshUsage(ctx, true);
      } else if (action === 'on') {
        const wasEnabled = enabled;
        if (!enabled) loadCommandInputs(ctx);
        setEnabled(true, ctx);
        if (!wasEnabled) await refreshUsage(ctx, true);
      } else if (action === 'off') setEnabled(false, ctx);
      else if (action === 'codex-on' || action === 'codex-off') {
        const next = action === 'codex-on';
        try {
          preferences.saveCodexMeter(next);
        } catch {
          const message =
            'Could not save Context Bar preferences. Codex meter is unchanged; check access to the Pi agent directory and try again.';
          if (ctx.hasUI) ctx.ui.notify(message, 'error');
          else console.error(message);
          return;
        }
        if (openAICodexMeter !== next) {
          openAICodexMeter = next;
          if (ctx.model?.provider === 'openai') await refreshUsage(ctx);
        }
        if (ctx.hasUI) {
          const state = `Codex account meter for OpenAI subscription models: ${next ? 'on' : 'off'}. Saved for future sessions.`;
          const error = next && ctx.model?.provider === 'openai' ? usageError : undefined;
          ctx.ui.notify(error ? `${state} ${error}` : state, error ? 'warning' : 'info');
        }
      } else if (action === 'refresh') {
        if (!enabled) {
          invalidateUsage(ctx);
          if (ctx.hasUI)
            ctx.ui.notify('Enable Context Bar before refreshing subscription usage', 'warning');
          return;
        }
        if (isOffline()) {
          invalidateUsage(ctx);
          if (ctx.hasUI)
            ctx.ui.notify(
              'Subscription usage refresh is unavailable while PI_OFFLINE is enabled',
              'warning',
            );
          return;
        }
        const adapter = resolveSupportedUsageAdapter(ctx);
        if (!adapter) {
          invalidateUsage(ctx);
          if (ctx.hasUI) {
            const message =
              ctx.model?.provider === 'openai' && ctx.modelRegistry.isUsingOAuth(ctx.model)
                ? 'Use /context-bar codex-on to show usage from your separate openai-codex login.'
                : 'Subscription usage refresh requires an active OAuth-authenticated Codex or Google AI Ultra model';
            ctx.ui.notify(message, 'warning');
          }
          return;
        }
        await refreshUsage(ctx, true);
        if (ctx.hasUI) {
          ctx.ui.notify(
            usageError ??
              (usageData !== undefined
                ? adapter.refreshedNotification
                : adapter.unavailableNotification),
            usageError ? 'warning' : 'info',
          );
        }
      } else if (action === 'status') {
        loadCommandInputs(ctx);
        computeSnapshot(ctx);
        const adapter = resolveEligibleUsageAdapter(ctx);
        if (!adapter || (activeUsageKind !== undefined && activeUsageKind !== adapter.kind)) {
          invalidateUsage(ctx);
        }
        if (ctx.hasUI) {
          const contextStatus = formatContextStatus(
            snapshot,
            enabled,
            ctx.ui.theme,
            activeEditor?.borderColor,
          );
          const usageStatus = adapter
            ? usageData !== undefined
              ? `${adapter.formatDetails(usageData, now(), usageStale)}${usageError ? `\nLast refresh failed: ${usageError}` : ''}`
              : usageError
                ? `${adapter.unavailableStatusPrefix} · ${usageError}`
                : undefined
            : undefined;
          ctx.ui.notify(usageStatus ? `${contextStatus}\n\n${usageStatus}` : contextStatus, 'info');
        }
        if (!enabled) clearAccountingInputs();
      } else if (ctx.hasUI) {
        ctx.ui.notify(COMMAND_USAGE, 'warning');
      }
    },
  });
}
