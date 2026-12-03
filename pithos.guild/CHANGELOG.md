# Changelog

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
