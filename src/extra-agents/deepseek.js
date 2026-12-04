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

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const whole = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const millis = value => Number.isSafeInteger(value) && value > 0 ? value : null;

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
async function* zstdRecords(path, diagnostics) {
  diagnostics.files++;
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
}

// The harness's own meter falls back to the last usage a stream reported when a
// message or a failed attempt has no settled usage.
function streamedUsage(stream) {
  if (!Array.isArray(stream)) return null;
  const last = stream.findLast(item => item?.type === 'chunk' && item.chunk?.type === 'usage');
  return isObject(last?.chunk.usage) ? last.chunk.usage : null;
}

// The counters are already disjoint: inputTokens excludes cache reads and writes.
function readTokens(usage) {
  const input = whole(usage.inputTokens);
  const cacheRead = whole(usage.cacheReadTokens) ?? 0;
  const cacheWrite = whole(usage.cacheWriteTokens) ?? 0;
  const declared = whole(usage.totalTokens) ?? 0;
  const prompt = (input ?? 0) + cacheRead + cacheWrite;
  // totalTokens is the whole call, so a missing output is what the prompt leaves
  // of it. Without an input count there is nothing to subtract from.
  const output = whole(usage.outputTokens) ?? (input === undefined ? 0 : Math.max(0, declared - prompt));
  // Tokens the total declares beyond the four counters belong to no bucket.
  return { tokens: { input: input ?? 0, cacheRead, cacheWrite, output }, unplaced: Math.max(0, declared - prompt - output) };
}

async function scanSession(path, out) {
  let header = null;
  let route = null;
  let awaitingSeedEnd = false;
  let seedLength = 0;
  let rows = [];
  let skipped = 0;
  let skippedTools = 0;
  const source = path.endsWith('.zstd') ? zstdRecords(path, out.diagnostics) : records(path, out.diagnostics);
  for await (const record of source) {
    if (!header) {
      if (!isObject(record) || record.type !== 'session' || !['undefined', 'boolean'].includes(typeof record.isSeeded)) {
        out.diagnostics.unsupportedLogFiles++;
        return;
      }
      header = { session: text(record.id) ?? basename(dirname(path)), created: millis(record.createdAt),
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
    // A request names the model that later replies are billed to. One without a
    // model leaves the previous one in place.
    if (type === 'request/header') { route = text(data.header?.config?.model) ?? route; continue; }
    if (type === 'request/context') { route = text(data.model) ?? route; continue; }
    if (type === 'session/end-seed') {
      // A fork can inherit more than one marker from its ancestry; only what
      // follows the last one is its own.
      if (data.inherited === true) { rows = []; skipped = 0; skippedTools = 0; awaitingSeedEnd = false; }
      continue;
    }
    const seq = Number.isSafeInteger(record.seq) ? record.seq : null;
    // Sequence numbers count a log's rows from zero, so the copied rows of a
    // format 0 or 1 fork are the ones numbered below its seed length.
    if (seedLength && !(seq >= seedLength)) continue;
    const time = millis(record.time) ?? header.created;

    if (type === 'tool/call' || INNER_CALLS.has(type)) {
      // The call is logged before approval and dispatch, so a denied or failed
      // one is here too. Its result, approval and settlement are other records.
      const inner = type !== 'tool/call';
      const call = inner ? data.subCallId : data.callId;
      if (!hasId(call)) { skippedTools++; continue; }
      // A provider may reuse a call id once the call is answered; the turn and
      // step tell the two apart. An inner call's id is unique in its session.
      const identity = inner ? ['inner', header.session, call]
        : ['call', header.session, whole(data.turn) ?? null, whole(data.step) ?? null, call];
      rows.push([addTool, { agent: AGENT, session: header.session, identity, name: data.name, time }]);
      continue;
    }
    if (type === 'user/message' || type === 'steering/message') {
      // The record is the message itself; the earliest steering records wrapped it.
      const message = type === 'steering/message' && isObject(data.message) ? data.message : data;
      // Only the user's own input has the source "user": context, reminders,
      // skills, summaries and other agents' messages each name their producer.
      // A replacement restates history instead of adding to it.
      if (header.delegated || isObject(record.surfaceOp) || message.source?.kind !== 'user') continue;
      // The harness gave a message logged without an id this one when it migrated the log.
      const requestId = hasId(message.id) ? message.id : seq === null ? null : `legacy-message:${header.session}:${seq}`;
      for (const kind of requestId ? manners(message.content) : []) rows.push([addActivity, { agent: AGENT, session: header.session, time, kind, requestId }]);
      continue;
    }

    let usage, model;
    if (type === 'assistant/message' || type === 'assistant/attempt') {
      usage = isObject(data.usage) ? data.usage : streamedUsage(data.stream);
      model = route;
    } else if (type === 'compaction/summary') {
      // A summary is written by a model of its own choosing.
      usage = isObject(data.usage) ? data.usage : null;
      model = text(data.model);
    }
    if (!usage) continue;
    const { tokens, unplaced } = readTokens(usage);
    const billable = tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
    if (!billable && !unplaced) continue;
    // A total with no counters behind it cannot be put in a bucket.
    if (!billable || !time) { skipped++; continue; }
    // The same request in another root, or in a log that lost its sequence
    // numbers, must come out as the same event. A copy that kept only its total
    // matches the one that kept its output.
    const identity = seq !== null ? ['seq', header.session, seq]
      : ['turn', header.session, time, tokens.input, tokens.output || unplaced, tokens.cacheWrite, tokens.cacheRead];
    rows.push([addUsage, { agent: AGENT, session: header.session, identity, model: bareModel(model ?? 'unknown'), time, tokens }]);
  }
  // A fork starts as a copy of its parent's log up to the inherited marker. A
  // seeded log cut off before that marker holds nothing but the parent's
  // usage, tool calls and messages.
  if (awaitingSeedEnd) return;
  out.diagnostics.invalidRecords += skipped;
  out.diagnostics.invalidToolRecords += skippedTools;
  for (const [add, row] of rows) add(out, row);
}

// sessions/<project>/<session>/session.jsonl or session.v<N>.jsonl
export async function scanDeepSeek(root, out) {
  // The harness keeps earlier generations beside the newest one after it
  // migrates a session; they repeat the same requests.
  const newest = new Map();
  for await (const path of files(join(root, 'sessions'), out.diagnostics, name => generation(name) !== null, DEPTH)) {
    const number = generation(basename(path));
    const known = newest.get(dirname(path));
    if (!known || number > known.number) newest.set(dirname(path), { number, path });
  }
  for (const { path } of newest.values()) await scanSession(path, out);
}
