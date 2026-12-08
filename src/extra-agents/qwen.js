// Log format checked against the agent's own source: https://github.com/QwenLM/qwen-code at b19b4f2 and 0.29.6.
import { basename, join } from 'node:path';
import { TOKEN_KEYS, timestamp } from '../core.js';
import { manners } from '../activity.js';
import { addActivity, addTool, addUsage, bareModel, children, files, hasId, instant, records } from './io.js';

const AGENT = 'qwen-code';
const isChat = name => name.endsWith('.jsonl');
const isAgentLog = name => /^agent-.+\.jsonl$/.test(name);
const isLedger = name => /^token-usage-\d{4}-\d{2}\.jsonl$/.test(name);
const API_RESPONSE = 'qwen-code.api_response';
// Qwen writes plain strings; blanks around one are not part of the value.
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// A count that is not a whole number is treated as one that was never recorded.
const whole = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
// A written time, or milliseconds since 1970, as an ISO time; anything else is no time.
function when(value) {
  try { return timestamp(instant(typeof value === 'string' ? value.trim() : value)); }
  catch { return null; }
}

// The prompt count is the whole prompt, cache reads included. Whether thinking
// is inside the candidate count depends on the provider behind Qwen Code:
// OpenAI-compatible ones include it, Gemini-style ones record it beside it.
// The recorded total tells the two apart: whatever it holds beyond the prompt
// is output, thinking included, as Qwen Code's own ledger reads it.
export function qwenUsage(usage) {
  const prompt = whole(usage.promptTokenCount);
  const recorded = whole(usage.totalTokenCount) ?? 0;
  const thoughts = whole(usage.thoughtsTokenCount) ?? 0;
  const cached = whole(usage.cachedContentTokenCount) ?? 0;
  const hasCandidates = usage.candidatesTokenCount !== undefined;
  // A total alone cannot say what kind of tokens it was.
  if (prompt === null && !hasCandidates && !cached && !thoughts) return { input: 0, cacheRead: 0, output: 0, unsplit: recorded };
  // A cache count larger than the prompt cannot be inside it, so it was counted beside it.
  const apart = cached > (prompt ?? 0);
  const counted = (prompt ?? 0) + (apart ? cached : 0);
  // Without a total, thinking is taken to be inside the candidates when those
  // are recorded, and is all the output there is when they are not.
  const base = hasCandidates ? whole(usage.candidatesTokenCount) ?? 0 : thoughts;
  return { input: (prompt ?? 0) - (apart ? 0 : cached), cacheRead: cached,
    output: recorded ? Math.max(base, recorded - counted) : base, unsplit: 0 };
}

// What one request looks like in every place Qwen Code writes it down: a
// response record, its telemetry event and its ledger line.
function requestShape(usage) {
  const [prompt, candidates, cached, thoughts, total] = [usage.promptTokenCount, usage.candidatesTokenCount,
    usage.cachedContentTokenCount, usage.thoughtsTokenCount, usage.totalTokenCount].map(value => whole(value) ?? 0);
  // The ledger stands the cache count in for a prompt count the provider left out.
  const input = prompt || cached;
  return JSON.stringify(input || candidates || cached || thoughts ? [input, candidates, cached, thoughts] : [total]);
}

// The words a person typed in this record, or null. Qwen Code's own test for a
// real prompt (services/last-user-prompt-time.ts) is a user record with no
// agent, no sidechain mark and no provenance other than "real_user"; cron
// prompts, notifications, goal turns and agent messages all carry a subtype.
// The typed query is the first text part: file contents pulled in by @ and a
// hook's context follow it as further parts. A message sent while the model was
// working is wrapped for the model, so its own display text is read instead.
function typed(record) {
  if (record.agentId !== undefined || record.isSidechain === true) return null;
  if (record.provenance !== undefined && record.provenance !== 'real_user') return null;
  if (record.subtype !== undefined && record.subtype !== 'mid_turn_user_message') return null;
  const shown = record.systemPayload?.displayText;
  if (record.subtype !== undefined && typeof shown === 'string') return shown;
  const parts = record.message?.parts;
  if (!Array.isArray(parts)) return null;
  return parts.find(part => typeof part?.text === 'string' && part.thought !== true)?.text ?? null;
}

// Returns whether the line is a Qwen chat record at all.
function consume(record, context, file, out) {
  if (!object(record)) return false;
  const type = text(record.type);
  if (!type) return false;
  const session = text(record.sessionId) ?? context.fallback;
  // /branch copies a session's records into a new session, each with its own
  // UUID unchanged and the session it came from. Calls and prompts in a copy are
  // its source's; its usage is counted under the source and merges with it there.
  const source = text(record.forkedFrom?.sessionId);
  const own = typeof record.timestamp === 'number' ? record.timestamp : text(record.timestamp);
  const time = when(record.timestamp);
  if (time) file.time(time);
  // Every record is written with a random UUID of its own. Archiving renames
  // the file, and a branch copies it, so a copy carries the same one.
  const uuid = text(record.uuid);
  const common = { agent: AGENT, session, time: own };
  const pool = source ?? session;

  if (type === 'system') {
    // Every model request Qwen Code records is replayed from a telemetry event,
    // including the subagents' and those that never became a response record.
    const event = record.subtype === 'ui_telemetry' ? record.systemPayload?.uiEvent : null;
    if (object(event) && event['event.name'] === API_RESPONSE) {
      file.add({ kind: 'call', pool, time: when(event['event.timestamp']) ?? time, model: text(event.model),
        id: hasId(event.execution_id) ? ['request', event.execution_id] : ['telemetry', uuid ?? time],
        usage: { promptTokenCount: event.input_token_count, candidatesTokenCount: event.output_token_count,
          cachedContentTokenCount: event.cached_content_token_count, thoughtsTokenCount: event.thoughts_token_count, totalTokenCount: event.total_token_count } });
    }
    if (source) return true;
    // A custom command's prompt is recorded as the next user message.
    const payload = record.systemPayload;
    if (record.subtype === 'slash_command' && payload?.phase === 'invocation') context.expansion = payload.sentToModel === true;
    return true;
  }
  if (type === 'user') {
    if (source) return true;
    const expanded = context.expansion && record.subtype === undefined;
    if (record.subtype === undefined) context.expansion = false;
    const words = context.sidechain || expanded ? null : typed(record);
    for (const kind of manners(words)) addActivity(out, { ...common, kind, requestId: uuid ?? own });
    return true;
  }
  // Tool results are records of their own (type "tool_result") and add nothing.
  if (type !== 'assistant') return true;
  if (!source) context.expansion = false;

  // One model response is one record; each call it made is a functionCall part.
  // Calls a skill invocation made on the person's behalf are not the model's.
  const parts = record.message?.parts;
  if (!source && Array.isArray(parts) && record.clientInitiatedSkills !== true) {
    parts.forEach((part, index) => {
      const call = part?.functionCall;
      if (!call || typeof call !== 'object') return;
      // Some providers number their calls afresh in every response. Qwen Code
      // now renames a repeated ID, but a record written before it did may not
      // have been, so the record is part of the identity.
      addTool(out, { ...common, name: call.name, identity: [session, uuid ?? own, hasId(call.id) ? call.id : index] });
    });
  }

  const usage = record.usageMetadata;
  if (usage == null) return true;
  if (!object(usage)) { out.diagnostics.invalidRecords++; return true; }
  // A subagent's rounds name no model; the agent's own sidecar file does.
  file.add({ kind: 'turn', pool, copy: source !== null, time, uuid, usage, model: text(record.model) ?? context.model ?? 'unknown' });
  return true;
}

// QWEN_DATA_DIR replaces the default and may list several folders, comma-separated.
export function qwenRoots(home, env = {}) {
  const configured = (env.QWEN_DATA_DIR ?? '').split(',').map(path => path.trim()).filter(Boolean)
    .map(path => path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path);
  return configured.length ? [...new Set(configured)] : [join(home, '.qwen')];
}

// A record with no usable time of its own takes the nearest earlier record's in
// the same file, or failing that the nearest later one. It is told from others
// by its place in the file and the time before it, which what follows does not change.
function timeline() {
  const waiting = [];
  const entries = [];
  let last = null;
  return {
    entries,
    time(at) { last = at; for (const entry of waiting.splice(0)) entry.time = at; },
    add(entry) {
      entry.written = entry.time;
      if (!entry.time) { entry.place = [entries.length, last]; if (last) entry.time = last; else waiting.push(entry); }
      entries.push(entry);
    },
  };
}

// A total alone is split like the requests of its session before it in its
// file, which later ones do not change.
function weigh(entries) {
  const sums = new Map();
  for (const entry of entries) {
    const sum = sums.get(entry.pool) ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    entry.weights = { ...sum };
    const tokens = qwenUsage(entry.usage);
    if (tokens.unsplit || !Number.isSafeInteger(size(tokens))) continue;
    for (const name of TOKEN_KEYS) sum[name] += bucket(tokens)[name];
    sums.set(entry.pool, sum);
  }
}

async function scanFile(path, context, state, out) {
  let parsed = false;
  let known = false;
  const file = timeline();
  for await (const record of records(path, out.diagnostics)) {
    parsed = true;
    if (consume(record, context, file, out)) known = true;
  }
  if (parsed && !known) out.diagnostics.unsupportedLogFiles++;
  weigh(file.entries);
  for (const entry of file.entries) {
    if (!entry.time) { out.diagnostics.invalidRecords++; continue; }
    if (entry.kind === 'call') {
      const [kind, id] = entry.id;
      state.calls.push({ ...entry, id: id ? entry.id : entry.written ? [kind, entry.written] : [kind, null, ...entry.place] });
      continue;
    }
    const tokens = qwenUsage(entry.usage);
    // A record without a UUID falls back to its moment and counts as written: an
    // archived session is a copy of the live file, so the same moment with the
    // same counts is the same request.
    const identity = entry.uuid ? ['record', entry.uuid]
      : [entry.pool, entry.written, requestShape(entry.usage), ...entry.written ? [] : entry.place];
    const key = JSON.stringify(identity);
    const turn = { ...entry, identity, tokens, shape: requestShape(entry.usage) };
    const previous = state.turns.get(key);
    if (!previous) { state.turns.set(key, turn); continue; }
    // A record written in pieces keeps its UUID: the fuller counts are the response.
    const fuller = size(turn.tokens) > size(previous.tokens) ? turn : previous;
    // A copy belongs to the session its original is in, when that is on disk.
    const home = previous.copy && !turn.copy ? turn : previous;
    state.turns.set(key, { ...fuller, pool: home.pool, copy: home.copy });
  }
}


// usage/token-usage-<month>.jsonl: one line for every model request, written
// whether or not the request reached a session file, subagents' and
// summaries' included.
async function scanLedger(path, state, out) {
  const lines = [];
  for await (const line of records(path, out.diagnostics)) {
    if (!object(line) || !hasId(line.sessionId)) { out.diagnostics.invalidRecords++; continue; }
    const time = when(line.timestamp);
    if (!time) { out.diagnostics.invalidRecords++; continue; }
    lines.push({ kind: 'call', pool: line.sessionId, time, model: text(line.model),
      id: hasId(line.executionId) ? ['request', line.executionId] : ['ledger', hasId(line.id) ? line.id : time],
      usage: { promptTokenCount: line.inputTokens, candidatesTokenCount: line.outputTokens,
        cachedContentTokenCount: line.cachedTokens, thoughtsTokenCount: line.thoughtsTokens, totalTokenCount: line.totalTokens } });
  }
  weigh(lines);
  state.calls.push(...lines);
}

const size = tokens => tokens.input + tokens.cacheRead + (tokens.cacheWrite ?? 0) + tokens.output + (tokens.unsplit ?? 0);
const bucket = ({ input, cacheRead, output }) => ({ input, cacheRead, cacheWrite: 0, output });
// Split a whole number of tokens by the mix of `weights`. The parts sum to `amount`.
function divide(amount, weights) {
  const sum = size(weights);
  const [largest] = TOKEN_KEYS.toSorted((a, b) => weights[b] - weights[a]);
  const parts = Object.fromEntries(TOKEN_KEYS.map(key => [key, key === largest ? 0 : Math.floor(amount * weights[key] / sum)]));
  parts[largest] = amount - size(parts);
  return parts;
}

// Retracts what the last settling added and returns where the new rows start.
function retract(list, mine) {
  let rest = 0;
  for (const item of list) if (!mine.has(item)) list[rest++] = item;
  list.length = rest;
  return rest;
}

// Settled over every data folder read so far: the response records, the
// requests that only telemetry or the ledger hold, and the records that state
// nothing but a total.
function settle(state, out) {
  const start = retract(out.events, state.settled);
  const turns = [...state.turns.values()];
  const known = new Map();
  for (const turn of turns) known.set(`${turn.pool} ${turn.shape}`, (known.get(`${turn.pool} ${turn.shape}`) ?? 0) + 1);

  // The telemetry event and the ledger line of one request share its execution
  // ID. Older ones have none, so of those the longer of the two lists is kept.
  const requests = new Map();
  for (const call of state.calls) {
    const key = `${call.pool} ${requestShape(call.usage)}`;
    if (!requests.has(key)) requests.set(key, { request: new Map(), telemetry: new Map(), ledger: new Map() });
    const [kind, id] = call.id;
    const list = requests.get(key)[kind];
    if (!list.has(id) || call.time < list.get(id).time) list.set(id, { ...call, identity: call.id });
  }
  const order = (a, b) => a.time.localeCompare(b.time) || JSON.stringify(a.identity).localeCompare(JSON.stringify(b.identity));
  const extra = [];
  const named = new Map();
  for (const [key, group] of requests) {
    const unnamed = group.ledger.size >= group.telemetry.size ? group.ledger : group.telemetry;
    const all = [...[...group.request.values()].sort(order), ...[...unnamed.values()].sort(order)];
    // Each response record is one of these requests; the rest never became one.
    extra.push(...all.slice(known.get(key) ?? 0));
    // A subagent's round names no model, but the request it was does.
    const model = all.find(call => call.model)?.model;
    if (model) named.set(key, model);
  }

  const rows = [...turns.map(turn => turn.model === 'unknown' ? { ...turn, model: named.get(`${turn.pool} ${turn.shape}`) ?? 'unknown' } : turn),
    ...extra.sort(order).map(call => ({ ...call, model: call.model ?? 'unknown', tokens: qwenUsage(call.usage) }))]
    .map(row => ({ ...row, model: bareModel(row.model) }));
  // A total with nothing before it to split it by is read as input.
  for (const row of rows) {
    let tokens = bucket(row.tokens);
    if (row.tokens.unsplit) {
      const weights = size(row.weights) > 0 && Number.isSafeInteger(size(row.weights)) ? row.weights : { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 };
      tokens = divide(row.tokens.unsplit, weights);
    }
    if (size(tokens) > 0) addUsage(out, { agent: AGENT, session: row.pool, identity: row.identity, model: row.model, time: row.time, tokens });
  }
  state.settled = new Set(out.events.slice(start));
}

// The ledger and every session file are matched across data folders, so what
// each scan has read is kept beside its `out`.
const scans = new WeakMap();

// projects/<project>/chats/<session>.jsonl, and chats/archive/ once Qwen Code
// has archived the session. Deeper or differently named folders are not chats.
// A subagent writes its own records to subagents/<session>/agent-<id>.jsonl
// under the session that started it, and its model to agent-<id>.meta.json.
export async function scanQwen(root, out) {
  const state = scans.get(out) ?? { turns: new Map(), calls: [], settled: new Set() };
  scans.set(out, state);
  const base = join(root, 'projects');
  for (const project of await children(base, out.diagnostics)) {
    if (!project.isDirectory()) continue;
    const chats = join(base, project.name, 'chats');
    for (const dir of [chats, join(chats, 'archive')]) {
      for await (const path of files(dir, out.diagnostics, isChat)) {
        // A record without a session ID belongs to its file, wherever the file sits.
        await scanFile(path, { fallback: `${project.name}-${basename(path, '.jsonl')}` }, state, out);
      }
    }
    const agents = join(base, project.name, 'subagents');
    for (const session of await children(agents, out.diagnostics)) {
      if (!session.isDirectory()) continue;
      const dir = join(agents, session.name);
      const names = new Set((await children(dir, out.diagnostics)).filter(entry => entry.isFile()).map(entry => entry.name));
      for await (const path of files(dir, out.diagnostics, isAgentLog)) {
        const meta = `${basename(path, '.jsonl')}.meta.json`;
        let model = null;
        if (names.has(meta)) for await (const sidecar of records(join(dir, meta), out.diagnostics)) model = text(sidecar?.model);
        await scanFile(path, { fallback: `${project.name}-${session.name}`, sidechain: true, model }, state, out);
      }
    }
  }
  const ledger = (await children(root, out.diagnostics)).some(entry => entry.isDirectory() && entry.name === 'usage');
  for await (const path of ledger ? files(join(root, 'usage'), out.diagnostics, isLedger) : []) await scanLedger(path, state, out);
  settle(state, out);
}
