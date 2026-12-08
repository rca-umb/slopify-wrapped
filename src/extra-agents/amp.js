// Amp is closed source. The format follows ccusage's reader (https://github.com/ryoppippi/ccusage at c415dd4)
// and has not been checked against a real thread file. Tool calls and typed messages are not read.
import { basename, join } from 'node:path';
import { TOKEN_KEYS, add, timestamp, total, zero } from '../core.js';
import { addUsage, bareModel, files, records } from './io.js';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
// A message number, written as a number or as text.
const messageKey = value => Number.isSafeInteger(value) ? String(value) : text(value);
const LAST_TIME = Date.parse('9999-12-31T23:59:59.999Z');

// AMP_DATA_DIR may list several folders, separated by commas.
export function ampRoots(home, env = {}) {
  const listed = (env.AMP_DATA_DIR ?? '').split(',').map(entry => entry.trim()).filter(Boolean);
  const roots = listed.length
    ? listed.map(entry => entry === '~' ? home : entry.startsWith('~/') ? home && join(home, entry.slice(2)) : entry)
    : [home && join(home, '.local', 'share', 'amp')];
  return [...new Set(roots.filter(Boolean))];
}

// Amp bills in credits, its own unit, and writes no dollar amount. The credits
// are left unread: cost is estimated from the tokens like any unpriced agent.

// An ISO time with a zone, or milliseconds since 1970.
function when(value) {
  if (Number.isSafeInteger(value)) return value > 0 && value <= LAST_TIME ? new Date(value).toISOString() : null;
  try { return timestamp(text(value)); } catch { return null; }
}

// Older threads keep a ledger with one entry per model call. An entry counts
// fresh input and output only; what was read from and written to the cache is
// on the reply the entry points at.
function ledgerRow(event, reply, identity) {
  return { identity, model: event.model, time: when(event.timestamp), declared: event.tokens.total,
    counts: [event.tokens.input, reply?.cacheReadInputTokens, reply?.cacheCreationInputTokens, event.tokens.output],
    // As for the reply alone, so that the call is counted the same before the ledger was written.
    cacheKnown: reply?.cacheReadInputTokens != null || reply?.cacheCreationInputTokens != null };
}

// Newer threads have no ledger: each reply carries its own usage.
function messageRow(message, identity) {
  const { usage } = message;
  return { identity, model: text(usage.model) ?? message.model,
    time: when(usage.timestamp) ?? when(message.timestamp), declared: usage.totalTokens,
    counts: [usage.inputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens, usage.outputTokens],
    cacheKnown: usage.cacheReadInputTokens != null || usage.cacheCreationInputTokens != null };
}

// A count that is not a whole number of tokens is read as none.
const tokens = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const broken = value => value != null && tokens(value) !== value;

// Weights are plain sums, which may outgrow a count.
const size = weights => TOKEN_KEYS.reduce((sum, key) => sum + weights[key], 0);
const plus = (left, right) => Object.fromEntries(TOKEN_KEYS.map(key => [key, left[key] + right[key]]));

// Split a whole number of tokens by weight. The parts sum to `amount`.
function divide(amount, weights) {
  const [largest] = TOKEN_KEYS.toSorted((a, b) => weights[b] - weights[a]);
  const parts = Object.fromEntries(TOKEN_KEYS.map(key => [key, key === largest ? 0 : Math.floor(amount * (weights[key] / size(weights)))]));
  parts[largest] = Math.max(0, amount - size(parts));
  return parts;
}

// A record without a usable time takes the nearest earlier one in its list,
// then the nearest later one. Records that carry no usage still lend theirs.
function placeTimes(rows) {
  for (const list of [rows, rows.toReversed()]) {
    let last = null;
    for (const row of list) row.time ? last = row.time : row.time = last;
  }
}

// A record is known by its own ID. One without is known by the time and the
// counts it wrote, and by its place among the records that wrote the same.
function namer() {
  const seen = new Map();
  return (kind, id, time, counts) => {
    if (id) return [kind, id];
    const key = JSON.stringify([`${kind} at`, time, counts.map(value => Number.isSafeInteger(value) ? value : null)]);
    seen.set(key, (seen.get(key) ?? -1) + 1);
    return [...JSON.parse(key), seen.get(key)];
  };
}

function read(thread, path) {
  const messages = (Array.isArray(thread.messages) ? thread.messages : []).filter(isObject);
  const events = (Array.isArray(thread.usageLedger?.events) ? thread.usageLedger.events : []).filter(isObject);
  const replies = new Map();
  const names = new Map();
  const name = namer();
  for (const message of messages) {
    const key = messageKey(message.messageId);
    if (message.role === 'assistant' && key && !replies.has(key)) replies.set(key, message);
    const { usage } = message;
    if (message.role === 'assistant' && isObject(usage)) names.set(message, name('message', key, when(usage.timestamp) ?? when(message.timestamp),
      [usage.inputTokens, usage.outputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens, usage.totalTokens]));
  }
  // A reply's cache counts go to the first entry that points at it. An entry
  // and its reply are one call, known by the reply's name, so that a ledger
  // written after the replies names their calls as they were.
  const claimed = new Set();
  const loose = [];
  const ledger = events.map(event => {
    if (!isObject(event.tokens)) return { time: when(event.timestamp), skip: true };
    const key = messageKey(event.toMessageId);
    const reply = key && !claimed.has(key) ? replies.get(key) : undefined;
    const row = ledgerRow(event, reply && (isObject(reply.usage) ? reply.usage : {}),
      names.get(reply) ?? name('event', text(event.id), when(event.timestamp), [event.tokens.input, event.tokens.output, event.tokens.total]));
    if (reply) claimed.add(key);
    else if (tokens(event.tokens.input) + tokens(event.tokens.output)) loose.push({ row, fresh: `${tokens(event.tokens.input)} ${tokens(event.tokens.output)}` });
    return row;
  });
  // Replies the ledger does not cover are calls of their own, unless an entry
  // that points at no reply has the same fresh counts: that is the same call.
  const own = messages.map(message => {
    const time = when(message.usage?.timestamp) ?? when(message.timestamp);
    if (!names.has(message) || claimed.has(messageKey(message.messageId))) return { time, skip: true };
    const twin = loose.findIndex(({ fresh }) => fresh === `${tokens(message.usage.inputTokens)} ${tokens(message.usage.outputTokens)}`);
    if (twin >= 0) { loose.splice(twin, 1)[0].row.identity = names.get(message); return { time, skip: true }; }
    return messageRow(message, names.get(message));
  });
  placeTimes(ledger);
  placeTimes(own);
  // A thread file is named for the thread's ID.
  const named = /^T-[\w-]+\.json$/.test(basename(path)) ? basename(path).slice(0, -'.json'.length) : null;
  return { session: text(thread.id) ?? named, rows: [...ledger, ...own].filter(row => !row.skip).map(measure) };
}

// The four counts are already separate: input is uncached, and nothing is kept apart from output.
function measure(row) {
  const [input, cacheRead, cacheWrite, output] = row.counts.map(tokens);
  const named = { input, cacheRead, cacheWrite, output };
  // Counts too large to add up are no counts.
  if (!Number.isSafeInteger(size(named))) return { ...row, tokens: zero(), extra: 0, broken: true };
  const extra = Math.max(0, tokens(row.declared) - size(named));
  // A grand total with no fresh input or output beside it is split like the rest of its thread.
  return { ...row, tokens: named, extra, totalOnly: extra > 0 && input + output === 0,
    broken: row.counts.some(broken) || broken(row.declared) };
}

// The part of a total that its record does not name. Cache counts are named
// on the record, or on the reply it points at; where they are not, the total
// may hold them.
function unnamed(row, mix) {
  const weights = row.cacheKnown ? { ...mix, cacheRead: 0, cacheWrite: 0 } : mix;
  if (row.totalOnly) return divide(row.extra, size(weights) > 0 ? weights : { ...zero(), input: 1 });
  // Fresh input and output are both stated, so the rest is cache the record
  // does not list, or else output it does not list, such as reasoning.
  if (row.cacheKnown) return { ...zero(), output: row.extra };
  const cache = { ...zero(), cacheRead: mix.cacheRead, cacheWrite: mix.cacheWrite };
  return divide(row.extra, size(cache) > 0 ? cache : { ...zero(), cacheRead: 1 });
}

const sum = rows => rows.reduce((whole, row) => plus(whole, row.tokens), zero());
const stated = rows => rows.filter(row => !row.totalOnly);
const modelOf = row => text(row.model) ?? 'unknown';

// threads/T-<uuid>.json, one whole conversation per file. A bare total is
// split like the records its thread wrote before it, so that what the thread
// writes later does not change it, else read as input.
export async function scanAmp(root, out) {
  const threads = [];
  for await (const path of files(join(root, 'threads'), out.diagnostics, name => name.endsWith('.json'), 3)) {
    for await (const thread of records(path, out.diagnostics)) {
      if (isObject(thread)) threads.push(read(thread, path));
      else out.diagnostics.unsupportedLogFiles++;
    }
  }
  for (const { session, rows } of threads) {
    const found = [];
    let invalid = 0;
    for (const row of rows) {
      const before = sum(stated(rows).filter(other => row.time && other.time && other.time < row.time));
      const counted = row.extra ? add(row.tokens, unnamed(row, before)) : row.tokens;
      if (!total(counted)) { if (row.broken) invalid++; continue; }
      if (!row.time) { invalid++; continue; }
      found.push({ ...row, tokens: counted });
    }
    // Without an ID, its own or its file's, the usage has no session to belong to.
    if (!session) {
      if (found.length || invalid) out.diagnostics.unsupportedLogFiles++;
      continue;
    }
    out.diagnostics.invalidRecords += invalid;
    // Message numbers and ledger IDs are only known to be unique inside their thread.
    for (const row of found) {
      addUsage(out, { agent: 'amp', session, identity: [session, ...row.identity], model: bareModel(modelOf(row)), time: row.time, tokens: row.tokens });
    }
  }
}
