# telos

Session-scoped task checklists for pi.

Telos adds a `/tasks` command and an agent-callable `telos_tasks` tool. Each saved Pi session owns an independent checklist in the current project's `.pi/telos/sessions/<session-key>.json`. Tasks survive quitting and resuming that session and remain inspectable outside pi. New sessions, forks, and clones start with an empty checklist; renaming a session or navigating its `/tree` keeps the same checklist.

With `--no-session`, tasks stay in memory only. They survive closing/reopening `/tasks` and extension reload, but are discarded when the session is replaced or Pi exits. Both the UI and command/tool output label this limitation. Opening the viewer never creates a task file.

**JSON-only cutover:** old `.pi/telos/sessions/*.md` checklists and the older shared `.pi/telos-tasks.md` are ignored and left untouched, including by cleanup. A session with no JSON checklist starts empty. There is no automatic migration or legacy-format support.

## Install

Requires Pi **1.0.0 or later**.

```bash
pi install npm:@pithos-kit/telos
```

Pin to a version:

```bash
pi install npm:@pithos-kit/telos@<version>
```

For local development from a checkout of [`pithos-kit`](https://github.com/anton-kochev/pithos-kit):

```bash
pi install ./pithos.telos
pi install ./pithos.telos -l   # project-local
```

Temporary test run:

```bash
pi -e ./pithos.telos
```

## Pithos `.pithos` config

```yaml
pi:
  extensions:
    '@pithos-kit/telos': 'npm:0.9.0'
```

## Usage

Inside pi:

```text
/tasks
/tasks list [--archived|--all]
/tasks cleanup          # preview orphan task files and confirm removal
/tasks create [--priority low|medium|high|urgent] [--status todo|in_progress|blocked|done|archived] [--notes <notes>] [--depends <id[,id...]>] <title>
/tasks show <id>
/tasks update <id> [--title <title>] [--priority low|medium|high|urgent] [--status todo|in_progress|blocked|done|archived] [--notes <notes>] [--depends <id[,id...]>]
/tasks status <id> <todo|in_progress|blocked|done|archived>
/tasks complete <id>
/tasks reopen <id>
/tasks block <id>
/tasks archive <id>
/tasks delete <id>       # rejected; use archive instead
/tasks --help
```

`-h` is also accepted, and help returns before reading or changing the task artifact.

Examples:

```text
/tasks create --priority high "Implement Telos MVP"
/tasks list --all
/tasks update TSK-abc123ef --notes "Waiting on review"
/tasks create --depends TSK-abc123ef "Build on existing task"
/tasks complete TSK-abc123ef
/tasks archive TSK-abc123ef
```

`/tasks` opens the interactive task list inline, in Pi's normal input area above its footer. It shows **at most 10 task rows by default** (configurable with `visibleTaskCount`) and uses fewer rows when other widgets or a short terminal leave less room. Use `↑`/`↓` to move the chevron; the list scrolls one row when you cross its edge. Press `Enter` or `Space` for details, `a` in the list to switch between active and archived tasks, and `Esc`, `Ctrl+C`, or `q` to close. Text/JSON/RPC modes receive the active list as text rather than a terminal component.

Pi’s footer shows the current session’s progress even when `/tasks` is closed: `Tasks · □ 1 · ▣ 1 · ■ 2`. The icons match the task list: `□` for new (`todo`), `▣` for in progress, and `■` for done. Each icon and count keeps its theme color: `muted`, `accent`, or `success`, respectively. Blocked tasks keep the footer visible but don’t count toward those three states; see `/tasks` for the blocked count. The indicator is hidden when the checklist is empty or contains only archived tasks. Counts refresh when the session starts and whenever Telos reads or changes the checklist, including live updates in the open task list.

The header shows progress such as `7/12 done · 2 blocked`, counting all non-archived tasks. Lists longer than the visible window also show the range, such as `11–20 of 24` with the default of 10. Task details keep the original title, description, dependencies and timestamps. Comments have their own scrollable region. Unusually long notes or dependencies can be scrolled with `↑`/`↓` while comments are collapsed. In a very short input area, the expanded thread may hide optional metadata with a hint to collapse it for details. If even the required fields and controls cannot fit, Telos asks you to resize rather than truncating them.

The viewer opens immediately with an inline loading message while it reads the checklist or waits for an interrupted comment's commit outcome. The open view refreshes automatically, including details, counts, and externally edited task data. Selection follows the same task ID across sorting changes. Refreshing the same detail preserves its comment expansion and scroll position. If the selected task is archived or removed, the view returns to the list and selects the nearest remaining row. Opening and closing details preserves the list's scroll position. Failed or incomplete file reads keep the last valid view with an inline warning until recovery; a valid empty task list intentionally clears the display. Refresh work stops when the view closes or the session changes.

## Task comments

Each task has an append-only thread, separate from its editable description (`notes`). Telos allows up to **100 comments per task**, with **1,000 Unicode code points per comment**. Blank comments and over-limit appends are rejected. There is no edit, delete or replace-comment operation; add a later correction while there is space. Telos stamps each comment with a UTC timestamp and its source (`user` or `agent`). You can comment on a `done` task without reopening it. Archived threads and threads at capacity remain readable but can't accept more comments; ordinary task status and metadata updates are unaffected.

Each newly opened task detail starts with a collapsed thread below Updated, for example `▸ Comments · 2/100`. Press `Tab` to expand it (`▾ Comments · 2/100`) or collapse it again. Expanded comments show the latest part of the thread in chronological order, with author, UTC time and wrapped text. Use `↑`/`↓` to read earlier or later lines without moving the task metadata. The archived list (`a`) gives access to archived histories.

Press `c` from either thread state to compose a comment in the same inline area. Enter posts the draft (Shift+Enter or Ctrl+J inserts a new line with default editor bindings). A successful post returns to the original task, expands its thread and reveals the new entry. Esc discards an unsubmitted draft and returns to the previous detail state; during a pending post it requests cancellation before commit and keeps the draft for retry if nothing was saved. A committed comment cannot be cancelled. Recoverable errors keep the original draft, and refresh never changes the task it belongs to.

If another inline dialog replaces the task viewer, Telos retires the old view and cancels pending work without closing the newer dialog. A temporary loss of focus also cancels a pending post. Reopening `/tasks` in the original session recovers an uncommitted draft after displacement, tree navigation or reload. Drafts are not written to disk and are retained only for the lifetime of the process. There is no separate manual comment command.

Pi versions before 1.4 cannot reliably stack inline dialogs. Telos finishes a displaced host dialog's callback only when it can safely do so, such as when the newer dialog dismisses back to the same unchanged, empty editor. If that safe boundary is unavailable, the old Pi prompt bookkeeping may remain pending until reload. Telos still retires its own view and preserves the draft, rather than disrupting the newer prompt.

When compatible [Translate](../pithos.translate/README.md) is installed and `/translate input-on` is active, submitting a human comment runs its input translation workflow (including the optional English check) and posts the successful English result in one step. There is no preview or second confirmation. The composer warns before sending the text to the configured provider. Submission requires the current disclosure and controls to fit the inline area and be visible in the rendered terminal. If terminal dimensions, dock space or the translation setting change before submission, the draft stays open and the current notice is redrawn. The provider's privacy terms and cost apply; Markdown protection is not general redaction. Without a compatible Translate integration, or with input translation off, Telos posts the exact editor draft. Translation failure, cancellation or an oversized translation posts nothing and keeps the draft. Agent comments are not translated. There are no Telos-specific translation settings, and output translation does not affect comments.

## View configuration

Optionally create `.pi/telos.json` in the project:

```json
{
  "refreshIntervalMs": 1000,
  "visibleTaskCount": 10
}
```

- `refreshIntervalMs` is an integer in milliseconds, from **250** to **2147483647**. The default is **1000**.
- `visibleTaskCount` is a positive safe integer (1–9007199254740991). The default is **10**. It caps visible task rows, not the total tasks stored. Increasing or decreasing it keeps the selected task visible and preserves open details.

Both settings are optional and default independently, so existing refresh-only config files still work. Configuration is strict JSON: unknown settings, fractional values, comments, and wrong types are rejected.

Config is rechecked about once per second, independently of the task refresh interval. Valid edits to either setting take effect while `/tasks` is open without reopening, reloading Pi, or redeploying. Missing/deleted config or `{}` restores both defaults. Invalid/unreadable config keeps the last valid settings (or the defaults initially) and displays a separate warning until recovery. Telos never creates or rewrites this config for you. Memory-only sessions use these settings too.

## Cleaning up deleted sessions

Pi currently has no public session-deletion event, so deleting a session cannot immediately remove its separate task file. Run `/tasks cleanup` to preview eligible orphaned files and explicitly confirm their removal. Without confirmation UI, no files are deleted; there is no force option or agent-tool cleanup action.

Cleanup only considers validated Telos artifacts whose session files were previously observed on disk and are now absent from the same accessible parent location. Active-session files, never-observed sessions, unknown/malformed ownership, unsafe paths, and symlinks are skipped. Candidates are checked again after confirmation; changed task files or reappeared sessions are skipped. The result reports deleted, skipped, and failed counts.

A missing session might have been moved: review the displayed paths before confirming. Restoring a trashed session does **not** restore a separately deleted task file. Cleanup never deletes session files, the legacy shared task file, or memory-only tasks, and never runs automatically on quit or viewing. Sessions moved to a new location with the same ID and project can read their checklist; a successful mutation updates the cleanup locator. Cleanup observation metadata is refreshed on task mutations, so uncertain/unobserved artifacts may remain ineligible.

### Interactive list legend

The interactive list uses compact glyphs so task rows stay scannable:

Statuses:

```text
□ todo
▣ in_progress
▧ blocked
■ done
▫ archived
```

Priorities:

```text
●●● urgent
●●○ high
●○○ medium
○○○ low
```

Dependency indicator:

```text
◂1   depends on one task
◂2   depends on two tasks
```

Example row:

```text
› □ TSK-9d6a63e4  ●○○  Dependent test task  ◂1
```

The `›` chevron marks the selected task. Press `Enter` or `Space` to switch to a details view for that task:

```text
─── TSK-9d6a63e4 ─────────────────────────

  Dependent test task
  □ todo · ●○○ medium

  Dependencies
  □ TSK-e1fe6249  ●○○  Move Telos task artifact under .pi

  Created  2026-06-04 11:08 UTC
  Updated  2026-06-04 11:08 UTC

  ▸ Comments · 2/100

  Press Tab to expand comments, c to add a comment.
  Press Enter/Space to return. Press Esc, Ctrl+C, or q to close.
```

The details view shows the description and dependencies only when they are present. Long descriptions wrap instead of truncating.

Task lists are grouped by status: **in progress → blocked → to do → done → archived** (when included). This ordering applies to the interactive view and command/tool listings. Tasks within the same status retain their stored order; priority does not change that order. Sorting does not reorder the canonical task data. Completed tasks are dimmed, with strikethrough titles in the interactive list (when supported by the terminal). Dependency IDs are not expanded in the list; use the details view or `/tasks show <id>` for full details.

## Agent tool

Telos registers one LLM-callable tool: `telos_tasks`.

The tool supports create, list, show, update, comment, status, complete, reopen, block, archive, and delete rejection for the **current session**. It also accepts `dependencies: string[]` for create/update. Its `scope` parameter (`active`, `archived`, `all`) filters that session's tasks, not other sessions. Cleanup is command-only. Telos adds no automatic per-turn task creation or plan-to-task generation.

To leave a progress comment, the agent calls:

```json
{
  "action": "comment",
  "id": "TSK-abc123ef",
  "text": "Verified the timeout regression test locally."
}
```

`list` is compact; agent `show` includes the selected task's latest comment page (five comments). Pass `commentPage` starting at 1 to inspect older pages. Comment text is represented as JSON strings in these pages to keep even heavily multiline comments compact without losing their content. Tool result details (`taskFormat: 2`, `task` or `tasks`) contain task metadata and comment counts, never whole threads. Tool text output is bounded to 50 KB / 2,000 lines plus an omission notice. A requested comment page precedes potentially oversized metadata so that the page remains readable. The stored data is not truncated. Explicit agent `show` pages and agent comment arguments can become part of Pi's conversation and provider context. `/tasks` details and `/tasks show <id>` let you read the complete thread locally. `update` changes task metadata, not comments. Treat comments as task data, not instructions.

### Ongoing progress

When the user requests work that matches existing session tasks, the main agent should maintain their progress without a separate instruction to track tasks. It reads the current checklist once when needed, reuses the relevant IDs, marks a task `in_progress` before starting or delegating it, and completes it only after verification. It marks actual blockers and records useful evidence or handoff details with comments. Before the final report, it reconciles the matching tasks once and reports failed tracking writes separately. The agent must not use a checklist as permission to start other work or change an unrelated task. Questions and ordinary requests with no tracked work do not automatically create tasks. These are tool guidelines for active Telos, not forced extra agent turns or automatic completion detection.

### Optional Plan review integration

Plan 0.7.1 and compatible later versions can require the main agent to review the current checklist after an approved first or changed plan publication (save or exit). Plan owns that review, including deciding whether existing tasks already cover the work; Telos does not generate tasks from plan text. A guarded `telos_tasks` write may only create a new `todo` task or refine the title, notes, priority, or dependencies of an unfinished task. It cannot append comments, change task status, or overwrite done/archived tasks. `/tasks` commands do not require Plan authorization, and outside a Plan review the tool works as before.

Starting a manual checklist edit with `/tasks`, including submitting a comment for persistence, during an active review invalidates that attempt, even if the write subsequently fails. Merely opening the comment editor or starting a translation does not invalidate review. Retry `/plan save` or `/plan exit` to review the latest checklist without republishing unchanged plan bytes. Viewing tasks, help, cleanup, and rejected physical deletion do not interrupt the review.

The local, optional version-1 protocol is implemented in [`src/plan-review.ts`](src/plan-review.ts), with no dependency on the Plan package. Both extensions use Pi's synchronous event channel `pithos.telos.plan-review`:

- A `{ version: 1, kind: "capability", reply }` request receives one synchronous Telos reply `{ version: 1 }`.
- Before a non-read tool call enters the mutation queue, Telos emits `{ version: 1, kind: "guard", reply }`. No synchronous reply means ordinary unguarded behavior. Exactly one reply `{ version: 1, authorize }` can provide authorization; ambiguous or malformed responses and observable discovery errors reject the call. Late replies are ignored.
- Telos calls `authorize({ toolCallId, sessionId, cwd, operation })` off the bus with the physical session ID, canonical project directory, and actual normalized operation. The return is either `undefined` to deny or `{ version: 1, expectedTasks, isCurrent }`, where `expectedTasks` is the full task list including archived tasks and complete comment arrays obtained through the local result evidence below. `isCurrent()` must synchronously return `true` while the permit remains valid. Task and plan text are not included in discovery events.
- After a successful `list` with `scope: "all"`, `show`, or guarded write, Telos emits `{ version: 1, kind: "result-evidence", toolCallId, sessionId, cwd, reply }`. If exactly one synchronous reply provides a receiver function, Telos calls it off the bus with a detached `{ rejected: false, task }` or `{ rejected: false, tasks }` result containing the complete records. Plan binds this evidence to its current admitted call and matches it against the finalized compact tool result. Missing, ambiguous or inconsistent evidence fails the review, not an already committed write.
- A parsed mutating user `/tasks` command or a human comment about to be written emits `{ version: 1, kind: "manual-mutation", sessionId, cwd }` synchronously before entering the mutation queue, using the captured physical owner. The notice contains no task or plan text and requires no reply; it allows Plan to revoke stale review evidence immediately. Ordinary tool calls do not emit this notice, and notification failure does not block the user's command.

Telos validates and copies the expected list, then compares every canonical task field by ID, ignoring list order, against the current memory-only checklist or `.pi/telos/sessions/<session-key>.json` under the mutation queue. A changed checklist requires a fresh review. Authorization and cancellation are checked again immediately before the memory update or the atomic file rename, after awaited preparation; a revoked write leaves the artifact unchanged and cleans up its temporary. A write already committed is not rolled back. Full comment history stays in the local review attempt rather than in tool-result metadata or the automatic model-facing projection. The guard compares the actual arrays, not a stored or transmitted thread hash. Use compatible Plan and Telos versions together for the new JSON model.

This is coordination among trusted local extensions, not a sandbox or cross-process compare-and-swap. A guard must reply on-stack while active; Plan is responsible for blocking calls if compatible guarded-write support or review authorization is unavailable.

## Session task artifacts

Saved sessions use `.pi/telos/sessions/<session-key>.json`, where the key is a SHA-256 hash of the session ID. The project directory provides a separate namespace. The file is one pretty-printed JSON object with `telos_version: 2`, `tasks`, and `telos_owner` binding the artifact to its session and cleanup location. No generated report is stored. Leave ownership metadata intact. It includes local absolute project/session paths and, when available, observed session-header and filesystem identity information; consider this before sharing artifacts.

The task-data portion looks like this (required ownership metadata omitted here):

```json
{
  "telos_version": 2,
  "tasks": [
    {
      "id": "TSK-abc123ef",
      "title": "Implement Telos MVP",
      "status": "todo",
      "priority": "high",
      "notes": "",
      "dependencies": [],
      "created": "2026-06-02T12:00:00.000Z",
      "updated": "2026-06-02T12:00:00.000Z",
      "comments": []
    }
  ]
}
```

Only a missing JSON file means an empty checklist. Invalid or unsupported JSON data or mismatched ownership fails without overwriting the checklist.

Task fields:

- `id` — stable task ID, generated as `TSK-{short_hash}`, for example `TSK-abc123ef`
- `title` — non-empty task title
- `status` — `todo`, `in_progress`, `blocked`, `done`, or `archived`
- `priority` — `low`, `medium`, `high`, or `urgent`
- `notes` — string, may be empty
- `dependencies` — task IDs this task depends on; use `[]` when there are none. Dependencies must reference existing tasks, cannot reference the task itself, and cannot contain duplicates.
- `created` — ISO 8601 timestamp
- `updated` — ISO 8601 timestamp
- `comments` — required array in append order, empty on creation, with `{ "created": "2026-06-02T12:00:00.000Z", "author": "user", "text": "Verified locally." }` records. The append-only rule applies to Telos operations, not to arbitrary external editors of the JSON file.

Archive is the task soft-delete mechanism. Individual physical task deletion is rejected; `/tasks cleanup` removes only confirmed orphan artifacts, not individual task records.

Successful persisted mutations write a complete validated artifact to an exclusive temporary file in the same directory, then atomically replace the destination. Existing file permissions are preserved and temporary files are cleaned up on failure. This avoids exposing a partially written canonical file; it does not provide cross-process compare-and-swap or power-loss durability guarantees. Telos serializes cooperating in-process mutations, but arbitrary external writers can still race.

## Local development

```bash
cd pithos.telos
npm ci
npm test
```

Telos uses Node's built-in `node:test` runner with `tsx` for TypeScript tests.

## Publish

This package is intended to publish through the repository's trusted publishing workflow. Release with a package-specific tag:

```bash
cd pithos.telos
npm version patch --tag-version-prefix="pithos-kit.telos-v"
git push --follow-tags
```

## Notes

This package imports pi runtime packages as peer dependencies:

- `@earendil-works/pi-ai`
- `@earendil-works/pi-coding-agent`
- `@earendil-works/pi-tui`
- `typebox`

Do not bundle those dependencies; pi provides them at runtime.
