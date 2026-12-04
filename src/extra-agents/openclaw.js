import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { addUsage, bareModel, children, files, records } from './io.js';

// The last millisecond of the year 9999. A larger number is not a time.
const LAST_INSTANT = 253_402_300_799_999;

// OPENCLAW_DIR is one home or a comma-separated list. Without it, the home is
// looked for under OpenClaw's name and the three names it had before.
export function openClawRoots(home, env = {}) {
  const listed = (typeof env.OPENCLAW_DIR === 'string' ? env.OPENCLAW_DIR : '').split(',')
    .map(entry => entry.trim()).filter(Boolean)
    .map(entry => entry === '~' ? home : entry.startsWith('~/') ? join(home, entry.slice(2)) : entry);
  return [...new Set(listed.length ? listed : ['.openclaw', '.clawdbot', '.moltbot', '.moldbot'].map(name => join(home, name)))];
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
// A counter that is absent or is not a whole number counts as zero.
const whole = value => Number.isInteger(value) && value >= 0 ? value : 0;

// Milliseconds since 1970 as a number, or an ISO time with a timezone.
function millis(value) {
  const time = typeof value === 'number' ? Math.trunc(value)
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
  return time >= 0 && time <= LAST_INSTANT ? time : null;
}

// A session file keeps its name when it is archived: <session>.jsonl,
// <session>.jsonl.deleted.<time> or <session>.jsonl.reset.<time>.
function sessionName(name) {
  const at = name.indexOf('.jsonl');
  const suffix = at < 0 ? '' : name.slice(at);
  if (suffix !== '.jsonl' && !suffix.startsWith('.jsonl.deleted.') && !suffix.startsWith('.jsonl.reset.')) return null;
  return name.slice(0, at) || name;
}

// One transcript record, from a session file or a database row. `reader` holds
// the session and the model it last switched to.
function read(record, reader, rowTime, out) {
  if (!object(record)) return null;
  if (record.type === 'model_change' || (record.type === 'custom' && record.customType === 'model-snapshot')) {
    // A snapshot names the model under `data`, a model change on the record itself.
    const source = object(record.data) ? record.data : record;
    reader.model = text(source.modelId) ?? text(source.model) ?? reader.model;
    return null;
  }
  const message = record.message;
  if (record.type !== 'message' || !object(message) || message.role !== 'assistant' || message.usage == null) return null;
  const usage = message.usage;
  if (!object(usage)) { out.diagnostics.invalidRecords++; return null; }
  // `input` is the uncached prompt and `output` already holds the reasoning.
  const tokens = { input: whole(usage.input), cacheRead: whole(usage.cacheRead), cacheWrite: whole(usage.cacheWrite), output: whole(usage.output) };
  const counted = tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
  const reported = Math.max(whole(usage.totalTokens), counted);
  if (!Number.isSafeInteger(reported)) { out.diagnostics.invalidRecords++; return null; }
  // A record with only a total says nothing about what kind of tokens they were.
  if (!counted) return null;
  const time = millis(message.timestamp) ?? millis(record.timestamp) ?? rowTime;
  if (time === null) { out.diagnostics.invalidRecords++; return null; }
  return { session: reader.session, time, tokens, extra: reported - counted,
    model: text(message.modelId) ?? text(message.model) ?? reader.model ?? 'unknown',
    // What OpenClaw worked out this message cost, from the prices it holds for the model.
    // It writes zero for a model it holds no price for, so a zero is left to the estimate.
    cost: object(usage.cost) && typeof usage.cost.total === 'number' ? usage.cost.total : null,
    // Only the database gives every event an ID; older session files have none.
    event: reader.ids ? text(record.id) : null };
}

// A row holds the whole event, text included. Only the fields `read` looks at
// leave SQLite, rebuilt into a small record of the same shape. Rows that can
// hold neither usage nor a model switch are not parsed at all.
const at = path => `json_extract(event_json,'$.${path}')`;
const source = prefix => `'modelId',${at(`${prefix}modelId`)},'model',${at(`${prefix}model`)}`;
const ROWS = `SELECT CASE WHEN typeof(session_id)='text' THEN session_id END AS session,
  CASE WHEN typeof(created_at) IN ('integer','real') AND created_at BETWEEN 0 AND ${LAST_INSTANT} THEN CAST(created_at AS INTEGER) END AS created,
  CASE WHEN typeof(event_json)='text' AND json_valid(event_json) THEN json_object(
    'type',${at('type')},'id',${at('id')},'customType',${at('customType')},'timestamp',${at('timestamp')},${source('')},
    'data',json(CASE WHEN json_type(event_json,'$.data')='object' THEN json_object(${source('data.')}) END),
    'message',json(CASE WHEN json_type(event_json,'$.message')='object' THEN json_object('role',${at('message.role')},
      'usage',${at('message.usage')},'timestamp',${at('message.timestamp')},${source('message.')}) END)) END AS event
  FROM transcript_events
  WHERE instr(event_json,'"usage"') OR instr(event_json,'"model_change"') OR instr(event_json,'"model-snapshot"')
  ORDER BY session_id, seq`;

// agents/<agent>/agent/openclaw-agent.sqlite: the live sessions of one agent, from OpenClaw 2026.9.
async function database(path, state, out) {
  out.diagnostics.files++;
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN;');
    const columns = new Set(db.prepare('PRAGMA table_info(transcript_events)').all().map(row => row.name));
    if (!['session_id', 'seq', 'event_json', 'created_at'].every(name => columns.has(name))) {
      out.diagnostics.unsupportedLogFiles++;
      return;
    }
    let reader = null;
    for (const row of db.prepare(ROWS).iterate()) {
      if (row.event === null) { out.diagnostics.malformedLines++; continue; }
      if (typeof row.session !== 'string') { out.diagnostics.invalidRecords++; continue; }
      if (reader?.session !== row.session) reader = { session: row.session, ids: true, model: null };
      // A message with no time of its own happened when its row was written.
      const entry = read(JSON.parse(row.event), reader, row.created, out);
      if (entry) state.sqlite.push(entry);
    }
  } catch { out.diagnostics.unreadableFiles++; }
  finally { db?.close(); }
}

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// What a message looks like in both stores: where, when and how many tokens.
const place = entry => [entry.session, entry.time, entry.tokens, entry.extra];

// `openclaw doctor --fix` copies session files into the database and leaves the
// files behind, and an archived or renamed home repeats what the live one holds.
// A database event wins over every file copy of it, whatever cost the copy has,
// because the database can carry a corrected cost.
function emit(state, out) {
  const events = new Set();
  const contents = new Set();
  const migrated = new Set();
  const kept = [];
  const keys = entry => {
    const match = JSON.stringify([...place(entry), entry.model]);
    return [match, `${match}${entry.cost}`];
  };
  // Events with an ID go first, so one without an ID that says the same is the copy.
  for (const entry of [...state.sqlite.filter(entry => entry.event), ...state.sqlite.filter(entry => !entry.event)]) {
    const [match, content] = keys(entry);
    const id = entry.event && JSON.stringify([entry.session, entry.event]);
    if (id ? events.has(id) : contents.has(content)) continue;
    if (id) events.add(id);
    contents.add(content);
    migrated.add(match);
    kept.push(entry);
  }
  for (const entry of state.jsonl) {
    const [match, content] = keys(entry);
    if (migrated.has(match) || contents.has(content)) continue;
    contents.add(content);
    kept.push(entry);
  }

  // A later home can hold the database copy of a message an earlier one had in
  // a file, so every call settles all homes again and replaces what it added before.
  let rest = 0;
  for (const event of out.events) if (!state.events.has(event)) out.events[rest++] = event;
  out.events.length = rest;
  // A message keeps one identity before and after it moves into the database:
  // its place, and its turn among the few that share that place.
  kept.sort((a, b) => a.time - b.time || order(a.event ?? '', b.event ?? '') || (a.cost ?? -1) - (b.cost ?? -1) || order(a.model, b.model));
  const turns = new Map();
  for (const entry of kept) {
    const where = JSON.stringify(place(entry));
    const turn = turns.get(where) ?? 0;
    turns.set(where, turn + 1);
    addUsage(out, { agent: 'openclaw', session: entry.session, identity: ['message', ...place(entry), turn],
      model: bareModel(entry.model), time: new Date(entry.time).toISOString(), tokens: entry.tokens },
    entry.cost > 0 && entry.cost <= Number.MAX_SAFE_INTEGER ? { recordedUsd: entry.cost } : {});
  }
  state.events = new Set(out.events.slice(rest));
}

// What each scan has read so far, kept beside its `out` because the homes are
// scanned one at a time and are settled together.
const scans = new WeakMap();

export async function scanOpenClaw(root, out) {
  const state = scans.get(out) ?? { roots: new Set(), sqlite: [], jsonl: [], events: new Set() };
  scans.set(out, state);
  // An old-name home is often a link to the new one. Read each real directory once.
  const home = await realpath(root).catch(() => root);
  if (state.roots.has(home)) return;
  state.roots.add(home);

  const agents = join(home, 'agents');
  const hasAgents = (await children(home, out.diagnostics)).some(entry => entry.isDirectory() && entry.name === 'agents');
  for (const agent of hasAgents ? await children(agents, out.diagnostics) : []) {
    if (!agent.isDirectory()) continue;
    const dir = join(agents, agent.name, 'agent');
    const found = (await children(dir, out.diagnostics)).some(entry => entry.isFile() && entry.name === 'openclaw-agent.sqlite');
    if (found) await database(join(dir, 'openclaw-agent.sqlite'), state, out);
  }
  // Normally agents/<agent>/sessions/<session>.jsonl, but older layouts differ: take the whole tree.
  for await (const path of files(home, out.diagnostics, name => sessionName(name) !== null, Infinity)) {
    const reader = { session: sessionName(basename(path)), ids: false, model: null };
    for await (const record of records(path, out.diagnostics)) {
      const entry = read(record, reader, null, out);
      if (entry) state.jsonl.push(entry);
    }
  }
  emit(state, out);
}
