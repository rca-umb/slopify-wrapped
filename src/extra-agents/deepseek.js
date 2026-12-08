// Log format checked against the agent's own source: https://github.com/deepseek-ai/deepseek-harness at 841f76d.
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import * as zlib from 'node:zlib';
import { manners } from '../activity.js';
import { addActivity, addTool, addUsage, bareModel, files, hasId, records } from './io.js';

const AGENT = 'deepseek-harness';
// Sessions sit two folders below sessions/. The spare levels allow for nesting
// without wandering through an unrelated tree.
const DEPTH = 4;
// The most of a compressed log held in memory at once: the file itself, one
// decoded frame, or one line carried from frame to frame.
const MAX_BYTES = 128 * 1024 * 1024;
// A program the model wrote can call tools itself; each such call is logged as
// it starts. Formats 0 to 2 named the record after "code mode".
const INNER_CALLS = new Set(['tool/ptc-dispatch-start', 'tool/code-dispatch-start']);

// The last millisecond of the year 9999.
const LATEST = 253_402_300_799_999;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const whole = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const millis = value => Number.isSafeInteger(value) && value > 0 && value <= LATEST ? value : null;
const zero = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const sum = tokens => tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
const add = (into, tokens) => { for (const key in into) into[key] += tokens[key]; return into; };

// DSH_HOME lists harness homes separated by commas and replaces the default.
export function deepSeekRoots(home, env = {}) {
  const listed = (env.DSH_HOME ?? '').split(',').map(entry => entry.trim()).filter(Boolean)
    .map(entry => entry === '~' ? home : entry.startsWith('~/') ? join(home, entry.slice(2)) : entry);
  return listed.length ? [...new Set(listed)] : [join(home, '.dsh')];
}

// session.jsonl is generation zero and session.v<N>.jsonl generation N; either
// may carry a .zstd suffix.
function generation(name) {
  const match = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/.exec(name);
  const number = match ? Number(match[1] ?? 0) : NaN;
  return number <= 0xffffffff ? number : null;
}

// Where the zstd frame starting at `at` ends, or null when it is cut short or
// is not a frame. Only the frame header and the block sizes are read.
function frameEnd(bytes, at) {
  if (at + 8 > bytes.length) return null;
  const magic = bytes.readUInt32LE(at);
  // A skippable frame holds no log data: a magic number, a length, and that many bytes.
  if (magic >>> 4 === 0x184d2a5) {
    const end = at + 8 + bytes.readUInt32LE(at + 4);
    return end <= bytes.length ? end : null;
  }
  if (magic !== 0xfd2fb528) return null;
  const descriptor = bytes[at + 4];
  const single = descriptor >> 5 & 1;
  // Optional window, dictionary and content-size fields follow the descriptor.
  let offset = at + 5 + (single ^ 1) + [0, 1, 2, 4][descriptor & 3] + [single, 2, 4, 8][descriptor >> 6];
  for (let last = 0; !last;) {
    if (offset + 3 > bytes.length) return null;
    const block = bytes.readUIntLE(offset, 3);
    const type = block >> 1 & 3;
    if (type === 3) return null;
    // A run-length block stores one byte whatever size it declares.
    offset += 3 + (type === 1 ? 1 : block >> 3);
    last = block & 1;
  }
  if (descriptor >> 2 & 1) offset += 4;
  return offset <= bytes.length ? offset : null;
}

function* parsed(lines, diagnostics) {
  for (const line of lines.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch { diagnostics.malformedLines++; }
  }
}

// A compressed log is appended one zstd frame per write, so one that is still
// being written, or whose writer died, can end inside a frame. Each whole frame
// is decoded on its own so that every record before the damage is kept. A
// stream decoder that meets a torn frame can discard records it had already
// decoded, which is why the shared line reader is not used here.
// `state.whole` is cleared when the file could not be read to its end.
async function* zstdRecords(path, diagnostics, state) {
  diagnostics.files++;
  state.whole = false;
  if (!zlib.zstdDecompressSync) { diagnostics.unsupportedCompressedFiles++; return; }
  let bytes;
  try {
    if ((await lstat(path)).size > MAX_BYTES) { diagnostics.oversizedLines++; return; }
    bytes = await readFile(path);
  } catch { diagnostics.unreadableFiles++; return; }
  let rest = Buffer.alloc(0);
  for (let at = 0; at < bytes.length;) {
    const end = frameEnd(bytes, at);
    let decoded = null;
    try {
      if (end !== null) decoded = zlib.zstdDecompressSync(bytes.subarray(at, end), { maxOutputLength: MAX_BYTES });
    } catch { /* A frame that does not decode is counted below. */ }
    // The line a torn frame was in the middle of belongs to the interrupted write.
    if (!decoded) { diagnostics.unreadableFiles++; return; }
    const lines = Buffer.concat([rest, decoded]);
    const ended = lines.lastIndexOf(10) + 1;
    rest = lines.subarray(ended);
    if (rest.length > MAX_BYTES) { diagnostics.oversizedLines++; return; }
    yield* parsed(lines.subarray(0, ended), diagnostics);
    at = end;
  }
  yield* parsed(rest, diagnostics);
  state.whole = true;
}

const COUNTERS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'];
const counted = usage => isObject(usage) && COUNTERS.some(key => whole(usage[key]) > 0);

// The harness's own meter falls back to the last usage a stream reported when a
// message or a failed attempt has no settled usage. A usage chunk with no
// counts in it says nothing, so the last one that has some is taken.
function streamedUsage(stream) {
  if (!Array.isArray(stream)) return null;
  return stream.findLast(item => item?.type === 'chunk' && item.chunk?.type === 'usage' && counted(item.chunk.usage))?.chunk.usage ?? null;
}

// The counters are already disjoint: inputTokens excludes cache reads and
// writes. totalTokens is the whole call, and the harness reads what it holds
// beyond the output as prompt: a missing output is what the prompt leaves of
// it, and the rest of a total above the counters is input whose caching was
// not reported. A total with no counters at all is split later.
function readTokens(usage) {
  const input = whole(usage.inputTokens);
  const cacheRead = whole(usage.cacheReadTokens) ?? 0;
  const cacheWrite = whole(usage.cacheWriteTokens) ?? 0;
  const declared = whole(usage.totalTokens) ?? 0;
  const prompt = (input ?? 0) + cacheRead + cacheWrite;
  const output = whole(usage.outputTokens) ?? (input === undefined ? 0 : Math.max(0, declared - prompt));
  if (!Number.isSafeInteger(prompt + output + declared)) return null;
  if (!prompt && !output) return { tokens: zero(), only: declared };
  return { tokens: { input: (input ?? 0) + Math.max(0, declared - prompt - output), cacheRead, cacheWrite, output }, only: 0 };
}

// Split a whole number of tokens by weight. The parts sum to `amount`.
function divide(amount, weights) {
  const keys = Object.keys(weights);
  const largest = keys.reduce((best, key) => (weights[key] > weights[best] ? key : best));
  const parts = Object.fromEntries(keys.map(key => [key, key === largest ? 0 : Math.floor(amount * (weights[key] / sum(weights)))]));
  parts[largest] = amount - sum(parts);
  return parts;
}

// One log as a list of rows: usage, tool calls, thank-yous and records that
// could not be used, each with its place in the file and its own time if it
// has one. A row a fork copied from its parent is marked inherited.
async function readSession(path, out) {
  const state = { whole: true };
  const source = path.endsWith('.zstd') ? zstdRecords(path, out.diagnostics, state) : records(path, out.diagnostics);
  const session = { header: null, rows: [], times: [], whole: false };
  let route = null;
  let awaitingSeedEnd = false;
  let seedLength = 0;
  let line = -1;
  for await (const record of source) {
    line++;
    if (!session.header) {
      if (!isObject(record) || record.type !== 'session' || !['undefined', 'boolean'].includes(typeof record.isSeeded)) {
        out.diagnostics.unsupportedLogFiles++;
        return session;
      }
      session.header = { session: text(record.id) ?? basename(dirname(path)), created: millis(record.createdAt),
        // A subagent's session is driven by the agent that started it.
        delegated: record.origin === 'subagent' || record.delegationDepth > 0 };
      awaitingSeedEnd = record.isSeeded === true;
      // Formats 0 and 1 have no marker: the header says how many rows a fork copied.
      seedLength = whole(record.seedLength) ?? 0;
      continue;
    }
    const data = record?.data;
    if (!isObject(data)) continue;
    const type = record.type;
    const own = millis(record.time);
    if (own !== null) session.times.push([line, own]);
    // A request names the model that later replies are billed to. One without a
    // model leaves the previous one in place.
    if (type === 'request/header') { route = text(data.header?.config?.model) ?? route; continue; }
    if (type === 'request/context') { route = text(data.model) ?? route; continue; }
    if (type === 'session/end-seed') {
      // A fork copies its parent's log up to an inherited marker, and a fork of
      // a fork carries its ancestors' markers too: all before the last is copied.
      if (data.inherited === true) {
        for (const row of session.rows) row.inherited = true;
        awaitingSeedEnd = false;
      }
      continue;
    }
    const seq = Number.isSafeInteger(record.seq) ? record.seq : null;
    // Sequence numbers count a log's rows from zero, so the copied rows of a
    // format 0 or 1 fork are the ones numbered below its seed length.
    const row = { line, own, seq, inherited: seedLength > 0 && !(seq >= seedLength) };

    if (type === 'tool/call' || INNER_CALLS.has(type)) {
      // The call is logged before approval and dispatch, so a denied or failed
      // one is here too. Its result, approval and settlement are other records.
      const inner = type !== 'tool/call';
      const call = inner ? data.subCallId : data.callId;
      session.rows.push(hasId(call) ? { ...row, kind: 'tool', inner, call, turn: whole(data.turn) ?? null, step: whole(data.step) ?? null, name: data.name }
        : { ...row, kind: 'bad tool' });
      continue;
    }
    if (type === 'user/message' || type === 'steering/message') {
      // The record is the message itself; the earliest steering records wrapped it.
      const message = type === 'steering/message' && isObject(data.message) ? data.message : data;
      // Only the user's own input has the source "user": context, reminders,
      // skills, summaries and other agents' messages each name their producer.
      // A replacement restates history instead of adding to it.
      if (session.header.delegated || isObject(record.surfaceOp) || message.source?.kind !== 'user') continue;
      // The harness gave a message logged without an id this one when it migrated the log.
      const requestId = hasId(message.id) ? message.id : seq === null ? null : `legacy-message:${session.header.session}:${seq}`;
      const kinds = requestId ? manners(message.content) : [];
      if (kinds.length) session.rows.push({ ...row, kind: 'thanks', kinds, requestId });
      continue;
    }

    let usage, model;
    if (type === 'assistant/message' || type === 'assistant/attempt') {
      usage = counted(data.usage) ? data.usage : streamedUsage(data.stream);
      model = route;
    } else if (type === 'compaction/summary') {
      // A summary is written by a model of its own choosing.
      usage = isObject(data.usage) ? data.usage : null;
      model = text(data.model);
    }
    if (!usage) continue;
    const read = readTokens(usage);
    if (!read) session.rows.push({ ...row, kind: 'bad usage' });
    else if (sum(read.tokens) || read.only) session.rows.push({ ...row, kind: 'usage', model, ...read });
  }
  // A seeded log cut off before its marker holds nothing but what it copied.
  if (awaitingSeedEnd) for (const row of session.rows) row.inherited = true;
  session.whole = state.whole && session.header !== null;
  return session;
}

const usageTotal = session => session.rows.reduce((all, row) => all + (row.kind === 'usage' ? sum(row.tokens) + row.only : 0), 0);

// What a row is wherever a copy of it turns up: a fork copies its parent's
// records as they are, and a newer generation keeps their times and counts
// while it renumbers them. A row with no time of its own falls back on its number.
function fingerprint(row) {
  const at = row.own ?? ['seq', row.seq];
  if (row.kind === 'usage') return JSON.stringify(['usage', at, ...Object.values(row.tokens), row.only]);
  if (row.kind === 'tool') return JSON.stringify([row.inner ? 'inner' : 'call', at, row.turn, row.step, row.call]);
  return null;
}

function emit(session, row, mix, out) {
  const { session: id, created } = session.header;
  // A row with no time of its own takes the nearest earlier time in the log,
  // then the nearest later one, then the session's start.
  const time = row.own ?? session.times.findLast(([at]) => at < row.line)?.[1] ?? session.times.find(([at]) => at > row.line)?.[1] ?? created;
  if (row.kind === 'bad usage' || (row.kind === 'usage' && time === null)) { out.diagnostics.invalidRecords++; return; }
  if (row.kind === 'bad tool' || (row.kind === 'tool' && time === null)) { out.diagnostics.invalidToolRecords++; return; }
  if (row.kind === 'thanks') {
    for (const kind of row.kinds) addActivity(out, { agent: AGENT, session: id, time, kind, requestId: row.requestId });
  } else if (row.kind === 'tool') {
    // A provider may reuse a call id once the call is answered; the turn, the
    // step and the time tell the two apart. An inner call's id is unique.
    const where = row.own === null ? ['session', id] : ['time', row.own];
    const identity = row.inner ? ['inner', ...where, row.call] : ['call', ...where, row.turn, row.step, row.call];
    addTool(out, { agent: AGENT, session: id, identity, name: row.name, time });
  } else {
    const tokens = row.only ? divide(row.only, mix(session, row.model)) : row.tokens;
    // A request with its own time is known by that time and its counts in any
    // session, root or generation that holds a copy of it.
    const identity = row.own !== null ? ['request', row.own, ...Object.values(row.tokens), row.only]
      : row.seq !== null ? ['seq', id, row.seq] : ['turn', id, time, ...Object.values(row.tokens), row.only];
    addUsage(out, { agent: AGENT, session: id, identity, model: bareModel(row.model ?? 'unknown'), time, tokens });
  }
}

// sessions/<project>/<session>/session.jsonl or session.v<N>.jsonl
export async function scanDeepSeek(root, out) {
  const folders = new Map();
  for await (const path of files(join(root, 'sessions'), out.diagnostics, name => generation(name) !== null, DEPTH)) {
    folders.set(dirname(path), [...folders.get(dirname(path)) ?? [], { number: generation(basename(path)), path }]);
  }
  // The harness keeps earlier generations beside the newest one after it
  // migrates a session; they repeat the same requests. The newest is read, and
  // when it cannot be read to its end the older ones are read too, newest
  // first, until one can: the one that holds the most usage is kept.
  const sessions = [];
  for (const generations of folders.values()) {
    let kept = null;
    for (const { path } of generations.sort((a, b) => b.number - a.number)) {
      const session = await readSession(path, out);
      if (!kept || usageTotal(session) > usageTotal(kept)) kept = session;
      if (session.whole) break;
    }
    if (kept.header) sessions.push(kept);
  }

  // A row a fork copied is left to the session that holds it as its own. When
  // that session is not here, the copy is the only record of it. A copied
  // thank-you was typed in the parent and is never the fork's.
  const owned = new Set(sessions.flatMap(session => session.rows.filter(row => !row.inherited).map(fingerprint)));
  const keep = row => !row.inherited || (row.kind !== 'thanks' && fingerprint(row) !== null && !owned.has(fingerprint(row)));

  // A request that kept only its total takes the token mix of its session's
  // other requests, then of its model's, then is all input.
  const byModel = new Map();
  const mixes = new Map(sessions.map(session => [session, zero()]));
  for (const session of sessions) {
    for (const row of session.rows.filter(row => row.kind === 'usage' && !row.only)) {
      add(mixes.get(session), row.tokens);
      byModel.set(row.model, add(byModel.get(row.model) ?? zero(), row.tokens));
    }
  }
  const mix = (session, model) => [mixes.get(session), byModel.get(model)].find(tokens => tokens && sum(tokens) > 0) ?? { ...zero(), input: 1 };
  for (const session of sessions) for (const row of session.rows.filter(keep)) emit(session, row, mix, out);
}
