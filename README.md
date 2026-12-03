# Slopify Wrapped

Turn a year of AI coding into a terminal recap and a shareable SVG. Slopify reads local history from Claude Code, Codex, GitHub Copilot CLI, Copilot Chat in VS Code, Gemini CLI, and OpenCode. It runs offline with zero package dependencies.

## Try the demo

Use Node.js **22.13 or later**. From the checkout, run the synthetic demo or save its summary card.

```sh
npm run demo
node src/cli.js demo --share wrapped.svg
```

The demo reads the bundled example, so you can try every card without opening your logs. To run it on your own usage, use the CLI directly or run `npm link` to install the `slopify` command from this checkout.

```sh
slopify --year 2026 --timezone America/New_York
slopify --year 2026 --share weekend.svg --card weekend
slopify export work-2026.json --year 2026 --no-models --no-mcp
slopify import work-2026.json
slopify --year 2026
```

## In your recap

- Total tokens, top agents and models, busiest date and weekday, weekend favorite, and the number of dates with usage recorded during the local 3 a.m. hour.
- What the recorded usage would have cost at API prices, pricing coverage, and the highest known daily estimate. Estimates use bundled, dated rates. Unrecognized models or unsupported billing details appear as unpriced.
- Thank-you-only turns and the estimated cost of the next attributable request. The recap shows how many turns had observable prices.
- Tool calls by agent and name, MCP calls, distinct MCP servers, and permission modes observed in session metadata.
- First observed use relative to a model's launch, usage during launch week, and continued use after a successor appeared.

The interactive terminal reveals the results in sections. Use `--no-animation` for immediate output. Redirecting stdout also gives plain output. Use `--share <new-file.svg>` with `--card summary`, `expensive-day`, `weekend`, `gratitude`, `early-adopter`, or `legacy-model`. The summary poster includes your top three agents, top five models, and total tokens. All artwork renders offline.

## Data sources

| App | Default source | What it contributes |
| --- | --- | --- |
| Claude Code | `~/.claude/projects`, `~/.config/claude/projects` | Assistant usage, tool-use blocks, user turns and explicit permission modes |
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions` | Accounting records, tool invocations, turn context and fork history |
| GitHub Copilot CLI | `~/.copilot/session-state` and `~/.copilot/session-store.db` | Event logs plus a read-only token fallback for sessions lacking usable JSONL usage |
| Copilot Chat in VS Code | The editor’s `Code/User/workspaceStorage` directory | Copilot-attributed chat-session updates and workspace transcript tool events |
| Gemini CLI | `~/.gemini/tmp` | Recorded chats with usage and tool calls |
| OpenCode | `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode` | Assistant token counts and tool parts in supported SQLite and legacy JSON stores |

Each source has a repeatable override. Run `slopify --help` for the flags. `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `OPENCODE_DATA_DIR` are honored. On Windows, VS Code defaults to `%APPDATA%\Code\User\workspaceStorage`. The VS Code global Copilot database contains session and turn history in the sampled schema. Workspace records supply the usage and tool fields this recap needs. [Copilot storage notes](docs/copilot-storage.md) · [VS Code, Gemini and OpenCode formats](docs/extra-agents.md)

```powershell
node src/cli.js --year 2026 --vscode-dir "$env:APPDATA\Code\User\workspaceStorage"
node src/cli.js export copilot-stats.json --no-models --year 2026
```

## Accounting and coverage

Tokens use four mutually exclusive buckets for uncached input, cache reads, cache writes and output. Reasoning that the source includes in output counts once. For example, the Copilot sample with 19,675 input tokens, 298 output tokens and 19,672 cache-write tokens contributes **19,973 total tokens**. Sessions and calls deduplicate by source identity wherever the logs provide it.

A tool-only session still contributes tool calls. Each identified attempt counts once, including a failed attempt. Results, progress events and permission prompts add no calls. Permission stats use explicit mode observations. Each session can appear under multiple modes. Missing or deleted logs, anonymous records, unsupported schemas and partial Copilot sessions can leave gaps. The CLI reports collection diagnostics on stderr. [Tool counts](docs/tool-counts.md) · [Collection and compression](docs/collection.md)

## Privacy and portability

Scanning makes no network calls. Slopify recognizes thank-you turns in memory. The saved record carries a category, timestamp and opaque identifiers. Prompts, replies, tool arguments, commands and working directories stay out of the recap and export. Model, tool and server names can identify internal systems. Use the settings below to mask them.

```sh
slopify --no-models --no-tools
slopify --share public.svg --exclude-model 'internal/*'
slopify export stats.json --exclude-tool 'internal-*' --exclude-mcp 'acme-*'
```

Hidden names display as **a secret model**, **a secret tool**, or **a secret MCP server**. Redactions survive import and deduplication. Hiding a model keeps the token counts and any available numeric estimate. Machine-keyed fingerprints allow hidden MCP servers to be counted within a machine. The recap shows a range when the available data cannot establish an exact cross-machine count.

Save defaults in `~/.slopifyrc` or select a JSON file with `--config`.

```json
{
  "models": true,
  "excludeModels": ["internal/*"],
  "tools": true,
  "mcp": true,
  "excludeTools": ["internal-*"],
  "excludeMcp": ["acme-*"],
  "timezone": "America/New_York"
}
```

Exports are detailed personal records, including timestamps and opaque identifiers that can be linked across exports. For a public recap, use the aggregate SVG. Generate and export select the current year in your timezone by default. Import preserves every year in the file and merges overlapping histories. Exports and SVGs require a new filename. Version 3 exports add numeric price inputs and activity observations. Versions 1 and 2 remain readable. [Export format](docs/export-format.md)

Simultaneous imports serialize automatically. `slopify reset --yes` removes saved imports from the selected data directory. Your local agent logs are still available on the next scan. [Data locations and reset behavior](docs/collection.md)

## Development and release

```sh
npm test
npm run demo
npm pack --dry-run
```

The tests use synthetic fixtures. The CI matrix covers Node 22 and 24 on Linux and Windows. The release workflow tests, packs, and installs a candidate offline. The development package remains private pending public-release approval. [Implementation roadmap](docs/roadmap.md) · [Release guide](docs/release.md) · [Original brief](docs/project-brief.md)
