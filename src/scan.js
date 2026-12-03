import { createReadStream } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { basename, dirname, join } from 'node:path';
import { createClaudeParser } from './adapters/claude.js';
import { createCodexParser } from './adapters/codex.js';
import { createCopilotParser, canonicalizeCopilot } from './adapters/copilot.js';
import { createToolParser } from './adapters/tools.js';
import { readCopilotDatabase } from './copilot-database.js';
import { mergeEvents, mergeToolEvents } from './core.js';

async function* logFiles(directory, diagnostics) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code !== 'ENOENT') diagnostics.unreadableFiles++;
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    // Do not follow symlinks out of the selected log roots.
    if (entry.isDirectory()) yield* logFiles(path, diagnostics);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path;
  }
}

export async function scan({ claudeDirs = [], codexDirs = [], copilotDirs = [], copilotDbs = [], machineId }) {
  const diagnostics = { files: 0, malformedLines: 0, invalidRecords: 0,
    unreadableFiles: 0, counterResets: 0, forkedSessions: 0,
    copilotDatabaseErrors: 0, copilotDatabaseSessions: 0, invalidToolRecords: 0 };
  const events = [];
  const toolEvents = [];
  const seen = new Set();
  const copilotEvents = [];
  for (const [agent, roots] of [['claude-code', claudeDirs], ['codex', codexDirs], ['copilot-cli', copilotDirs]]) {
    for (const root of roots) {
      for await (const path of logFiles(root, diagnostics)) {
        if (agent === 'copilot-cli' && basename(path) !== 'events.jsonl') continue;
        let canonical;
        try { canonical = `${agent}:${await realpath(path)}`; }
        catch { diagnostics.unreadableFiles++; continue; }
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        diagnostics.files++;
        const fallback = basename(path, '.jsonl');
        const parse = agent === 'claude-code' ? createClaudeParser(fallback)
          : agent === 'copilot-cli' ? createCopilotParser(basename(dirname(path)))
            : createCodexParser(fallback, diagnostics);
        const parseTools = createToolParser(agent, agent === 'copilot-cli' ? basename(dirname(path)) : fallback, diagnostics);
        const stream = createReadStream(path, { encoding: 'utf8' });
        const lines = createInterface({ input: stream, crlfDelay: Infinity });
        try {
          for await (const line of lines) {
            if (!line.trim()) continue;
            let record;
            try { record = JSON.parse(line); }
            catch { diagnostics.malformedLines++; continue; }
            try {
              const event = parse(record);
              if (event) (agent === 'copilot-cli' ? copilotEvents : events).push({ ...event, machineId });
            } catch { diagnostics.invalidRecords++; }
            try { toolEvents.push(...parseTools(record).map(event => ({ ...event, machineId }))); }
            catch { diagnostics.invalidToolRecords++; }
          }
        } catch { diagnostics.unreadableFiles++; }
        finally { lines.close(); stream.destroy(); }
      }
    }
  }
  const normalizedCopilot = canonicalizeCopilot(copilotEvents);
  events.push(...normalizedCopilot);
  const excludedSessions = new Set(normalizedCopilot.map(event => event.sessionId));
  const seenDatabases = new Set();
  for (const path of copilotDbs) {
    let canonical;
    try { canonical = await realpath(path); }
    catch (error) {
      if (error.code !== 'ENOENT') diagnostics.copilotDatabaseErrors++;
      continue;
    }
    if (seenDatabases.has(canonical)) continue;
    seenDatabases.add(canonical);
    events.push(...await readCopilotDatabase(canonical, { machineId, diagnostics, excludedSessions }));
  }
  return { events: mergeEvents(events), toolEvents: mergeToolEvents(toolEvents), diagnostics };
}
