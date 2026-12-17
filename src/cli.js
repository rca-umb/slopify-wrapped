#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dateParts } from './core.js';
import { buildRecap, combine, selectYear } from './recap.js';
import { mcpSecret, resetImports, withCollectionLock } from './collection.js';
import { identifyLocalServers } from './mcp-servers.js';
import { outputFile } from './output-file.js';
import { CARD_KINDS, renderShareCard } from './share-card.js';
import { scan } from './scan.js';
import { encodeExport, machineIdentity, readCollection, writePrivate } from './storage.js';
import { reveal, withScanProgress } from './terminal.js';
import { renderPage } from './page.js';
import { openBrowser, serve } from './web.js';

// [flag, scan option, help text] for the agents that take one kind of directory each.
const MORE_AGENTS = [
  ['pi-dir', 'piDirs', 'Pi sessions directory'], ['omp-dir', 'ohMyPiDirs', 'oh-my-pi sessions directory'],
  ['hermes-dir', 'hermesDirs', 'Hermes home directory'], ['amp-dir', 'ampDirs', 'Amp data directory'],
  ['cline-dir', 'clineDirs', 'Cline data directory'], ['qwen-dir', 'qwenDirs', 'Qwen Code data directory'],
  ['kimi-dir', 'kimiDirs', 'Kimi CLI data directory'], ['openclaw-dir', 'openClawDirs', 'OpenClaw home directory'],
  ['deepseek-dir', 'deepSeekDirs', 'DeepSeek Harness home directory'],
];

const HELP = `Slopify Wrapped — your AI coding year, in numbers

Usage:
  slopify-wrapped [command] [options]

Commands:
  generate                     Scan local logs and play your Wrapped in the browser (the default)
  export [file]                Export stats to a new file, or JSON to stdout
  import <file>                Merge a stats export into this machine's collection
  reset --yes                  Delete imported stats on this machine
  demo                         Show a Wrapped using synthetic example data

Options:
  --year <YYYY>               Year to include (default: current year in timezone)
  --timezone <IANA zone>       Calendar timezone (default: system timezone)
  --claude-dir <path>          Claude projects directory (repeatable)
  --codex-dir <path>           Codex sessions directory (repeatable)
  --copilot-dir <path>         Copilot CLI session-state directory (repeatable)
  --copilot-db <path>          Copilot CLI SQLite index (repeatable)
  --vscode-dir <path>          VS Code workspaceStorage directory (repeatable)
  --gemini-dir <path>          Gemini CLI tmp directory (repeatable)
  --opencode-dir <path>        OpenCode data directory (repeatable)
  --antigravity-dir <path>     Antigravity data directory (repeatable)
  --grok-dir <path>            Grok Build home directory (repeatable)
${MORE_AGENTS.map(([flag, , text]) => `  --${flag} <path>`.padEnd(31) + `${text} (repeatable)`).join('\n')}
  --terminal                  Print the recap as text instead of opening the page
  --no-open                   Serve the page without launching a browser
  --port <number>              Port for the local page (default: any free port)
  --share <file.svg>           Save one card to a new SVG file
  --card <kind>                Card to save (default: summary). One of:
                               ${CARD_KINDS.slice(0, 8).join(', ')},
                               ${CARD_KINDS.slice(8).join(', ')}
  --no-animation              Print the text recap without pauses
  --data-dir <path>            Local machine identity and imported stats
  --config <path>              JSON settings (default: ~/.slopifyrc)
  --no-models                 Replace model names with "a secret model"
  --exclude-model <pattern>   Hide matching models; * wildcard (repeatable)
  --no-tools                  Hide tool names, preserving call totals
  --exclude-tool <pattern>    Hide matching tool names (repeatable)
  --no-mcp                    Hide MCP tool and server names, preserving totals
  --exclude-mcp <pattern>     Hide matching MCP server names (repeatable)
  --help                     Show this help
  --version                  Show the version

No network calls: the page is served to this machine only, and loads nothing else.
Exports contain allowlisted usage fields, never conversations.
Dollar figures use your agents' own cost records where they keep them, and the
bundled price table otherwise.
`;

async function settings(path, explicit) {
  let content;
  try { content = await readFile(path, 'utf8'); }
  catch (error) {
    if (!explicit && error.code === 'ENOENT') return {};
    throw new Error('Unable to read config file.');
  }
  try {
    const config = JSON.parse(content);
    if (!config || Array.isArray(config) || typeof config !== 'object'
      || Object.keys(config).some(key => !['models', 'tools', 'mcp', 'excludeModels', 'excludeTools', 'excludeMcp', 'timezone'].includes(key))
      || ['models', 'tools', 'mcp'].some(key => config[key] !== undefined && typeof config[key] !== 'boolean')
      || (config.timezone !== undefined && typeof config.timezone !== 'string')
      || ['excludeModels', 'excludeTools', 'excludeMcp'].some(key => config[key] !== undefined && (!Array.isArray(config[key])
        || !config[key].every(pattern => typeof pattern === 'string' && pattern.length <= 200)))) {
      throw new Error();
    }
    return config;
  } catch { throw new Error('Invalid config: use models, tools, mcp, excludeModels, excludeTools, excludeMcp, and timezone only.'); }
}

function warnings(diagnostics) {
  const { malformedLines, invalidRecords, unreadableFiles, counterResets, unresolvedForks } = diagnostics;
  if (malformedLines || invalidRecords || unreadableFiles) {
    console.error(`Skipped ${malformedLines} malformed lines, ${invalidRecords} invalid usage records, and ${unreadableFiles} unreadable files.`);
  }
  if (counterResets) console.error(`${counterResets} Codex counter resets found; totals after resets may be incomplete.`);
  if (unresolvedForks) console.error(`Missing history for ${unresolvedForks} Codex forks; usage may be incomplete.`);
  if (diagnostics.copilotDatabaseErrors) console.error(`Could not read ${diagnostics.copilotDatabaseErrors} Copilot session ${diagnostics.copilotDatabaseErrors === 1 ? 'index' : 'indexes'} (session-store.db) in full; usage recorded only there may be missing.`);
  if (diagnostics.copilotDatabaseSessions) console.error(`Used Copilot SQLite usage for ${diagnostics.copilotDatabaseSessions} sessions whose CLI logs lack some of it.`);
  for (const [field, label] of Object.entries({ unsupportedCompressedFiles: 'unsupported compressed files', unsupportedLogFiles: 'unsupported files',
    oversizedLines: 'oversized log lines', invalidActivityRecords: 'invalid activity records' })) {
    if (diagnostics[field]) console.error(`Skipped ${diagnostics[field]} ${label}.`);
  }
  if (diagnostics.invalidToolRecords) console.error(`Skipped ${diagnostics.invalidToolRecords} invalid tool-call records.`);
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
    year: { type: 'string' }, timezone: { type: 'string' }, config: { type: 'string' },
    'claude-dir': { type: 'string', multiple: true }, 'codex-dir': { type: 'string', multiple: true },
    'copilot-dir': { type: 'string', multiple: true }, 'copilot-db': { type: 'string', multiple: true },
    'vscode-dir': { type: 'string', multiple: true }, 'gemini-dir': { type: 'string', multiple: true },
    'opencode-dir': { type: 'string', multiple: true }, 'antigravity-dir': { type: 'string', multiple: true },
    'grok-dir': { type: 'string', multiple: true },
    ...Object.fromEntries(MORE_AGENTS.map(([flag]) => [flag, { type: 'string', multiple: true }])), 'no-animation': { type: 'boolean' },
    share: { type: 'string' }, card: { type: 'string' }, yes: { type: 'boolean' },
    terminal: { type: 'boolean' }, 'no-open': { type: 'boolean' }, port: { type: 'string' },
    'data-dir': { type: 'string' }, 'no-models': { type: 'boolean' },
    'exclude-model': { type: 'string', multiple: true },
    'no-tools': { type: 'boolean' }, 'no-mcp': { type: 'boolean' },
    'exclude-tool': { type: 'string', multiple: true }, 'exclude-mcp': { type: 'string', multiple: true },
  } });
  if (values.help) { process.stdout.write(HELP); return; }
  if (values.version) { console.log(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version); return; }
  const [command = 'generate', file, ...extra] = positionals;
  if (!['generate', 'demo', 'export', 'import', 'reset'].includes(command)
    || extra.length || (file && !['export', 'import'].includes(command))
    || (command === 'import' && !file)) throw new Error('Invalid command. Run slopify-wrapped --help for usage.');

  if ((values.share || values.card) && !['generate', 'demo'].includes(command)) throw new Error('Share cards require generate or demo.');
  if (values.card && !values.share) throw new Error('Use --share <file.svg> with --card.');
  if (values.share && !values.share.toLowerCase().endsWith('.svg')) throw new Error('Choose a .svg filename for the share card.');
  if (values.card && !CARD_KINDS.includes(values.card)) throw new Error('Unknown share-card kind.');
  const port = values.port === undefined ? 0 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || (values.port !== undefined && !/^\d+$/.test(values.port))) throw new Error('Invalid port: use a number from 1 to 65535.');
  const home = homedir();
  const config = await settings(values.config ?? join(home, '.slopifyrc'), Boolean(values.config));
  const privacy = { models: values['no-models'] ? false : config.models ?? true,
    tools: values['no-tools'] ? false : config.tools ?? true,
    mcp: values['no-mcp'] ? false : config.mcp ?? true,
    excludeModels: [...(config.excludeModels ?? []), ...(values['exclude-model'] ?? [])],
    excludeTools: [...(config.excludeTools ?? []), ...(values['exclude-tool'] ?? [])],
    excludeMcp: [...(config.excludeMcp ?? []), ...(values['exclude-mcp'] ?? [])] };
  const timezone = values.timezone ?? config.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(); }
  catch { throw new Error('Invalid timezone: use an IANA zone such as America/New_York.'); }
  const year = values.year === undefined ? dateParts(new Date().toISOString(), timezone).year : Number(values.year);
  if ((values.year !== undefined && !/^\d{4}$/.test(values.year))
    || !Number.isInteger(year) || year < 2000 || year > 9999) throw new Error('Invalid year: use four digits, 2000–9999.');

  // The file this run saves, if any. A name that is taken is settled now, before the scan and not after it.
  const saving = values.share ?? (command === 'export' ? file : undefined);
  const output = saving === undefined ? undefined : outputFile(saving, {
    valid: name => values.share && !name.toLowerCase().endsWith('.svg') ? 'Choose a .svg filename for the share card.' : undefined });
  await output?.settle();

  async function show(collection, recapYear, demo = false) {
    const summary = buildRecap(collection, { year: recapYear, timezone, privacy });
    if (values.share) {
      const note = demo ? { note: 'demo · synthetic data, not real usage' } : {};
      await output.save(renderShareCard(summary, values.card ?? 'summary', note));
      console.log('Saved your share card.');
    }
    // The page needs a person at the keyboard. Pipes, CI and --terminal get text.
    const page = !values.terminal && !values['no-animation'] && (values['no-open'] || values.port !== undefined
      || (process.stdout.isTTY && !process.env.CI && process.env.TERM !== 'dumb'));
    if (!page) return reveal(summary, { animate: !values['no-animation'] });
    const { url, close } = await serve(renderPage(summary, { demo }), { port });
    const opened = !values['no-open'] && await openBrowser(url);
    console.log(`\n  ${demo ? 'The demo' : `Your ${recapYear}`} Wrapped is playing at\n  ${url}\n`);
    console.log(`  ${opened ? 'It should be open in your browser.' : 'Open that address in a browser on this machine.'} Press Ctrl+C when you are done.`);
    await new Promise(done => { for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, done); });
    await close();
  }

  if (command === 'demo') {
    const example = join(dirname(fileURLToPath(import.meta.url)), '../examples/demo.json');
    console.log('  DEMO · Synthetic data, not your usage.');
    await show(await readCollection(example), values.year ? year : 2026, true);
    return;
  }

  const dataDir = resolve(values['data-dir'] ?? join(process.env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'slopify-wrapped'));
  const importedPath = join(dataDir, 'imported.json');
  if (command === 'reset') {
    if (!values.yes) throw new Error('To delete imported stats from this data directory, run slopify-wrapped reset --yes.');
    console.log(await resetImports(dataDir) ? 'Removed imported stats.' : 'No imported stats to remove.');
    return;
  }
  if (command === 'import') {
    const incoming = await readCollection(resolve(file));
    await withCollectionLock(dataDir, async () => {
      const existing = await readCollection(importedPath, { optional: true, imported: true });
      const merged = combine(existing, incoming);
      await writePrivate(importedPath, encodeExport(merged.events, privacy, merged.toolEvents, merged.activityEvents));
      console.log(`Imported ${merged.events.length - existing.events.length} new usage records, ${merged.toolEvents.length - existing.toolEvents.length} new tool calls and ${merged.activityEvents.length - existing.activityEvents.length} new activity records.`);
    });
    return;
  }

  const claudeDirs = values['claude-dir'] ?? [
    join(process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'projects'),
    join(home, '.config', 'claude', 'projects'),
  ];
  const codexHome = process.env.CODEX_HOME ?? join(home, '.codex');
  const codexDirs = values['codex-dir'] ?? [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')];
  const copilotDirs = values['copilot-dir'] ?? [join(home, '.copilot', 'session-state')];
  const copilotDbs = values['copilot-db'] ?? [join(home, '.copilot', 'session-store.db')];
  const machineId = await machineIdentity(dataDir);
  // Read first: imports that this version cannot merge should stop the run before the scan, not after it.
  const imported = await readCollection(importedPath, { optional: true, imported: true });
  // Scanning years of logs takes a while; the robot on stderr shows it is working.
  const local = await withScanProgress(onProgress => scan({ claudeDirs, codexDirs, copilotDirs, copilotDbs, machineId, onProgress,
    extraAgents: { vscodeDirs: values['vscode-dir'], geminiDirs: values['gemini-dir'], opencodeDirs: values['opencode-dir'],
      antigravityDirs: values['antigravity-dir'], grokDirs: values['grok-dir'],
      ...Object.fromEntries(MORE_AGENTS.map(([flag, option]) => [option, values[flag]])) } }));
  warnings(local.diagnostics);
  if (local.toolEvents.some(event => event.mcpServer)) {
    local.toolEvents = identifyLocalServers(local.toolEvents, await mcpSecret(dataDir));
  }
  const collection = combine(local, imported);
  if (command === 'export') {
    const { events, toolEvents, activityEvents } = selectYear(collection, year, timezone);
    const content = encodeExport(events, privacy, toolEvents, activityEvents);
    if (file) {
      await output.save(content);
      console.log(`Exported ${events.length} usage records, ${toolEvents.length} tool calls and ${activityEvents.length} activity records.`);
    } else process.stdout.write(content);
  } else await show(collection, year);
}

main().catch(error => {
  // Never print raw input records or a stack trace.
  console.error(`slopify-wrapped: ${error.message.replace(/[\x00-\x1f\x7f]/g, ' ')}`);
  process.exitCode = 1;
});
