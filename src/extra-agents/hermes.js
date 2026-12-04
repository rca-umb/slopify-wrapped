// Log format checked against the agent's own source: https://github.com/NousResearch/hermes-agent at ff032cf (schema 34).
import { join, resolve } from 'node:path';
import { count, total } from '../core.js';
import { manners } from '../activity.js';
import { addActivity, addTool, addUsage, bareModel, children, hasId } from './io.js';

// The last millisecond of the year 9999. A start time past it is a damaged value.
const LATEST = 253_402_300_799_999;

// Where a person types to the agent: the local surfaces Hermes calls attended,
// and a one-to-one chat on a messaging platform. Group chats, the API server,
// webhooks, cron jobs, one-shot runs and subagents are not.
const LOCAL = "'cli','tui','desktop','acp'";
const CHAT = "'telegram','discord','whatsapp','whatsapp_cloud','slack','signal','mattermost','matrix','sms','bluebubbles'";
// How a session ends when its chat starts over in a new one.
const RESETS = "'session_reset','session_switch','idle','daily','suspended','resume_pending_expired'";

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

const real = name => `CASE WHEN typeof(${name}) IN ('integer','real','text') THEN CAST(${name} AS REAL) END`;
const text = name => `CASE WHEN typeof(${name})='text' THEN ${name} END`;
const object = name => `CASE WHEN typeof(${name})='text' AND json_valid(${name}) THEN ${name} END`;

// SQL over `sessions s` joined to its parent `p`. A compression or a /branch
// starts a new session row and copies messages into it; a delegated subagent
// and a chat that starts over begin empty. Hermes marks a branch, a subagent
// and a restart in model_config, and before the markers existed they are told
// apart by how the parent ended.
function lineage(columns) {
  const at = (alias, name) => (columns.has(name) ? `${alias}.${name}` : 'NULL');
  const marker = key => (columns.has('model_config') ? `json_extract(${object('s.model_config')},'$.${key}')` : 'NULL');
  const parent = at('s', 'parent_session_id');
  const ended = at('p', 'end_reason');
  const reset = `(${marker('_reset_from')} IS NOT NULL OR (${ended} IN (${RESETS}) AND ${at('s', 'session_key')} <> ''
    AND ${at('s', 'session_key')} = ${at('p', 'session_key')}))`;
  // A marker is inherited by a continuation, so it names a fork only when it names the parent.
  const carried = `COALESCE(COALESCE(${marker('_delegate_from')},'') <> ${parent} AND ${marker('_reset_from')} IS NULL
    AND (${ended} = 'compression' OR ${marker('_branched_from')} IS NOT NULL
      OR (${ended} = 'branched' AND s.started_at >= ${at('p', 'ended_at')})), 0)`;
  const surface = `(${at('s', 'source')} IN (${LOCAL})
    OR (${at('s', 'source')} = 'local' AND COALESCE(${at('s', 'created_source')} IN (${LOCAL}), 1))
    OR (${at('s', 'source')} IN (${CHAT}) AND ${at('s', 'chat_type')} = 'dm'))`;
  return { parent, carried, parents: `LEFT JOIN sessions p ON p.id = ${parent}`,
    typed: `COALESCE(${surface} AND ${marker('_delegate_from')} IS NULL AND (${parent} IS NULL OR ${carried} = 1 OR ${reset}), 0)` };
}

// Message times are seconds, like the session's start.
const moment = seconds => (Number.isFinite(seconds) ? Math.floor(seconds * 1000) : NaN);

// A compaction archives rows and writes the ones it keeps again; a rotation or
// a branch writes them into the next session. Hermes gives such a copy the time
// of the original and, since it has them, the same uids. So the session a
// history began in and that time name a message or a call wherever a copy of it
// turns up, and the first row to hold it is the one counted.
function messages(db, columns, sessions, out) {
  const has = name => columns.has(name);
  if (!['id', 'session_id', 'role', 'timestamp'].every(has)) return;
  const rules = lineage(sessions);
  const parents = new Map();
  for (const row of db.prepare(`SELECT s.id AS id, ${rules.parent} AS parent FROM sessions s ${rules.parents}
    WHERE ${rules.carried} = 1 AND typeof(s.id)='text' AND typeof(${rules.parent})='text'`).iterate()) parents.set(row.id, row.parent);
  const root = session => {
    const walked = new Set();
    while (parents.has(session) && !walked.has(session)) { walked.add(session); session = parents.get(session); }
    return session;
  };
  // Only a session with a parent or a continuation can hold a carried copy.
  const chained = new Set([...parents.keys(), ...parents.values()]);
  const seen = new Set();
  const copied = keys => {
    const copy = keys.some(key => seen.has(key));
    for (const key of keys) seen.add(key);
    return copy;
  };

  if (has('tool_calls')) {
    // One row per entry of an assistant message's tool_calls list. Only the
    // function name and the call id are taken out of an entry: its arguments
    // stay in SQLite, and tool-result rows are not selected at all.
    const part = path => `CASE WHEN j.type='object' AND json_type(j.value,'${path}')='text' THEN json_extract(j.value,'${path}') END`;
    const calls = db.prepare(`SELECT m.id AS row, ${text('m.session_id')} AS session, ${real('m.timestamp')} AS seconds,
      ${has('tool_call_uids') ? object('m.tool_call_uids') : 'NULL'} AS uids, j.key AS position,
      ${part('$.function.name')} AS name, COALESCE(${part('$.call_id')}, ${part('$.id')}) AS call
      FROM messages m, json_each(CASE WHEN typeof(m.tool_calls)='text' AND json_valid(m.tool_calls)
        AND json_type(m.tool_calls)='array' THEN m.tool_calls ELSE '[]' END) j
      WHERE m.role='assistant' AND m.tool_calls IS NOT NULL ORDER BY m.id, j.key`);
    const first = new Map();
    let message;
    for (const row of calls.iterate()) {
      if (!hasId(row.session) || !hasId(row.name)) continue;
      if (message?.row !== row.row) {
        let uids = null;
        try { uids = JSON.parse(row.uids); } catch { /* an unreadable uid map is no uid map */ }
        message = { row: row.row, uids: uids && typeof uids === 'object' ? uids : {}, repeats: new Map(), origin: root(row.session) };
      }
      // A bridged id is "call|item"; the call half pairs the request with its result.
      const call = hasId(row.call) ? row.call.split('|', 1)[0].trim() || row.call : null;
      const repeat = message.repeats.get(call) ?? 0;
      message.repeats.set(call, repeat + 1);
      const identity = call ? ['call', message.origin, call, row.seconds, repeat] : ['position', message.origin, row.seconds, row.position];
      const minted = call ? [message.uids[call]].flat()[repeat] : null;
      const keys = [JSON.stringify(identity), ...(hasId(minted) ? [`uid ${minted}`] : [])];
      // Before uids, an old build could stamp a carried copy with a new time;
      // such a copy still repeats the call id of a session earlier in its history.
      const chain = call && chained.has(row.session) ? JSON.stringify([message.origin, call]) : null;
      const holder = first.get(chain);
      if (copied(keys) || (!hasId(minted) && holder !== undefined && holder !== row.session)) continue;
      if (chain && holder === undefined) first.set(chain, row.session);
      addTool(out, { agent: 'hermes', session: row.session, identity, name: row.name, time: moment(row.seconds) });
    }
  }

  if (!has('content') || !sessions.has('source')) return;
  const meta = has('display_metadata') ? object('m.display_metadata') : 'NULL';
  const off = name => (has(name) ? ` AND COALESCE(m.${name}, 0) = 0` : '');
  // Typed words only: rows Hermes wrote into the user role (notices, hidden
  // scaffolding, compaction summaries and restatements, merged model-only
  // turns) and group messages it merely observed are left in SQLite.
  // Structured content opens with a NUL character, where some Node releases cut a
  // text column short. Read as bytes, the column arrives whole.
  const typed = db.prepare(`SELECT s.id AS session, ${real('m.timestamp')} AS seconds, CAST(m.content AS BLOB) AS content,
    CASE WHEN json_type(${meta},'$.typed_ask')='text' THEN json_extract(${meta},'$.typed_ask') END AS ask,
    ${has('message_uid') ? text('m.message_uid') : 'NULL'} AS uid,
    ${has('absorbed_message_uids') ? object('m.absorbed_message_uids') : 'NULL'} AS absorbed
    FROM messages m JOIN sessions s ON s.id = m.session_id ${rules.parents}
    WHERE m.role='user' AND typeof(m.content)='text' AND typeof(s.id)='text' AND ${rules.typed} = 1
      ${has('display_kind') ? "AND (m.display_kind IS NULL OR m.display_kind = 'steer')" : ''}${off('observed')}${off('_compressed_summary')}
      AND COALESCE(json_extract(${meta},'$.model_only'), 0) = 0
      AND COALESCE(json_extract(${meta},'$.compaction_inflight_task_restatement'), 0) = 0 ORDER BY m.id`);
  for (const row of typed.iterate()) {
    let uids = [];
    try { uids = [JSON.parse(row.absorbed)].flat().filter(hasId); } catch { /* no merged turns */ }
    if (copied([JSON.stringify(['message', root(row.session), row.seconds]), ...[row.uid, ...uids].filter(hasId).map(uid => `uid ${uid}`)])) continue;
    // What was typed on a turn with attachments is kept apart from the text
    // Hermes appended to it. Structured content is JSON behind a marker.
    let words = row.ask ?? Buffer.from(row.content).toString('utf8');
    if (words.startsWith('\0json:')) {
      try { words = JSON.parse(words.slice(6)); } catch { continue; }
    }
    // Every notice Hermes or its gateway writes for the model opens with a
    // bracketed tag; an attached image is stored as a "[screenshot]" marker.
    const opening = (Array.isArray(words) ? words.find(part => typeof part?.text === 'string')?.text : words);
    if (typeof opening !== 'string' || opening.replace(/^\s*(?:\[screenshot[^\]]*\]\s*)*/, '').startsWith('[')) continue;
    for (const kind of manners(words)) {
      addActivity(out, { agent: 'hermes', session: row.session, time: moment(row.seconds), kind, requestId: row.seconds });
    }
  }
}

async function database(path, out) {
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN;');
    const table = name => new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name=?").get(name)
      ? db.prepare('SELECT name FROM pragma_table_info(?)').all(name).map(row => row.name) : []);
    const columns = table('sessions');
    if (!['id', 'model', 'started_at', 'input_tokens', 'output_tokens'].every(name => columns.has(name))) {
      out.diagnostics.unsupportedLogFiles++;
      return;
    }
    // Every number is read as a float, so a counter too large for JavaScript
    // spoils one row and not the whole database. The column names are constants.
    const number = name => (columns.has(name) ? real(name) : 'NULL');
    // Only counters, the model name, the start time and the cost leave SQLite:
    // titles and prompts are never selected.
    const rows = db.prepare(`SELECT ${text('id')} AS id, ${text('model')} AS model, ${number('started_at')} AS started,
      ${number('input_tokens')} AS input, ${number('output_tokens')} AS output,
      ${number('cache_read_tokens')} AS cacheRead, ${number('cache_write_tokens')} AS cacheWrite,
      ${number('actual_cost_usd')} AS cost FROM sessions`);
    for (const row of rows.iterate()) consume(row, out);
    messages(db, table('messages'), columns, out);
  } catch { out.diagnostics.unreadableFiles++; }
  finally { db?.close(); }
}

// <home>/state.db holds one row of running totals per session, so a session is
// one usage record dated at the moment it started. Its messages table gives the
// tool calls and the thank-yous.
export async function scanHermes(root, out) {
  const entries = await children(root, out.diagnostics);
  if (!entries.some(entry => entry.isFile() && entry.name === 'state.db')) return;
  out.diagnostics.files++;
  await database(join(root, 'state.db'), out);
}
