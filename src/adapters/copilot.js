import { TOKEN_KEYS, add, hash, makeEvent, mergeEvents, modelName, timestamp, total, zero } from '../core.js';
import { allocateUsd, pricingFields } from '../pricing.js';

// GitHub bills Copilot in AI credits worth one US cent each. Logs count them in billionths.
const USD_PER_NANO_AIU = 0.01 / 1e9;
const MAX_REQUESTS = 100_000;
// What one request reads when no finished stretch anywhere in the scan says:
// the per-request average of 590 Copilot CLI requests (uncached input, cache
// reads and cache writes).
export const FALLBACK_REQUEST = { input: 1_500, cacheRead: 57_000, cacheWrite: 900 };

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const valid = value => Number.isSafeInteger(value) && value >= 0;
const field = value => (valid(value) ? value : 0);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const day = time => time.slice(0, 10);

// Divide a whole number of tokens evenly: the parts sum to `amount`.
const share = (amount, parts) => Array.from({ length: parts },
  (_, index) => Math.floor(amount / parts) + (index < amount % parts ? 1 : 0));
function split(tokens, parts) {
  const columns = Object.fromEntries(TOKEN_KEYS.map(key => [key, share(tokens[key], parts)]));
  return Array.from({ length: parts }, (_, index) => Object.fromEntries(TOKEN_KEYS.map(key => [key, columns[key][index]])));
}

// What `claimed` holds beyond `have`. The amount is the difference of the
// totals; it is placed in the kinds of token where `claimed` is larger, so
// that two sources which file the same tokens under different kinds agree.
export function beyond(claimed, have) {
  const amount = total(claimed) - total(have);
  if (amount <= 0) return zero();
  const gaps = Object.fromEntries(TOKEN_KEYS.map(key => [key, Math.max(0, claimed[key] - have[key])]));
  const sum = total(gaps);
  const [largest] = TOKEN_KEYS.toSorted((a, b) => gaps[b] - gaps[a]);
  const parts = Object.fromEntries(TOKEN_KEYS.map(key => [key, key === largest ? 0 : Math.floor(amount * gaps[key] / sum)]));
  parts[largest] = amount - total(parts);
  return parts;
}

// Copilot's input normally includes both cache buckets and its output includes
// reasoning. A record that cannot fit that layout keeps them as separate
// buckets. A malformed count reads as zero; a record with no count is invalid.
export function copilotTokens(usage) {
  if (!object(usage) || !['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].some(name => valid(usage[name]))) {
    throw new Error('Missing Copilot token counts.');
  }
  const [input, cacheRead, cacheWrite, output, reasoning] = [usage.inputTokens, usage.cacheReadTokens,
    usage.cacheWriteTokens, usage.outputTokens, usage.reasoningTokens].map(field);
  return { input: cacheRead + cacheWrite <= input ? input - cacheRead - cacheWrite : input, cacheRead, cacheWrite,
    output: reasoning <= output ? output : output + reasoning };
}

// Billed counts by kind of token: an object keyed by kind in a shutdown
// summary, a list of { tokenType, tokenCount } for a single call.
const BILLED = { input: 'input', cache_read: 'cacheRead', cache_write: 'cacheWrite', output: 'output' };
function billedTokens(details) {
  const entries = Array.isArray(details) ? details.map(item => [item?.tokenType, item?.tokenCount])
    : object(details) ? Object.entries(details).map(([kind, item]) => [kind, item?.tokenCount]) : [];
  const tokens = zero();
  let found = false;
  for (const [kind, amount] of entries) {
    if (!Object.hasOwn(BILLED, kind) || !valid(amount)) continue;
    tokens[BILLED[kind]] += amount;
    found = true;
  }
  return found ? tokens : null;
}

const nano = value => (Number.isFinite(value) && value > 0 ? value : 0);
const requestParts = requests => (Number.isSafeInteger(requests) && requests > 1 && requests <= MAX_REQUESTS ? requests : 1);
const plainUsage = usage => { try { return copilotTokens(usage); } catch { return null; } };

// Shared across every Copilot log in a scan: which rows stand for calls the
// log has no per-call record of, the replies of stretches that never reached
// a summary, and what finished stretches say one request costs.
export function createCopilotLedger() {
  return { derived: new Set(), compactions: [], stretches: [], requests: new Map() };
}

function learn(ledger, model, tokens, requests) {
  const known = ledger.requests.get(model) ?? { requests: 0, tokens: zero() };
  ledger.requests.set(model, { requests: known.requests + requests, tokens: add(known.tokens, tokens) });
}

// A session's log runs in stretches, one per process: from a start or resume
// to the shutdown that summarizes it. Logs written before per-call usage
// records existed carry token counts only in those summaries.
//
// - Without per-call records each summary covers its own stretch: its request
//   count matches the stretch's replies, and its output their output. A
//   summary of N requests becomes N equal records, dated at the shutdown, so
//   a price that depends on prompt length sees an average request.
// - A summary's plain usage leaves out compactions. Each compaction records its
//   own usage, which is counted from that record, once. The summary's billed
//   counts do include compactions, of this stretch and of earlier ones carried
//   over on resume, so they are used only for what they hold beyond the plain
//   usage and every compaction (and earlier such excess) already counted.
// - Once a log has per-call records its summaries are running totals that
//   include those calls (they carry accounting watermarks for that reason). Only
//   what a summary holds beyond everything this log has counted for that model
//   is added, as rows that each stand for many requests.
// - A stretch that ends without a summary (killed, crashed, still running) and
//   has no per-call records is counted from its replies once the scan has seen
//   every log: see copilotEstimates.
export function createCopilotParser(fallbackSession, ledger = createCopilotLedger()) {
  let session = fallbackSession;
  let model;
  let start;
  let lastTime;
  let running = false;
  const receipts = new Set();
  const counted = new Map();
  const carried = new Map();
  let stretch;
  const begin = () => {
    stretch = { session, calls: [], replies: [], finished: false };
    ledger.stretches.push(stretch);
  };
  begin();
  const count = (name, tokens) => counted.set(name, add(counted.get(name) ?? zero(), tokens));
  const carry = (name, tokens, credits) => {
    const known = carried.get(name) ?? { tokens: zero(), nano: 0 };
    carried.set(name, { tokens: add(known.tokens, tokens), nano: known.nano + credits });
  };
  // A record with no usable time takes the time of the record before it, then
  // the session's own start.
  const when = record => {
    for (const value of [record.occurredAt ?? record.timestamp, lastTime, start]) {
      try { return timestamp(value); } catch {}
    }
    throw new Error('Invalid timestamp.');
  };
  const derive = row => { ledger.derived.add(row.id); return row; };
  const rows = (tokens, pieces, identity, time, name, extra = {}) => split(tokens, pieces).flatMap((part, index) => total(part)
    ? [{ ...makeEvent({ agent: 'copilot-cli', session, model: name, time, tokens: part, identity: [...identity, index] }), ...extra }] : []);

  function shutdown(record) {
    const metrics = record.data?.modelMetrics;
    const time = when(record);
    const key = nonempty(record.id) ? record.id : time;
    const totals = running || object(record.data?.usageAccountingWatermarks) || object(record.data?.accountingSnapshot);
    const events = [];
    for (const [name, entry] of Object.entries(object(metrics) ? metrics : {})) {
      if (!object(entry)) continue;
      const label = modelName(name);
      const plain = entry.usage ? plainUsage(entry.usage) : null;
      const billed = billedTokens(entry.tokenDetails);
      const requests = valid(entry.requests?.count) ? entry.requests.count : 0;
      if (plain && requests > 0) learn(ledger, label, plain, requests);
      if (totals) {
        const claimed = Object.fromEntries(TOKEN_KEYS.map(kind => [kind, Math.max(plain?.[kind] ?? 0, billed?.[kind] ?? 0)]));
        const extra = beyond(claimed, counted.get(label) ?? zero());
        if (!total(extra)) continue;
        count(label, extra);
        // Nothing says when these calls ran: spread them over the days of this
        // stretch's recorded calls, just after the first call of each day.
        const first = new Map();
        for (const call of stretch.calls) if (!first.has(day(call))) first.set(day(call), call);
        const slots = first.size ? [...first.values()].map(call => new Date(Date.parse(call) + 1).toISOString()) : [time];
        split(extra, slots.length).forEach((tokens, index) => {
          if (total(tokens)) events.push({ ...makeEvent({ agent: 'copilot-cli', session, model: name, time: slots[index], tokens,
            identity: [session, 'running-total', key, name, day(slots[index])] }), aggregate: true });
        });
        continue;
      }
      const main = plain && total(plain) ? rows(plain, requestParts(requests),
        [session, 'shutdown', key, name], time, name, pricingFields('copilot-cli', entry.usage)) : [];
      if (plain) count(label, plain);
      const before = carried.get(label) ?? { tokens: zero(), nano: 0 };
      let excess = [];
      let exact = !billed;
      if (billed) {
        const unexplained = beyond(billed, add(plain ?? zero(), before.tokens));
        excess = rows(unexplained, 1, [session, 'billed', key, name], time, name, { aggregate: true });
        count(label, unexplained);
        exact = TOKEN_KEYS.every(kind => billed[kind] === (plain?.[kind] ?? 0) + before.tokens[kind] + unexplained[kind]);
      }
      // What GitHub charged for this model, in its own billing units, less what
      // the compactions counted on their own were charged.
      const own = nano(entry.totalNanoAiu) - before.nano;
      const charged = [...main, ...excess];
      if (exact && own > 0) allocateUsd(charged, own * USD_PER_NANO_AIU);
      if (excess.length) carry(label, excess[0].tokens, (excess[0].recordedUsd ?? 0) / USD_PER_NANO_AIU);
      events.push(...charged);
    }
    Object.assign(stretch, { finished: true, replies: [] });
    return events;
  }

  function compaction(record) {
    const used = record.data?.compactionTokensUsed;
    if (record.data?.success === false || !object(used)) return [];
    const name = nonempty(used.model) ? used.model : model;
    const tokens = billedTokens(used.copilotUsage?.tokenDetails) ?? plainUsage(used);
    if (!tokens || !total(tokens)) return [];
    const time = when(record);
    const events = rows(tokens, requestParts(used.requestCount), [session, 'compaction', nonempty(record.id) ? record.id : time], time, name);
    const credits = nano(used.copilotUsage?.totalNanoAiu);
    if (credits) allocateUsd(events, credits * USD_PER_NANO_AIU);
    count(modelName(name), tokens);
    carry(modelName(name), tokens, credits);
    // Should this call also have a per-call record, that record counts instead.
    for (const event of events) ledger.compactions.push({ id: event.id, receipts, signature: [modelName(name), used.inputTokens, used.outputTokens].join(' ') });
    return events;
  }

  return record => {
    if (!object(record)) return null;
    try { lastTime = timestamp(record.occurredAt ?? record.timestamp); } catch {}
    if (record.checkpoint === true) return null;
    const data = object(record.data) ? record.data : {};
    if (record.type === 'session.start' || record.type === 'session.resume') {
      if (record.type === 'session.start' && nonempty(data.sessionId)) session = data.sessionId;
      if (record.type === 'session.start' && Number.isFinite(Date.parse(data.startTime ?? ''))) start ??= data.startTime;
      if (nonempty(data.selectedModel)) model = data.selectedModel;
      begin();
      return null;
    }
    if (record.type === 'session.model_change' && nonempty(data.newModel)) model = data.newModel;
    if (record.type === 'assistant.message') {
      stretch.replies.push({ session, model: nonempty(data.model) ? data.model : model, output: field(data.outputTokens),
        time: when(record), id: nonempty(record.id) ? record.id : null });
      return null;
    }
    if (record.type === 'session.compaction_complete') return compaction(record).map(derive);
    if (record.type === 'session.shutdown') {
      const events = shutdown(record).map(derive);
      begin();
      return events.length ? events : null;
    }
    if (record.type !== 'session.usage_record') return null;
    const usage = data.usage;
    const tokens = copilotTokens(usage);
    const accounting = usage.accounting;
    const sourceSession = nonempty(accounting?.sourceSessionId) ? accounting.sourceSessionId : session;
    const time = when(record);
    // Accounting identities survive a call being copied into another session log.
    const identity = nonempty(accounting?.sourceSessionId) && Number.isSafeInteger(accounting.sequence) && accounting.sequence > 0
      ? [sourceSession, 'accounting', accounting.sequence]
      : nonempty(record.id) ? [sourceSession, 'event', record.id]
        : [sourceSession, 'fallback', time, usage.model, tokens];
    const event = { ...makeEvent({ agent: 'copilot-cli', session: sourceSession, identity,
      model: usage.model, time, tokens }), ...pricingFields('copilot-cli', usage) };
    running = true;
    stretch.calls.push(event.timestamp);
    count(event.model, tokens);
    receipts.add([event.model, usage.inputTokens, usage.outputTokens].join(' '));
    return event;
  };
}

// A stretch with replies, no per-call records and no summary is counted from
// its replies: each reply's own output, and for the prompt side what one
// request of that model averaged in the scan's finished stretches, else what
// one request of any model averaged, else FALLBACK_REQUEST.
export function copilotEstimates(ledger) {
  const pooled = [...ledger.requests.values()].reduce((sum, known) =>
    ({ requests: sum.requests + known.requests, tokens: add(sum.tokens, known.tokens) }), { requests: 0, tokens: zero() });
  const average = name => {
    const known = [ledger.requests.get(modelName(name)), pooled].find(entry => entry?.requests > 0);
    if (!known) return FALLBACK_REQUEST;
    return Object.fromEntries(['input', 'cacheRead', 'cacheWrite'].map(kind => [kind, Math.round(known.tokens[kind] / known.requests)]));
  };
  const events = [];
  for (const stretch of ledger.stretches) {
    if (stretch.finished || stretch.calls.length) continue;
    for (const reply of stretch.replies) {
      const tokens = { ...average(reply.model), output: reply.output };
      events.push(makeEvent({ agent: 'copilot-cli', session: reply.session, model: reply.model, time: reply.time, tokens,
        identity: [reply.session, 'reply', reply.id ?? reply.time] }));
    }
  }
  return events;
}

// Give equivalent log and database calls a common identity, without requiring an
// event ID that SQLite doesn't expose. Distinct identified calls at the exact same
// instant with identical usage keep separate occurrence numbers.
export function canonicalizeCopilot(events) {
  const occurrences = new Map();
  return mergeEvents(events).map(event => {
    // Do not hash model names into export IDs: other signature fields are visible
    // in exports, so a hidden name could otherwise be recovered by guessing it.
    const signature = hash(event.sessionId, event.timestamp, event.tokens);
    const occurrence = occurrences.get(signature) ?? 0;
    occurrences.set(signature, occurrence + 1);
    return { ...event, id: hash('copilot-cli', 'call', signature, occurrence) };
  });
}

// Every Copilot row of a scan: per-call log records, rows from summaries,
// compactions and estimates, and database calls the logs do not have. A
// database call shares its identity with the same call in a log, so it counts
// once. Where the logs count a session's model from anything but per-call
// records, those rows may stand for the database's calls: only what the
// database holds beyond them is added, spread over the days of its calls.
export function copilotUsage(rows, ledger, databaseEvents = [], { machineId, diagnostics } = {}) {
  const duplicate = new Set(ledger.compactions.filter(entry => entry.receipts.has(entry.signature)).map(entry => entry.id));
  const calls = canonicalizeCopilot(rows.filter(row => !ledger.derived.has(row.id)));
  const derived = mergeEvents(rows.filter(row => ledger.derived.has(row.id) && !duplicate.has(row.id)),
    copilotEstimates(ledger).map(event => ({ ...event, machineId })));
  const known = new Set(calls.map(event => event.id));
  const covered = new Map();
  const key = event => `${event.sessionId} ${event.model}`;
  for (const event of derived) covered.set(key(event), add(covered.get(key(event)) ?? zero(), event.tokens));
  const missing = new Map();
  for (const event of mergeEvents(databaseEvents)) {
    if (known.has(event.id)) continue;
    if (!missing.has(key(event))) missing.set(key(event), []);
    missing.get(key(event)).push(event);
  }
  const added = [];
  const sessions = new Set();
  for (const [group, events] of missing) {
    sessions.add(events[0].sessionId);
    if (!covered.has(group)) { added.push(...events); continue; }
    const extra = beyond(events.reduce((sum, event) => add(sum, event.tokens), zero()), covered.get(group));
    const first = new Map();
    for (const event of events) if (!first.has(day(event.timestamp))) first.set(day(event.timestamp), event);
    const slots = [...first.values()];
    split(extra, slots.length).forEach((tokens, index) => {
      const event = slots[index];
      const time = new Date(Date.parse(event.timestamp) + 1).toISOString();
      if (total(tokens)) added.push({ id: hash('copilot-cli', 'database', event.sessionId, event.model, day(time)), sessionId: event.sessionId,
        agent: 'copilot-cli', model: event.model, timestamp: time, tokens, machineId: event.machineId ?? machineId, aggregate: true });
    });
  }
  if (diagnostics) diagnostics.copilotDatabaseSessions += sessions.size;
  return [...calls, ...derived, ...added];
}

export function copilotDatabaseEvent(row) {
  if (!nonempty(row.session_id)) throw new Error('Missing Copilot session identity.');
  // SQLite CURRENT_TIMESTAMP is UTC but omits a timezone suffix.
  let time = row.created_at;
  if (typeof time === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(time)) {
    time = `${time.replace(' ', 'T')}Z`;
  }
  const tokens = copilotTokens({ inputTokens: row.input_tokens, outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens, cacheWriteTokens: row.cache_write_tokens,
    reasoningTokens: row.reasoning_tokens });
  return makeEvent({ agent: 'copilot-cli', session: row.session_id,
    identity: [row.session_id, 'sqlite', row.usage_rowid], model: row.model, time, tokens });
}
