// Log format checked against the agent's own source: https://github.com/MoonshotAI/kimi-cli at 9ab1286 and https://github.com/MoonshotAI/kimi-code at 827dc5f, 842e699 and aa25c2e.
import { join } from 'node:path';
import { TOKEN_KEYS, count, timestamp, total } from '../core.js';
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
// The last millisecond of the year 9999. A larger number is not a time.
const LAST_INSTANT = 253_402_300_799_999;

const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
// A clock reading as milliseconds: a number in the log's own unit, fraction and all, or a written time with a zone.
function clock(value, unit) {
  let at = NaN;
  if (typeof value === 'number') at = Math.trunc(value * unit);
  else if (typeof value === 'string') try { at = Date.parse(timestamp(value.trim())); } catch {}
  return Number.isSafeInteger(at) && at > 0 && at <= LAST_INSTANT ? at : null;
}
// A count that is missing or is not a whole number reads as zero. One too large to add up is an error.
const tokens = value => Number.isInteger(value) && value >= 0 ? count(value) : 0;
const zero = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });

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

// The four buckets of a report, or null if it cannot be read. Thinking is in the
// output. An old record may state a total larger than its buckets, on a copy
// written before the output was known, and the surplus is that output.
function buckets(report, out) {
  const { usage, names } = report;
  try {
    if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) throw new Error('Invalid usage.');
    const counted = { input: tokens(usage[names.input]), cacheRead: tokens(usage[names.cacheRead]),
      cacheWrite: tokens(usage[names.cacheWrite]), output: tokens(usage.output) };
    const stated = names === LEGACY ? tokens(usage.total) : 0;
    const sum = total(counted);
    // The same report can be written twice, a whole data folder can be copied from
    // ~/.kimi to ~/.kimi-code, and a fork repeats it in another session. The copies
    // share the message, the instant and the counts as written, and a copy written
    // before the output was known has the same total.
    report.identity = [report.messageId ?? null, counted.input, counted.cacheRead, counted.cacheWrite, Math.max(stated, sum),
      // A subagent's report is copied to the session's log at another instant, so
      // its message tells it from others. A report with no time of its own is told
      // from the others by its place in the log and the time of the record before it.
      ...report.messageId && report.subagent ? ['subagent'] : report.written ? [report.written] : [null, report.place, report.after]];
    if (!sum) return { counted, stated };
    counted.output = count(counted.output + Math.max(0, stated - sum));
    total(counted);
    return { counted, stated: 0 };
  } catch { out.diagnostics.invalidRecords++; return null; }
}

function addReport(report, counted, session, out, extra) {
  addUsage(out, { agent: AGENT, session, identity: report.identity,
    model: bareModel(report.model), time: new Date(report.time).toISOString(), tokens: counted }, extra);
}

// Reports are settled once the whole log is read: one with no usable time of
// its own takes the nearest earlier record's, then the nearest later one's,
// then the moment the log was opened.
function settleWire(file, session, state, out) {
  for (const report of file.waiting) report.time = file.created;
  // What each model has been counted for in this log so far, for running totals,
  // and all of them together, for totals alone.
  const so = new Map();
  let mix = zero();
  for (const report of file.reports) {
    if (!report.time) { out.diagnostics.invalidRecords++; continue; }
    const read = buckets(report, out);
    if (!read) continue;
    const { counted, stated } = read;
    // Old logs never name the model. It is set in Kimi's configuration file, which
    // also holds API keys and is therefore never opened.
    report.model ??= DEFAULT_MODEL;
    if (!total(counted)) {
      // A total alone says nothing of what kind of tokens it was. It is split like
      // the reports before it in its log, which later ones do not change.
      if (stated) state.unsplit.push({ ...report, session, stated, weights: mix });
      continue;
    }
    const before = so.get(report.model) ?? zero();
    // Every Kimi Code build writes one request to a record, whatever its scope:
    // its own replay adds them all up. A record outside a turn that holds at least
    // everything counted before it would be a running total of the session, so it
    // adds only what it holds beyond that.
    const running = report.scope !== 'turn' && report.names === TURN && total(before) > 0 && TOKEN_KEYS.every(key => counted[key] >= before[key]);
    const tokens = running ? Object.fromEntries(TOKEN_KEYS.map(key => [key, counted[key] - before[key]])) : counted;
    so.set(report.model, running ? counted : Object.fromEntries(TOKEN_KEYS.map(key => [key, before[key] + counted[key]])));
    state.messages.add(JSON.stringify([session, report.messageId ?? report.time]));
    try { mix = Object.fromEntries(TOKEN_KEYS.map(key => [key, count(mix[key] + tokens[key])])); } catch {}
    if (total(tokens)) addReport(report, tokens, session, out, running ? { aggregate: true } : undefined);
  }
}

// Split a whole number of tokens by the mix of `weights`. The parts sum to `amount`.
function divide(amount, weights) {
  const sum = total(weights);
  const [largest] = TOKEN_KEYS.toSorted((a, b) => weights[b] - weights[a]);
  const parts = Object.fromEntries(TOKEN_KEYS.map(key => [key, key === largest ? 0 : Math.floor(amount * weights[key] / sum)]));
  parts[largest] = amount - total(parts);
  return parts;
}

// A report of a total alone is read as input when nothing comes before it. One
// that is a copy of a report with its buckets, the same message at the same
// instant, is that report.
function settleTotals(state, out) {
  for (const report of state.unsplit) {
    if (state.messages.has(JSON.stringify([report.session, report.messageId ?? report.time]))) continue;
    addReport(report, divide(report.stated, total(report.weights) > 0 ? report.weights : { ...zero(), input: 1 }), report.session, out);
  }
}

function addThanks(typed, request, time, session, state, out) {
  const kinds = time ? manners(typed) : [];
  if (!kinds.length || repeated(state, request)) return;
  for (const kind of kinds) addActivity(out, { agent: AGENT, session, time, kind, requestId: request });
}

// A report waits for a time when it has none of its own.
function report(file, entry) {
  entry.written = entry.time;
  if (!entry.time) {
    entry.place = file.reports.length;
    entry.after = file.last ?? file.created;
    if (file.last) entry.time = file.last; else file.waiting.push(entry);
  }
  file.reports.push(entry);
}
function seen(file, time) {
  if (!time) return;
  file.last = time;
  for (const entry of file.waiting.splice(0)) entry.time = time;
}

// Kimi CLI: { timestamp, message: { type, payload } }, with a clock in seconds and a fraction.
function readLegacy(record, file, session, state, out) {
  let message = record.message;
  let own = file.typed;
  const time = clock(record.timestamp, 1000);
  seen(file, time);
  // A subagent's events are repeated in the session's log inside a wrapper. Since
  // wire 1.6 the wrapper names the agent, and that agent's own log is read instead
  // when it is there.
  while (message?.type === 'SubagentEvent') {
    if (hasId(message.payload?.agent_id) && file.subagents.has(message.payload.agent_id)) return;
    own = false;
    message = message.payload?.event;
  }
  const payload = message?.payload;
  if (!payload || typeof payload !== 'object') return;

  if (message.type === 'StatusUpdate') {
    if (payload.token_usage != null) report(file, { usage: payload.token_usage, names: LEGACY, messageId: text(payload.message_id), time, subagent: !own });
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
function readCode(record, file, session, state, out) {
  const time = clock(record.time, 1);
  seen(file, time);
  if (record.type === 'metadata') { file.created = clock(record.created_at, 1); file.stamp = record.created_at; return; }
  if (record.type === 'usage.record') {
    // A turn's requests are "turn"; compaction and other operations are
    // "session", and next-prompt prediction "prediction". Each is a request.
    if (record.usage == null) return;
    report(file, { usage: record.usage, names: TURN, time, scope: record.usageScope,
      model: (text(record.model) ?? DEFAULT_MODEL).replace(/^kimi-code\//, '') });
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
    if (!hasId(id) && record.turnId === undefined && record.time === file.stamp) return;
    addThanks(typedParts(record.input), hasId(id) ? id : time, time, session, state, out);
    return;
  }
  // A message typed while a turn runs joins that turn and opens none of its own.
  if (record.type === 'prompt.steered') {
    const id = hasId(record.messageId) ? record.messageId : record.promptIds?.[0];
    addThanks(typedParts(record.content), hasId(id) ? id : time, time, session, state, out);
  }
}

async function scanWire(path, session, typed, subagents, state, out) {
  let parsed = false;
  let recognised = false;
  const file = { typed, subagents, turns: 0, created: null, stamp: undefined, last: null, reports: [], waiting: [] };
  for await (const record of records(path, out.diagnostics)) {
    parsed = true;
    if (typeof record?.type === 'string') {
      recognised = true;
      readCode(record, file, session, state, out);
    } else if (typeof record?.message?.type === 'string') {
      recognised = true;
      readLegacy(record, file, session, state, out);
    }
  }
  if (parsed && !recognised) out.diagnostics.unsupportedLogFiles++;
  settleWire(file, session, state, out);
}

// Kimi CLI:  sessions/<group>/<session>/wire.jsonl, and since 1.25 each subagent's
//            own log in sessions/<group>/<session>/subagents/<agent>/wire.jsonl
// Kimi Code: sessions/<workspace>/<session>/agents/<agent>/wire.jsonl
export async function scanKimi(root, out) {
  const state = { thanked: new Set(), unsplit: [], messages: new Set() };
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
      const subagents = new Set();
      for (const [folder, typed] of [['agents', true], ['subagents', false]]) {
        if (!entries.some(entry => entry.isDirectory() && entry.name === folder)) continue;
        for (const agent of await children(join(dir, folder), out.diagnostics)) {
          const path = join(dir, folder, agent.name);
          if (!agent.isDirectory() || !hasWire(await children(path, out.diagnostics))) continue;
          wires.push([join(path, WIRE), typed]);
          if (folder === 'subagents') subagents.add(agent.name);
        }
      }
      for (const [path, typed] of wires) await scanWire(path, session.name, typed, subagents, state, out);
    }
  }
  settleTotals(state, out);
}
