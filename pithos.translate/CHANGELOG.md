# Changelog

## Unreleased

### Changed

- Document how to use Gemini (`google-ai-ultra/...`, `google/...` and `google-vertex/...`) models.

## 3.3.0

### Added

- Display-only translation of Clio inbox reviews with Clio 0.10.0. Reuse the configured output language, model, and timeout to translate the visible excerpt, explanation, and action labels while keeping the original review available.
- Translated Plan previews with Plan 0.7.0. Translate the checkpoint for reading alongside the original without changing approval, publication, or session history.

### Changed

- Protect Markdown across excerpt boundaries using the surrounding document locally. Preserve code, link destinations, and protected regions in multi-section translations without sending the surrounding document to the provider for Clio excerpts.
- Validate section boundaries and protected placeholders before displaying the reading copy. Missing, disabled, failed, or cancelled translations leave the original content available.
