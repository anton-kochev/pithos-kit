import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  addAssistantMessage,
  addToolCall,
  CONFIG_FILE,
  type Config,
  doubled,
  emptyUsage,
  exceeded,
  formatReport,
  formatTotals,
  formatUsage,
  type Limits,
  loadConfig,
  type Usage,
} from './budget.ts';
import { registerLedger } from './ledger.ts';

export const STATE_ENTRY = 'pithos.compass.state';

const STOP = 'Stop and let me decide';
const CONTINUE = 'Continue (double the passed limits for this turn)';

type State = {
  goal: string;
  turn: Usage;
  limits: Limits;
  session: Usage;
  paused: boolean;
};

const HELP = [
  'Usage: /compass [status|off|on|--help]',
  '',
  'Compass stops the agent when one turn (everything after one message from you)',
  'passes a cost, model-call, delegation, changed-line or new-file limit, and asks',
  'whether to go on. Set limits in .pi/compass.json, for example:',
  '  { "limits": { "costUsd": 5, "modelCalls": 150, "changedLines": 800 } }',
  '',
  "status  show this turn's and this session's usage",
  'off     pause the tripwire for this session',
  'on      resume it',
].join('\n');

export default function compass(pi: ExtensionAPI) {
  registerLedger(pi);
  let config: Config = loadConfig('/nonexistent').config;
  let state: State = freshState(config.limits);

  pi.on('session_start', async (_event, ctx) => {
    const loaded = loadConfig(ctx.cwd);
    config = loaded.config;
    state = restore(ctx) ?? freshState(config.limits);
    if (ctx.hasUI && loaded.warnings.length > 0)
      ctx.ui.notify(`Compass\n${loaded.warnings.join('\n')}`, 'warning');
  });

  pi.on('input', async (event) => {
    if (event.source !== 'extension' && event.streamingBehavior === undefined) {
      state = {
        ...freshState(config.limits),
        session: state.session,
        paused: state.paused,
        goal: event.text,
      };
    }
    return { action: 'continue' };
  });

  pi.on('message_end', async (event) => {
    addAssistantMessage(state.turn, event.message);
    addAssistantMessage(state.session, event.message);
  });

  pi.on('tool_call', async (event, ctx) => {
    addToolCall(state.turn, event.toolName, event.input, ctx.cwd);
    addToolCall(state.session, event.toolName, event.input, ctx.cwd);
    if (!config.enabled || state.paused) return undefined;
    const over = exceeded(state.turn, state.limits);
    if (over.length === 0) return undefined;

    const report = formatReport(state.goal, state.turn, state.limits, over);
    const choice = ctx.hasUI
      ? await ctx.ui.select(report, [STOP, CONTINUE], { blockedKind: 'permission' } as never)
      : undefined;
    if (choice === CONTINUE) {
      state.limits = doubled(state.limits, over);
      save(pi);
      return undefined;
    }
    save(pi);
    ctx.abort();
    return { block: true, terminate: true, reason: `Stopped by Compass. ${report}` };
  });

  pi.on('agent_end', async () => save(pi));

  pi.registerCommand('compass', {
    description: 'Show or pause the Compass budget tripwire',
    handler: async (args: string, ctx: ExtensionContext) => {
      const command = args.trim();
      let message: string;
      if (command === '--help' || command === '-h') message = HELP;
      else if (command === 'off') {
        state.paused = true;
        message = 'Compass paused for this session.';
      } else if (command === 'on') {
        state.paused = false;
        message = 'Compass resumed.';
      } else if (command === '' || command === 'status') message = status(config, state);
      else message = `Unknown argument "${command}".\n\n${HELP}`;
      save(pi);
      if (ctx.hasUI) ctx.ui.notify(message, 'info');
      return message as never;
    },
  });

  function save(api: ExtensionAPI) {
    api.appendEntry(STATE_ENTRY, state);
  }
}

function freshState(limits: Limits): State {
  return {
    goal: '',
    turn: emptyUsage(),
    limits: { ...limits },
    session: emptyUsage(),
    paused: false,
  };
}

function restore(ctx: ExtensionContext): State | undefined {
  const entries = ctx.sessionManager.getBranch?.() ?? [];
  for (const entry of [...entries].reverse() as Array<{
    type?: string;
    customType?: string;
    data?: unknown;
  }>) {
    if (entry.type !== 'custom' || entry.customType !== STATE_ENTRY) continue;
    const data = entry.data as Partial<State> | undefined;
    if (data?.turn && data.limits && data.session) {
      return {
        goal: String(data.goal ?? ''),
        turn: data.turn,
        limits: data.limits,
        session: data.session,
        paused: data.paused === true,
      };
    }
  }
  return undefined;
}

function status(config: Config, state: State): string {
  const mode = !config.enabled
    ? `off (${CONFIG_FILE})`
    : state.paused
      ? 'paused for this session'
      : 'on';
  return [
    `Compass is ${mode}.`,
    '',
    'This turn:',
    formatUsage(state.turn, state.limits),
    '',
    'This session:',
    formatTotals(state.session),
  ].join('\n');
}
