import { claudeTokens, hash, makeEvent, modelName, timestamp } from '../core.js';
import { allocateUsd, listPriceUsd, pricingFields } from '../pricing.js';

// Claude Code keeps a running cost tally, by model, and writes it into the
// transcript now and then. The tally includes requests the transcript never
// records (permission classifiers, compaction, titles), so it is the fuller
// figure wherever it exists. One tally can span several sessions: a session
// continued from another copies its history and carries the total forward. A
// tally is therefore keyed by its start time, never by session, and counted once.
// The record has no timestamp; `time` is that of the record before it, and
// `ids` are the usage records this file has produced so far.
export function observeClaudeCost(tallies, record, time, ids) {
  if (record?.type !== 'cost-state' || typeof record.sessionId !== 'string' || !time) return;
  if (!Number.isFinite(record.startTime) || !record.modelUsage || typeof record.modelUsage !== 'object') return;
  const models = new Map();
  for (const [model, entry] of Object.entries(record.modelUsage)) {
    if (Number.isFinite(entry?.costUSD) && entry.costUSD > 0) models.set(modelName(model), entry.costUSD);
  }
  const usd = [...models.values()].reduce((sum, value) => sum + value, 0);
  if (!(usd > 0)) return;
  const tally = tallies.get(record.startTime) ?? { usd: 0, sessions: new Set() };
  tallies.set(record.startTime, tally);
  tally.sessions.add(hash('claude-code', record.sessionId));
  // The total only grows. Keep the first snapshot to reach the highest value:
  // later copies of it can sit after usage the tally never saw.
  if (usd > tally.usd) Object.assign(tally, { usd, models, ids: new Set(ids),
    start: new Date(record.startTime).toISOString(), through: timestamp(time) });
}

// Spread each tally over the usage it covers, model by model, in proportion to
// list price. Usage outside a tally keeps its list-price estimate.
export function applyClaudeCosts(events, tallies) {
  const claimed = new Set();
  for (const tally of tallies.values()) {
    const inWindow = event => event.agent === 'claude-code' && !claimed.has(event.id)
      && event.timestamp >= tally.start && event.timestamp <= tally.through;
    // Sub-agent transcripts are separate files under the same session.
    const sessions = new Set(tally.sessions);
    for (const event of events) if (inWindow(event) && tally.ids.has(event.id)) sessions.add(event.sessionId);
    const covered = events.filter(event => inWindow(event) && (tally.ids.has(event.id) || sessions.has(event.sessionId)));
    let unplaced = 0;
    const placed = [];
    for (const [model, usd] of tally.models) {
      const rows = covered.filter(event => event.model === model);
      if (!rows.length) { unplaced += usd; continue; }
      const listed = rows.map(listPriceUsd);
      const list = listed.every(value => value !== null) ? listed.reduce((sum, value) => sum + value, 0) : null;
      // A tally far from the transcript's own list price does not describe the
      // same usage: part of the transcript is missing, or part of the tally is.
      if (list !== null && (usd < list || usd > list * 2)) continue;
      if (allocateUsd(rows, usd)) placed.push(...rows);
    }
    // A model that appears only in the tally was still paid for in this usage.
    const sum = placed.reduce((total, event) => total + event.recordedUsd, 0);
    if (sum > 0 && unplaced < sum) for (const event of placed) event.recordedUsd *= 1 + unplaced / sum;
    for (const event of placed) claimed.add(event.id);
  }
}

export function createClaudeParser(fallbackSession) {
  const chain = new Map();
  const firstResponse = new Set();
  const snapshots = new Map();
  return original => {
    // Some older files contain the actual assistant envelope inside a progress event.
    const nested = original?.type === 'progress' && original.data?.type === 'agent_progress'
      ? original.data.message : null;
    const record = nested?.type === 'assistant' ? nested : original;
    if (record?.type !== 'assistant' || !record.message?.usage) return null;
    const message = record.message;
    const session = record.sessionId ?? original.sessionId ?? fallbackSession;
    let identity;
    if (message.id && record.requestId) {
      identity = [message.id, record.requestId];
    } else if (message.id) {
      // A proxy can reuse an upstream message ID for successive API calls. A
      // parent link between assistant blocks proves continuity within a response.
      const messageKey = JSON.stringify([session, message.id]);
      const key = uuid => JSON.stringify([session, uuid]);
      const older = record.uuid && chain.get(key(record.uuid));
      const parent = record.parentUuid && chain.get(key(record.parentUuid));
      const timeKey = JSON.stringify([session, message.id, record.timestamp]);
      if (!record.uuid && snapshots.has(timeKey)) identity = snapshots.get(timeKey);
      else if (older?.messageKey === messageKey) identity = older.identity;
      else if (parent?.messageKey === messageKey) identity = parent.identity;
      else if (!firstResponse.has(messageKey)) {
        identity = [session, message.id]; // preserves the original export ID
        firstResponse.add(messageKey);
      } else identity = [session, message.id, record.uuid ?? record.timestamp];
      if (!record.uuid) snapshots.set(timeKey, identity);
      if (record.uuid) chain.set(key(record.uuid), { messageKey, identity });
    } else {
      identity = [session, record.uuid ?? record.timestamp, message.usage];
    }
    const event = makeEvent({ agent: 'claude-code', session, identity, model: message.model,
      time: record.timestamp ?? original.timestamp, tokens: claudeTokens(message.usage) });
    return { ...event, ...pricingFields('claude-code', message.usage, message) };
  };
}
