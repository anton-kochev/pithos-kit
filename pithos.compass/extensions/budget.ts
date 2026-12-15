import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export type Limits = {
  costUsd: number;
  modelCalls: number;
  delegations: number;
  changedLines: number;
  newFiles: number;
};

export type Usage = Limits;

export type Config = { enabled: boolean; limits: Limits };

export const CONFIG_FILE = join('.pi', 'compass.json');

export const DEFAULT_LIMITS: Limits = {
  costUsd: 5,
  modelCalls: 150,
  delegations: 10,
  changedLines: 800,
  newFiles: 15,
};

const RANGES: Record<keyof Limits, [number, number]> = {
  costUsd: [0.01, 1000],
  modelCalls: [1, 100_000],
  delegations: [0, 10_000],
  changedLines: [1, 1_000_000],
  newFiles: [0, 100_000],
};

const LABELS: Record<keyof Limits, string> = {
  costUsd: 'cost',
  modelCalls: 'model calls',
  delegations: 'delegations',
  changedLines: 'changed lines',
  newFiles: 'new files',
};

const DELEGATION_TOOLS = new Set(['guild_start', 'guild_handover']);

export function emptyUsage(): Usage {
  return { costUsd: 0, modelCalls: 0, delegations: 0, changedLines: 0, newFiles: 0 };
}

/** Reads `.pi/compass.json`. Problems become warnings; the defaults still apply, so the guard never switches off by accident. */
export function loadConfig(cwd: string): { config: Config; warnings: string[] } {
  const config: Config = { enabled: true, limits: { ...DEFAULT_LIMITS } };
  const warnings: string[] = [];
  const path = join(cwd, CONFIG_FILE);
  if (!existsSync(path)) return { config, warnings };
  let raw: unknown;
  try {
    if (statSync(path).size > 16 * 1024) throw new Error('file is larger than 16 KiB');
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return {
      config,
      warnings: [
        `${CONFIG_FILE}: ${error instanceof Error ? error.message : String(error)}; using defaults`,
      ],
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config, warnings: [`${CONFIG_FILE}: expected a JSON object; using defaults`] };
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'enabled') {
      if (typeof value === 'boolean') config.enabled = value;
      else warnings.push(`${CONFIG_FILE}: enabled must be true or false`);
    } else if (key === 'limits' && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [name, limit] of Object.entries(value)) {
        if (!(name in RANGES)) {
          warnings.push(`${CONFIG_FILE}: unknown limit "${name}"`);
          continue;
        }
        const [min, max] = RANGES[name as keyof Limits];
        if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < min || limit > max) {
          warnings.push(`${CONFIG_FILE}: limits.${name} must be a number from ${min} to ${max}`);
          continue;
        }
        config.limits[name as keyof Limits] = limit;
      }
    } else {
      warnings.push(`${CONFIG_FILE}: unknown field "${key}"`);
    }
  }
  return { config, warnings };
}

export function addAssistantMessage(usage: Usage, message: unknown): void {
  const m = message as { role?: unknown; usage?: { cost?: { total?: unknown } } } | undefined;
  if (m?.role !== 'assistant') return;
  usage.modelCalls += 1;
  const cost = m.usage?.cost?.total;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) usage.costUsd += cost;
}

/** Counts what a tool call is about to change. Rough by design: it measures size, not an exact diff. */
export function addToolCall(usage: Usage, toolName: string, input: unknown, cwd: string): void {
  const args = (input ?? {}) as Record<string, unknown>;
  if (DELEGATION_TOOLS.has(toolName)) {
    usage.delegations += 1;
  } else if (toolName === 'edit' && Array.isArray(args.edits)) {
    for (const edit of args.edits as Array<{ oldText?: unknown; newText?: unknown }>) {
      usage.changedLines += Math.max(lineCount(edit?.oldText), lineCount(edit?.newText));
    }
  } else if (toolName === 'write' && typeof args.path === 'string') {
    const path = isAbsolute(args.path) ? args.path : resolve(cwd, args.path);
    if (!existsSync(path)) usage.newFiles += 1;
    usage.changedLines += lineCount(args.content);
  }
}

function lineCount(text: unknown): number {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return text.split('\n').length;
}

export function exceeded(usage: Usage, limits: Limits): Array<keyof Limits> {
  return (Object.keys(limits) as Array<keyof Limits>).filter((key) => usage[key] >= limits[key]);
}

export function doubled(limits: Limits, keys: Array<keyof Limits>): Limits {
  const next = { ...limits };
  for (const key of keys) next[key] = Math.max(limits[key] * 2, 1);
  return next;
}

export function formatUsage(usage: Usage, limits: Limits): string {
  return (Object.keys(limits) as Array<keyof Limits>)
    .map((key) => `${LABELS[key]}: ${format(key, usage[key])} / ${format(key, limits[key])}`)
    .join('\n');
}

export function formatTotals(usage: Usage): string {
  return (Object.keys(usage) as Array<keyof Limits>)
    .map((key) => `${LABELS[key]}: ${format(key, usage[key])}`)
    .join('\n');
}

function format(key: keyof Limits, value: number): string {
  return key === 'costUsd' ? `$${value.toFixed(2)}` : String(Math.round(value));
}

export function formatReport(
  goal: string,
  usage: Usage,
  limits: Limits,
  over: Array<keyof Limits>,
): string {
  const shortGoal = goal.length > 400 ? `${goal.slice(0, 400)}…` : goal;
  return [
    `Compass: this turn passed its ${over.map((key) => LABELS[key]).join(', ')} limit.`,
    '',
    `You asked: ${shortGoal || '(no message recorded)'}`,
    '',
    formatUsage(usage, limits),
    '',
    'Is the work still proportionate to what you asked?',
  ].join('\n');
}
