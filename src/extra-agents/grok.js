import { join } from 'node:path';
import { count, total } from '../core.js';
import { isGratitude } from '../activity.js';
import { allocateUsd } from '../pricing.js';
import { addActivity, addUsage, children, hasId, records } from './io.js';

// Grok writes money in ticks: ten billion to the dollar.
const USD_PER_TICK = 1e-10;

// Grok Build's own names for a model ("grok-4.5-build") bill as the model itself.
export const grokModel = name => typeof name === 'string' ? name.replace(/^(grok-\d[\d.]*)-build(-fast)?$/, '$1$2') : name;

// The input count is the whole prompt; both cache buckets are inside it, and
// reasoning is inside the output.
export function grokTokens(row) {
  const prompt = count(row?.inputTokens ?? 0);
  const cacheRead = Math.min(count(row.cachedReadTokens ?? 0), prompt);
  const cacheWrite = Math.min(count(row.cacheCreationTokens ?? 0), prompt - cacheRead);
  return { input: prompt - cacheRead - cacheWrite, cacheRead, cacheWrite, output: count(row.outputTokens ?? 0) };
}

const ticks = row => Number.isSafeInteger(row?.costUsdTicks) && row.costUsdTicks > 0 && row.costIsPartial !== true ? row.costUsdTicks : null;

function consume(record, context, out) {
  const params = record?.params;
  const update = params?.update;
  if (!update || typeof update !== 'object') return;
  const session = hasId(params.sessionId) ? params.sessionId : context.session;
  if (context.subagents.has(session)) return;
  const eventId = hasId(params._meta?.eventId) ? params._meta.eventId : null;
  const stamped = params._meta?.agentTimestampMs;
  // The agent's own clock is in milliseconds; the envelope's is in seconds.
  const time = Number.isSafeInteger(stamped) && stamped > 0 ? stamped
    : Number.isFinite(record.timestamp) && record.timestamp > 0 ? Math.round(record.timestamp * 1000) : null;
  context.row++;

  if (update.sessionUpdate === 'user_message_chunk') {
    const typed = update.content?.type === 'text' ? update.content.text : null;
    if (time && isGratitude(typed)) {
      addActivity(out, { agent: 'grok', session, time, kind: 'gratitude', requestId: eventId ?? context.row });
    }
    return;
  }
  if (update.sessionUpdate !== 'turn_completed') return;
  const usage = update.usage;
  if (!usage || typeof usage !== 'object') return;
  const models = usage.modelUsage && typeof usage.modelUsage === 'object' && !Array.isArray(usage.modelUsage)
    ? Object.entries(usage.modelUsage).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : [];
  const rows = models.length ? models : [[context.model, usage]];
  const first = out.events.length;
  let costed = 0;
  rows.forEach(([model, row], index) => {
    let tokens;
    try { tokens = grokTokens(row); } catch { out.diagnostics.invalidRecords++; return; }
    if (!total(tokens)) return;
    if (!time) { out.diagnostics.invalidRecords++; return; }
    // A fork or an export copies a turn into another session under the same event.
    const identity = eventId ? ['event', eventId, index] : ['turn', session, time, index, tokens];
    // Grok withholds a cost it could not total; where one is written, it is the bill.
    const cost = usage.usageIsIncomplete === true ? null : ticks(row);
    if (cost !== null) costed++;
    addUsage(out, { agent: 'grok', session, identity, model: grokModel(model), time, tokens },
      cost === null ? {} : { recordedUsd: cost * USD_PER_TICK });
  });
  // A turn that prices only its total is shared out across its models.
  const added = out.events.slice(first);
  const whole = usage.usageIsIncomplete === true ? null : ticks(usage);
  if (models.length && !costed && whole !== null && added.length) allocateUsd(added, whole * USD_PER_TICK);
}

// sessions/<url-encoded working directory>/<session>/updates.jsonl
export async function scanGrok(root, out) {
  const sessions = [];
  const subagents = new Set();
  const base = join(root, 'sessions');
  for (const group of await children(base, out.diagnostics)) {
    if (!group.isDirectory()) continue;
    for (const entry of await children(join(base, group.name), out.diagnostics)) {
      if (!entry.isDirectory()) continue;
      const dir = join(base, group.name, entry.name);
      sessions.push([entry.name, dir]);
      // A subagent runs as a session of its own, and its tokens are also added
      // to the turn of the session that started it. Count them there only.
      for (const child of await children(join(dir, 'subagents'), out.diagnostics)) {
        const folder = join(dir, 'subagents', child.name);
        if (!child.isDirectory() || !(await children(folder, out.diagnostics)).some(file => file.isFile() && file.name === 'meta.json')) continue;
        for await (const meta of records(join(folder, 'meta.json'), out.diagnostics)) {
          if (hasId(meta?.child_session_id)) subagents.add(meta.child_session_id);
        }
      }
    }
  }
  for (const [session, dir] of sessions) {
    if (subagents.has(session)) continue;
    const files = await children(dir, out.diagnostics);
    if (!files.some(entry => entry.isFile() && entry.name === 'updates.jsonl')) continue;
    let model = 'unknown';
    if (files.some(entry => entry.isFile() && entry.name === 'summary.json')) {
      for await (const summary of records(join(dir, 'summary.json'), out.diagnostics)) {
        if (hasId(summary?.current_model_id)) model = summary.current_model_id;
      }
    }
    const context = { session, model, subagents, row: 0 };
    for await (const record of records(join(dir, 'updates.jsonl'), out.diagnostics)) consume(record, context, out);
  }
}
