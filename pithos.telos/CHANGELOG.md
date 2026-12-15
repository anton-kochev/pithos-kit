# Changelog

## 0.9.0

- Show each task's comment count (`❝N`) after the dependency marker in the task list.

## 0.8.0

**Breaking:** Saved checklists now use JSON. Existing Markdown checklists stay on disk but are ignored; there is no automatic migration.

- Add append-only task comments in `/tasks` and `telos_tasks`, with timestamps and user or agent attribution.
- Guide agents to track progress on matching tasks and verify work before marking it complete.
- Use Plan 0.7.1 or later for guarded checklist reviews with this version.

## 0.7.0

### Added

- Optional guarded task review with Plan 0.7.0. During a publication review, the main agent can create missing `todo` tasks or update the title, notes, priority, or dependencies of unfinished tasks. Existing task status and completed or archived work are protected.
- Compare the reviewed checklist snapshot with the current session's tasks before committing a guarded change. Stale snapshots, revoked approval, and cancellation prevent the pending write.
- Notify Plan when a manual `/tasks` edit starts so stale review evidence is invalidated and the user can retry with the latest checklist.

Ordinary `/tasks` and `telos_tasks` behavior outside Plan review is unchanged.
