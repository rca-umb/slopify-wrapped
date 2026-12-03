# Slopify Wrapped

Your AI coding year, wrapped. A local CLI that combines Claude Code, Codex, and GitHub Copilot CLI usage into a terminal recap, with portable stats you can merge across machines.

**Status: first working foundation.** Token summaries, tool-call counts, and deduplicated JSON import/export work. API-price estimates, gratitude tax, animated reveals, and share-card images are planned. Nothing has been published to npm yet.

## Try it

Requires **Node.js 22.13 or later**. There are no runtime or development dependencies to install. Copilot's SQLite fallback uses built-in `node:sqlite` (some Node releases print an experimental-feature warning on stderr).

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
| GitHub Copilot CLI | `~/.copilot/session-state/<session>/events.jsonl` | Per-call `session.usage_record` → `data.usage` |
| Copilot CLI index (fallback) | `~/.copilot/session-store.db` | Read-only `assistant_usage_events` rows for sessions without usable CLI usage events |

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` override the corresponding default home directories. For other locations, pass `--claude-dir` and `--codex-dir` with the actual log directories. Both flags are repeatable. Only `.jsonl` files are scanned; symlink entries and compressed logs are skipped. Missing default directories are normal. Malformed lines and invalid usage records are skipped with a count on stderr.

Copilot paths resolve from your home directory on Windows, macOS, and Linux. On Windows, the defaults are `%USERPROFILE%\.copilot\session-state` and `%USERPROFILE%\.copilot\session-store.db`. Select other locations with repeatable `--copilot-dir` / `--copilot-db` flags:

```powershell
node src/cli.js --year 2026 --copilot-dir "$env:USERPROFILE\.copilot\session-state"
node src/cli.js export copilot-stats.json --no-models --year 2026
```

Copilot uses per-call usage events only; checkpoints, shutdown totals, assistant messages, tools, and permissions are not added to those totals. If any usable CLI usage exists for a session, that session's SQLite rows are ignored. This prevents duplicate counting but can leave gaps when an event log is partial. SQLite fills only sessions without usable CLI usage events; the first readable index containing a session takes precedence over later indexes. Source databases are opened read-only, and the query selects usage columns only, never `turns` or message text.

**VS Code chatSessions are not parsed yet.** The supplied sample does not include its token-count field names or mutation envelope. VS Code's incremental storage and request metadata vary by version, so that adapter needs a token-bearing sample. Workspace transcripts and the global Copilot session index are not usage sources in the supplied samples and are not scanned. See [Copilot storage notes](docs/copilot-storage.md) for the exact scope.

The runtime makes **no network calls**, has no telemetry, and never sends logs to a model. JSON lines are read incrementally; conversation content is discarded after each line is examined. Only allowlisted usage fields survive normalization. No project paths, prompt text, response text, tool arguments, or raw source IDs are stored or exported.

## Tool counts

The recap shows recorded tool calls, counts by agent, the top five tool names, and detected MCP calls. Tool counts are independent of tokens: tool-only sessions still appear, and tool records do not add API requests or tokens.

| Agent | Counted records |
| --- | --- |
| Claude Code | Assistant `message.content[]` blocks with `type: tool_use` |
| Codex | `response_item` function/custom calls, local shell, web search, image generation, tool search |
| Copilot CLI | `tool.execution_start` |

Each recorded attempt counts once, including failed attempts. Results, completion/progress mirrors, and permission requests do not add calls. A retry with a new call ID is another call. Native IDs are hashed; arguments, commands, results, and permission details are never retained. Missing IDs use a conservative fallback that may merge indistinguishable calls.

Counts cover available JSONL history. A zero count means no supported records were found, not proof that no tools ran. Copilot's SQLite index supplies token usage only. See [tool counting details](docs/tool-counts.md) for duplicate handling, MCP recognition, and parser limits.

## Counting rules

- All four token buckets count: uncached input, cache reads, cache writes, and output.
- Claude reports cache buckets separately from ordinary input, so they are added.
- Codex input already includes cached input; cached input is split out, not counted twice. Reasoning output is a subset of output and is not added again.
- Copilot `inputTokens` includes cache reads and writes; uncached input is `inputTokens - cacheReadTokens - cacheWriteTokens`. Reasoning is already within `outputTokens`. For example, 19,675 input and 298 output tokens total **19,973**, even with 19,672 cache-write tokens and 67 reasoning tokens.
- Repeated Claude response blocks merge by message/request identity. Codex cumulative counters become deltas, so repeated snapshots contribute zero additional tokens.
- Event and session identifiers are SHA-256 hashes of source identities. The machine identifier is random, never a hostname. Copied sessions with the same source identity deduplicate even across machines.
- Calendar days and weekends use your selected IANA timezone. A session can span multiple years; only events within the selected year appear.

Copilot accounting identities or event IDs deduplicate repeated records before normalization. The fallback identity uses timestamp, model, and token buckets; anonymous calls with identical values at the exact same instant cannot be distinguished. Distinct identified calls at the same instant remain separate. Equivalent SQLite and JSONL events share export IDs when session, timestamp, token counts, and occurrence count agree. Model names are excluded from portable IDs so hidden names cannot be recovered by guessing them from the other exported fields. Source timestamp differences can prevent cross-source matching; exact reimports always deduplicate. SQLite timestamps of the form `YYYY-MM-DD HH:mm:ss[.fraction]` are interpreted as UTC, matching SQLite's `CURRENT_TIMESTAMP` convention.

These are observed local logs, not a billing ledger. Missing/deleted logs cannot be recovered. Very old or unusual log schemas may be incomplete. Codex counter resets use the last-turn usage where available and emit a warning. Forks with inherited legacy records can overcount and also emit a warning; full fork-lineage reconciliation is pending. Claude gateway logs that reuse message IDs without request IDs can undercount. Costs will be labelled **“what this would have cost at API prices”** once pricing is implemented; this version does not invent dollar amounts.

## Privacy settings

```sh
slopify --no-models
slopify export stats.json --exclude-model 'acme-*' --exclude-model 'internal/*'
slopify --no-tools
slopify export stats.json --no-mcp --exclude-tool 'internal-*'
slopify export stats.json --exclude-mcp 'acme-*'
```

Hidden names become **a secret model**, with token totals preserved. `*` is the supported wildcard. Settings apply to the terminal, exports, and imported data saved locally. Once an imported record has a hidden name, merging a visible copy does not reveal it again.

`--no-tools` hides all tool names and associated MCP server names; `--no-mcp` hides detected MCP tool/server names. `--exclude-tool` matches full tool names; `--exclude-mcp` matches detected server names. Hidden names become **a secret tool** / **a secret MCP server**, with all call totals preserved. Both exclusion flags support `*` and are repeatable. Redactions also survive import/merge.

Save preferences in `~/.slopifyrc` (JSON), or select another file with `--config`:

```json
{
  "models": true,
  "excludeModels": ["acme-*", "internal/*"],
  "tools": true,
  "mcp": true,
  "excludeTools": ["internal-*"],
  "excludeMcp": ["acme-*"],
  "timezone": "America/New_York"
}
```

Unknown config fields and unsupported import versions are rejected. New exports use schema version 2 with separate token and tool records. Version 1 token exports remain readable; no tool history is inferred from them.

Imported stats and the random machine identity live in `${XDG_DATA_HOME:-~/.local/share}/slopify-wrapped`. Override with `--data-dir`. New data directories use mode `0700`; stats files use `0600` on systems supporting Unix permissions. Local scans are not persisted automatically. Treat imports as sequential operations; concurrent imports are not yet supported.

## Development

```sh
npm test
npm run demo
npm pack --dry-run
```

Tests use only synthetic logs in temporary directories. CI runs on Node 22 and 24 on Linux and Windows. No real user logs belong in the repository.

- [Original project brief](docs/project-brief.md)
- [Implementation roadmap](docs/roadmap.md)
- [Export format](docs/export-format.md)
- [Copilot storage notes](docs/copilot-storage.md)

Package name: `slopify-wrapped`. Command: `slopify`. The package is marked private until publication is explicitly ready; no license has been chosen yet.
