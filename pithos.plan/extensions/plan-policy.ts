import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PLAN_CHECKPOINT_TOOL_NAME, PLAN_CREATE_TOOL_NAME } from './plan-state.ts';

export { PLAN_CHECKPOINT_TOOL_NAME, PLAN_CREATE_TOOL_NAME } from './plan-state.ts';

export type PlanToolInfo = {
  name: string;
  // Present in current Pi; older registries expose only model-visible tools.
  exposure?: unknown;
  sourceInfo: {
    source: string;
    path: string;
    scope?: string;
    origin?: string;
    baseDir?: string;
  };
};

export const TELOS_TASK_TOOL_NAME = 'telos_tasks';
export const TELOS_UNSUPPORTED_REVIEW_REASON =
  'Telos may use a repository-wide checklist, not session-owned tasks (legacy review requires 0.4.0 or later).';

const PLAN_READ_TOOL_NAMES: readonly string[] = ['read', 'grep', 'find', 'ls'];
const PLAN_WEB_TOOL_NAMES: readonly string[] = ['web_search', 'web_fetch'];
const PITHOS_WEB_PACKAGE_NAME = '@pithos-kit/web';

function soleNamedTool(tools: PlanToolInfo[], name: string): PlanToolInfo | undefined {
  const matches = tools.filter((tool) => tool.name === name);
  return matches.length === 1 ? matches[0] : undefined;
}

export function isTrustedBuiltinTool(tools: PlanToolInfo[], name: string): boolean {
  const tool = soleNamedTool(tools, name);
  // Pi 0.83 uses angle-bracket paths; newer runtimes use builtin:name.
  return (
    tool?.sourceInfo.source === 'builtin' &&
    (tool.sourceInfo.path === `<builtin:${name}>` || tool.sourceInfo.path === `builtin:${name}`)
  );
}

function pathIsInside(parent: string, candidate: string): boolean {
  const child = relative(parent, candidate);
  return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function sourceMatchesWebPackage(source: string, packageRoot: string): boolean {
  if (/^npm:@pithos-kit\/web(?:@[^\s]+)?$/u.test(source)) return true;
  if (/^(?:npm|git|https?|ssh):/u.test(source)) return false;
  return (
    basename(packageRoot) === 'pithos.web' &&
    basename(source.replace(/[\\/]+$/u, '')) === 'pithos.web'
  );
}

function manifestIdentifiesWebPackage(packageRoot: string): boolean {
  try {
    const manifestPath = join(packageRoot, 'package.json');
    if (!statSync(manifestPath).isFile()) return false;
    const canonicalManifest = realpathSync(manifestPath);
    if (dirname(canonicalManifest) !== packageRoot) return false;
    const manifest = JSON.parse(readFileSync(canonicalManifest, 'utf8')) as {
      name?: unknown;
      pi?: { extensions?: unknown };
    };
    return (
      manifest.name === PITHOS_WEB_PACKAGE_NAME &&
      Array.isArray(manifest.pi?.extensions) &&
      manifest.pi.extensions.some((entry) => entry === './extensions' || entry === 'extensions')
    );
  } catch {
    return false;
  }
}

export function isTrustedPlanWebTool(tools: PlanToolInfo[], name: string): boolean {
  if (!PLAN_WEB_TOOL_NAMES.includes(name)) return false;
  const tool = soleNamedTool(tools, name);
  if (!tool || tool.sourceInfo.origin !== 'package' || !tool.sourceInfo.baseDir) return false;
  try {
    const packageRoot = realpathSync(tool.sourceInfo.baseDir);
    const extensionPath = realpathSync(tool.sourceInfo.path);
    return (
      pathIsInside(packageRoot, extensionPath) &&
      sourceMatchesWebPackage(tool.sourceInfo.source, packageRoot) &&
      manifestIdentifiesWebPackage(packageRoot)
    );
  } catch {
    return false;
  }
}

export type PlanTelosToolRegistration = {
  tool: PlanToolInfo;
  legacySessionOwned: boolean;
};

function legacyTelosHasSessionOwnership(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  // Session ownership began with the 0.4.0 release. Repository-wide Telos
  // 0.3.0 already returned the same list details, so that shape is not proof.
  // Only known release versions (not unknown or prerelease versions) qualify.
  const release =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.exec(
      version,
    );
  return release?.[0] === version && (release[1] !== '0' || Number(release[2]) >= 4);
}

export function inspectPlanTelosTool(tools: PlanToolInfo[]): PlanTelosToolRegistration | undefined {
  const tool = soleNamedTool(tools, TELOS_TASK_TOOL_NAME);
  // Current Pi's model-only exposure declares a tool but forbids calling it.
  if (!tool || (tool.exposure !== undefined && tool.exposure !== 'direct')) return undefined;
  try {
    const extensionPath = realpathSync(tool.sourceInfo.path);
    const packageRoot = dirname(dirname(extensionPath));
    const entrypoint = join(packageRoot, 'extensions', 'index.ts');
    if (extensionPath !== entrypoint || !statSync(entrypoint).isFile()) return undefined;
    const { source, origin, scope } = tool.sourceInfo;
    const baseDir =
      origin === 'package' && tool.sourceInfo.baseDir
        ? realpathSync(tool.sourceInfo.baseDir)
        : undefined;
    // Pi records a package's resolved directory, or the parent directory of
    // an explicit file install. The source text is relative to its install
    // scope, not necessarily cwd, and the checkout name need not be Telos.
    const packageSource =
      origin === 'package' && (baseDir === packageRoot || baseDir === dirname(entrypoint));
    // Direct -e and settings.extensions resources use top-level metadata.
    // For settings, baseDir may identify the settings directory, not Telos.
    const directSource =
      origin === 'top-level' &&
      (source === 'cli' || (source === 'local' && (scope === 'project' || scope === 'user')));
    if (!packageSource && !directSource) return undefined;
    const manifestPath = join(packageRoot, 'package.json');
    if (realpathSync(manifestPath) !== manifestPath || !statSync(manifestPath).isFile())
      return undefined;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      name?: unknown;
      version?: unknown;
      pi?: { extensions?: unknown };
    };
    if (
      manifest.name !== '@pithos-kit/telos' ||
      !Array.isArray(manifest.pi?.extensions) ||
      !manifest.pi.extensions.some(
        (entry) =>
          typeof entry === 'string' &&
          ['extensions', './extensions', 'extensions/index.ts', './extensions/index.ts'].includes(
            entry,
          ),
      )
    )
      return undefined;
    return { tool, legacySessionOwned: legacyTelosHasSessionOwnership(manifest.version) };
  } catch {
    return undefined;
  }
}

// Genuine availability creates a publication obligation even when the tool
// cannot safely participate in a session-owned review yet.
export function trustedPlanTelosTool(tools: PlanToolInfo[]): PlanToolInfo | undefined {
  return inspectPlanTelosTool(tools)?.tool;
}

export function isTrustedPlanReadTool(tools: PlanToolInfo[], name: string): boolean {
  return (
    (PLAN_READ_TOOL_NAMES.includes(name) && isTrustedBuiltinTool(tools, name)) ||
    isTrustedPlanWebTool(tools, name)
  );
}

function isTrustedPlanInternalTool(
  tools: PlanToolInfo[],
  name: string,
  planExtensionPath: string,
): boolean {
  const tool = soleNamedTool(tools, name);
  return tool !== undefined && resolve(tool.sourceInfo.path) === resolve(planExtensionPath);
}

export function isTrustedPlanCreationTool(
  tools: PlanToolInfo[],
  name: string,
  planExtensionPath: string,
): boolean {
  return (
    name === PLAN_CREATE_TOOL_NAME && isTrustedPlanInternalTool(tools, name, planExtensionPath)
  );
}

export function isTrustedPlanCheckpointTool(
  tools: PlanToolInfo[],
  name: string,
  planExtensionPath: string,
): boolean {
  return (
    name === PLAN_CHECKPOINT_TOOL_NAME && isTrustedPlanInternalTool(tools, name, planExtensionPath)
  );
}

export function selectPlanModeTools(tools: PlanToolInfo[], planExtensionPath: string): string[] {
  const selected = PLAN_READ_TOOL_NAMES.filter((name) => isTrustedBuiltinTool(tools, name));
  selected.push(...PLAN_WEB_TOOL_NAMES.filter((name) => isTrustedPlanWebTool(tools, name)));
  if (isTrustedPlanCheckpointTool(tools, PLAN_CHECKPOINT_TOOL_NAME, planExtensionPath)) {
    selected.push(PLAN_CHECKPOINT_TOOL_NAME);
  }
  if (isTrustedPlanCreationTool(tools, PLAN_CREATE_TOOL_NAME, planExtensionPath)) {
    selected.push(PLAN_CREATE_TOOL_NAME);
  }
  return selected;
}
