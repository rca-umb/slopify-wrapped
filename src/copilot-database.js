import { stat } from 'node:fs/promises';
import { copilotDatabaseEvent, createCallNames } from './adapters/copilot.js';

export async function readCopilotDatabase(path, { machineId, diagnostics }) {
  try { if (!(await stat(path)).isFile()) return []; }
  catch (error) {
    if (error.code !== 'ENOENT') diagnostics.copilotDatabaseErrors++;
    return [];
  }
  let database;
  const events = [];
  // Rows come in the order each session wrote them, so that alike calls are numbered as written.
  const name = createCallNames();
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
    for (const row of statement.iterate()) {
      try { events.push({ ...copilotDatabaseEvent(row, name), machineId }); }
      catch { diagnostics.invalidRecords++; }
    }
  } catch {
    // Keep the calls read before the failure. Do not leak SQL, paths, or data.
    diagnostics.copilotDatabaseErrors++;
  } finally { database?.close(); }
  return events;
}
