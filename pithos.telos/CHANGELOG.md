# Changelog

## 0.7.0

### Added

- Optional guarded task review with Plan 0.7.0. During a publication review, the main agent can create missing `todo` tasks or update the title, notes, priority, or dependencies of unfinished tasks. Existing task status and completed or archived work are protected.
- Compare the reviewed checklist snapshot with the current session's tasks before committing a guarded change. Stale snapshots, revoked approval, and cancellation prevent the pending write.
- Notify Plan when a manual `/tasks` edit starts so stale review evidence is invalidated and the user can retry with the latest checklist.

Ordinary `/tasks` and `telos_tasks` behavior outside Plan review is unchanged.
