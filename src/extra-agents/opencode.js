import { join } from 'node:path';
import { TOKEN_KEYS, hash, total } from '../core.js';
import { pricingFields } from '../pricing.js';
import { addTool, addUsage, children, files, hasId, records } from './io.js';

// A malformed count reads as zero, so the rest of the record still counts.
const amount = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
const dollars = value => (Number.isFinite(value) && value > 0 ? value : null);
const dated = time => Number.isSafeInteger(time) && time > 0;
const day = time => new Date(time).toISOString().slice(0, 10);

function readTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const tokens = { input: amount(usage.input), cacheRead: amount(usage.cache?.read),
    cacheWrite: amount(usage.cache?.write), output: amount(usage.output) };
  try {
    // Older producers include reasoning in output. A reported total distinguishes that layout.
    if (usage.total !== total(tokens)) tokens.output += amount(usage.reasoning);
    return total(tokens) > 0 ? tokens : null;
  } catch { return null; }
}

function priceFields(model, provider, usd) {
  const verified = (provider === 'anthropic' && /^claude-/.test(model)) ||
    (provider === 'google' && /^gemini-/.test(model)) ||
    (provider === 'openai' && /^(?:gpt-|o[134](?:-|$))/.test(model));
  // OpenCode records what it charged for each step; where it did, that is the bill.
  return { ...(verified ? pricingFields('opencode') : { serviceTier: 'unknown' }), ...(usd === null ? {} : { recordedUsd: usd }) };
}

const key = (session, message) => `${session}\n${message}`;

// Messages and their steps from every store, held until all are read: an older
// OpenCode overwrites a message's tokens with each step, keeping only the last,
// while each step's own count survives as a step-finish part.
function noteMessage(state, message) {
  if (!['assistant', 'compaction'].includes(message?.role) || !hasId(message.sessionID) || !hasId(message.id)) return;
  const at = key(message.sessionID, message.id);
  const info = state.info.get(at) ?? { session: message.sessionID, id: message.id };
  info.model ??= message.modelID ?? message.model?.id ?? message.model?.modelID;
  info.provider ??= message.providerID ?? message.model?.providerID;
  if (!dated(info.time) && dated(message.time?.created)) info.time = message.time.created;
  // What OpenCode adds to its session totals for this message: the message's own
  // tokens, field by field, even where its steps are what this scan counts.
  const usage = message.tokens ?? {};
  const ledger = { input: amount(usage.input), cacheRead: amount(usage.cache?.read), cacheWrite: amount(usage.cache?.write),
    output: amount(usage.output) + amount(usage.reasoning), usd: Number.isFinite(message.cost) ? message.cost : 0 };
  info.ledger = Object.fromEntries(Object.entries(ledger).map(([name, value]) => [name, Math.max(info.ledger?.[name] ?? 0, value)]));
  state.info.set(at, info);
  const tokens = readTokens(message.tokens);
  if (tokens) state.messages.push({ at, tokens, usd: dollars(message.cost) });
}

function noteStep(state, part) {
  if (part?.type !== 'step-finish' || !hasId(part.id) || !hasId(part.sessionID) || !hasId(part.messageID)) return;
  const at = key(part.sessionID, part.messageID);
  if (!state.steps.has(at)) state.steps.set(at, new Map());
  const steps = state.steps.get(at);
  const tokens = readTokens(part.tokens);
  const seen = steps.get(part.id);
  if (!tokens) { if (!seen) steps.set(part.id, null); return; }
  // The same step stored twice (SQLite and JSON) is one step; only the database dates it.
  steps.set(part.id, { tokens: seen ? Object.fromEntries(TOKEN_KEYS.map(name => [name, Math.max(seen.tokens[name], tokens[name])])) : tokens,
    usd: seen?.usd ?? dollars(part.cost), time: seen?.time ?? (dated(part.time) ? part.time : undefined) });
}

function finish(state, out) {
  // A message with no time of its own takes its neighbour's in the same session.
  const sessions = Map.groupBy([...state.info.values()], info => info.session);
  for (const list of sessions.values()) {
    list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    list.forEach((info, index) => {
      if (dated(info.time)) return;
      info.time = list.slice(0, index).findLast(other => dated(other.time))?.time
        ?? list.slice(index + 1).find(other => dated(other.time))?.time;
    });
  }
  const add = (info, identity, row, time = info.time) => addUsage(out, { agent: 'opencode', session: info.session,
    identity, model: info.model, time, tokens: row.tokens }, priceFields(info.model, info.provider, row.usd));
  const own = new Map();
  for (const row of state.messages) {
    const seen = own.get(row.at);
    own.set(row.at, seen ? { tokens: Object.fromEntries(TOKEN_KEYS.map(name => [name, Math.max(seen.tokens[name], row.tokens[name])])),
      usd: seen.usd === null ? row.usd : row.usd === null ? seen.usd : Math.max(seen.usd, row.usd) } : row);
    // Where the steps survive, they are the record; the message holds only the last of them.
    if (state.skipped.has(row.at) || [...state.steps.get(row.at)?.values() ?? []].some(Boolean)) continue;
    const info = state.info.get(row.at);
    add(info, [info.session, info.id], row);
  }
  for (const [at, steps] of state.steps) {
    if (state.skipped.has(at)) continue;
    const [session, message] = at.split('\n');
    const info = state.info.get(at) ?? { session, id: message };
    // The first step carries the message's id: a message read before any of its
    // steps holds at most the first one's tokens, and later steps add rows.
    const found = [...steps].filter(([, step]) => step).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (found.length && own.has(at)) found[0][1] = withShortfall(found, own.get(at));
    found.forEach(([id, step], index) => add(info, index ? [session, message, 'step', id] : [session, message], step, step.time ?? info.time));
  }
  addTotals(state, sessions, out);
}

// OpenCode writes each step's tokens to its step-finish part, then over the
// message's. A message holding more of a kind than its steps add up to has lost
// a step's part: the reply counts the larger figure, the difference on the row
// that carries the message's id, with the cost the message holds beyond its steps.
function withShortfall(steps, message) {
  const first = steps[0][1];
  const short = Object.fromEntries(TOKEN_KEYS.map(name =>
    [name, Math.max(0, message.tokens[name] - steps.reduce((sum, [, step]) => sum + step.tokens[name], 0))]));
  if (!TOKEN_KEYS.some(name => short[name])) return first;
  const paid = steps.every(([, step]) => step.usd !== null) ? steps.reduce((sum, [, step]) => sum + step.usd, 0) : null;
  const usd = paid !== null && message.usd > paid ? first.usd + message.usd - paid : first.usd;
  return { ...first, tokens: Object.fromEntries(TOKEN_KEYS.map(name => [name, first.tokens[name] + short[name]])), usd };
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

const columns = (db, table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));

function forkCutoffs(db, tables, hasSeq) {
  const cutoffs = new Map();
  if (!tables.has('session_v2') || !hasSeq) return cutoffs;
  const cols = columns(db, 'session_v2');
  if (!cols.has('fork_boundary') || !cols.has('fork_session_id')) return cutoffs;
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

// A session's running totals also hold calls that write no message (titles,
// summaries, compaction attempts), messages since reverted and messages a
// migration did not carry over. What they hold beyond what OpenCode added for
// the messages found here is spread evenly over the days the session was used.
// A fork's totals start at zero, so the messages it copied are not its own.
function readTotals(db, tables, state) {
  if (!tables.has('session_v2')) return;
  const cols = columns(db, 'session_v2');
  const wanted = ['cost', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write'];
  if (!wanted.every(name => cols.has(name))) return;
  const optional = ['model', 'time_created', 'time_updated'].map(name => `${cols.has(name) ? name : 'NULL'} AS ${name}`).join(', ');
  for (const row of db.prepare(`SELECT id, ${wanted.join(', ')}, ${optional} FROM session_v2`).iterate()) {
    if (!hasId(row.id)) continue;
    let model;
    try { model = row.model ? JSON.parse(row.model) : null; } catch { model = null; }
    const whole = { input: amount(row.tokens_input), cacheRead: amount(row.tokens_cache_read),
      cacheWrite: amount(row.tokens_cache_write), output: amount(row.tokens_output) + amount(row.tokens_reasoning) };
    const seen = state.totals.get(row.id);
    // A copy of the same database holds the same session; keep the one that got further.
    if (seen && TOKEN_KEYS.reduce((sum, name) => sum + seen.whole[name] - whole[name], 0) >= 0) continue;
    state.totals.set(row.id, { whole, cost: Number.isFinite(row.cost) ? row.cost : null, model: hasId(model?.id) ? model : null,
      days: [row.time_created, row.time_updated].filter(dated).map(day) });
  }
}

function addTotals(state, sessions, out) {
  for (const [session, totals] of state.totals) {
    const mine = sessions.get(session) ?? [];
    const counted = name => mine.reduce((sum, info) => sum + (info.ledger?.[name] ?? 0), 0);
    const extra = Object.fromEntries(TOKEN_KEYS.map(name => [name, Math.max(0, totals.whole[name] - counted(name))]));
    const size = TOKEN_KEYS.reduce((sum, name) => sum + extra[name], 0);
    if (!(size > 0) || !Number.isSafeInteger(size)) continue;
    const used = new Set(mine.filter(info => dated(info.time)).map(info => day(info.time)));
    const days = [...(used.size ? used : new Set(totals.days))].sort();
    if (!days.length) { out.diagnostics.invalidRecords++; continue; }
    const latest = mine.findLast(info => hasId(info.model));
    const name = totals.model?.id ?? latest?.model ?? 'unknown';
    const provider = totals.model ? totals.model.providerID : latest?.provider;
    const usd = dollars(totals.cost === null ? null : totals.cost - counted('usd'));
    days.forEach((date, index) => {
      const tokens = Object.fromEntries(TOKEN_KEYS.map(name => [name,
        Math.floor(extra[name] / days.length) + (index < extra[name] % days.length ? 1 : 0)]));
      if (!TOKEN_KEYS.some(name => tokens[name])) return;
      const share = usd === null ? null : usd * TOKEN_KEYS.reduce((sum, name) => sum + tokens[name], 0) / size;
      addUsage(out, { agent: 'opencode', session, identity: ['session-total', session, date], model: name,
        time: `${date}T12:00:00.000Z`, tokens }, { ...priceFields(name, provider, share), aggregate: true });
    });
  }
}

async function database(path, state, out) {
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN;');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('session_message','session_v2','message','part')").all().map(row => row.name));
    const usageFields = `json_extract(data,'$.tokens') AS tokens, json_extract(data,'$.cost') AS cost, json_extract(data,'$.time.created') AS created,
      COALESCE(json_extract(data,'$.modelID'),json_extract(data,'$.model.id'),json_extract(data,'$.model.modelID')) AS model,
      COALESCE(json_extract(data,'$.model.providerID'),json_extract(data,'$.providerID')) AS provider`;
    for (const table of ['session_message', 'message']) {
      if (!tables.has(table)) continue;
      const v2 = table === 'session_message';
      const cols = columns(db, table);
      const role = v2 ? 'type' : "json_extract(data,'$.role')";
      const cachedTime = cols.has('time_created') ? 'time_created' : 'NULL';
      const seq = cols.has('seq') ? 'seq' : 'NULL';
      const cutoffs = v2 ? forkCutoffs(db, tables, cols.has('seq')) : new Map();
      const fields = `${usageFields}, ${role} AS role, ${cachedTime} AS rowTime, ${seq} AS seq,
        CASE WHEN COALESCE(json_extract(data,'$.model.providerID'),json_extract(data,'$.providerID')) = 'claude-agent' THEN
        (SELECT json_extract(value,'$.native.sessionID') FROM json_each(data,'$.content')
        WHERE type='object' AND json_extract(value,'$.native.sessionID') IS NOT NULL LIMIT 1) END AS claudeSession`;
      for (const row of messageRows(db, table, fields, `${role} IN ('assistant','compaction') AND json_type(data,'$.tokens')='object'`)) {
        if (cutoffs.has(row.session_id) && row.seq <= cutoffs.get(row.session_id)) continue;
        let usage;
        try { usage = JSON.parse(row.tokens); } catch { out.diagnostics.invalidRecords++; continue; }
        const message = { role: row.role, id: row.id, sessionID: row.session_id, tokens: usage, cost: row.cost,
          modelID: row.model, providerID: row.provider, time: { created: row.created ?? row.rowTime } };
        noteMessage(state, message);
        if (row.claudeSession && out.nativeClaudeSessions?.has(hash('claude-code', row.claudeSession))) {
          state.skipped.add(key(row.session_id, row.id));
        }
      }
    }
    readTotals(db, tables, state);
    if (tables.has('part')) {
      const cols = columns(db, 'part');
      const fields = `json_extract(data,'$.type') AS type, json_extract(data,'$.tool') AS tool, json_extract(data,'$.callID') AS callID,
        json_extract(data,'$.state.time.start') AS start, json_extract(data,'$.tokens') AS tokens, json_extract(data,'$.cost') AS cost,
        ${cols.has('message_id') ? 'COALESCE(message_id,json_extract(data,\'$.messageID\'))' : "json_extract(data,'$.messageID')"} AS messageID,
        ${cols.has('time_created') ? 'time_created' : 'NULL'} AS rowTime`;
      for (const row of messageRows(db, 'part', fields, "json_extract(data,'$.type') IN ('tool','step-finish')")) {
        if (row.type === 'tool') {
          consumePart({ type: 'tool', tool: row.tool, callID: row.callID, sessionID: row.session_id,
            state: { time: { start: row.start } } }, out);
          continue;
        }
        let tokens;
        try { tokens = JSON.parse(row.tokens); } catch { tokens = null; }
        noteStep(state, { type: row.type, id: row.id, sessionID: row.session_id, messageID: row.messageID,
          tokens, cost: row.cost, time: row.rowTime });
      }
    }
    if (!tables.has('message') && !tables.has('session_message')) out.diagnostics.invalidRecords++;
  } catch { out.diagnostics.unreadableFiles++; }
  finally { db?.close(); }
}

export async function scanOpenCode(root, out) {
  const state = { info: new Map(), messages: [], steps: new Map(), skipped: new Set(), totals: new Map() };
  const entries = await children(root, out.diagnostics);
  for (const entry of entries) {
    if (!entry.isFile() || !/^opencode(?:-[\w.-]+)?\.db$/.test(entry.name)) continue;
    out.diagnostics.files++;
    await database(join(root, entry.name), state, out);
  }
  if (entries.some(entry => entry.isDirectory() && entry.name === 'storage')) {
    for (const [type, accept] of [['message', record => noteMessage(state, record)],
      ['part', record => record?.type === 'step-finish' ? noteStep(state, { ...record, time: undefined }) : consumePart(record, out)]]) {
      for await (const path of files(join(root, 'storage', type), out.diagnostics, name => name.endsWith('.json'), 1)) {
        for await (const record of records(path, out.diagnostics)) accept(record);
      }
    }
  }
  finish(state, out);
}
