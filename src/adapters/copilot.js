import { count, hash, makeEvent, mergeEvents, timestamp } from '../core.js';
import { pricingFields } from '../pricing.js';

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

export function createCopilotParser(fallbackSession) {
  let session = fallbackSession;
  return record => {
    if (record?.type === 'session.start') {
      if (nonempty(record.data?.sessionId)) session = record.data.sessionId;
      return null;
    }
    if (record?.type !== 'session.usage_record' || record.checkpoint === true) return null;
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
