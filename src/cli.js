#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyPrivacy, dateParts, mergeEvents, summarize } from './core.js';
import { scan } from './scan.js';
import { encodeExport, machineIdentity, readExport, writePrivate } from './storage.js';
import { render } from './terminal.js';

const HELP = `Slopify Wrapped — your AI coding year, in numbers

Usage:
  slopify [generate]           Scan local logs and print your Wrapped
  slopify export [file]        Export stats to a new file, or JSON to stdout
  slopify import <file>        Merge a stats export into this machine's collection
  slopify demo                 Show a Wrapped using synthetic example data

Options:
  --year <YYYY>               Year to include (default: current year in timezone)
  --timezone <IANA zone>       Calendar timezone (default: system timezone)
  --claude-dir <path>          Claude projects directory (repeatable)
  --codex-dir <path>           Codex sessions directory (repeatable)
  --copilot-dir <path>         Copilot CLI session-state directory (repeatable)
  --copilot-db <path>          Copilot CLI SQLite index (repeatable)
  --data-dir <path>            Local machine identity and imported stats
  --config <path>              JSON settings (default: ~/.slopifyrc)
  --no-models                 Replace model names with "a secret model"
  --exclude-model <pattern>   Hide matching models; * wildcard (repeatable)
  --help                     Show this help
  --version                  Show the development version

No network calls. Exports contain allowlisted usage fields, never conversations.
Pricing, gratitude tax, and share-card images are not implemented yet.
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
      || Object.keys(config).some(key => !['models', 'excludeModels', 'timezone'].includes(key))
      || (config.models !== undefined && typeof config.models !== 'boolean')
      || (config.timezone !== undefined && typeof config.timezone !== 'string')
      || (config.excludeModels !== undefined && (!Array.isArray(config.excludeModels)
        || !config.excludeModels.every(pattern => typeof pattern === 'string' && pattern.length <= 200)))) {
      throw new Error();
    }
    return config;
  } catch { throw new Error('Invalid config: use models, excludeModels, and timezone only.'); }
}

function warnings(diagnostics) {
  const { malformedLines, invalidRecords, unreadableFiles, counterResets, forkedSessions } = diagnostics;
  if (malformedLines || invalidRecords || unreadableFiles) {
    console.error(`Skipped ${malformedLines} malformed lines, ${invalidRecords} invalid usage records, and ${unreadableFiles} unreadable files.`);
  }
  if (counterResets) console.error(`${counterResets} Codex counter resets found; totals after resets may be incomplete.`);
  if (forkedSessions) console.error('Forked Codex sessions found: copied legacy usage may be counted more than once.');
  if (diagnostics.copilotDatabaseErrors) console.error(`Could not read ${diagnostics.copilotDatabaseErrors} Copilot usage indexes; use Node 22.13+ and the CLI session-store.db with an assistant_usage_events table.`);
  if (diagnostics.copilotDatabaseSessions) console.error(`Used Copilot SQLite usage for ${diagnostics.copilotDatabaseSessions} sessions without usable CLI usage events.`);
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
    year: { type: 'string' }, timezone: { type: 'string' }, config: { type: 'string' },
    'claude-dir': { type: 'string', multiple: true }, 'codex-dir': { type: 'string', multiple: true },
    'copilot-dir': { type: 'string', multiple: true }, 'copilot-db': { type: 'string', multiple: true },
    'data-dir': { type: 'string' }, 'no-models': { type: 'boolean' },
    'exclude-model': { type: 'string', multiple: true },
  } });
  if (values.help) { process.stdout.write(HELP); return; }
  if (values.version) { console.log('0.1.0-dev.0'); return; }
  const [command = 'generate', file, ...extra] = positionals;
  if (!['generate', 'demo', 'export', 'import'].includes(command)
    || extra.length || (file && !['export', 'import'].includes(command))
    || (command === 'import' && !file)) throw new Error('Invalid command. Run slopify --help for usage.');

  const home = homedir();
  const config = await settings(values.config ?? join(home, '.slopifyrc'), Boolean(values.config));
  const privacy = { models: values['no-models'] ? false : config.models ?? true,
    excludeModels: [...(config.excludeModels ?? []), ...(values['exclude-model'] ?? [])] };
  const timezone = values.timezone ?? config.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(); }
  catch { throw new Error('Invalid timezone: use an IANA zone such as America/New_York.'); }
  const year = values.year === undefined ? dateParts(new Date().toISOString(), timezone).year : Number(values.year);
  if ((values.year !== undefined && !/^\d{4}$/.test(values.year))
    || !Number.isInteger(year) || year < 2000 || year > 9999) throw new Error('Invalid year: use four digits, 2000–9999.');

  if (command === 'demo') {
    const example = join(dirname(fileURLToPath(import.meta.url)), '../examples/demo.json');
    const events = applyPrivacy(await readExport(example), privacy);
    console.log('  DEMO · Synthetic data, not your usage.');
    process.stdout.write(render(summarize(events, { year: values.year ? year : 2026, timezone })));
    return;
  }

  const dataDir = resolve(values['data-dir'] ?? join(process.env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'slopify-wrapped'));
  const importedPath = join(dataDir, 'imported.json');
  if (command === 'import') {
    const incoming = await readExport(resolve(file));
    const existing = await readExport(importedPath, { optional: true });
    const merged = mergeEvents(existing, incoming);
    await writePrivate(importedPath, encodeExport(merged, privacy));
    console.log(`Imported ${merged.length - existing.length} new usage records; ${merged.length} stored. Reimports do not add duplicates.`);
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
  const local = await scan({ claudeDirs, codexDirs, copilotDirs, copilotDbs, machineId: await machineIdentity(dataDir) });
  warnings(local.diagnostics);
  const imported = await readExport(importedPath, { optional: true });
  const events = applyPrivacy(mergeEvents(local.events, imported), privacy)
    .filter(event => dateParts(event.timestamp, timezone).year === year);
  if (command === 'export') {
    const content = encodeExport(events, privacy);
    if (file) {
      await writePrivate(resolve(file), content, { overwrite: false });
      console.log(`Exported ${events.length} usage records. Model privacy settings applied.`);
    } else process.stdout.write(content);
  } else process.stdout.write(render(summarize(events, { year, timezone })));
}

main().catch(error => {
  // Never print raw input records or a stack trace.
  console.error(`slopify: ${error.message.replace(/[\x00-\x1f\x7f]/g, ' ')}`);
  process.exitCode = 1;
});
