import { count, hash, makeEvent, mergeEvents, timestamp, total } from '../core.js';
import { allocateUsd, pricingFields } from '../pricing.js';

// GitHub bills Copilot in AI credits worth one US cent each. Logs count them in billionths.
const USD_PER_NANO_AIU = 0.01 / 1e9;
const MAX_REQUESTS = 100_000;

const nonempty = value => typeof value === 'string' && value.trim().length > 0;

// Copilot's input already includes both cache buckets; reasoning is within output.
export function copilotTokens(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)
    || !Object.hasOwn(usage, 'inputTokens') || !Object.hasOwn(usage, 'outputTokens')) {
    throw new Error('Missing Copilot token counts.');
  }
  const input = count(usage.inputTokens);
  const cacheRead = count(usage.cacheReadTokens ?? 0);
  const cacheWrite = count(usage.cacheWriteTokens ?? 0);
  const output = count(usage.outputTokens);
  const reasoning = count(usage.reasoningTokens ?? 0);
  if (cacheRead + cacheWrite > input || reasoning > output) throw new Error('Invalid Copilot cache or reasoning counts.');
  return { input: input - cacheRead - cacheWrite, cacheRead, cacheWrite, output };
}

// Where a summary itemizes what was billed, those counts are the fuller ones:
// they include calls the plain usage totals leave out.
function billedTokens(details) {
  const bucket = name => count(details[name]?.tokenCount ?? 0);
  return { input: bucket('input'), cacheRead: bucket('cache_read'), cacheWrite: bucket('cache_write'), output: bucket('output') };
}

// Logs written before per-call usage records existed carry token counts only in
// the shutdown summary. Each shutdown covers the calls since the previous one,
// so the summaries add up; they are dated at the shutdown, not at each call.
// A summary of N requests becomes N equal records, so that a price which
// depends on prompt length sees an average request rather than one huge one.
function shutdownUsage(record, session) {
  const metrics = record.data?.modelMetrics;
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return null;
  const time = timestamp(record.occurredAt ?? record.timestamp);
  const events = [];
  for (const [model, entry] of Object.entries(metrics)) {
    const billed = entry?.tokenDetails && typeof entry.tokenDetails === 'object';
    if (!billed && !entry?.usage) continue;
    const tokens = billed ? billedTokens(entry.tokenDetails) : copilotTokens(entry.usage);
    if (!total(tokens)) continue;
    const requests = entry.requests?.count;
    const parts = Number.isSafeInteger(requests) && requests > 1 && requests <= MAX_REQUESTS ? requests : 1;
    const rows = [];
    for (let part = 0; part < parts; part++) {
      const share = Object.fromEntries(Object.entries(tokens).map(([key, value]) =>
        [key, Math.floor(value / parts) + (part < value % parts ? 1 : 0)]));
      if (!total(share)) continue;
      rows.push({ ...makeEvent({ agent: 'copilot-cli', session, model, time, tokens: share,
        identity: [session, 'shutdown', nonempty(record.id) ? record.id : time, model, part] }),
      ...(billed ? {} : pricingFields('copilot-cli', entry.usage)) });
    }
    // What GitHub charged for this model, in its own billing units.
    if (Number.isFinite(entry.totalNanoAiu) && entry.totalNanoAiu > 0) allocateUsd(rows, entry.totalNanoAiu * USD_PER_NANO_AIU);
    events.push(...rows);
  }
  return events.length ? events : null;
}

export function createCopilotParser(fallbackSession) {
  let session = fallbackSession;
  let callsSinceShutdown = false;
  return record => {
    if (record?.type === 'session.start') {
      if (nonempty(record.data?.sessionId)) session = record.data.sessionId;
      return null;
    }
    if (record?.checkpoint === true) return null;
    if (record?.type === 'session.shutdown') {
      // Per-call records already account for this stretch of the session.
      const counted = callsSinceShutdown;
      callsSinceShutdown = false;
      return counted ? null : shutdownUsage(record, session);
    }
    if (record?.type !== 'session.usage_record') return null;
    callsSinceShutdown = true;
    const usage = record.data?.usage;
    const tokens = copilotTokens(usage);
    const accounting = usage.accounting;
    const sourceSession = nonempty(accounting?.sourceSessionId) ? accounting.sourceSessionId : session;
    const time = timestamp(record.occurredAt ?? record.timestamp);
    // Accounting identities survive a call being copied into another session log.
    const identity = nonempty(accounting?.sourceSessionId) && Number.isSafeInteger(accounting.sequence) && accounting.sequence > 0
      ? [sourceSession, 'accounting', accounting.sequence]
      : nonempty(record.id) ? [sourceSession, 'event', record.id]
        : [sourceSession, 'fallback', time, usage.model, tokens];
    return { ...makeEvent({ agent: 'copilot-cli', session: sourceSession, identity,
      model: usage.model, time, tokens }), ...pricingFields('copilot-cli', usage) };
  };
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
