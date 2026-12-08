# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- Loading indicator while logs are being scanned: the winking robot logo, the agent being checked and a running count of files read. It appears only in an interactive terminal, so piped and JSON output are unchanged.
- Claude Code usage from days whose transcripts have been deleted is now counted, from the totals in Claude Code's stats cache (`~/.claude/stats-cache.json`).
- Claude Code requests that never reach a transcript, such as permission checks, titles and compaction, are now included in token counts by using the totals Claude Code saves in a session.

### Fixed

- Reduce stutter on the Wrapped page and website stemming from the blur behind each card being worked out over an area far larger than the card or window.
- The website's background animation no longer runs when out of view.

## 0.1.0 - 2026-12-04

Initial release.
