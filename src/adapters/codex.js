import { add, codexTokens, hash, makeEvent, TOKEN_KEYS, total, zero } from '../core.js';
import { pricingFields } from '../pricing.js';

function sameTokens(a, b) {
  return TOKEN_KEYS.every(key => a[key] === b[key]);
}

// Old rollouts sometimes re-stamp a copied prefix or suffix of the parent
// history. Work with a per-file sequence of numeric fingerprints only.
export function createCodexLineage() {
  const files = [];
  return {
    register(file) { files.push(file); },
    inheritedIds(diagnostics) {
      const byId = new Map();
      for (const file of files) {
        if ((byId.get(file.id)?.rows.length ?? -1) < file.rows.length) byId.set(file.id, file);
      }
      const inherited = new Set();
      for (const file of files) {
        if (!file.parent) continue;
        const child = file.rows.slice(0, file.ownStart);
        const parent = byId.get(file.parent);
        if (!parent) {
          if (child.length || file.auxiliary.size) diagnostics.unresolvedForks = (diagnostics.unresolvedForks ?? 0) + 1;
          continue;
        }
        // Native call and turn IDs survive replay even when timestamps change.
        // Do not infer copied actions from matching tool names or user text.
        for (const [key, rows] of file.auxiliary) {
          const originals = parent.auxiliary.get(key) ?? [];
          rows.forEach((row, index) => {
            if (row.maybeInherited && originals[index] && originals[index].id !== row.id) inherited.add(row.id);
          });
        }
        if (!child.length) continue;
        const history = parent.rows.filter(row => !file.forkedAt || row.time <= file.forkedAt);
        const equal = (a, b) => a.key === b.key && (!a.response || !b.response || a.response === b.response);
        let common = 0;
        while (common < Math.min(child.length, history.length) && equal(child[common], history[common])) common++;
        // KMP finds the longest suffix of parent history matching the start of child history.
        const pattern = child.slice(0, history.length);
        if (!pattern.length) continue;
        const failure = [0];
        for (let i = 1, length = 0; i < pattern.length; i++) {
          while (length && pattern[length].key !== pattern[i].key) length = failure[length - 1];
          if (pattern[length].key === pattern[i].key) length++;
          failure[i] = length;
        }
        let suffix = 0;
        for (const row of history.slice(-pattern.length)) {
          while (suffix && pattern[suffix]?.key !== row.key) suffix = failure[suffix - 1];
          if (pattern[suffix]?.key === row.key) suffix++;
        }
        const suffixStart = history.length - suffix;
        for (let i = 0; i < suffix; i++) {
          if (!equal(child[i], history[suffixStart + i])) { suffix = i; break; }
        }
        const length = Math.max(common, suffix);
        const source = common >= suffix ? history[0] : history[suffixStart];
        // A single identical call after the fork could be independent; only
        // remove it when its timestamp also matches the source or the fork instant.
        if (length === 1 && child[0].time !== file.forkedAt
          && child[0].time !== source.time && !(child[0].response && child[0].response === source.response)) {
          diagnostics.unresolvedForks = (diagnostics.unresolvedForks ?? 0) + 1;
          continue;
        }
        for (const row of child.slice(0, length)) inherited.add(row.id);
      }
      return inherited;
    },
  };
}

function normalized(usage) {
  // Aliases present in earlier API and headless result envelopes.
  return codexTokens({
    input_tokens: usage.input_tokens ?? usage.prompt_tokens ?? usage.input,
    cached_input_tokens: usage.cached_input_tokens ?? usage.cached_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens,
    cache_write_input_tokens: usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens ?? usage.input_tokens_details?.cache_write_tokens,
    output_tokens: usage.output_tokens ?? usage.completion_tokens ?? usage.output,
  });
}

export function createCodexParser(fallbackSession, diagnostics, lineage) {
  const file = { id: fallbackSession, rows: [], auxiliary: new Map(), ownStart: Infinity };
  lineage?.register(file);
  let model;
  let tier;
  let previous = zero();
  let epoch = 0;
  let foreignMirror = null;
  let mirror = null;
  const seenResponses = new Set();

  const parse = record => {
    const payload = record?.payload ?? {};
    if (record?.type === 'session_meta' || record?.type === 'thread.started') {
      file.id = payload.id ?? record.thread_id ?? file.id;
      file.parent = payload.forked_from_id ?? payload.source?.subagent?.thread_spawn?.parent_thread_id;
      file.forkedAt = record.timestamp ?? payload.timestamp;
      if (file.forkedAt) {
        const millis = Date.parse(file.forkedAt);
        file.forkedAt = Number.isFinite(millis) ? new Date(millis).toISOString() : null;
      }
      if (file.parent) diagnostics.forkedSessions++;
      return null;
    }
    if (record?.type === 'turn_context') {
      mirror = null;
      model = payload.model ?? payload.collaboration_mode?.settings?.model ?? model;
      tier = payload.service_tier ?? payload.serviceTier ?? tier;
      return null;
    }
    const modern = record?.type === 'token_usage_record';
    const legacy = record?.type === 'event_msg' && payload.type === 'token_count';
    const standalone = record && (record.type == null || ['turn.completed', 'response.completed'].includes(record.type))
      ? (record.response ?? record.result ?? record) : null;
    const headless = standalone?.usage && typeof standalone.usage === 'object';
    const settings = record?.type === 'event_msg' && payload.type === 'thread_settings_applied';

    const owner = payload.session_id ?? payload.thread_id;
    const foreign = owner && owner !== file.id;
    if ((modern || settings) && owner && !foreign) file.ownStart = Math.min(file.ownStart, file.rows.length);
    if (settings && !foreign) tier = payload.thread_settings?.service_tier ?? tier;
    if (record?.type === 'response_item' || payload.type === 'task_started' || payload.type === 'task_complete') mirror = null;
    if (!modern && !legacy && !headless) return null;
    const info = legacy ? payload.info : headless ? standalone : payload;
    if (!info) return null;
    const rawTotal = modern ? info.thread_token_usage : info.total_token_usage;
    const rawLast = modern || headless ? info.usage : info.last_token_usage;
    const last = rawLast && normalized(rawLast);
    const cumulative = rawTotal && normalized(rawTotal);
    // A foreign call may be followed by an unmarked token_count mirror. Read
    // its counters for the next delta without charging them to the child.
    if (foreign || (legacy && foreignMirror && (
      (last && foreignMirror.last && sameTokens(last, foreignMirror.last))
      || (cumulative && foreignMirror.cumulative && sameTokens(cumulative, foreignMirror.cumulative))))) {
      if (cumulative) previous = cumulative;
      foreignMirror = foreign ? { last, cumulative } : null;
      return null;
    }
    foreignMirror = null;
    const responseId = (modern && info.response_id) || (headless && info.id);
    const recordedTime = record.timestamp ?? record.created_at ?? info.created_at;
    const time = typeof recordedTime === 'number' && Number.isSafeInteger(recordedTime)
      ? new Date(recordedTime < 1e12 ? recordedTime * 1000 : recordedTime).toISOString() : recordedTime;
    if (responseId && seenResponses.has(responseId)) return null;

    let tokens;
    let identity;
    if (cumulative) {
      if (sameTokens(cumulative, previous)) {
        mirror = null;
        if (responseId) seenResponses.add(responseId);
        return null;
      }
      const reset = total(cumulative) < total(previous);
      if (reset) { epoch++; diagnostics.counterResets++; }
      if (modern && last) tokens = last;
      else if (reset) tokens = last;
      else tokens = Object.fromEntries(TOKEN_KEYS.map(key => [key, Math.max(0, cumulative[key] - previous[key])]));
      previous = cumulative;
      identity = [file.id, 'cumulative', epoch, cumulative];
    } else if (last) {
      // Some versions emit both a durable response and a legacy last-only
      // notification. Consume its matching counterpart once, in either order.
      if (mirror && mirror.modern !== modern && sameTokens(mirror.tokens, last)) {
        if (responseId) seenResponses.add(responseId);
        mirror = null;
        return null;
      }
      tokens = last;
      previous = add(previous, last);
      identity = responseId ? [file.id, 'response', responseId]
        : [file.id, 'last', time, rawLast];
    } else return null;
    if (!tokens || total(tokens) === 0) return null;
    if (responseId) seenResponses.add(responseId);
    mirror = { modern, tokens };
    const event = makeEvent({ agent: 'codex', session: file.id, identity,
      model: info.model ?? model, time, tokens });
    if (lineage) file.rows.push({ key: hash(last ?? tokens), response: responseId || null, time: event.timestamp, id: event.id });
    const matched = last && sameTokens(last, tokens);
    const pricingUsage = matched ? rawLast : {};
    const serviceTier = !matched && tokens.cacheWrite > 0 ? 'unknown' : info.service_tier ?? info.serviceTier ?? tier;
    return { ...event, ...pricingFields('codex', pricingUsage, { service_tier: serviceTier }) };
  };

  let turnId;
  parse.observeAuxiliary = (record, activities = [], tools = []) => {
    if (!lineage) return;
    const payload = record?.payload;
    if (record?.type === 'session_meta') turnId = null;
    if (payload?.turn_id) turnId = payload.turn_id;
    const maybeInherited = !Number.isFinite(file.ownStart);
    const remember = (key, event) => {
      const rows = file.auxiliary.get(key) ?? [];
      if (!rows.some(row => row.id === event.id)) rows.push({ id: event.id, maybeInherited });
      file.auxiliary.set(key, rows);
    };
    if (turnId) {
      for (const event of activities) remember(hash('activity', turnId, event.kind, event.mode), event);
    }
    const callId = payload?.call_id ?? payload?.id;
    if (callId) for (const event of tools) remember(hash('tool', callId), event);
    if (payload?.type === 'task_complete' || payload?.type === 'turn_aborted') turnId = null;
  };
  return parse;
}
