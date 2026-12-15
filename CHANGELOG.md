# Changelog

## Unreleased

### Breaking changes

- Telos now stores each saved session's checklist in a single JSON v2 file at `.pi/telos/sessions/<session-key>.json`. Previous `.md` checklists are ignored and left untouched, including by cleanup. A session without a JSON checklist starts empty; there is no migration or generated Markdown copy. Unsaved sessions remain memory-only.

### Added

- Guild adds `vue` and `svelte` profiles for every engineering role (37 role/profile pairs). Tool guidance builds its profile list from the registry, so new profiles appear without hand edits.
- The Guild panel marks each run by phase: running runs spin with pi's loader frames, queued runs show `○`, waiting `◐` and stopping `◌`. The spinner repaints only while a run is running. Under each task, a `Now:` row shows the run's current or latest tool action, such as `→ Reading src/a.ts.` or `✓ Searched file contents in src.`; queued runs and the run whose session is expanded get no `Now:` row.
- The Guild session Activity view says why, not just what. Each step opens with the child's own short reason, then folds its finished tools into one indented line such as `✓ Read 6 files · searched 4 times · ran 1 command`. Children are asked to write one sentence before each tool batch, leading with the reason rather than listing files. When a child writes none, the bold title of its reasoning summary is used instead. Failures, requests, unfinished tools and parent questions keep their own line, and Tab details shows full reasoning summaries under **Reasoning**. Reasoning signatures and redacted or encrypted reasoning are still never stored or shown.
- New package `@pithos-kit/compass`. It stops a turn that passes a cost, model-call, delegation, changed-line or new-file limit and asks whether to go on, and it keeps the user's own messages verbatim at the top of every compaction summary.
- Telos tasks have append-only comment threads, separate from editable notes. Each thread accepts up to 100 comments of 1,000 Unicode code points, with automatic UTC timestamps and user/agent attribution. Completed tasks accept comments; archived and full threads remain readable.
- The original inline `/tasks` list, detail layout and footer are preserved. Task details add `▸ Comments · n/100` below Updated, collapsed by default. Tab toggles `▾ Comments · n/100`, Up/Down scrolls the expanded thread independently of metadata, and `c` opens the inline comment composer. Successful posts reveal the new entry, while failed or interrupted posts retain their draft and original task. Agents can append comments through the existing `telos_tasks` tool and read individual comment pages, even when task metadata exceeds the tool's text budget.
- With compatible Translate and `/translate input-on`, submitting a human comment runs the configured English input workflow and posts the result in one step. Input off or absent Translate preserves the original draft. Posting requires the current disclosure and controls to fit and be visible in the painted inline area; early input, stale settings, resize or a covered notice cannot authorize posting. Failed or cancelled translation leaves the comment unposted and the draft available for retry.
- The expanded Guild session has a cleaner layout. It is a section of the panel instead of a box inside it, with blank rows around the log and between steps. Each step's reason is marked `●` and its tools sit under a `⎿`. The `Activity` rule shows `live`, or `↓ N lines below` while you're scrolled up; scrolling back to the bottom resumes live. The header hides zero counts and, while a session is open, the parent-continuation status. Key hints show once. Paths show relative to the working directory, or as `~/…`.
- Guild run rows show usage on the right: `↻ 10 • ↓ 184k tokens · $0.42` for turns, output tokens (matching pi's footer `↓`) and provider cost. The words `N turns` are replaced by `↻ N`. Cost shows only above zero and is marked `(sub)` for subscription models, as in pi's footer; queued runs show no usage, and narrow panels shed the column in steps before cutting the run's text. Child usage now includes compaction summaries, and a finished reply always reaches the panel even inside the 100 ms update throttle.

### Changed

- Plan briefs split Constraints into the user's quoted words and agent proposals, and add Simplest version and Size budget sections with a stop-and-ask point at twice the budget.
- Guild reviewers block only on findings the changed code can actually reach; hypothetical races and crashes become residual risks. Reviews state whether the change's size fits the original requirement. Parents run at most two review rounds per increment before handing remaining findings to the user, and children see the user's last five messages verbatim.
- Telos guides agents to maintain matching existing tasks during requested work, record meaningful progress, and complete them only after verification without starting unrelated work or requiring a separate tracking request.
- Plan review keeps full comment history in local guarded-write evidence, while model-facing task metadata contains only comment counts. Review still permits checklist refinement, not status changes or new comments.
- Saved task mutations preserve existing comment history and reject invalid JSON, invalid UTF-8, or mismatched ownership without overwriting the checklist.
- Telos opens a cancellable inline loading view before asynchronous reads and safely retires displaced views without replacing a newer prompt. Task and comment windows adapt to actual dock space. On Pi versions before 1.4, settlement of an already-displaced host dialog remains conditional on a safe return to the original editor; otherwise the old host prompt bookkeeping may remain pending until reload.

### Fixed

- Up and Down in the Guild panel move one row per press again. In terminals that report key releases (Kitty keyboard protocol, as in Ghostty, kitty and WezTerm), the panel treated each release as a second press and skipped a run, or scrolled an expanded session two lines.
- Guild Activity no longer files a turn's tools under an earlier turn's reason when that turn gives none; they keep their own lines. Bedrock's `[Reasoning redacted]` placeholder no longer shows as a step reason while a turn streams.
- The Guild session view holds its place better: a scrolled view stays put when tools fold into a count line or step gaps disappear on a shorter terminal, never slices past the bottom after a resize, and pressing Down while live stays live. Reasons are capped at three wrapped rows, very narrow views drop markers and indent to keep words readable, and short terminals keep the panel's bottom edge by dropping `Now:` and Task rows first.
- Guild paths like `repo//src/a.ts` show as `src/a.ts`, `.` shows as the workspace root, and a missing home directory no longer breaks rendering. Reasoning titles skip list numbers, empty headings and a leading `Hmm...`.
