# Repository instructions

## Repository structure

- This is an npm monorepo of independently published `@pithos-kit/*` Pi packages.
- Each `pithos.*` directory is a standalone package with its own `package.json`, tests, dependencies, compatibility requirements, and release workflow.
- This is not an npm workspace. Run package commands from the affected package directory.
- The root package provides repository-wide metadata checks and Atlas catalog generation; root `npm test` does not run every package's tests.
- Consult the affected package's `package.json`, `README.md`, `tsconfig.json`, and release workflow before changing it.

## Development

- Use npm. Use `npm ci` when the affected package has a lockfile.
- Release workflows use Node.js 24, but package manifests remain authoritative for published compatibility.
- Packages use ESM. Preserve explicit `.ts` import extensions where already used.
- Follow the nearest `tsconfig.json`; there is no shared root TypeScript configuration.
- Prettier is configured at the repository root (`.prettierrc.json`, `.prettierignore`, and `.editorconfig`) and inherited by all `pithos.*` packages. Run `npm run format` or `npm run format:check` from the root (or inside a package after `npm ci` at root). Lefthook (`lefthook.yml`) runs Prettier with `stage_fixed: true` on staged files in `pre-commit`. There is no repository-wide lint, build, or type-check command.
- Do not discard or overwrite unrelated working-tree changes.

## Working approach

- Work on fixes and new functionality in a separate branch created from `main` by default (e.g., `fix/<name>`, `feat/<name>`) unless already on an active branch for that same task. Check for uncommitted changes before switching branches so unrelated edits are not carried over.
- Follow TDD by default where it makes sense, especially for new behavior and bug fixes: write a focused failing test, implement the smallest change that passes it, then refactor. Use judgment for changes where a test-first approach adds little value, such as documentation, metadata, or purely mechanical edits.
- Use sound judgment when delegating to subagents. Default to delegating non-trivial implementation (new features, multi-file fixes, or parallel/isolated work) to `coder/*`, and keep straightforward or small surgical edits local when delegation would add unnecessary overhead. Default to delegating code review for features and fixes to `reviewer/*` with an adversarial lens—actively challenging assumptions, edge cases, and failure modes—before committing (skipping only trivial docs or formatting edits). You remain responsible for the final result, not the subagent: review, integrate, and verify delegated work before treating it as complete.
- Never leave users waiting silently for operations that take noticeable time (API requests, background tasks, translation, file processing, etc.). In both agent communication and extensions built here, communicate what is happening at the start and provide visible feedback while the operation runs. When exact progress is unknown, use indeterminate progress (a spinner or useful status updates) rather than fabricated percentages. Keep updates proportionate and avoid repetitive noise. Report completion, failure, or cancellation and clear the progress state.

## Validation

For each changed package:

```bash
cd pithos.<name>
npm test
npm run typecheck   # only when defined
npm pack --dry-run  # when package metadata or published contents change
```

From the repository root:

```bash
npm test
```

- Root tests validate package identities, metadata, release workflows, lockfile roots, READMEs, and the generated Atlas catalog.
- Use package scripts instead of reconstructing their underlying test commands manually.

## Metadata and generated files

- `pithos.atlas/src/generated/catalog.json` is generated from package manifests.
- After changing package identity, version, description, `pi`, or `pithosKit` metadata, run:

```bash
npm run catalog:generate
npm test
```

- Do not manually edit generated `.pithos.d/` contents.
- Treat `.pi/`, `node_modules/`, `dist/`, logs, and exported session files as local artifacts unless a task explicitly targets them.

## Releases and external changes

- Packages version and release independently through package-specific tags and GitHub workflows.
- Do not change versions, create tags, publish packages, or rewrite release history unless explicitly requested.
- Do not run scripts under `scripts/pi-patches/` unless explicitly requested; they modify the installed Pi runtime outside this repository.
- Treat historical sections of `CUTOVER.md` as records, not current release instructions.

## Package-specific instructions

- Add nested `AGENTS.md` files only for stable package-specific architecture, compatibility constraints, generated assets, or additional validation.
- Nested instructions should complement these repository-wide rules rather than duplicate them.
