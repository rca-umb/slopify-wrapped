# Slopify Wrapped

Your year of AI coding, as a Wrapped. Slopify reads the usage logs your coding agents already keep on your machine and turns them into shareable cards: total tokens, top agents and models, what it all would have cost at API prices, your most expensive day, how polite (or rude) you were, and more.

It runs entirely offline, has no dependencies, and keeps numbers only, never your conversations.

## Install

Requires Node.js 22.13 or later.

```sh
npx slopify-wrapped
```

Or install the `slopify-wrapped` command:

```sh
npm install --global slopify-wrapped
```

## Usage

```sh
slopify-wrapped                    # scan your logs and open your Wrapped in the browser
slopify-wrapped demo               # try it with made-up data
slopify-wrapped --year 2026        # pick a year (default: this year)
slopify-wrapped --terminal         # print the recap as text instead
slopify-wrapped --share card.svg   # save the summary card as an image
slopify-wrapped --share cost.svg --card cost
```

In the browser, scroll or use the arrow keys to move between cards. Each card has **Share** and **Save image** buttons. Press Ctrl+C in the terminal when you are done.

Run `slopify-wrapped --help` for every option.

## Supported agents

| Agent | Read from |
| --- | --- |
| Claude Code | `~/.claude/projects` |
| Codex | `~/.codex/sessions` |
| GitHub Copilot CLI | `~/.copilot` |
| Copilot Chat in VS Code | VS Code's `workspaceStorage` |
| Gemini CLI | `~/.gemini/tmp` |
| Antigravity | `~/.gemini/antigravity*` |
| Grok Build | `~/.grok` |
| OpenCode | `~/.local/share/opencode` |
| Pi and oh-my-pi | `~/.pi/agent/sessions`, `~/.omp/agent/sessions` |
| Hermes | `~/.hermes` |
| Amp | `~/.local/share/amp` |
| Cline | `~/.cline` and its editor extension storage |
| Qwen Code | `~/.qwen` |
| Kimi CLI | `~/.kimi`, `~/.kimi-code` |
| OpenClaw | `~/.openclaw` |
| DeepSeek Harness | `~/.dsh` |

Agents you don't use are skipped. If your logs live somewhere else, point at them with the matching flag, such as `--claude-dir` or `--codex-dir`. Cursor is not supported, because it keeps no token counts on disk.

## More than one machine

Export the numbers from one machine and import them on another. Importing the same file twice never double counts.

```sh
slopify-wrapped export work.json   # on your work laptop
slopify-wrapped import work.json   # on the machine where you view your Wrapped
```

`slopify-wrapped reset --yes` removes everything you imported.

## Privacy

- Nothing is sent anywhere. The page is served to your own machine only and loads nothing from the internet.
- Your logs are opened read-only. Slopify keeps counts, timestamps, and the names of models and tools. It never keeps prompts, replies, file paths or tool arguments, and exports contain the same numbers only.
- Costs are estimates of what your usage would have cost at public API prices, not a bill.

If a model, tool or MCP server name is something you can't share, hide it. Hidden names still count toward your totals and show up as "a secret model" or "a secret tool".

```sh
slopify-wrapped --no-models --no-tools --no-mcp
slopify-wrapped --exclude-model 'internal/*' --exclude-mcp 'acme-*'
```

To make that permanent, put it in `~/.slopifyrc`:

```json
{
  "excludeModels": ["internal/*"],
  "excludeMcp": ["acme-*"],
  "tools": false
}
```

## License

[MIT](LICENSE)
