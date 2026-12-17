# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-16

### Changed

- Exporting or generating a share card with a file name that already exists will prompt to overwrite, rename, or cancel instead of cancelling after scanning is complete.
- Sharing Wrapped images now contains a line of text, when supported.

### Fixed

- Scanning progress indicator in PowerShell and Command Prompt on Windows is drawn properly.

## [0.2.0] - 2026-12-8

### Added

- Loading indicator while logs are being scanned: the winking robot logo, the agent being checked and a running count of files read. It appears only in an interactive terminal, so piped and JSON output are unchanged.
- Claude Code usage from days whose transcripts have been deleted is now counted, from the totals in Claude Code's stats cache (`~/.claude/stats-cache.json`).
- Claude Code requests that never reach a transcript, such as permission checks, titles and compaction, are now included in token counts by using the totals Claude Code saves in a session.
- Copilot Chat in VS Code now counts every model call of a request, not only the few with a saved token count. A call with no count is estimated from the recorded calls of the same model. Chats from empty windows, VS Code Insiders and VSCodium are read too.
- Usage that an agent keeps only as a running total is now counted where it goes beyond the requests in its logs: Codex thread counters, Copilot CLI shutdown summaries and session database, OpenCode and Cline session totals, and OpenClaw trajectory logs.
- Copilot CLI sessions that ended without a shutdown summary are now counted, with the prompt side estimated from your other Copilot requests.
- More requests are counted that the readers used to miss:
  - OpenCode: every step of a reply, and failed compactions.
  - Cline: deleted requests, sub-agents and teammate transcripts.
  - Qwen Code: sub-agent, compaction and side requests.
  - Kimi: compaction and prompt prediction.
  - Pi: a tool's own model calls, compactions and sub-agent runs with no session file.
  - Hermes: profiles, state snapshots and side calls such as image reading, compaction and titles.
  - OpenClaw: messages kept only in a pre-compaction checkpoint.
- OpenCode's own recorded cost is used where it wrote one.

### Changed

- A record with a gap is now filled in instead of dropped, for every agent. A request with only a total token count is split the way the requests before it in its session are, a request with no usable time takes the nearest time beside it in the same log, and a single unreadable count is read as zero.
- Export files made by 0.1.0 can no longer be imported, because several agents' records are identified differently now. Export again from each machine with this version, run `slopify-wrapped reset --yes` where you import, then import the new files. From this version on, a record keeps its identity across releases, so exports made by different versions merge.

### Fixed

- Copilot CLI compactions are no longer counted twice.
- One unreadable row no longer makes Slopify skip a whole Copilot or OpenClaw session database.
- Reduce stutter on the Wrapped page and website stemming from the blur behind each card being worked out over an area far larger than the card or window.
- The website's background animation no longer runs when out of view.

## [0.1.0] - 2026-12-4

Initial release.
