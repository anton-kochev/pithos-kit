export const GUILD_ROLES = Object.freeze([
  'explorer',
  'architect',
  'coder',
  'reviewer',
  'writer',
] as const);

export type GuildRole = (typeof GUILD_ROLES)[number];

export const GUILD_PROFILES = Object.freeze([
  'general',
  'frontend',
  'angular',
  'vue',
  'svelte',
  'typescript',
  'dotnet',
  'rust',
  'go',
] as const);

export type GuildProfile = (typeof GUILD_PROFILES)[number];

/** Every canonical profile as prose, e.g. "general, frontend, …, or go", for tool guidance. */
export const GUILD_PROFILE_LIST = `${GUILD_PROFILES.slice(0, -1).join(', ')}, or ${GUILD_PROFILES.at(-1)}`;

export type GuildTarget = `${Exclude<GuildRole, 'writer'>}/${GuildProfile}` | 'writer/general';

// One supported-pair policy serves validation, completion, and interactive selection.
export const GUILD_ROLE_PROFILES: Readonly<Record<GuildRole, readonly GuildProfile[]>> =
  Object.freeze({
    explorer: GUILD_PROFILES,
    architect: GUILD_PROFILES,
    coder: GUILD_PROFILES,
    reviewer: GUILD_PROFILES,
    writer: Object.freeze(['general'] as const),
  });

export const GUILD_TARGETS = Object.freeze(
  GUILD_ROLES.flatMap((role) =>
    GUILD_ROLE_PROFILES[role].map((profile) => createGuildTarget(role, profile)),
  ),
);

export function isGuildRole(value: unknown): value is GuildRole {
  return typeof value === 'string' && (GUILD_ROLES as readonly string[]).includes(value);
}

export function isGuildProfile(value: unknown): value is GuildProfile {
  return typeof value === 'string' && (GUILD_PROFILES as readonly string[]).includes(value);
}

export function createGuildTarget(role: GuildRole, profile: GuildProfile): GuildTarget {
  if (
    !isGuildRole(role) ||
    !isGuildProfile(profile) ||
    !GUILD_ROLE_PROFILES[role].includes(profile)
  ) {
    throw new Error(`Unsupported Guild target: ${role}/${profile}`);
  }
  return `${role}/${profile}` as GuildTarget;
}

export function isGuildTarget(value: unknown): value is GuildTarget {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  return (
    parts.length === 2 &&
    isGuildRole(parts[0]) &&
    isGuildProfile(parts[1]) &&
    GUILD_ROLE_PROFILES[parts[0]].includes(parts[1])
  );
}

export interface GuildRoleDefinition {
  readonly description: string;
  readonly tools: readonly string[];
}

export interface GuildProfileDefinition {
  readonly description: string;
  readonly expertise: string;
}

// git_read is the child-registered read-only git tool; shell access stays coder-only.
const CANONICAL_READ_ONLY_TOOLS = Object.freeze([
  'read',
  'grep',
  'find',
  'ls',
  'git_read',
] as const);
const CANONICAL_CODER_TOOLS = Object.freeze([
  'read',
  'grep',
  'find',
  'ls',
  'edit',
  'write',
  'bash',
] as const);
const CANONICAL_WRITER_TOOLS = Object.freeze([
  ...CANONICAL_READ_ONLY_TOOLS,
  'edit',
  'write',
] as const);

export const GUILD_ROLE_DEFINITIONS = Object.freeze({
  explorer: Object.freeze({
    description:
      'Investigates repository evidence and reports scoped facts without changing the repository.',
    tools: CANONICAL_READ_ONLY_TOOLS,
  }),
  architect: Object.freeze({
    description:
      'Designs repository-grounded contracts, invariants, test plans, and implementation handoffs without changing the repository.',
    tools: CANONICAL_READ_ONLY_TOOLS,
  }),
  coder: Object.freeze({
    description: 'Implements the smallest approved repository change with tests and verification.',
    tools: CANONICAL_CODER_TOOLS,
  }),
  reviewer: Object.freeze({
    description:
      'Reviews repository changes with severity-ranked evidence and a clear verdict without changing the repository.',
    tools: CANONICAL_READ_ONLY_TOOLS,
  }),
  writer: Object.freeze({
    description:
      'Creates or revises scoped writing artifacts from a supplied brief and sources; supports only writer/general, without shell or web access.',
    tools: CANONICAL_WRITER_TOOLS,
  }),
} satisfies Record<GuildRole, GuildRoleDefinition>);

export const GUILD_PROFILE_DEFINITIONS = Object.freeze({
  general: Object.freeze({
    description:
      'Task-grounded general guidance; engineering expertise applies only when relevant.',
    expertise:
      'The supplied brief and evidence; cross-cutting software concerns when supported by repository context.',
  }),
  frontend: Object.freeze({
    description: 'Browser and user-interface engineering guidance.',
    expertise: 'Components, state, rendering, accessibility, performance, and browser boundaries.',
  }),
  angular: Object.freeze({
    description: 'Angular application engineering guidance.',
    expertise:
      'Angular components, templates, dependency injection, reactivity, forms, and testing.',
  }),
  vue: Object.freeze({
    description: 'Vue application engineering guidance.',
    expertise:
      'Vue single-file components, templates, reactivity, composables, routing, stores, and testing.',
  }),
  svelte: Object.freeze({
    description: 'Svelte and SvelteKit application engineering guidance.',
    expertise:
      'Svelte components, reactivity, stores, SvelteKit routing and data loading, rendering, and testing.',
  }),
  typescript: Object.freeze({
    description: 'TypeScript and JavaScript engineering guidance.',
    expertise:
      'Type modeling, runtime boundaries, modules, packages, asynchronous behavior, and framework integration.',
  }),
  dotnet: Object.freeze({
    description: '.NET and C# engineering guidance.',
    expertise:
      'Runtime and project boundaries, dependency injection, persistence, asynchronous behavior, and testing.',
  }),
  rust: Object.freeze({
    description: 'Rust engineering guidance.',
    expertise:
      'Ownership, APIs, errors, concurrency, Cargo features, unsafe boundaries, and testing.',
  }),
  go: Object.freeze({
    description: 'Go engineering guidance.',
    expertise:
      'Modules, packages, APIs, errors, concurrency, resource ownership, testing, and conditional domain modeling.',
  }),
} satisfies Record<GuildProfile, GuildProfileDefinition>);

export const GUILD_MEMBER_ALIASES = Object.freeze({
  'dotnet-architect': 'architect/dotnet',
  'frontend-architect': 'architect/frontend',
  'typescript-architect': 'architect/typescript',
  'rust-architect': 'architect/rust',
  'csharp-coder': 'coder/dotnet',
  'angular-coder': 'coder/angular',
  'typescript-coder': 'coder/typescript',
  'rust-coder': 'coder/rust',
  'code-reviewer': 'reviewer/general',
} as const satisfies Record<string, GuildTarget>);

export type GuildMemberAlias = keyof typeof GUILD_MEMBER_ALIASES;

export function isGuildMemberAlias(value: unknown): value is GuildMemberAlias {
  return typeof value === 'string' && Object.hasOwn(GUILD_MEMBER_ALIASES, value);
}

export function resolveGuildTarget(value: unknown): GuildTarget | undefined {
  if (isGuildTarget(value)) return value;
  return isGuildMemberAlias(value) ? GUILD_MEMBER_ALIASES[value] : undefined;
}
