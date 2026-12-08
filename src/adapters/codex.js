import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { add, codexTokens, hash, makeEvent, modelName, TOKEN_KEYS, total, zero } from '../core.js';
import { pricingFields } from '../pricing.js';

function sameTokens(a, b) {
  return TOKEN_KEYS.every(key => a[key] === b[key]);
}

// Old rollouts sometimes re-stamp a copied prefix or suffix of the parent
// history. Work with a per-file sequence of numeric fingerprints only.
export function createCodexLineage() {
  const files = [];
  const owns = (file, id) => file.id === id || file.name.endsWith(id);
  return {
    register(file) { files.push(file); },
    // Usage a file holds for a thread whose own rollout is not in the scan.
    orphans() {
      return files.flatMap(file => file.foreign).filter(({ owner }) => !files.some(file => owns(file, owner))).map(({ event }) => event);
    },
    // How much usage the scan's rollouts of a thread hold: their running
    // counter, or the sum of their calls (copies of a parent included).
    held(id) {
      const mine = files.filter(file => owns(file, id));
      return mine.length ? Math.max(...mine.map(file => Math.max(file.counter, file.produced))) : undefined;
    },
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

const valid = value => Number.isSafeInteger(value) && value >= 0;

// A running counter with a malformed count, or with more cached than input
// (which Codex counts inside the input), is no baseline for the next one: with
// `strict` it reads as absent, and the record counts its own call's figure.
// A single call's counts read leniently.
function normalized(usage, strict = false) {
  // Aliases present in earlier API and headless result envelopes.
  const counts = {
    input_tokens: usage.input_tokens ?? usage.prompt_tokens ?? usage.input,
    cached_input_tokens: usage.cached_input_tokens ?? usage.cached_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens,
    cache_write_input_tokens: usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens ?? usage.input_tokens_details?.cache_write_tokens,
    output_tokens: usage.output_tokens ?? usage.completion_tokens ?? usage.output,
  };
  const present = Object.values(counts).filter(value => value !== undefined);
  if (strict && (!present.length || !present.every(valid)
    || (counts.cached_input_tokens ?? 0) + (counts.cache_write_input_tokens ?? 0) > (counts.input_tokens ?? 0))) return null;
  return codexTokens(counts);
}

// A call is known by its thread and the response ID Codex gave it, else its
// time and the counters as Codex wrote them, alike in the thread's own rollout
// and in a copy of the call elsewhere. Nothing Slopify works out from the
// counters goes in.
const callIdentity = (thread, responseId, time, rawTotal, rawLast) => (responseId ? [thread, 'response', responseId]
  : rawTotal ? [thread, 'total', time, rawTotal] : [thread, 'last', time, rawLast]);

const delta = (cumulative, previous) => Object.fromEntries(TOKEN_KEYS.map(key => [key, Math.max(0, cumulative[key] - previous[key])]));

export function createCodexParser(fallbackSession, diagnostics, lineage) {
  const file = { id: fallbackSession, name: fallbackSession, rows: [], auxiliary: new Map(), ownStart: Infinity,
    foreign: [], counter: 0, produced: 0 };
  lineage?.register(file);
  let model;
  let tier;
  let previous = zero();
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
    const cumulative = rawTotal && normalized(rawTotal, true);
    if (cumulative) file.counter = total(cumulative);
    const responseId = (modern && info.response_id) || (headless && info.id);
    const recordedTime = record.timestamp ?? record.created_at ?? info.created_at;
    const time = typeof recordedTime === 'number' && Number.isSafeInteger(recordedTime)
      ? new Date(recordedTime < 1e12 ? recordedTime * 1000 : recordedTime).toISOString() : recordedTime;
    // A foreign call may be followed by an unmarked token_count mirror. Read
    // its counters for the next delta without charging them to the child.
    if (foreign || (legacy && foreignMirror && (
      (last && foreignMirror.last && sameTokens(last, foreignMirror.last))
      || (cumulative && foreignMirror.cumulative && sameTokens(cumulative, foreignMirror.cumulative))))) {
      // The call belongs to the thread that made it. Should that thread's own
      // rollout be missing from the scan, this copy is the only record of it.
      const tokens = foreign ? last ?? (cumulative && delta(cumulative, previous)) : null;
      if (tokens && total(tokens)) {
        file.produced += total(tokens);
        try {
          file.foreign.push({ owner, event: { ...makeEvent({ agent: 'codex', session: owner, model: info.model ?? model, time, tokens,
            identity: callIdentity(owner, responseId, time, rawTotal, rawLast) }),
          ...pricingFields('codex', last ? rawLast : {}, { service_tier: info.service_tier ?? tier }) } });
        } catch { diagnostics.invalidRecords = (diagnostics.invalidRecords ?? 0) + 1; }
      }
      if (cumulative) previous = cumulative;
      foreignMirror = foreign ? { last, cumulative } : null;
      return null;
    }
    foreignMirror = null;
    if (responseId && seenResponses.has(responseId)) return null;

    let tokens;
    if (cumulative) {
      if (sameTokens(cumulative, previous)) {
        mirror = null;
        if (responseId) seenResponses.add(responseId);
        return null;
      }
      const reset = total(cumulative) < total(previous);
      if (reset) diagnostics.counterResets++;
      // After a reset with no per-call figure, the new counter is the usage since the reset.
      if (modern && last) tokens = last;
      else if (reset) tokens = last && total(last) ? last : cumulative;
      else tokens = delta(cumulative, previous);
      previous = cumulative;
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
    } else return null;
    if (!tokens || total(tokens) === 0) return null;
    if (responseId) seenResponses.add(responseId);
    mirror = { modern, tokens };
    const event = makeEvent({ agent: 'codex', session: file.id, identity: callIdentity(file.id, responseId, time, rawTotal, rawLast),
      model: info.model ?? model, time, tokens });
    file.produced += total(tokens);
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

// Codex keeps an index of threads beside its rollouts (state_<version>.sqlite).
// Its `tokens_used` is the thread's last running total of tokens, input
// (cached included) plus output, so it outlives a rollout that was deleted or
// cut short.
const STATE_FILE = /^state_\d+\.sqlite$/;
const instant = value => {
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  const time = new Date(value < 1e12 ? value * 1000 : value);
  return Number.isFinite(time.getTime()) ? time.toISOString() : null;
};
function parentOf(row, spawned) {
  if (typeof row.attached_thread_parent_id === 'string' && row.attached_thread_parent_id) return row.attached_thread_parent_id;
  try {
    const parent = JSON.parse(row.source)?.subagent?.thread_spawn?.parent_thread_id;
    if (typeof parent === 'string' && parent) return parent;
  } catch {}
  return spawned.get(row.id) ?? null;
}

export async function readCodexThreads(directory, diagnostics) {
  let names;
  try { names = (await readdir(directory)).filter(name => STATE_FILE.test(name)).sort(); }
  catch { return []; }
  const threads = [];
  for (const name of names) {
    let database;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      database = new DatabaseSync(join(directory, name), { readOnly: true });
      database.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;');
      const columns = table => new Set(database.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(column => column.name));
      const known = columns('threads');
      if (!['id', 'tokens_used', 'created_at', 'updated_at'].every(column => known.has(column))) continue;
      const spawned = new Map();
      if (['parent_thread_id', 'child_thread_id'].every(column => columns('thread_spawn_edges').has(column))) {
        for (const edge of database.prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges').iterate()) {
          if (typeof edge.parent_thread_id === 'string') spawned.set(edge.child_thread_id, edge.parent_thread_id);
        }
      }
      // Never SELECT *: titles and first messages are text the scan must not keep.
      const optional = ['model', 'source', 'attached_thread_parent_id'].filter(column => known.has(column));
      for (const row of database.prepare(`SELECT id, tokens_used, created_at, updated_at${optional.map(column => `, ${column}`).join('')} FROM threads`).iterate()) {
        if (typeof row.id !== 'string' || !row.id || !valid(row.tokens_used) || row.tokens_used === 0) continue;
        threads.push({ id: row.id, tokens: row.tokens_used, created: instant(row.created_at), updated: instant(row.updated_at),
          model: row.model, parent: parentOf(row, spawned) });
      }
    } catch { diagnostics.unreadableFiles++; } finally { database?.close(); }
  }
  return threads;
}

// Split a whole number of tokens by weight. The parts sum to `amount`.
function divide(amount, weights) {
  const sum = total(weights);
  const [largest] = TOKEN_KEYS.toSorted((a, b) => weights[b] - weights[a]);
  const parts = Object.fromEntries(TOKEN_KEYS.map(key => [key, key === largest ? 0 : Math.floor(amount * (weights[key] / sum))]));
  parts[largest] = amount - total(parts);
  return parts;
}

// What a thread's counter holds beyond the usage the scan has for it becomes
// rows that each stand for many requests. A thread whose rollout is in the scan
// is compared with what that rollout holds; otherwise with the rows counted for
// it elsewhere (and, for a thread with a parent, the parent's usage, which a
// copied history would carry). The counter says only a total: it is split by
// the thread's own mix of tokens, then its model's, then read as input, and
// spread evenly over the days it has rows between its creation and last
// update, else over those two days.
export function codexThreadRows(threads, lineage, events, machineId) {
  const latest = new Map();
  for (const thread of threads) if (!(latest.get(thread.id)?.tokens >= thread.tokens)) latest.set(thread.id, thread);
  const bySession = new Map(), byModel = new Map();
  for (const event of events) {
    if (event.agent !== 'codex') continue;
    if (!bySession.has(event.sessionId)) bySession.set(event.sessionId, []);
    bySession.get(event.sessionId).push(event);
    byModel.set(event.model, add(byModel.get(event.model) ?? zero(), event.tokens));
  }
  const sum = rows => rows.reduce((whole, event) => add(whole, event.tokens), zero());
  const counted = id => lineage.held(id) ?? total(sum(bySession.get(hash('codex', id)) ?? []));
  const rows = [];
  for (const thread of latest.values()) {
    const session = hash('codex', thread.id);
    const own = bySession.get(session) ?? [];
    let held = counted(thread.id);
    if (lineage.held(thread.id) === undefined && thread.parent) held += counted(thread.parent);
    const amount = thread.tokens - held;
    if (amount <= 0) continue;
    const model = modelName(thread.model);
    const mix = [sum(own), byModel.get(model)].find(tokens => tokens && total(tokens) > 0) ?? { ...zero(), input: 1 };
    const first = new Map();
    for (const event of own) {
      const date = event.timestamp.slice(0, 10);
      if ((!thread.created || event.timestamp >= thread.created) && (!thread.updated || event.timestamp <= thread.updated) && !first.has(date)) {
        first.set(date, new Date(Date.parse(event.timestamp) + 1).toISOString());
      }
    }
    for (const time of first.size ? [] : [thread.created, thread.updated]) {
      if (time && !first.has(time.slice(0, 10))) first.set(time.slice(0, 10), time);
    }
    const slots = [...first.values()];
    if (!slots.length) continue;
    const tokens = divide(amount, mix);
    const parts = Object.fromEntries(TOKEN_KEYS.map(key => [key, Array.from({ length: slots.length },
      (_, index) => Math.floor(tokens[key] / slots.length) + (index < tokens[key] % slots.length ? 1 : 0))]));
    slots.forEach((time, index) => {
      const share = Object.fromEntries(TOKEN_KEYS.map(key => [key, parts[key][index]]));
      if (total(share)) rows.push({ id: hash('codex', 'thread-counter', thread.id, time.slice(0, 10)), sessionId: session, agent: 'codex',
        model, timestamp: time, tokens: share, machineId, aggregate: true });
    });
  }
  return rows;
}
