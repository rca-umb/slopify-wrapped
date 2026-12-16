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

If the file you name for a card or an export is already there, Slopify asks before it scans anything, the way `unzip` does: `replace card.svg? [y]es, [n]o, [r]ename`. Rename offers a free name such as `card_2.svg`, which you can edit or take with Enter. It never replaces a file without a yes.

Run `slopify-wrapped --help` for every option.

## Supported agents

| Agent | Read from |
| --- | --- |
| Claude Code | `~/.claude/projects` |
| Codex | `~/.codex/sessions` |
| GitHub Copilot CLI | `~/.copilot` |
| Copilot Chat in VS Code | VS Code's `workspaceStorage` and empty-window chats (VS Code, Insiders and VSCodium) |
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

Agents you don't use are skipped. If your logs live somewhere else, point at them with the matching flag, such as `--claude-dir` or `--codex-dir`.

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

## Known limitations

Slopify can only count what your agents left on this machine, so its totals are a floor. Your real usage is *at least* this much.

- **Usage that is not on the machine is missing.** Cloud sessions and anything that was deleted can not be counted.
  - For example, **Claude Code deletes transcripts after 30 days by default.** Claude's transcripts are its best source of usage data. To counter this, Slopify falls back on the totals in Claude Code's own stats cache (`~/.claude/stats-cache.json`). That cache overcounts your token usage (see below), so Slopify divides its figures by the ratio it measures in your surviving transcripts, model by model (or by 2 when none survive). Those days have a model and a total only: the split between input, output and cache tokens follows your surviving usage, each day counts as one session, and they have no time of day. Therefore, usage which comes from this stats cache cannot be used to track MCP/tool calls, permission mode data, or polite/rude word counts.
  - **Gemini CLI also deletes chats after 30 days by default** and keeps no other record of token usage, so its older usage can not be counted.
  - **OpenClaw keeps usage counters for each session, but they hold only the latest run**, so they can not stand in for a deleted transcript.
- **Usage will likely not match the numbers shown on the Stats tab of Claude Code's `/usage`.** There are multiple things that could contribute to this, but the most significant is [a known bug](https://github.com/anthropics/claude-code/issues/91775) which causes the count to show 2-3 times higher than it really is.
- **Some Claude Code requests never reach the transcript**, such as permission checks, titles and compaction. Slopify recovers them from the running totals Claude Code saves in a session, and spreads them evenly over that session's days. Sessions with no saved total can't be recovered this way.
- **Copilot Chat in VS Code saves a token count for at most the latest model call of each request, and often for none.** Slopify counts every model call. A call with no count is taken to be the average recorded call of the same model, then of all models, then 25,000 input and 1,800 output tokens. Its prompt counts don't say what was cached, so they are priced as fresh input.
- **Some usage is known only from a running total**, with no record of the requests behind it: a Codex thread's counter, an OpenCode or Cline session total, an OpenClaw trajectory log. What a total holds beyond the requests Slopify can see is spread evenly over the days of that session. A Copilot CLI shutdown summary covers one stretch of a session, and its prompt tokens are shared evenly over that stretch's replies.
- **Records with gaps are filled in, not dropped.**
  - A request that recorded only a total token count is split between input, output and cache the way the requests before it in its session are. With none before it, it counts as input.
  - A request with no usable time takes the nearest time recorded beside it in the same log.
  - A Copilot CLI session that ended without a shutdown summary is counted from each reply's output, with the prompt side taken from that model's average request in your other logs.
- **Some stores are not read.**
  - Antigravity's encrypted `.pb` conversation files (its `.db` conversations are read).
  - Hermes's `backups/` archives.
  - Cline sessions imported from another agent when their manifest doesn't say when the import happened.
- **Amp and Antigravity were not be checked against real logs or their own source code.** Both are closed source and neither was installed where Slopify was built. Their readers follow what other open-source readers worked out, and are tested on made-up files only.
- **Two exports of the same machine don't always merge exactly.** Requests an agent recorded one by one keep their identity and are never counted twice. Usage that Slopify estimates, or takes from a running total, can be placed differently by a later scan: a session gains a day, an open session finishes, or a second record of the same usage turns up. Importing an export from before and one from after can then count part of that usage twice. A single machine is never affected, because every run reads its logs afresh.
- **Costs are estimates** at public API prices.
- **Cursor (RIP) is not supported** as it doesn't keep any token counts on disk.

## Acknowledgements

I would like to thank [ccusage](https://github.com/ryoppippi/ccusage), which provided a really useful starting point for adding usage parsing support, particularly for the tools I haven't used myself.

## License

[MIT](LICENSE)
