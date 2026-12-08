import { join } from 'node:path';
import { count, total } from '../core.js';
import { manners } from '../activity.js';
import { allocateUsd, listPriceUsd } from '../pricing.js';
import { addActivity, addUsage, children, hasId, records } from './io.js';

// Grok writes money in ticks: ten billion to the dollar.
const USD_PER_TICK = 1e-10;

// Grok Build's own names for a model ("grok-4.5-build") bill as the model itself.
export const grokModel = name => typeof name === 'string' ? name.replace(/^(grok-\d[\d.]*)-build(-fast)?$/, '$1$2') : name;

// The input count is the whole prompt; both cache buckets are inside it, and
// reasoning is inside the output. Caches larger than the prompt they would sit
// inside mean this row was written the other way: then they are separate.
export function grokTokens(row) {
  const prompt = count(row?.inputTokens ?? 0);
  const cacheRead = count(row.cachedReadTokens ?? 0);
  const cacheWrite = count(row.cacheCreationTokens ?? 0);
  const inside = cacheRead + cacheWrite <= prompt;
  return { input: inside ? prompt - cacheRead - cacheWrite : prompt, cacheRead, cacheWrite, output: count(row.outputTokens ?? 0) };
}

const ticks = row => Number.isSafeInteger(row?.costUsdTicks) && row.costUsdTicks > 0 ? row.costUsdTicks : null;
const FIELDS = ['inputTokens', 'cachedReadTokens', 'cacheCreationTokens', 'outputTokens'];

// What a turn's own totals hold beyond its per-model rows.
function remainder(usage, models) {
  const rest = {};
  for (const field of FIELDS) {
    const whole = usage[field] ?? 0;
    if (!Number.isSafeInteger(whole) || whole < 0) return null;
    const parts = models.reduce((sum, [, row]) => sum + (Number.isSafeInteger(row?.[field]) && row[field] > 0 ? row[field] : 0), 0);
    rest[field] = Math.max(0, whole - parts);
  }
  return rest;
}

// A cost Grok flagged as a partial sum is a floor: the estimate stands where it is higher.
function atLeast(events, usd) {
  if (!allocateUsd(events, usd)) return;
  for (const event of events) event.recordedUsd = Math.max(event.recordedUsd, listPriceUsd(event) ?? 0);
}

// Read a session's updates. Turns are kept with their place in the file, so
// undated ones can borrow a neighbour's time once the whole file is read.
function read(record, context, out) {
  const params = record?.params;
  const update = params?.update;
  if (!update || typeof update !== 'object') return;
  const session = hasId(params.sessionId) ? params.sessionId : context.session;
  const eventId = hasId(params._meta?.eventId) ? params._meta.eventId : null;
  const stamped = params._meta?.agentTimestampMs;
  // The agent's own clock is in milliseconds; the envelope's is in seconds.
  const time = Number.isSafeInteger(stamped) && stamped > 0 ? stamped
    : Number.isFinite(record.timestamp) && record.timestamp > 0 ? Math.round(record.timestamp * 1000) : null;
  const row = context.row++;
  if (time) context.times.push([row, time]);

  if (update.sessionUpdate === 'user_message_chunk') {
    const typed = update.content?.type === 'text' ? update.content.text : null;
    for (const kind of time ? manners(typed) : []) {
      addActivity(out, { agent: 'grok', session, time, kind, requestId: eventId ?? row });
    }
    return;
  }
  if (update.sessionUpdate !== 'turn_completed') return;
  const usage = update.usage;
  if (!usage || typeof usage !== 'object') return;
  context.turns.push({ session, eventId, time, row, usage });
}

function emit(turn, context, out) {
  const { session, eventId, usage } = turn;
  const models = usage.modelUsage && typeof usage.modelUsage === 'object' && !Array.isArray(usage.modelUsage)
    ? Object.entries(usage.modelUsage).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : [];
  // Each row is named by the model key Grok wrote, and is known, with no event
  // ID, by the counts as Grok wrote them: what the turn holds beyond its models
  // by the turn's own totals.
  const rows = models.length ? models.map(([model, row]) => [model, row, model, row]) : [[context.model, usage, 'total', usage]];
  // Whatever the turn's totals hold beyond its models is the session's model's.
  const rest = models.length ? remainder(usage, models) : null;
  if (rest) rows.push([context.model, rest, 'rest', usage]);
  const time = turn.time ?? turn.borrowed;
  const first = out.events.length;
  let costed = 0;
  const partial = [];
  rows.forEach(([model, row, part, source]) => {
    let tokens;
    try { tokens = grokTokens(row); } catch { out.diagnostics.invalidRecords++; return; }
    if (!total(tokens)) return;
    if (!time) { out.diagnostics.invalidRecords++; return; }
    // A fork or an export copies a turn into another session under the same event.
    const written = FIELDS.map(field => source?.[field] ?? null);
    const identity = eventId ? ['event', eventId, part]
      : turn.time ? ['turn', session, time, part, written] : ['turn', session, 'undated', turn.row, part, written];
    // Grok withholds a cost it could not total; where one is written, it is the bill.
    const cost = usage.usageIsIncomplete === true || row === rest ? null : ticks(row);
    const at = out.events.length;
    addUsage(out, { agent: 'grok', session, identity, model: grokModel(model), time, tokens },
      cost === null || row.costIsPartial === true ? {} : { recordedUsd: cost * USD_PER_TICK });
    if (out.events.length === at || cost === null) return;
    if (row.costIsPartial === true) partial.push([out.events.at(-1), cost]);
    else costed++;
  });
  for (const [event, cost] of partial) atLeast([event], cost * USD_PER_TICK);
  // A turn that prices only its total is shared out across its models.
  const added = out.events.slice(first);
  const whole = usage.usageIsIncomplete === true ? null : ticks(usage);
  if (!models.length || costed || partial.length || whole === null || !added.length) return;
  if (usage.costIsPartial === true) atLeast(added, whole * USD_PER_TICK);
  else allocateUsd(added, whole * USD_PER_TICK);
}

async function readSession(dir, session, out) {
  const files = await children(dir, out.diagnostics);
  if (!files.some(entry => entry.isFile() && entry.name === 'updates.jsonl')) return null;
  let model = 'unknown';
  if (files.some(entry => entry.isFile() && entry.name === 'summary.json')) {
    for await (const summary of records(join(dir, 'summary.json'), out.diagnostics)) {
      if (hasId(summary?.current_model_id)) model = summary.current_model_id;
    }
  }
  const context = { session, model, row: 0, times: [], turns: [] };
  for await (const record of records(join(dir, 'updates.jsonl'), out.diagnostics)) read(record, context, out);
  // An undated turn takes the time of the nearest dated update before it, else after it.
  for (const turn of context.turns) {
    if (turn.time) continue;
    turn.borrowed = context.times.findLast(([row]) => row < turn.row)?.[1] ?? context.times.find(([row]) => row > turn.row)?.[1] ?? null;
  }
  return context;
}

// sessions/<url-encoded working directory>/<session>/updates.jsonl
export async function scanGrok(root, out) {
  const sessions = [];
  const parents = new Map();
  const base = join(root, 'sessions');
  for (const group of await children(base, out.diagnostics)) {
    if (!group.isDirectory()) continue;
    for (const entry of await children(join(base, group.name), out.diagnostics)) {
      if (!entry.isDirectory()) continue;
      const dir = join(base, group.name, entry.name);
      sessions.push([entry.name, dir]);
      for (const child of await children(join(dir, 'subagents'), out.diagnostics)) {
        const folder = join(dir, 'subagents', child.name);
        if (!child.isDirectory() || !(await children(folder, out.diagnostics)).some(file => file.isFile() && file.name === 'meta.json')) continue;
        for await (const meta of records(join(folder, 'meta.json'), out.diagnostics)) {
          if (hasId(meta?.child_session_id)) parents.set(meta.child_session_id, hasId(meta.parent_session_id) ? meta.parent_session_id : entry.name);
        }
      }
    }
  }
  const loaded = new Map();
  for (const [session, dir] of sessions) {
    const context = await readSession(dir, session, out);
    if (context) loaded.set(session, context);
  }
  // When each session last completed a turn, whichever file the turn is in.
  const lastTurn = new Map();
  for (const context of loaded.values()) {
    for (const turn of context.turns) {
      lastTurn.set(turn.session, Math.max(lastTurn.get(turn.session) ?? -Infinity, turn.time ?? turn.borrowed ?? -Infinity));
    }
  }
  for (const context of loaded.values()) {
    for (const turn of context.turns) {
      // A subagent runs as a session of its own, and its tokens are also added to
      // the turn of the session that started it. Count them there, unless that
      // turn never completed: then the subagent's own turns are the only record.
      const parent = parents.get(turn.session);
      if (parent !== undefined && (turn.time ?? turn.borrowed ?? Infinity) <= (lastTurn.get(parent) ?? -Infinity)) continue;
      emit(turn, context, out);
    }
  }
}
