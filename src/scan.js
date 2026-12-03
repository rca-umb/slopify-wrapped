import { createReadStream } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { basename, join } from 'node:path';
import { createClaudeParser } from './adapters/claude.js';
import { createCodexParser } from './adapters/codex.js';
import { mergeEvents } from './core.js';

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

export async function scan({ claudeDirs = [], codexDirs = [], machineId }) {
  const diagnostics = { files: 0, malformedLines: 0, invalidRecords: 0,
    unreadableFiles: 0, counterResets: 0, forkedSessions: 0 };
  const events = [];
  const seen = new Set();
  for (const [agent, roots] of [['claude-code', claudeDirs], ['codex', codexDirs]]) {
    for (const root of roots) {
      for await (const path of logFiles(root, diagnostics)) {
        const canonical = `${agent}:${await realpath(path)}`;
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        diagnostics.files++;
        const fallback = basename(path, '.jsonl');
        const parse = agent === 'claude-code' ? createClaudeParser(fallback) : createCodexParser(fallback, diagnostics);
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
              if (event) events.push({ ...event, machineId });
            } catch { diagnostics.invalidRecords++; }
          }
        } catch { diagnostics.unreadableFiles++; }
        finally { lines.close(); stream.destroy(); }
      }
    }
  }
  return { events: mergeEvents(events), diagnostics };
}
