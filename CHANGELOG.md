# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-31

### Added

- Permission rules in `~/.rupture/settings.json` and `.rupture/settings.json`: allow/deny with glob patterns (`bash:bun test *`), deny always wins.
- Session modes `plan`, `ask`, `auto-edit`, `full-auto` via `/mode`, `--mode`, or `RUPTURE_MODE`.
- Always-allow (`A`) on the approval overlay, persisted to the project settings file; `/permissions` lists and edits rules.
- Workspace checkpoints per turn as Git tree snapshots; `/undo` restores the last checkpoint.
- `/rewind [n]` forks the conversation at turn n and restores the matching checkpoint.
- `@file` mentions attach file contents to the prompt.
- Colored diffs in the approval overlay and the diff panel.

## [0.1.0] - 2026-12-31

### Added

- Session titles.
- System-prompt environment block.
- Slash-command autocomplete.
- `--version` flag.
- Configurable bash timeout.
- CI workflow (GitHub Actions) running the Docker image build plus `bun run check`, `bun run lint`, and `bun test --coverage`.
- MIT license.
- POSIX launcher `rupture.sh` for Linux and macOS.

### Fixed

- Provider retry/backoff with clear errors and truncation detection.
- Ranged file reads and fresh anchors after an edit.
- Worker snapshot tolerates symlinks and submodules.
- Failed merges rescue a patch file.
- Merge apply rolls back on failure.
- Prompts are queued instead of rejected with Busy.
- LSP post-write hook no longer fails successful writes.
- Resume skips empty sessions.
- Input truncation is made visible.

[0.2.0]: https://github.com/rezahsaputra/rupture/releases/tag/v0.2.0
[0.1.0]: https://github.com/rezahsaputra/rupture/releases/tag/v0.1.0
