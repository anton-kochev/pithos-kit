# pithos-kit

A monorepo of independently published Pi extensions, skills, prompts, themes, and package tooling for Pithos.

## Packages

- [`pithos.squiggle/`](./pithos.squiggle) — quietly polish grammar and spelling in user prompts. [![npm version](https://img.shields.io/npm/v/@pithos-kit/squiggle.svg)](https://www.npmjs.com/package/@pithos-kit/squiggle)
- [`pithos.echo/`](./pithos.echo) — read-only side-channel question asker for Pi sessions and project code. [![npm version](https://img.shields.io/npm/v/@pithos-kit/echo.svg)](https://www.npmjs.com/package/@pithos-kit/echo)
- [`pithos.answer/`](./pithos.answer) — extract questions from the last assistant response, answer them in an interactive TUI, and submit the answers. [![npm version](https://img.shields.io/npm/v/@pithos-kit/answer.svg)](https://www.npmjs.com/package/@pithos-kit/answer)
- [`pithos.telos/`](./pithos.telos) — session-owned task checklists with a live `/tasks` view, an agent tool, configurable refresh, and confirmed orphan cleanup. [![npm version](https://img.shields.io/npm/v/@pithos-kit/telos.svg)](https://www.npmjs.com/package/@pithos-kit/telos)
- [`pithos.aegis/`](./pithos.aegis) — protect Pi agent shell commands and file mutations with configurable rules. [![npm version](https://img.shields.io/npm/v/@pithos-kit/aegis.svg)](https://www.npmjs.com/package/@pithos-kit/aegis)
- [`pithos.compass/`](./pithos.compass) — stop runaway turns at a cost, call or change-size limit, and keep the user's own words through compaction. [![npm version](https://img.shields.io/npm/v/@pithos-kit/compass.svg)](https://www.npmjs.com/package/@pithos-kit/compass)
- [`pithos.guild/`](./pithos.guild) — bounded explorer, architect, coder, and reviewer handovers with reusable .NET, Angular, Vue, Svelte, TypeScript, Rust, Go, front-end, and general profiles plus repository-aware development guidance. [![npm version](https://img.shields.io/npm/v/@pithos-kit/guild.svg)](https://www.npmjs.com/package/@pithos-kit/guild)
- [`pithos.context-bar/`](./pithos.context-bar) — context-window composition above the editor and ChatGPT Codex or Google AI Ultra subscription usage in the footer. [![npm version](https://img.shields.io/npm/v/@pithos-kit/context-bar.svg)](https://www.npmjs.com/package/@pithos-kit/context-bar)
- [`pithos.clio/`](./pithos.clio) — documents committed work in the background: classifier-picked session knowledge, drafted doc updates, and separate `docs(clio):` commits you can review or undo.
- [`pithos.plan/`](./pithos.plan) — session-owned read-only planning with durable checkpoints, explicit lifecycle commands, and conflict-safe publication. [![npm version](https://img.shields.io/npm/v/@pithos-kit/plan.svg)](https://www.npmjs.com/package/@pithos-kit/plan)
- [`pithos.themes/`](./pithos.themes) — accessible Auric light and dark themes with automatic appearance switching. [![npm version](https://img.shields.io/npm/v/@pithos-kit/themes.svg)](https://www.npmjs.com/package/@pithos-kit/themes)
- [`pithos.translate/`](./pithos.translate) — translate ordinary interactive prompts into English and assistant prose manually or display-only. [![npm version](https://img.shields.io/npm/v/@pithos-kit/translate.svg)](https://www.npmjs.com/package/@pithos-kit/translate)
- [`pithos.web/`](./pithos.web) — host-backed public-web search (Brave or Keenable), direct Brave in standalone Pi, and bounded static HTML/text fetching, including trusted Plan-mode research. [![npm version](https://img.shields.io/npm/v/@pithos-kit/web.svg)](https://www.npmjs.com/package/@pithos-kit/web)
- [`pithos.atlas/`](./pithos.atlas) — name sessions, diagnose and configure Pithos, and manage guarded Pi runtime patches. [![npm version](https://img.shields.io/npm/v/@pithos-kit/atlas.svg)](https://www.npmjs.com/package/@pithos-kit/atlas)

## Install

Install one package:

```bash
pi install npm:@pithos-kit/atlas
pi install npm:@pithos-kit/squiggle
pi install npm:@pithos-kit/echo
pi install npm:@pithos-kit/answer
pi install npm:@pithos-kit/telos
pi install npm:@pithos-kit/aegis
pi install npm:@pithos-kit/compass
pi install npm:@pithos-kit/guild
pi install npm:@pithos-kit/context-bar
pi install npm:@pithos-kit/plan
pi install npm:@pithos-kit/themes
pi install npm:@pithos-kit/translate
pi install npm:@pithos-kit/web
```

Pin an exact version when reproducibility matters:

```bash
pi install npm:@pithos-kit/squiggle@0.7.1
```

In `.pithos`, Pi packages live under `pi.extensions`:

```yaml
pi:
  version: '1.0.0'
  extensions:
    '@pithos-kit/atlas': 'npm:0.11.3'
    '@pithos-kit/guild': 'npm:0.19.0'
    '@pithos-kit/plan': 'npm:0.8.0'
    '@pithos-kit/squiggle': 'npm:0.7.1'
    '@pithos-kit/translate': 'npm:3.3.1'
    '@pithos-kit/web': 'npm:0.4.0'
```

Host-backed search needs Web `0.4.0` or later and a Pithos launcher with host-search support. See the [Web setup guide](./pithos.web/README.md#pithos-host-owned-search).

Atlas can validate and interactively manage toolchain versions, `pi.version`, and `@pithos-kit/*` entries while preserving third-party configuration. Its changes describe a future rebuilt Pithos environment; they do not replace the active Pi process. Run `/pithos help` after installing it.

`@pithos-kit/skills` is retired. Its SRS prompt was removed and its TDD workflow now ships with Guild. Remove the retired package from global and project settings with `pi remove npm:@pithos-kit/skills` and `pi remove -l npm:@pithos-kit/skills`, use `/pithos config` to remove its `.pithos` pin, and check `pi list` for either that package or an earlier legacy Skills identity. Coordinate Guild and Atlas releases when upgrading across the historical Skills retirement cutover: Guild 0.3.0 owns TDD, which remains a Guild skill, and took ownership of Conventional Commit support at that time. Atlas 0.6.0 stopped bundling those resources; keep Atlas at that baseline or later (or disable older Atlas) to avoid duplicate ownership.

**One-time commit workflow migration (Guild 0.17.0).** Pithos's bundled local extension takes ownership of `/commit`, `create_commit(message, noVerify?)`, and the `conventional-commit` skill, including context-scoped staging, mandatory confirmation, and the direct commit guard. Migrated Guild no longer declares or registers these resources, so standalone Guild no longer supplies a confirmed commit workflow. Atlas's bundled companion catalog reflects this removal.

Before migrating, ensure any older Atlas that still owns commit resources has been upgraded or disabled. **Upgrade Pithos to a build with the bundled local commit workflow first**, then use migrated Guild. Coordinate the rebuild/restart so the local workflow is not loaded alongside the old Guild implementation. Old Pithos with migrated Guild has no confirmed commit workflow; when rolling back, restore a compatible Pithos/Guild pair.

Pi can hide or expose the Guild TDD skill without another extension. Run `pi config` for global settings or `pi config -l` for a project override, toggle the `tdd` skill, then run `/reload` in an active Pi session. Disabling the resource removes its model-visible description and native command after reload. When TDD is enabled, `enableSkillCommands` controls command registration and autocomplete; only disabling the resource makes the skill invisible to the agent. Instructions already expanded into conversation history remain unless you start a new session or branch from before the invocation.

Packages require Pi `>=1.0.0` unless their manifests specify a newer minimum. Clio requires Pi `>=1.0.3`, which also provides the classification API it uses. Package metadata and Pi peer dependencies declare matching minimums; Atlas reports incompatible combinations rather than silently accepting them.

Clio runs in the background when the agent settles and the branch has new commits. It never needs a main-model turn. Prefer project-local installation (`pi install -l ./pithos.clio` from this checkout). A classifier picks the decisions, reasons and gotchas from the session. A worker model drafts doc updates. The classifier grades each one, and the good ones land as a separate `docs(clio):` commit. Anything it is unsure about waits for `/clio review`. Clio never pushes, amends or touches files other than its own doc changes. See [`pithos.clio/README.md`](./pithos.clio/README.md) for commands, configuration and what is sent where.

## Classifiers

[`pithos.clio/`](./pithos.clio) and [`pithos.translate/`](./pithos.translate) (optional input `englishCheck`) use Pi's classification API (`Pi >=1.0.3`). Both accept any Pi-registered classifier as `provider/model-id`, including nested IDs such as `openrouter/typesafe/jev-1.14`.

- **OpenAI:** `openai/gpt-6-luna` via OpenAI's Decisions API. Requires an OpenAI Platform API key (`Decisions → Write` if restricted), not a ChatGPT OAuth login; your `openai-codex` subscription login can stay separate. See [OpenAI Decisions setup](./pithos.translate/README.md#openai-decisions-setup).
- **Non-OpenAI hosted providers:** Pi includes decision models through `openrouter`, `vercel-ai-gateway`, `cloudflare-workers-ai`, `baseten`, `typesafe`, `opencode`, `opencode-go`, `github-copilot`, and `radius` (covering models such as TypeSafe Jev, Cloudflare Clef, Google `gemini-decision-1` via aggregators, Perplexity Decider, and Microsoft Decision).
- **Local (`llama.cpp`):** A local `llama.cpp` router exposes both native decision GGUF models (via `/v1/systemone`) and loaded chat models (via next-token probabilities) as Pi classifiers.
- **Custom providers:** Extensions can register additional classifiers with `pi.registerProvider()`.
- **Not exposed directly:** Pi's built-in `google` and `anthropic` providers do not expose a classifier API (`gemini-decision-1` is currently available through aggregators such as `openrouter`, and Anthropic has no dedicated decision API).

See [`pithos.clio/README.md`](./pithos.clio/README.md) and [`pithos.translate/README.md`](./pithos.translate/README.md) for package-specific configuration and fallback behavior.

## Diagnostics logging

Pithos Kit runtime extensions support opt-in JSON Lines diagnostics. Logging is disabled by default. Enable per-package logs while debugging with:

```bash
PITHOS_LOG_LEVEL=info PITHOS_LOG_DIR=.pi/logs pi
PITHOS_LOG_LEVEL=debug PITHOS_LOG_DIR=.pi/logs pi
```

Use one combined file instead with:

```bash
PITHOS_LOG_LEVEL=debug PITHOS_LOG_FILE=.pi/pithos-kit.jsonl pi
```

`info` records high-level lifecycle, command/tool completion, and token/spend benchmarking fields where available. `debug` adds diagnostic breadcrumbs. Log records are best-effort, bounded, and redact secret-like fields, but may still include project paths and operational metadata; disable logging and delete `.pi/logs` after diagnosis if needed.

Model-backed extensions log token and spend numbers when the underlying model response or extension already exposes them. These values are provider-dependent and may be absent.

## Package-local help

Atlas documents its own command with `/pithos help`. Every other public package command documents itself with `--help` or `-h`, for example:

```text
/ask --help
/tasks --help
/guild --help
/plan --help
```

## Local development

From a checkout of this repository:

```bash
pi install -l ./pithos.squiggle
pi install -l ./pithos.echo
pi install -l ./pithos.answer
pi install -l ./pithos.telos
pi install -l ./pithos.aegis
pi install -l ./pithos.compass
pi install -l ./pithos.guild
pi install -l ./pithos.context-bar
pi install -l ./pithos.plan
pi install -l ./pithos.clio
pi install -l ./pithos.themes
pi install -l ./pithos.translate
pi install -l ./pithos.web
pi install -l ./pithos.atlas
```

Each dotted subdirectory has its own `package.json` and is published as a standalone npm package with a short name under `@pithos-kit`.

Approval prompts (`aegis`, `compass`, `plan`, `atlas`) and post-async question forms (`answer`) pass Pi's OSC 7501 blocked-status options (`{ blockedKind: 'permission' }` on `ctx.ui.select()` and `{ blocked: { kind, message } }` on `ctx.ui.custom()`) so compatible terminals distinguish permission prompts from generic questions and do not report custom dialogs as idle. Pass these options through a cast or narrow adapter to keep typechecking compatible with Pi 0.83 types.

### Formatting

Run `npm ci` at the repository root to install the shared Prettier and Lefthook dependencies. Run `npm run format:check` to check formatting without writing changes, or `npm run format` to rewrite files. Run either command from the root for the whole checkout or from a `pithos.*` directory to limit it to that package.

The Lefthook pre-commit hook formats and re-stages files rather than just checking them. Format files before partially staging them or approving a commit in Pi's `/commit` workflow: hook-time edits can pull unstaged changes into the commit or make the committed tree differ from the approved one.

Keep Prettier configuration at the root rather than adding package-local configs. Package scripts use the root ignore files, so lockfiles, generated Atlas files, and upstream snapshot fixtures stay out of formatting runs. The root `.editorconfig` gives compatible editors matching indentation defaults and preserves trailing spaces in Markdown, where they can mark hard line breaks.

## Local Pi patches

Repo-local helper scripts for local Pi install patches live in [`scripts/pi-patches/`](./scripts/pi-patches). These changes survive restarts but may be overwritten by a Pi package update.

```bash
scripts/pi-patches/suppress-prompt-template-display.mjs
```

## Release

When bumping a package version, also update its pinned version in `test/package-identities.test.mjs` and its package README's `.pithos` version example, and regenerate the Atlas catalog with `npm run catalog:generate` from the repository root. The root package-identity test asserts that these match the package manifests; include that test in release validation, not just the package-local suite. Translate also asserts its exact manifest version in `pithos.translate/test/package.test.ts`; update that expectation when bumping Translate.

Packages release independently using the `pithos-kit.<name>-v` tag namespace:

```bash
cd pithos.squiggle
npm version patch --tag-version-prefix="pithos-kit.squiggle-v"
git push --follow-tags
```

| Package directory    | npm package               | Tag prefix                 | Workflow                         |
| -------------------- | ------------------------- | -------------------------- | -------------------------------- |
| `pithos.squiggle`    | `@pithos-kit/squiggle`    | `pithos-kit.squiggle-v`    | `publish-pithos.squiggle.yml`    |
| `pithos.echo`        | `@pithos-kit/echo`        | `pithos-kit.echo-v`        | `publish-pithos.echo.yml`        |
| `pithos.answer`      | `@pithos-kit/answer`      | `pithos-kit.answer-v`      | `publish-pithos.answer.yml`      |
| `pithos.telos`       | `@pithos-kit/telos`       | `pithos-kit.telos-v`       | `publish-pithos.telos.yml`       |
| `pithos.aegis`       | `@pithos-kit/aegis`       | `pithos-kit.aegis-v`       | `publish-pithos.aegis.yml`       |
| `pithos.compass`     | `@pithos-kit/compass`     | `pithos-kit.compass-v`     | `publish-pithos.compass.yml`     |
| `pithos.guild`       | `@pithos-kit/guild`       | `pithos-kit.guild-v`       | `publish-pithos.guild.yml`       |
| `pithos.context-bar` | `@pithos-kit/context-bar` | `pithos-kit.context-bar-v` | `publish-pithos.context-bar.yml` |
| `pithos.plan`        | `@pithos-kit/plan`        | `pithos-kit.plan-v`        | `publish-pithos.plan.yml`        |
| `pithos.clio`        | `@pithos-kit/clio`        | `pithos-kit.clio-v`        | `publish-pithos.clio.yml`        |
| `pithos.themes`      | `@pithos-kit/themes`      | `pithos-kit.themes-v`      | `publish-pithos.themes.yml`      |
| `pithos.translate`   | `@pithos-kit/translate`   | `pithos-kit.translate-v`   | `publish-pithos.translate.yml`   |
| `pithos.web`         | `@pithos-kit/web`         | `pithos-kit.web-v`         | `publish-pithos.web.yml`         |
| `pithos.atlas`       | `@pithos-kit/atlas`       | `pithos-kit.atlas-v`       | `publish-pithos.atlas.yml`       |

The workflows publish through npm trusted publishing and OIDC. The completed Skills retirement baseline is Guild 0.3.0 with Atlas 0.6.0 or later; see [`CUTOVER.md`](./CUTOVER.md) for the administrative history.
