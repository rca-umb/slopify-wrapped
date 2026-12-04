# Slopify Wrapped

Turn a year of AI coding into a Wrapped you scroll through in your browser, one shareable card per screen. Slopify reads local history from Claude Code, Codex, GitHub Copilot CLI, Copilot Chat in VS Code, Gemini CLI, Antigravity, Grok Build, OpenCode, Pi, oh-my-pi, Hermes, Amp, Cline, Qwen Code, Kimi CLI, OpenClaw, and DeepSeek Harness. It runs offline with zero package dependencies.

## Try the demo

Use Node.js **22.13 or later**. From the checkout, play the synthetic demo or save its summary card.

```sh
npm run demo
node src/cli.js demo --share wrapped.svg
```

The demo opens in your browser and reads the bundled example, so you can try every card without opening your logs. To run it on your own usage, use the CLI directly or run `npm link` to install the `slopify` command from this checkout.

```sh
slopify --year 2026 --timezone America/New_York
slopify --year 2026 --share weekend.svg --card weekend
slopify --year 2026 --terminal
slopify export work-2026.json --year 2026 --no-models --no-mcp
slopify import work-2026.json
slopify --year 2026
```

## In your recap

- Total tokens, top agents and models, busiest date and weekday, weekend favorite, and the number of dates with usage recorded during the local 3 a.m. hour.
- What the recorded usage would have cost at API prices, pricing coverage, and the most expensive day. Where an agent keeps its own cost records (Claude Code, and Copilot CLI's AI credits) those are used; everything else is estimated from bundled, dated rates. Unrecognized models or unsupported billing details appear as unpriced.
- How many times you thanked an agent, across how many sessions, and which agent you thanked most.
- Tool calls by agent and name, MCP calls, distinct MCP servers, and permission modes observed in session metadata.
- First observed use relative to a model's launch, usage during launch week, and continued use after a successor appeared.

## The page

`slopify` scans your logs, then serves the Wrapped from this machine and opens it in your browser. Scroll, swipe, click a card or use the arrow keys to move between screens. Each screen has a **Share** button, which hands a 1080×1920 PNG of that card to your system's share sheet, and **Save image**, which downloads it. A screen with nothing to show is left out. Add `#cost` (or any card name) to the address to open on that screen. Press Ctrl+C in the terminal when you are done.

The page is a single document with no fonts, images or scripts from anywhere else, and its content policy forbids it from loading or sending anything. It is served on `127.0.0.1` only, at an address containing a random token, and is never cached. `--no-open` prints the address without launching a browser, and `--port` fixes the port, which helps when forwarding from another machine.

`--terminal` prints the recap as text instead. Piped or redirected output, CI and `--no-animation` do the same. `--share <new-file.svg>` saves one card as an SVG without the browser: `--card` takes `summary` (the default), `tokens`, `agents`, `models`, `cost`, `expensive-day`, `weekend`, `late-night`, `polite`, `early-adopter`, `legacy-model`, `tools`, `mcp`, `permissions` or `intro`. The summary card includes your top three agents, top five models, and total tokens. All artwork renders offline.

## Data sources

| App | Default source | What it contributes |
| --- | --- | --- |
| Claude Code | `~/.claude/projects`, `~/.config/claude/projects` | Assistant usage, tool-use blocks, user turns and explicit permission modes |
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions` | Accounting records, tool invocations, turn context and fork history |
| GitHub Copilot CLI | `~/.copilot/session-state` and `~/.copilot/session-store.db` | Event logs, shutdown totals for older sessions with no per-call usage, and a read-only token fallback for sessions lacking usable JSONL usage |
| Copilot Chat in VS Code | The editor’s `Code/User/workspaceStorage` directory | Copilot-attributed chat-session updates and workspace transcript tool events |
| Gemini CLI | `~/.gemini/tmp` | Recorded chats with usage and tool calls |
| Antigravity | Every `~/.gemini/antigravity*` folder (the editor, the app, the CLI and their backups) and `~/.config/antigravity` | Token counts and models from the conversation databases |
| Grok Build | `~/.grok/sessions` | Completed turns with tokens by model, the cost Grok recorded, and typed thank-yous |
| OpenCode | `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode` | Assistant token counts and tool parts in supported SQLite and legacy JSON stores |
| Pi and oh-my-pi | `~/.pi/agent/sessions`, `~/.omp/agent/sessions` | Tokens per model call, the cost Pi recorded, and typed thank-yous |
| Hermes | `~/.hermes/state.db` | Token totals per session and the cost Hermes recorded |
| Amp | `~/.local/share/amp/threads` | Tokens per model call |
| Cline | `~/.cline` and the extension's storage in VS Code, Cursor, Windsurf and VSCodium | Tokens per request and the cost Cline recorded |
| Qwen Code | `~/.qwen/projects` | Tokens per reply |
| Kimi CLI | `~/.kimi/sessions`, `~/.kimi-code/sessions` | Tokens per turn |
| OpenClaw | `~/.openclaw` and its earlier names | Tokens per reply and the cost OpenClaw recorded |
| DeepSeek Harness | `~/.dsh/sessions` | Tokens per reply |

Each source has a repeatable override. Run `slopify --help` for the flags. `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR` (comma-separated), `GROK_HOME`, `PI_AGENT_DIR`, `HERMES_HOME`, `AMP_DATA_DIR`, `CLINE_DATA_DIR`, `QWEN_DATA_DIR`, `KIMI_DATA_DIR`, `OPENCLAW_DIR` and `DSH_HOME` are honored. Cursor is not read: its local files hold no usable token counts. On Windows, VS Code defaults to `%APPDATA%\Code\User\workspaceStorage`. The VS Code global Copilot database contains session and turn history in the sampled schema. Workspace records supply the usage and tool fields this recap needs. [Copilot storage notes](docs/copilot-storage.md) · [Formats of the other agents](docs/extra-agents.md)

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

The page for slopifywrapped.dev is the single file `site/index.html`. It embeds posters from the demo, so run `node site/build.js` after changing the cards; a test fails while the two are out of step.

The tests use synthetic fixtures. The CI matrix covers Node 22 and 24 on Linux and Windows. The release workflow tests, packs, and installs a candidate offline. The development package remains private pending public-release approval. [Implementation roadmap](docs/roadmap.md) · [Release guide](docs/release.md) · [Original brief](docs/project-brief.md)
