import { join, resolve } from 'node:path';
import { count, total } from '../core.js';
import { addUsage, bareModel, children, hasId } from './io.js';

// The last millisecond of the year 9999. A start time past it is a damaged value.
const LATEST = 253_402_300_799_999;

// HERMES_HOME may list several homes separated by commas. A list that names
// nothing falls back to ~/.hermes; a list that names a missing folder does not.
export function hermesRoots(home, env = {}) {
  const listed = String(env.HERMES_HOME ?? '').split(',').map(entry => entry.trim()).filter(Boolean);
  const roots = listed.length
    ? listed.map(entry => (entry === '~' ? home : entry.startsWith('~/') ? join(home, entry.slice(2)) : entry))
    : [join(home, '.hermes')];
  return [...new Set(roots.map(root => resolve(root)))];
}

// A counter that is absent, negative or not a number counts as zero.
const whole = value => (Number.isFinite(value) && value > 0 ? count(Math.trunc(value)) : 0);

function consume(row, out) {
  let tokens;
  try {
    // Hermes keeps the two cache counters apart from the input, and counts
    // reasoning inside the output, so the four columns are used as they are.
    tokens = { input: whole(row.input), cacheRead: whole(row.cacheRead), cacheWrite: whole(row.cacheWrite), output: whole(row.output) };
    if (!total(tokens)) return;
  } catch { out.diagnostics.invalidRecords++; return; }
  // The start time is always in seconds, with a fraction.
  const time = Number.isFinite(row.started) && row.started > 0 ? Math.floor(row.started * 1000) : 0;
  if (!hasId(row.id) || time <= 0 || time > LATEST) { out.diagnostics.invalidRecords++; return; }
  const model = typeof row.model === 'string' && row.model.trim() ? bareModel(row.model.trim()) : 'unknown';
  // Hermes writes a cost of zero both for free usage and when the provider
  // reported no cost, so only a positive actual cost is taken as the bill.
  const billed = Number.isFinite(row.cost) && row.cost > 0;
  addUsage(out, { agent: 'hermes', session: row.id, identity: ['session', row.id], model, time, tokens },
    billed ? { recordedUsd: row.cost } : {});
}

async function database(path, out) {
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN;');
    const columns = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='sessions'").get()
      ? db.prepare("SELECT name FROM pragma_table_info('sessions')").all().map(row => row.name) : []);
    if (!['id', 'model', 'started_at', 'input_tokens', 'output_tokens'].every(name => columns.has(name))) {
      out.diagnostics.unsupportedLogFiles++;
      return;
    }
    // Every number is read as a float, so a counter too large for JavaScript
    // spoils one row and not the whole database. The column names are constants.
    const number = name => (columns.has(name)
      ? `CASE WHEN typeof(${name}) IN ('integer','real','text') THEN CAST(${name} AS REAL) END` : 'NULL');
    // Only counters, the model name, the start time and the cost leave SQLite:
    // titles, prompts and the messages table are never selected.
    const rows = db.prepare(`SELECT CASE WHEN typeof(id)='text' THEN id END AS id,
      CASE WHEN typeof(model)='text' THEN model END AS model, ${number('started_at')} AS started,
      ${number('input_tokens')} AS input, ${number('output_tokens')} AS output,
      ${number('cache_read_tokens')} AS cacheRead, ${number('cache_write_tokens')} AS cacheWrite,
      ${number('actual_cost_usd')} AS cost FROM sessions`);
    for (const row of rows.iterate()) consume(row, out);
  } catch { out.diagnostics.unreadableFiles++; }
  finally { db?.close(); }
}

// <home>/state.db holds one row of running totals per session, and nothing
// finer, so a session is one usage record dated at the moment it started.
export async function scanHermes(root, out) {
  const entries = await children(root, out.diagnostics);
  if (!entries.some(entry => entry.isFile() && entry.name === 'state.db')) return;
  out.diagnostics.files++;
  await database(join(root, 'state.db'), out);
}
