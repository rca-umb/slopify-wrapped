# Changelog

Notable changes to Slopify Wrapped, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Added

- A loading indicator while your logs are scanned: the winking robot logo, the agent being checked and a running count of files read. It appears only in an interactive terminal, so piped and JSON output are unchanged.
- Claude Code usage from days whose transcripts have been deleted is now counted, from the totals in Claude Code's stats cache (`~/.claude/stats-cache.json`).
- Claude Code requests that never reach a transcript, such as permission checks, titles and compaction, are now counted in your token totals, from the running totals Claude Code saves in a session.
- A "Known limitations" section in the README.

### Fixed

- The Wrapped page and the website stutter less while the background animates. The blur behind each card was being worked out over an area far larger than the card or the window.
- The website's background animation now pauses while it is scrolled out of view.

## 0.1.0 - 2026-12-04

Initial release.
