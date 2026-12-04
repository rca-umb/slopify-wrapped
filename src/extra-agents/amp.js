// Amp is closed source. The format follows ccusage's reader (https://github.com/ryoppippi/ccusage at c415dd4)
// and has not been checked against a real thread file. Tool calls and typed messages are not read.
import { join } from 'node:path';
import { count, timestamp, total } from '../core.js';
import { addUsage, bareModel, files, records } from './io.js';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;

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

// Older threads keep a ledger with one entry per model call. An entry counts
// fresh input and output only; what was read from and written to the cache is
// on the reply the entry points at.
function ledgerRow(event, replies) {
  if (!isObject(event?.tokens)) return null;
  const reply = replies.get(event.toMessageId);
  return { key: text(event.id) && ['event', text(event.id)], model: event.model, times: [event.timestamp], declared: event.tokens.total,
    counts: [event.tokens.input, reply?.cacheReadInputTokens, reply?.cacheCreationInputTokens, event.tokens.output] };
}

// Newer threads have no ledger: each reply carries its own usage.
function messageRow(message) {
  const usage = message?.usage;
  if (message?.role !== 'assistant' || !isObject(usage)) return null;
  const id = Number.isSafeInteger(message.messageId) ? String(message.messageId) : text(message.messageId);
  return { key: id && ['message', id], model: text(usage.model) ?? message.model, times: [usage.timestamp, message.timestamp], declared: usage.totalTokens,
    counts: [usage.inputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens, usage.outputTokens] };
}

function when(times) {
  for (const time of times) {
    try { return timestamp(text(time)); } catch { /* the next one may be usable */ }
  }
  return null;
}

function consume(thread, out) {
  if (!isObject(thread)) { out.diagnostics.unsupportedLogFiles++; return; }
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  const events = thread.usageLedger?.events;
  let rows;
  // A ledger and the replies beside it describe the same calls, so only one of them is read.
  if (Array.isArray(events) && events.length) {
    const replies = new Map();
    for (const message of messages) {
      if (message?.role === 'assistant' && Number.isSafeInteger(message.messageId)) replies.set(message.messageId, message.usage);
    }
    rows = events.map(event => ledgerRow(event, replies));
  } else rows = messages.map(messageRow);

  const session = text(thread.id);
  const found = [];
  let invalid = 0;
  for (const row of rows) {
    if (!row) continue;
    let tokens;
    try {
      // The four counts are already separate: input is uncached, and nothing is kept apart from output.
      const [input, cacheRead, cacheWrite, output] = row.counts.map(value => count(value ?? 0));
      tokens = { input, cacheRead, cacheWrite, output };
      if (!total(tokens)) {
        // A record with only a grand total cannot be split into input and output.
        if (Number.isSafeInteger(row.declared) && row.declared > 0) invalid++;
        continue;
      }
    } catch { invalid++; continue; }
    const time = when(row.times);
    if (!time) { invalid++; continue; }
    found.push({ row, tokens, time });
  }
  // Without the thread's own ID its usage has no session to belong to.
  if (!session) {
    if (found.length || invalid) out.diagnostics.unsupportedLogFiles++;
    return;
  }
  out.diagnostics.invalidRecords += invalid;
  for (const { row, tokens, time } of found) {
    // Message numbers and ledger IDs are only known to be unique inside their thread.
    addUsage(out, { agent: 'amp', session, identity: [session, ...(row.key || ['at', time])],
      model: bareModel(text(row.model) ?? 'unknown'), time, tokens });
  }
}

// threads/T-<uuid>.json, one whole conversation per file.
export async function scanAmp(root, out) {
  for await (const path of files(join(root, 'threads'), out.diagnostics, name => name.endsWith('.json'), 3)) {
    for await (const thread of records(path, out.diagnostics)) consume(thread, out);
  }
}
