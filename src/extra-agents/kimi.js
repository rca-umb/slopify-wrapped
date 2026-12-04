// Log format checked against the agent's own source: https://github.com/MoonshotAI/kimi-cli at 9ab1286 and https://github.com/MoonshotAI/kimi-code at 827dc5f.
import { join } from 'node:path';
import { count, total } from '../core.js';
import { manners } from '../activity.js';
import { addActivity, addTool, addUsage, bareModel, children, hasId, records } from './io.js';

const AGENT = 'kimi-cli';
const WIRE = 'wire.jsonl';
// The coding plan's own name for whichever model it is serving. Old logs name
// no model at all, and Kimi Code logs this one as "kimi-code/kimi-for-coding".
const DEFAULT_MODEL = 'kimi-for-coding';
// Both layouts count fresh input, cache reads and cache writes apart, so nothing
// is subtracted. Neither counts thinking apart from the output.
const LEGACY = { input: 'input_other', cacheRead: 'input_cache_read', cacheWrite: 'input_cache_creation' };
const TURN = { input: 'inputOther', cacheRead: 'inputCacheRead', cacheWrite: 'inputCacheCreation' };

const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const millis = value => Number.isSafeInteger(value) && value > 0 ? value : null;
// A count that is missing or is not a whole number reads as zero. One too large to add up is an error.
const tokens = value => Number.isInteger(value) && value >= 0 ? count(value) : 0;

// KIMI_DATA_DIR is one directory or a comma-separated list. Kimi CLI keeps its
// data in ~/.kimi and Kimi Code in ~/.kimi-code.
export function kimiRoots(home, env = {}) {
  const configured = (typeof env.KIMI_DATA_DIR === 'string' ? env.KIMI_DATA_DIR : '').split(',')
    .map(path => path.trim()).filter(Boolean)
    .map(path => path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path);
  return [...new Set(configured.length ? configured : [join(home, '.kimi'), join(home, '.kimi-code')])];
}


// A fork (and Kimi CLI's /undo) starts a new session from a copy of another
// session's log, record for record, clock and ids included. Usage and calls are
// therefore identified without their session, so that merging keeps one of them.
// A thank-you is filed under its session, so the session of a data root that
// gives a message first keeps it.
function repeated(state, request) {
  const key = JSON.stringify(request);
  return state.thanked.has(key) || !state.thanked.add(key);
}

async function addReport(row, session, state, out) {
  const { usage, names } = row;
  let counted;
  let remainder = 0;
  try {
    if (typeof usage !== 'object' || Array.isArray(usage)) throw new Error('Invalid usage.');
    counted = { input: tokens(usage[names.input]), cacheRead: tokens(usage[names.cacheRead]),
      cacheWrite: tokens(usage[names.cacheWrite]), output: tokens(usage.output) };
    const sum = total(counted);
    // An old record may state a total larger than its buckets, on a copy written
    // before the output was known. The surplus is not counted as usage; it only
    // helps to recognise the complete copy of the same report.
    if (names === LEGACY) remainder = Math.max(0, tokens(usage.total) - sum);
    if (!sum) return;
  } catch { out.diagnostics.invalidRecords++; return; }
  if (!row.time) { out.diagnostics.invalidRecords++; return; }
  // The same report can be written twice, a whole data folder can be copied from
  // ~/.kimi to ~/.kimi-code, and a fork repeats it in another session. The copies
  // share the message, the instant and the counts; a copy without output stands its
  // surplus in for it, so that merging keeps the copy with the most output.
  const identity = [row.messageId ?? null, row.time, counted.input, counted.output || remainder,
    counted.cacheWrite, counted.cacheRead, counted.output ? remainder : 0];
  // Old logs never name the model. It is set in Kimi's configuration file, which
  // also holds API keys and is therefore never opened.
  const model = row.model ?? DEFAULT_MODEL;
  addUsage(out, { agent: AGENT, session, identity, model: bareModel(model), time: row.time, tokens: counted });
}

function addThanks(typed, request, time, session, state, out) {
  const kinds = time ? manners(typed) : [];
  if (!kinds.length || repeated(state, request)) return;
  for (const kind of kinds) addActivity(out, { agent: AGENT, session, time, kind, requestId: request });
}

// Kimi CLI: { timestamp, message: { type, payload } }, with a clock in seconds and a fraction.
async function readLegacy(record, file, session, state, out) {
  let message = record.message;
  let own = file.typed;
  // A subagent's events are repeated in the session's log inside a wrapper. Since
  // wire 1.6 the wrapper names the agent, and that agent's own log is read instead.
  while (message?.type === 'SubagentEvent') {
    if (hasId(message.payload?.agent_id)) return;
    own = false;
    message = message.payload?.event;
  }
  const payload = message?.payload;
  if (!payload || typeof payload !== 'object') return;
  const time = Number.isFinite(record.timestamp) ? millis(Math.trunc(record.timestamp * 1000)) : null;

  if (message.type === 'StatusUpdate') {
    if (payload.token_usage != null) {
      await addReport({ usage: payload.token_usage, names: LEGACY, messageId: text(payload.message_id), time }, session, state, out);
    }
    return;
  }
  // The streamed pieces of a call are merged into this one record before it is written.
  // Its id counts calls within one conversation ("Shell:0"), so the clock tells calls apart.
  if (message.type === 'ToolCall') {
    if (!hasId(payload.id)) { out.diagnostics.invalidToolRecords++; return; }
    addTool(out, { agent: AGENT, session, identity: ['wire', payload.id, record.timestamp], name: payload.function?.name, time });
    return;
  }
  if (!own) return;
  if (message.type === 'TurnEnd') { file.turns = Math.max(0, file.turns - 1); return; }
  // A flow or a loop opens turns of its own, with its own prompts, inside the turn the person began.
  if (message.type === 'TurnBegin' ? file.turns++ > 0 : message.type !== 'SteerInput') return;
  addThanks(payload.user_input, record.timestamp, time, session, state, out);
}

// Hook output and skill text travel as marked parts of the message they were added to.
const typedParts = parts => Array.isArray(parts)
  ? parts.filter(part => part?.type === 'text' && typeof part.text === 'string' && part.meta == null) : parts;

// Kimi Code: { type, time, ... }, with a clock in milliseconds.
async function readCode(record, file, session, state, out) {
  const time = millis(record.time);
  if (record.type === 'metadata') { file.created = record.created_at; return; }
  if (record.type === 'usage.record') {
    // Kimi Code now gives the other scopes to requests made outside a turn (compaction,
    // prompt prediction), but ccusage found earlier builds writing the session's running
    // total there, and the record does not say which it is. Only turn records are read.
    if (record.usageScope !== 'turn' || record.usage == null) return;
    await addReport({ usage: record.usage, names: TURN, time,
      model: (text(record.model) ?? DEFAULT_MODEL).replace(/^kimi-code\//, '') }, session, state, out);
    return;
  }
  if (record.type === 'context.append_loop_event') {
    // One "tool.call" is written per call, when it starts or when it is refused. Its
    // toolCallId is only unique within the context the model still sees.
    const event = record.event;
    if (event?.type !== 'tool.call') return;
    const id = hasId(event.uuid) ? event.uuid : event.toolCallId;
    if (!hasId(id)) { out.diagnostics.invalidToolRecords++; return; }
    addTool(out, { agent: AGENT, session, identity: ['loop', id, time], name: event.name, time });
    return;
  }
  if (record.type === 'turn.prompt' || record.type === 'turn.steer') {
    // The origin sets what the person typed apart from subagent prompts, skills,
    // shell commands, reminders, hooks, task and cron notices and summaries.
    if (record.origin?.kind !== 'user') return;
    const id = hasId(record.promptId) ? record.promptId : hasId(record.messageId) ? record.messageId : record.promptIds?.[0];
    // A session imported from Kimi CLI is rebuilt from what the model was shown,
    // every record stamped with the one instant the log itself is dated.
    if (!hasId(id) && record.turnId === undefined && record.time === file.created) return;
    addThanks(typedParts(record.input), hasId(id) ? id : time, time, session, state, out);
    return;
  }
  // A message typed while a turn runs joins that turn and opens none of its own.
  if (record.type === 'prompt.steered') {
    const id = hasId(record.messageId) ? record.messageId : record.promptIds?.[0];
    addThanks(typedParts(record.content), hasId(id) ? id : time, time, session, state, out);
  }
}

async function scanWire(path, session, typed, state, out) {
  let parsed = false;
  let recognised = false;
  const file = { typed, turns: 0, created: undefined };
  for await (const record of records(path, out.diagnostics)) {
    parsed = true;
    if (typeof record?.type === 'string') {
      recognised = true;
      await readCode(record, file, session, state, out);
    } else if (typeof record?.message?.type === 'string') {
      recognised = true;
      await readLegacy(record, file, session, state, out);
    }
  }
  if (parsed && !recognised) out.diagnostics.unsupportedLogFiles++;
}

// Kimi CLI:  sessions/<group>/<session>/wire.jsonl, and since 1.25 each subagent's
//            own log in sessions/<group>/<session>/subagents/<agent>/wire.jsonl
// Kimi Code: sessions/<workspace>/<session>/agents/<agent>/wire.jsonl
export async function scanKimi(root, out) {
  const state = { thanked: new Set() };
  const base = join(root, 'sessions');
  const hasWire = entries => entries.some(entry => entry.isFile() && entry.name === WIRE);
  for (const group of await children(base, out.diagnostics)) {
    if (!group.isDirectory()) continue;
    for (const session of await children(join(base, group.name), out.diagnostics)) {
      if (!session.isDirectory()) continue;
      const dir = join(base, group.name, session.name);
      const entries = await children(dir, out.diagnostics);
      // What a subagent of Kimi CLI is told comes from the model, never from the person.
      const wires = hasWire(entries) ? [[join(dir, WIRE), true]] : [];
      for (const [folder, typed] of [['agents', true], ['subagents', false]]) {
        if (!entries.some(entry => entry.isDirectory() && entry.name === folder)) continue;
        for (const agent of await children(join(dir, folder), out.diagnostics)) {
          const path = join(dir, folder, agent.name);
          if (agent.isDirectory() && hasWire(await children(path, out.diagnostics))) wires.push([join(path, WIRE), typed]);
        }
      }
      for (const [path, typed] of wires) await scanWire(path, session.name, typed, state, out);
    }
  }
}
