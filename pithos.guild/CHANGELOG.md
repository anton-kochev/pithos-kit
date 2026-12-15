# Changelog

## 0.19.0

### Added

- `vue` and `svelte` profiles for every engineering role. Delegation tools build their profile list from the registered profiles.
- The inline panel marks run phases: running runs spin, and queued, waiting and stopping runs get their own markers. A Now row under each task shows the run's latest tool action.
- Run rows end with a right-aligned usage column: turns, output tokens and cost. Cost is marked "(sub)" for subscription models. Totals include compaction summaries.
- The Activity view shows why a child acts. Children write one short reason before each tool batch, and finished tools under it fold into a count line. When a child writes no text, the title of its reasoning summary is used.
- Readable reasoning is stored and shown under Reasoning in Tab details. Signatures and redacted or encrypted reasoning are still never stored or shown.

### Changed

- `guild_start` and `guild_handover` tell the parent to pick the profile from the files a task will change and to split cross-stack work. Stack profiles flag out-of-stack assignments in their report.
- The expanded session is a section of the panel with an `Activity` rule that shows `live` or how many lines are below. Steps are spaced and marked, settled tools are muted, and paths show relative to the parent's working directory.

### Fixed

- Up and Down in the panel move one row per key press in terminals that report key releases.

## 0.18.1

### Changed

- The README lists Pi 1.10.0 as a verified Pithos runtime overlay, with its probe result. Guild code is unchanged.

## 0.18.0

### Changed

- Reviewers block only on findings the changed code can reach today; hypothetical races, crashes, or misuse become residual risks. Each review states scope fit: whether the change's size is proportionate to the original requirement. Unrequested hardening is at most Low.
- Parent guidance caps review at two rounds per increment, then hands remaining findings to the user. It forbids editing files under active review and asks for user constraints quoted verbatim, separate from agent proposals.
- Child system prompts end with the user's five most recent typed messages, verbatim and marked as context rather than instructions. The list is kept in memory and starts empty after a reload.

## 0.17.0

### Breaking changes

- Transferred `/commit`, `create_commit(message, noVerify?)`, and the `conventional-commit` skill to Pithos's bundled local extension, including staging guidance, interactive confirmation, the direct commit guard, and commit-specific tests. Guild no longer registers or ships the confirmed commit workflow; standalone Guild users no longer receive this capability. Guild delegation, TDD, and delegation's Plan protection remain unchanged.

  Before switching to migrated Guild, ensure older Atlas installations that still own the commit resources have been upgraded or disabled, and upgrade Pithos to a build with the bundled local commit workflow **first**. Coordinate the rebuild/restart to avoid duplicate active owners. Old Pithos paired with migrated Guild has no confirmed commit workflow; keep a compatible Pithos/Guild pair when rolling back. This migration is separate from the historical Guild 0.3.0 / Atlas 0.6.0 cutover.

## 0.16.0

### Breaking changes

- Removed the direct `/guild-handover` slash command, including its interactive picker and `--json` syntax. Ask the main agent to delegate instead. The `guild_start` and `guild_handover` agent tools and `/guild` controls remain available under their existing host requirements.
- Replaced one-shot delegated required TDD with a phase-specific workflow. The old `{id: "tdd", policy: "required"}` practice and full-cycle report contract are no longer supported. Required-TDD assignments must specify `phase: "red"` or `phase: "green"`; GREEN must include the accepted RED run ID and check.

### Added

- Parent-owned TDD progression across both blocking and background delegation: one behavior, a fresh RED coder, parent verification, a fresh GREEN coder, then parent verification before the next behavior.
- The parent-only `guild_review_phase` tool accepts, requests changes to, or stops collected phase attempts. A RED acceptance permits a matching GREEN; a GREEN acceptance closes the behavior. Rejected phases can be retried with fresh workers. Review never launches another worker automatically.
- An explicit, bounded accepted check carries the named test, protected paths and sections, fixtures, editable stubs, command, working directory and configuration into GREEN. The accepted check and coder profile must match the approved RED.

### Changed

- RED workers stop at a meaningful failure, using only minimal declarations or throw-only stubs when needed to compile and run the named test. Compile-only RED is reserved for deliberate compile-time contracts. GREEN workers preserve the accepted test contract and may perform a small production refactor after passing.
- Parent guidance requires independent comparison of actual phase-start and final files, including pre-existing dirty work, and reproduction of the named check at both boundaries. Phase reports no longer imply that the whole behavior is complete.
- Phase authority belongs to the live parent scope. Notifications and stale identities cannot authorize progression; observable interruptions, Plan entry, and workspace/trust changes can revoke open phases. Invalidated background results can still be collected with their one-time usage attribution when observation ownership remains valid.

Local TDD and ordinary handovers without required TDD are unchanged. The role roster is unchanged. Guild enforces phase ordering and identity, not test quality or filesystem confinement; the parent remains responsible for verification and reconciliation. Background delegation still requires qualified host capabilities. The recorded installed-runtime qualification for the earlier releases has not been repeated for this TDD workflow.
