import { stat } from 'node:fs/promises';
import { setImmediate as breathe } from 'node:timers/promises';
import { copilotDatabaseEvent, canonicalizeCopilot } from './adapters/copilot.js';

export async function readCopilotDatabase(path, { machineId, diagnostics, excludedSessions }) {
  try { if (!(await stat(path)).isFile()) return []; }
  catch (error) {
    if (error.code !== 'ENOENT') diagnostics.copilotDatabaseErrors++;
    return [];
  }
  let database;
  const events = [];
  try {
    const { DatabaseSync } = await import('node:sqlite');
    database = new DatabaseSync(path, { readOnly: true });
    database.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;');
    // Older indexes have no usage table. That is not an error; there is nothing to read.
    if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'assistant_usage_events'").get()) return [];
    // Never SELECT * or read turns: message text is not needed for usage stats.
    const statement = database.prepare(`SELECT rowid AS usage_rowid,
      session_id, turn_index, model, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, reasoning_tokens, created_at
      FROM assistant_usage_events ORDER BY session_id, created_at, turn_index, rowid`);
    let rows = 0;
    for (const row of statement.iterate()) {
      // Reading rows never waits on I/O. Pause now and then so timers, such as
      // the scan animation, still run during a large index.
      if (++rows % 1000 === 0) await breathe();
      try {
        const event = copilotDatabaseEvent(row);
        if (!excludedSessions.has(event.sessionId)) events.push({ ...event, machineId });
      } catch { diagnostics.invalidRecords++; }
    }
  } catch {
    // Partial reads are not a reliable snapshot. Do not leak SQL, paths, or data.
    diagnostics.copilotDatabaseErrors++;
    return [];
  } finally { database?.close(); }
  const sessions = new Set(events.map(event => event.sessionId));
  for (const session of sessions) excludedSessions.add(session);
  diagnostics.copilotDatabaseSessions += sessions.size;
  return canonicalizeCopilot(events);
}
