// Log format checked against the agent's own source: https://github.com/openclaw/openclaw at 47f09be (2026.12.2).
import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import * as zlib from 'node:zlib';
import { manners } from '../activity.js';
import { addActivity, addTool, addUsage, bareModel, children, files, hasId, records } from './io.js';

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

// The copy of a session kept before a compaction, and the log of a run's inner
// steps. OpenClaw leaves both out of its own usage totals.
const NOT_A_SESSION = /\.(?:trajectory|checkpoint\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;

// A session file keeps its name when it is archived: <session>.jsonl,
// <session>.jsonl.deleted.<time> or <session>.jsonl.reset.<time>.
function sessionName(name) {
  const at = name.indexOf('.jsonl');
  const suffix = at < 0 ? '' : name.slice(at);
  if (suffix !== '.jsonl' && !suffix.startsWith('.jsonl.deleted.') && !suffix.startsWith('.jsonl.reset.')) return null;
  if (NOT_A_SESSION.test(name.slice(0, at))) return null;
  return name.slice(0, at) || name;
}

// The model's request for a tool is a block of its message. Older sessions used two other names for the block.
const CALLS = new Set(['toolCall', 'toolUse', 'functionCall']);
// A tool that a script or a dispatching tool ran for the model, logged once when it finished.
const NESTED = 'openclaw.nested-tool.v1';

// OpenClaw stamps a user message with where it came from: a person, another
// session (a subagent's report, a message an agent sent) or the host itself (a
// heartbeat, a cron run, a finished command). Only the stamp for a person is
// taken as typed, and the words under it are stored bare. The web chat, the
// apps and Telegram's direct messages are stamped so. A message with no stamp
// is left out: other chat platforms, a group's chatter and everything written
// before the stamp existed look the same, and older text wraps the person's
// words in envelopes that changed from version to version.
// A voice transcript names the tool that made it; a forwarded message, one
// from a bot, one addressed to other people and one hidden from the chat are
// not the person talking to the agent.
function typed(message) {
  const origin = message.provenance;
  const meta = message.__openclaw;
  if (!object(origin) || origin.kind !== 'external_user' || origin.sourceTool != null) return false;
  if (message.display === false || message.synthetic === true) return false;
  return !object(meta) || !(meta.forwarded === true || meta.humanAddressed === true || meta.lateMedia === true
    || (object(meta.senderIdentity) && meta.senderIdentity.senderKind === 'bot'));
}

// The tool calls, the MCP server a result names and a typed thank-you in one
// message. Arguments and results are not opened, and no text is kept.
function note(message, reader, time, state, out) {
  const { role, details } = message;
  const { session } = reader;
  if (role === 'toolResult') {
    // OpenClaw names an MCP tool <server>__<tool>, and only the result says which
    // server ran it. A result answers the latest call that had its ID.
    const asked = reader.asked.get(message.toolCallId);
    if (asked && object(details)) asked.server ??= text(details.mcpServer);
    return;
  }
  if (role === 'user') {
    const kinds = time !== null && typed(message) ? manners(message.content) : [];
    if (kinds.length) state.thanks.push({ session, time, kinds });
    return;
  }
  let calls = [];
  const nested = role === 'custom' && message.customType === NESTED;
  if (role === 'assistant' && Array.isArray(message.content)) {
    calls = message.content.filter(block => object(block) && CALLS.has(block.type)).map(block => ({ id: block.id, name: block.name }));
  } else if (nested && object(details)) {
    const result = object(details.result) && object(details.result.details) ? details.result.details : {};
    calls = [{ id: details.toolCallId, name: details.toolName, server: text(result.mcpServer) }];
  }
  for (const call of calls) {
    // OpenClaw itself takes a block without an ID for no call.
    if (!hasId(call.id)) continue;
    if (time === null) { out.diagnostics.invalidToolRecords++; continue; }
    const found = { session, time, id: call.id, name: call.name, server: call.server ?? null, nested };
    if (!nested) reader.asked.set(call.id, found);
    state.calls.push(found);
  }
}

// One transcript record, from a session file or a database row. `reader` holds
// the session, the model it last switched to and the calls its results may answer.
function read(record, reader, rowTime, state, out) {
  if (!object(record)) return null;
  // A fork, a branch and a subagent given its parent's conversation start as a copy of another session.
  if (record.type === 'session' && (record.parentSession != null || record.inheritedThrough != null)) state.forks.add(reader.session);
  if (record.type === 'model_change' || (record.type === 'custom' && record.customType === 'model-snapshot')) {
    // A snapshot names the model under `data`, a model change on the record itself.
    const source = object(record.data) ? record.data : record;
    reader.model = text(source.modelId) ?? text(source.model) ?? reader.model;
    return null;
  }
  const message = record.message;
  if (record.type !== 'message' || !object(message)) return null;
  const time = millis(message.timestamp) ?? millis(record.timestamp) ?? rowTime;
  note(message, reader, time, state, out);
  if (message.role !== 'assistant' || message.usage == null) return null;
  const usage = message.usage;
  if (!object(usage)) { out.diagnostics.invalidRecords++; return null; }
  // `input` is the uncached prompt and `output` already holds the reasoning.
  const tokens = { input: whole(usage.input), cacheRead: whole(usage.cacheRead), cacheWrite: whole(usage.cacheWrite), output: whole(usage.output) };
  const counted = tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
  const reported = Math.max(whole(usage.totalTokens), counted);
  if (!Number.isSafeInteger(reported)) { out.diagnostics.invalidRecords++; return null; }
  // A record with only a total says nothing about what kind of tokens they were.
  if (!counted) return null;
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
// hold none of them are not parsed at all.
const at = path => `json_extract(event_json,'$.${path}')`;
const kind = path => `json_type(event_json,'$.${path}')`;
const source = prefix => `'modelId',${at(`${prefix}modelId`)},'model',${at(`${prefix}model`)}`;
// SQLite reads a JSON true as the number 1; a flag stays true or false.
const flag = path => `json(CASE ${kind(path)} WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' END)`;
// The blocks of a message's content of the given types, each cut down to the named fields.
const blocks = (types, fields) => `(SELECT json_group_array(json_object('type',json_extract(value,'$.type'),${
  fields.map(field => `'${field}',json_extract(value,'$.${field}')`).join(',')}))
  FROM json_each(event_json,'$.message.content')
  WHERE CASE WHEN type='object' THEN json_extract(value,'$.type') IN (${types.map(type => `'${type}'`).join(',')}) END)`;
// Of an assistant message, the name and ID of each tool call. Of a message a
// person wrote directly, its words, which leave SQLite only to be tested for a thank-you.
const CONTENT = `json(CASE WHEN ${at('message.role')}='assistant' AND ${kind('message.content')}='array' THEN ${blocks([...CALLS], ['id', 'name'])}
  WHEN ${at('message.role')}='user' AND ${at('message.provenance.kind')}='external_user' THEN CASE ${kind('message.content')}
    WHEN 'text' THEN json_quote(${at('message.content')}) WHEN 'array' THEN ${blocks(['text'], ['text'])} END END)`;
const WANTED = ['usage', 'model_change', 'model-snapshot', ...CALLS, NESTED, 'mcpServer', 'external_user', 'parentSession', 'inheritedThrough'];
// OpenClaw's own limit on one stored event, compressed or not.
const MAX_EVENT_BYTES = 4 * 1024 * 1024;
// An event of a session moved to cold storage is kept as zstd-compressed JSON
// with no text column, so it cannot be cut down inside SQLite. It is decoded
// here and read like a line of a session file.
const PACKED = `CASE WHEN event_json IS NULL AND typeof(event_zstd)='blob' AND length(event_zstd) BETWEEN 1 AND ${MAX_EVENT_BYTES} THEN event_zstd END`;
const rows = packed => `SELECT CASE WHEN typeof(session_id)='text' THEN session_id END AS session, ${packed ? PACKED : 'NULL'} AS packed,
  CASE WHEN typeof(created_at) IN ('integer','real') AND created_at BETWEEN 0 AND ${LAST_INSTANT} THEN CAST(created_at AS INTEGER) END AS created,
  CASE WHEN typeof(event_json)='text' AND json_valid(event_json) THEN json_object(
    'type',${at('type')},'id',${at('id')},'customType',${at('customType')},'timestamp',${at('timestamp')},${source('')},
    'parentSession',NULLIF(${kind('parentSession')},'null'),'inheritedThrough',NULLIF(${kind('inheritedThrough')},'null'),
    'data',json(CASE WHEN json_type(event_json,'$.data')='object' THEN json_object(${source('data.')}) END),
    'message',json(CASE WHEN json_type(event_json,'$.message')='object' THEN json_object('role',${at('message.role')},
      'usage',${at('message.usage')},'timestamp',${at('message.timestamp')},${source('message.')},
      'customType',${at('message.customType')},'toolCallId',${at('message.toolCallId')},
      'details',json(CASE WHEN ${kind('message.details')}='object' THEN json_object('mcpServer',${at('message.details.mcpServer')},
        'toolCallId',${at('message.details.toolCallId')},'toolName',${at('message.details.toolName')},
        'result',json_object('details',json_object('mcpServer',${at('message.details.result.details.mcpServer')}))) END),
      'display',${flag('message.display')},'synthetic',${flag('message.synthetic')},
      'provenance',json(CASE WHEN ${kind('message.provenance')}='object' THEN json_object(
        'kind',${at('message.provenance.kind')},'sourceTool',${at('message.provenance.sourceTool')}) END),
      '__openclaw',json(CASE WHEN ${kind('message.__openclaw')}='object' THEN json_object('forwarded',${flag('message.__openclaw.forwarded')},
        'humanAddressed',${flag('message.__openclaw.humanAddressed')},'lateMedia',${flag('message.__openclaw.lateMedia')},
        'senderIdentity',json_object('senderKind',${at('message.__openclaw.senderIdentity.senderKind')})) END),
      'content',${CONTENT}) END)) END AS event
  FROM transcript_events
  WHERE ${packed ? 'event_json IS NULL OR ' : ''}${WANTED.map(word => `instr(event_json,'"${word}"')`).join(' OR ')}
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
    const packed = columns.has('event_zstd');
    let undecodable = false;
    for (const row of db.prepare(rows(packed)).iterate()) {
      let event;
      if (row.packed) {
        if (!zlib.zstdDecompressSync) { undecodable = true; continue; }
        try { event = JSON.parse(zlib.zstdDecompressSync(row.packed, { maxOutputLength: MAX_EVENT_BYTES }).toString('utf8')); }
        catch { out.diagnostics.malformedLines++; continue; }
      } else if (row.event === null) { out.diagnostics.malformedLines++; continue; }
      else event = JSON.parse(row.event);
      if (typeof row.session !== 'string') { out.diagnostics.invalidRecords++; continue; }
      if (reader?.session !== row.session) reader = { session: row.session, ids: true, model: null, asked: new Map() };
      // A message with no time of its own happened when its row was written.
      const entry = read(event, reader, row.created, state, out);
      if (entry) state.sqlite.push(entry);
    }
    // This Node cannot decode zstd (it arrived in 22.15), so the cold sessions are missing.
    if (undecodable) out.diagnostics.unsupportedCompressedFiles = (out.diagnostics.unsupportedCompressedFiles ?? 0) + 1;
  } catch { out.diagnostics.unreadableFiles++; }
  finally { db?.close(); }
}

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Takes back what the last settling added to a list and returns where the new entries start.
function retract(list, mine) {
  let rest = 0;
  for (const item of list) if (!mine.has(item)) list[rest++] = item;
  list.length = rest;
  return rest;
}

// A call or a typed message is the same one in the database, in a session
// file, in another home and in every fork that copied it: it happened at one
// instant. Each is given to one session, one that did not start as a copy if
// there is one, and of those the first by name.
function owners(found, key, forks) {
  const kept = new Map();
  for (const entry of found) {
    const id = key(entry);
    const best = kept.get(id);
    const fork = forks.has(entry.session);
    if (!best) kept.set(id, { ...entry, fork });
    else {
      if (fork < best.fork || (fork === best.fork && entry.session < best.session)) Object.assign(best, { session: entry.session, fork });
      best.server ??= entry.server;
    }
  }
  return [...kept.values()].sort((a, b) => a.time - b.time || order(key(a), key(b)));
}

// Tool calls and thank-yous, settled over every home read so far.
function emitActivity(state, out) {
  const tools = retract(out.toolEvents, state.tools);
  const activities = retract(out.activityEvents, state.activities);
  // A nested call that the model also asked for by the same ID is that call.
  const asked = new Set(state.calls.filter(call => !call.nested).map(call => JSON.stringify([call.session, call.id])));
  const calls = state.calls.filter(call => !call.nested || !asked.has(JSON.stringify([call.session, call.id])));
  // The same ID at another instant is another call: some models repeat their IDs.
  for (const call of owners(calls, call => JSON.stringify([call.time, call.id]), state.forks)) {
    addTool(out, { agent: 'openclaw', session: call.session, identity: ['call', call.time, call.id], name: call.name,
      time: new Date(call.time).toISOString(), mcpServer: call.server });
  }
  // A typed message has no ID that is the same in both stores, so its instant stands for it.
  for (const thanks of owners(state.thanks, thanks => thanks.time, state.forks)) {
    for (const kind of thanks.kinds) addActivity(out, { agent: 'openclaw', session: thanks.session, time: new Date(thanks.time).toISOString(), kind, requestId: thanks.time });
  }
  state.tools = new Set(out.toolEvents.slice(tools));
  state.activities = new Set(out.activityEvents.slice(activities));
}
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
  const rest = retract(out.events, state.events);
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
  emitActivity(state, out);
}

// What each scan has read so far, kept beside its `out` because the homes are
// scanned one at a time and are settled together.
const scans = new WeakMap();

export async function scanOpenClaw(root, out) {
  const state = scans.get(out) ?? { roots: new Set(), sqlite: [], jsonl: [], events: new Set(),
    calls: [], thanks: [], forks: new Set(), tools: new Set(), activities: new Set() };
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
    const reader = { session: sessionName(basename(path)), ids: false, model: null, asked: new Map() };
    for await (const record of records(path, out.diagnostics)) {
      const entry = read(record, reader, null, state, out);
      if (entry) state.jsonl.push(entry);
    }
  }
  emit(state, out);
}
