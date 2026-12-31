# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] - 2026-12-31

### Added

- Custom slash commands from `.rupture/commands/*.md` and `~/.rupture/commands/*.md` with `$ARGUMENTS`/`$1..$9` expansion; `/commands` lists them.
- Lifecycle hooks (`preTool`, `postTool`, `turnEnd`) in settings.json; a preTool hook exiting 2 blocks the tool.
- `/init` writes or updates AGENTS.md from a repository analysis.
- User-driven orchestration: `/spawn <role> <prompt>`, multiline `/parallel`, `/stop [job]`; results are collected and worker merges reviewed when the turn drains.

## [0.3.0] - 2026-12-31

### Added

- Honest provider routing with new prefixes `google`/`gemini`, `groq`, `deepseek`, `mistral`, `xai`, `cerebras`, `openrouter` (per-provider API-key envs); unknown prefixes are rejected with the known list.
- Reasoning effort via a `#low|#medium|#high` model-id suffix; streamed reasoning shown on the status line.
- `RUPTURE_FALLBACK_MODEL`: one fallback attempt after retries are exhausted, surfaced in the result.
- Headless `--output json`, prompts from stdin, and `--verbose` debug logging to `~/.rupture/logs` with secret redaction and rotation.
- MCP servers allowed by permission rules are exposed as native model tools (`mcp__server__tool`); HTTP MCP servers support `headers` with `${ENV}` expansion.
- `web` tool: SSRF-guarded page fetching (private/loopback addresses blocked on every redirect hop).
- Subagent transcripts persisted under `~/.rupture/transcripts`; `/focus [job]` inspects them; `/usage` reports totals, context, queue, and account state.
- `rupture update` in both launchers; `Release` workflow publishes `ghcr.io/rezahsaputra/rupture` on `v*` tags.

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

[0.4.0]: https://github.com/rezahsaputra/rupture/releases/tag/v0.4.0
[0.3.0]: https://github.com/rezahsaputra/rupture/releases/tag/v0.3.0
[0.2.0]: https://github.com/rezahsaputra/rupture/releases/tag/v0.2.0
[0.1.0]: https://github.com/rezahsaputra/rupture/releases/tag/v0.1.0
