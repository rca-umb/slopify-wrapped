import { join } from 'node:path';
import { count, hash, total } from '../core.js';
import { pricingFields } from '../pricing.js';
import { addTool, addUsage, children, files, hasId, records } from './io.js';

function consume(message, out) {
  if (!['assistant', 'compaction'].includes(message?.role) || !hasId(message.sessionID) || !hasId(message.id)) return;
  if (message.role === 'compaction' && message.status !== 'completed') return;
  const usage = message.tokens;
  if (!usage || usage.input == null || usage.output == null) return;
  try {
    const tokens = { input: count(usage.input), cacheRead: count(usage.cache?.read),
      cacheWrite: count(usage.cache?.write), output: count(usage.output) };
    const reasoning = count(usage.reasoning);
    // Older producers include reasoning in output. A reported total distinguishes that layout.
    if (usage.total !== total(tokens)) tokens.output = count(tokens.output + reasoning);
    const model = message.modelID ?? message.model?.id ?? message.model?.modelID;
    const provider = message.providerID ?? message.model?.providerID;
    const verifiedProvider = (provider === 'anthropic' && /^claude-/.test(model)) ||
      (provider === 'google' && /^gemini-/.test(model)) ||
      (provider === 'openai' && /^(?:gpt-|o[134](?:-|$))/.test(model));
    addUsage(out, { agent: 'opencode', session: message.sessionID, identity: [message.sessionID, message.id],
      model, time: message.time?.created, tokens }, verifiedProvider ? pricingFields('opencode', usage, message) : { serviceTier: 'unknown' });
  } catch { out.diagnostics.invalidRecords++; }
}

function consumePart(part, out) {
  if (part?.type !== 'tool' || !hasId(part.tool) || !hasId(part.callID) || !hasId(part.sessionID)) return;
  addTool(out, { agent: 'opencode', session: part.sessionID, identity: [part.sessionID, part.callID],
    time: part.state?.time?.start, name: part.tool });
}

function messageRows(db, table, fields, where) {
  // The projection keeps message text and tool payloads inside SQLite. The table,
  // JSON paths and column names are constants chosen by the adapter.
  return db.prepare(`SELECT id, session_id, ${fields} FROM ${table} WHERE json_valid(data) AND ${where}`).iterate();
}

function forkCutoffs(db, tables, hasSeq) {
  const cutoffs = new Map();
  if (!tables.has('session_v2') || !hasSeq) return cutoffs;
  const columns = new Set(db.prepare('PRAGMA table_info(session_v2)').all().map(row => row.name));
  if (!columns.has('fork_boundary') || !columns.has('fork_session_id')) return cutoffs;
  const boundary = db.prepare('SELECT seq FROM session_message WHERE session_id = ? AND id = ?');
  for (const row of db.prepare('SELECT id, fork_session_id, fork_boundary FROM session_v2 WHERE fork_boundary IS NOT NULL').iterate()) {
    let fork;
    try { fork = JSON.parse(row.fork_boundary); } catch { continue; }
    if (!hasId(fork?.messageID) || !['before','through'].includes(fork.type)) continue;
    const point = boundary.get(row.fork_session_id, fork.messageID)?.seq;
    if (Number.isSafeInteger(point)) cutoffs.set(row.id, fork.type === 'before' ? point - 1 : point);
  }
  return cutoffs;
}

async function database(path, out) {
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN;');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('session_message','session_v2','message','part')").all().map(row => row.name));
    const usageFields = `json_extract(data,'$.tokens') AS tokens, json_extract(data,'$.time.created') AS created,
      COALESCE(json_extract(data,'$.modelID'),json_extract(data,'$.model.id'),json_extract(data,'$.model.modelID')) AS model,
      COALESCE(json_extract(data,'$.model.providerID'),json_extract(data,'$.providerID')) AS provider`;
    for (const table of ['session_message', 'message']) {
      if (!tables.has(table)) continue;
      const v2 = table === 'session_message';
      const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
      const role = v2 ? 'type' : "json_extract(data,'$.role')";
      const cachedTime = cols.has('time_created') ? 'time_created' : 'NULL';
      const seq = cols.has('seq') ? 'seq' : 'NULL';
      const cutoffs = v2 ? forkCutoffs(db, tables, cols.has('seq')) : new Map();
      const fields = `${usageFields}, ${role} AS role, ${cachedTime} AS rowTime, ${seq} AS seq,
        json_extract(data,'$.status') AS status,
        CASE WHEN COALESCE(json_extract(data,'$.model.providerID'),json_extract(data,'$.providerID')) = 'claude-agent' THEN
        (SELECT json_extract(value,'$.native.sessionID') FROM json_each(data,'$.content')
        WHERE type='object' AND json_extract(value,'$.native.sessionID') IS NOT NULL LIMIT 1) END AS claudeSession`;
      for (const row of messageRows(db, table, fields, `${role} IN ('assistant','compaction') AND json_type(data,'$.tokens')='object'`)) {
        if (cutoffs.has(row.session_id) && row.seq <= cutoffs.get(row.session_id)) continue;
        if (row.claudeSession && out.nativeClaudeSessions?.has(hash('claude-code', row.claudeSession))) continue;
        consume({ role: row.role, id: row.id, sessionID: row.session_id, status: row.status,
          tokens: JSON.parse(row.tokens), modelID: row.model, providerID: row.provider, time: { created: row.created ?? row.rowTime } }, out);
      }
    }
    if (tables.has('part')) {
      const fields = `json_extract(data,'$.tool') AS tool, json_extract(data,'$.callID') AS callID,
        json_extract(data,'$.state.time.start') AS start`;
      for (const row of messageRows(db, 'part', fields, "json_extract(data,'$.type')='tool'")) {
        consumePart({ type: 'tool', tool: row.tool, callID: row.callID, sessionID: row.session_id,
          state: { time: { start: row.start } } }, out);
      }
    }
    if (!tables.has('message') && !tables.has('session_message')) out.diagnostics.invalidRecords++;
  } catch { out.diagnostics.unreadableFiles++; }
  finally { db?.close(); }
}

export async function scanOpenCode(root, out) {
  const entries = await children(root, out.diagnostics);
  for (const entry of entries) {
    if (!entry.isFile() || !/^opencode(?:-[\w.-]+)?\.db$/.test(entry.name)) continue;
    out.diagnostics.files++;
    await database(join(root, entry.name), out);
  }
  if (!entries.some(entry => entry.isDirectory() && entry.name === 'storage')) return;
  for (const [type, accept] of [['message', consume], ['part', consumePart]]) {
    for await (const path of files(join(root, 'storage', type), out.diagnostics, name => name.endsWith('.json'), 1)) {
      for await (const record of records(path, out.diagnostics)) accept(record, out);
    }
  }
}
