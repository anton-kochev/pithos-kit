# Changelog

## Unreleased

### Changed

- Regenerated the bundled companion catalog without Guild's `/commit`, `create_commit`, and `conventional-commit` resources. The confirmed workflow moves to Pithos's bundled local extension, not Atlas; TDD remains with Guild. The [migration guidance](README.md#software-development-workflow-migrations) describes the Pithos-first upgrade and compatible rollback requirements.

## 0.11.1

### Changed

- Updated the bundled Guild catalog to advertise the parent-only `guild_review_phase` tool and remove the retired `/guild-handover` slash command. The `guild_handover` agent tool and `/guild` controls remain listed.
- Refreshed bundled release versions for Guild 0.16.0, Plan 0.7.0, Telos 0.7.0, Translate 3.3.0, and Clio 0.10.0.
