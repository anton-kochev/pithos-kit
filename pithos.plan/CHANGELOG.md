# Changelog

## 0.8.0

### Changed

- The planning brief splits Constraints into "From the user" (quoted) and "Proposed by the agent", which bind only after explicit agreement. New Simplest version and Size budget sections name the cheapest working option and a stop-and-ask point at twice the budget.

## 0.7.1

- Support guarded task review with Telos 0.8.0 without exposing full comment history to the model. Telos 0.7.0 remains supported.

## 0.7.0

### Added

- Optional session checklist review after an approved first or changed plan publication when Telos is available. The main agent reviews the exact published plan against existing tasks, creates missing work, and refines unfinished tasks without changing their status. The plan file stays published, and `/plan exit` waits for the review to succeed. Telos 0.7.0 provides guarded writes for this integration.
- Translated plan previews with Translate 3.3.0 and `/translate output-on`. The TUI keeps the original visible while translating, then displays the reading copy alongside it. Closing the preview cancels pending translation. Approval, publication, and RPC previews still use the original.

### Fixed

- Show visible progress while a plan preview is being translated.
- Derive a session name from a descriptive opening plan title when no eligible naming model is available, without an extra model request. Existing names remain authoritative after manual renames or failed naming requests.
- Stop repeated Telos list calls after a successful snapshot, including an empty checklist. Failed reviews remain pending and require an explicit retry instead of continuing an agent loop.
