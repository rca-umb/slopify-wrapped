# Slopify Wrapped

Your AI coding year, wrapped. A local CLI that combines Claude Code and Codex usage into a terminal recap, with portable stats you can merge across machines.

**Status: first working foundation.** Token summaries and JSON import/export work. API-price estimates, gratitude tax, animated reveals, and share-card images are planned. Nothing has been published to npm yet.

## Try it

Requires **Node.js 22 or later**. There are no runtime or development dependencies to install.

```sh
git clone https://github.com/rca-umb/slopify-wrapped.git
cd slopify-wrapped
npm run demo
node src/cli.js --year 2026
```

The demo uses synthetic data and never scans your logs. To use the `slopify` command from this checkout, run `npm link`.

```sh
slopify --year 2026 --timezone America/New_York
slopify export home-2026.json --year 2026 --no-models
slopify import work-2026.json
slopify --year 2026
```

`export` without a filename writes JSON to stdout. An existing output file is never overwritten. Import accepts all years; generate and export select the current year in your timezone unless you pass `--year`. Reimporting a file, or scanning a session that was already imported, does not add its records twice.

Import/export is for your own usage across machines. Records retain opaque machine and session identifiers. These files are more detailed than the planned public share card; review an export before sharing it.

## What it reads

| Agent | Default directories | Supported usage records |
| --- | --- | --- |
| Claude Code | `~/.claude/projects`, `~/.config/claude/projects` | Assistant `message.usage` entries |
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions` | `event_msg` / `token_count` and `token_usage_record` |

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` override the corresponding default home directories. For other locations, pass `--claude-dir` and `--codex-dir` with the actual log directories. Both flags are repeatable. Only `.jsonl` files are scanned; symlink entries and compressed logs are skipped. Missing default directories are normal. Malformed lines and invalid usage records are skipped with a count on stderr.

The runtime makes **no network calls**, has no telemetry, and never sends logs to a model. JSON lines are read incrementally; conversation content is discarded after each line is examined. Only allowlisted usage fields survive normalization. No project paths, prompt text, response text, tool arguments, or raw source IDs are stored or exported.

## Counting rules

- All four token buckets count: uncached input, cache reads, cache writes, and output.
- Claude reports cache buckets separately from ordinary input, so they are added.
- Codex input already includes cached input; cached input is split out, not counted twice. Reasoning output is a subset of output and is not added again.
- Repeated Claude response blocks merge by message/request identity. Codex cumulative counters become deltas, so repeated snapshots contribute zero additional tokens.
- Event and session identifiers are SHA-256 hashes of source identities. The machine identifier is random, never a hostname. Copied sessions with the same source identity deduplicate even across machines.
- Calendar days and weekends use your selected IANA timezone. A session can span multiple years; only events within the selected year appear.

These are observed local logs, not a billing ledger. Missing/deleted logs cannot be recovered. Very old or unusual log schemas may be incomplete. Codex counter resets use the last-turn usage where available and emit a warning. Forks with inherited legacy records can overcount and also emit a warning; full fork-lineage reconciliation is pending. Claude gateway logs that reuse message IDs without request IDs can undercount. Costs will be labelled **“what this would have cost at API prices”** once pricing is implemented; this version does not invent dollar amounts.

## Privacy settings

```sh
slopify --no-models
slopify export stats.json --exclude-model 'acme-*' --exclude-model 'internal/*'
```

Hidden names become **a secret model**, with token totals preserved. `*` is the supported wildcard. Settings apply to the terminal, exports, and imported data saved locally. Once an imported record has a hidden name, merging a visible copy does not reveal it again.

Save preferences in `~/.slopifyrc` (JSON), or select another file with `--config`:

```json
{
  "models": true,
  "excludeModels": ["acme-*", "internal/*"],
  "timezone": "America/New_York"
}
```

This milestone does not collect tool or MCP names at all; their privacy flags will arrive with those stats. Unknown config fields and unsupported import versions are rejected.

Imported stats and the random machine identity live in `${XDG_DATA_HOME:-~/.local/share}/slopify-wrapped`. Override with `--data-dir`. New data directories use mode `0700`; stats files use `0600` on systems supporting Unix permissions. Local scans are not persisted automatically. Treat imports as sequential operations; concurrent imports are not yet supported.

## Development

```sh
npm test
npm run demo
npm pack --dry-run
```

Tests use only synthetic logs in temporary directories. CI runs on Node 22 and 24. No real user logs belong in the repository.

- [Original project brief](docs/project-brief.md)
- [Implementation roadmap](docs/roadmap.md)
- [Export format](docs/export-format.md)

Package name: `slopify-wrapped`. Command: `slopify`. The package is marked private until publication is explicitly ready; no license has been chosen yet.
