import { add, codexTokens, makeEvent, TOKEN_KEYS, total, zero } from '../core.js';

export function createCodexParser(fallbackSession, diagnostics) {
  let session = fallbackSession;
  let model;
  let previous = zero();
  let epoch = 0;
  const seenResponses = new Set();
  return record => {
    if (record?.type === 'session_meta') {
      session = record.payload?.id ?? session;
      if (record.payload?.forked_from_id) diagnostics.forkedSessions++;
      return null;
    }
    if (record?.type === 'turn_context') { model = record.payload?.model ?? model; return null; }
    const modern = record?.type === 'token_usage_record';
    const legacy = record?.type === 'event_msg' && record.payload?.type === 'token_count';
    if (!modern && !legacy) return null;
    const payload = record.payload;
    // Modern records retain the originating session even when replayed in a fork.
    if (modern && payload.session_id && payload.session_id !== session) return null;
    const info = modern ? payload : payload.info;
    if (!info) return null; // rate-limit updates often have null usage
    const cumulative = modern ? info.thread_token_usage : info.total_token_usage;
    const last = modern ? info.usage : info.last_token_usage;
    let tokens;
    let identity;
    if (cumulative) {
      const current = codexTokens(cumulative);
      const changed = TOKEN_KEYS.some(key => current[key] !== previous[key]);
      if (!changed) return null;
      const reset = total(current) < total(previous);
      if (reset) { epoch++; diagnostics.counterResets++; }
      tokens = reset ? (last ? codexTokens(last) : null)
        : Object.fromEntries(TOKEN_KEYS.map(key => [key, Math.max(0, current[key] - previous[key])]));
      previous = current;
      if (!tokens) return null;
      identity = [session, 'cumulative', epoch, current];
    } else if (last) {
      if (modern && info.response_id) {
        if (seenResponses.has(info.response_id)) return null;
        seenResponses.add(info.response_id);
        identity = [session, 'response', info.response_id];
      } else {
        // Without a cumulative counter, a timestamp is the best available identity.
        identity = [session, 'last', record.timestamp, last];
      }
      tokens = codexTokens(last);
      if (modern) previous = add(previous, tokens);
    } else return null;
    if (total(tokens) === 0) return null;
    return makeEvent({ agent: 'codex', session, identity,
      model: info.model ?? model, time: record.timestamp, tokens });
  };
}
