// Log format checked against the agent's own source: https://github.com/NousResearch/hermes-agent at ff032cf (schema 34).
import { join, resolve } from 'node:path';
import { TOKEN_KEYS, count, total, zero } from '../core.js';
import { manners } from '../activity.js';
import { addActivity, addTool, addUsage, bareModel, children, hasId } from './io.js';

// The last millisecond of the year 9999.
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

// Hermes writes times in seconds. A value that would land past the year 9999
// as seconds was written in milliseconds.
function when(value) {
  if (!Number.isFinite(value) || value <= 0) return null;
  const time = Math.floor(value * 1000 > LATEST ? value : value * 1000);
  return time <= LATEST ? time : null;
}

// Hermes keeps the two cache counters apart from the input. Reasoning is a
// part of the output, so an output below it was not fully written.
function counters(row) {
  const tokens = { input: whole(row.input), cacheRead: whole(row.cacheRead), cacheWrite: whole(row.cacheWrite),
    output: Math.max(whole(row.output), whole(row.reasoning)) };
  total(tokens);
  return tokens;
}
const named = model => (typeof model === 'string' && model.trim() ? bareModel(model.trim()) : 'unknown');
// Hermes writes a cost of zero both for free usage and when the provider
// reported no cost, so only a positive actual cost is taken as the bill.
// estimated_cost_usd is Hermes's own guess at list price, not a bill, and is not read.
const bill = cost => (Number.isFinite(cost) && cost > 0 ? { recordedUsd: cost } : {});

// A session row holds the running totals of every call in the session. It is
// dated when the session started: its calls are not dated one by one, and a
// share spread over later days could shrink as the session grows, which a
// rescan merged with an earlier export would then count twice. The totals of
// every session with an identity are kept in `totals` for its model rows.
function consume(row, out, firstMessage, totals) {
  let tokens;
  try { tokens = counters(row); } catch { out.diagnostics.invalidRecords++; return; }
  const dated = () => when(row.started) ?? when(row.ended) ?? when(firstMessage(row.id)) ?? when(row.active);
  if (hasId(row.id)) totals.set(row.id, { tokens, dated });
  if (!total(tokens)) return;
  const time = dated();
  if (!hasId(row.id) || time === null) { out.diagnostics.invalidRecords++; return; }
  addUsage(out, { agent: 'hermes', session: row.id, identity: ['session', row.id], model: named(row.model), time, tokens },
    { aggregate: true, ...bill(row.cost) });
}

// Hands `amount` of one token kind out over `rows` in proportion to what each
// holds, rounding at the running sum, so no row gets more than it holds and
// the shares add up to the amount exactly.
function share(rows, kind, amount) {
  const held = rows.reduce((sum, row) => sum + row.tokens[kind], 0);
  if (!amount || !held) return;
  let running = 0;
  let given = 0n;
  for (const row of rows) {
    running += row.tokens[kind];
    const upto = BigInt(amount) * BigInt(running) / BigInt(held);
    row.added[kind] = Number(upto - given);
    given = upto;
  }
}

// session_model_usage splits a session's calls by model and task. Every call
// of the main loop (task '') and of a per-turn route such as voice_chat is in
// the session's totals as well; an auxiliary call (vision, compression, titles,
// background review, ...) is written only here. So what the table holds beyond
// the session's totals, kind by kind, is usage counted nowhere else. A task row
// does not say which kind of call wrote it, so that excess goes to the task
// rows, each under its own model. Totals an older gateway overwrote rather than
// added to can sit below the main rows; only then does any excess left over
// after the task rows go to the main rows. Each row is read from its own
// session only: a /branch copies no usage rows, so a branch and its source
// never share one.
function attribute(db, columns, totals, out) {
  const has = name => columns.has(name);
  if (!['session_id', 'model', 'input_tokens', 'output_tokens'].every(has)) return;
  const number = name => (has(name) ? real(`u.${name}`) : 'NULL');
  // Hermes sets first_seen once, so a row added later sorts after the rows a
  // copy of the store already held. The billing route only breaks ties: the
  // endpoint never leaves SQLite.
  const order = ['first_seen', 'task', 'model', 'billing_provider', 'billing_mode', 'billing_base_url'].filter(has).map(name => `u.${name}`);
  const rows = db.prepare(`SELECT ${text('u.session_id')} AS session, ${text('u.model')} AS model,
    ${has('task') ? `COALESCE(${text('u.task')}, '')` : "''"} AS task,
    ${number('input_tokens')} AS input, ${number('output_tokens')} AS output, ${number('reasoning_tokens')} AS reasoning,
    ${number('cache_read_tokens')} AS cacheRead, ${number('cache_write_tokens')} AS cacheWrite,
    ${number('actual_cost_usd')} AS cost, ${number('first_seen')} AS first, ${number('last_seen')} AS last
    FROM session_model_usage u ORDER BY u.session_id, ${order.join(', ')}`).all();
  const bySession = Map.groupBy(rows.filter(row => hasId(row.session)), row => row.session);
  for (const [session, group] of bySession) {
    // Without readable totals nothing says what the table holds beyond them.
    const totalsOf = totals.get(session);
    if (!totalsOf) continue;
    const seen = new Map();
    const parts = [];
    for (const row of group) {
      // A row is known by its task and its model as Hermes wrote them, and by
      // its place among the rows that share both, which differ only in where
      // they were billed: that never leaves SQLite.
      const key = [row.task, row.model];
      const index = seen.get(JSON.stringify(key)) ?? 0;
      seen.set(JSON.stringify(key), index + 1);
      try { parts.push({ ...row, model: named(row.model), key: [...key, index], tokens: counters(row), added: zero() }); }
      catch { out.diagnostics.invalidRecords++; }
    }
    const tasks = parts.filter(part => part.task);
    const main = parts.filter(part => !part.task);
    for (const kind of TOKEN_KEYS) {
      const sum = list => list.reduce((value, part) => value + part.tokens[kind], 0);
      const beyond = Math.max(0, sum(parts) - totalsOf.tokens[kind]);
      const onTasks = Math.min(beyond, sum(tasks));
      share(tasks, kind, onTasks);
      share(main, kind, beyond - onTasks);
    }
    for (const part of parts) {
      if (!total(part.added)) continue;
      const time = when(part.first) ?? when(part.last) ?? totalsOf.dated();
      if (time === null) { out.diagnostics.invalidRecords++; continue; }
      // A recorded cost is the bill for the whole row, so it is kept only when the whole row is counted.
      const entire = TOKEN_KEYS.every(kind => part.added[kind] === part.tokens[kind]);
      addUsage(out, { agent: 'hermes', session, identity: ['model-usage', session, ...part.key],
        model: part.model, time, tokens: part.added }, { aggregate: true, ...(entire ? bill(part.cost) : {}) });
    }
  }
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
      ${number('ended_at')} AS ended, ${number('last_activity_at')} AS active,
      ${number('input_tokens')} AS input, ${number('output_tokens')} AS output, ${number('reasoning_tokens')} AS reasoning,
      ${number('cache_read_tokens')} AS cacheRead, ${number('cache_write_tokens')} AS cacheWrite,
      ${number('actual_cost_usd')} AS cost FROM sessions`);
    const stored = table('messages');
    // Asked only for a session whose own times are unusable.
    const first = stored.has('session_id') && stored.has('timestamp')
      ? db.prepare(`SELECT MIN(CASE WHEN ${real('timestamp')} > 0 THEN ${real('timestamp')} END) AS at FROM messages WHERE session_id = ?`)
      : null;
    const firstMessage = id => (first && hasId(id) ? first.get(id)?.at : null);
    const totals = new Map();
    for (const row of rows.iterate()) consume(row, out, firstMessage, totals);
    attribute(db, table('session_model_usage'), totals, out);
    messages(db, stored, columns, out);
  } catch { out.diagnostics.unreadableFiles++; }
  finally { db?.close(); }
}

async function store(folder, out) {
  const entries = await children(folder, out.diagnostics);
  if (!entries.some(entry => entry.isFile() && entry.name === 'state.db')) return;
  out.diagnostics.files++;
  await database(join(folder, 'state.db'), out);
}

// The folders below `folder` whose names Hermes did not hide with a dot.
async function subfolders(folder, diagnostics) {
  return (await children(folder, diagnostics))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => join(folder, entry.name));
}

// <home>/state.db holds one row of running totals per session, its
// session_model_usage table the auxiliary calls those totals leave out, and
// its messages table the tool calls and the thank-yous. Each profile is a home of its own
// under profiles/. `hermes backup` and `hermes update` keep whole copies of a
// home's state.db under state-snapshots/<id>/, which may still hold sessions
// pruned since; a session found in several stores is one session.
export async function scanHermes(root, out) {
  for (const home of [root, ...await subfolders(join(root, 'profiles'), out.diagnostics)]) {
    for (const folder of [home, ...await subfolders(join(home, 'state-snapshots'), out.diagnostics)]) await store(folder, out);
  }
}
