import { TOKEN_KEYS, add, claudeTokens, hash, makeEvent, modelName, timestamp, total, zero } from '../core.js';
import { allocateUsd, listPriceUsd, pricingFields } from '../pricing.js';

// Claude Code keeps a running tally of tokens and cost, by model, and writes it
// into the transcript now and then. The tally includes requests the transcript
// never records (permission classifiers, compaction, titles), so it is the fuller
// figure wherever it exists. One tally can span several sessions: a session
// continued from another copies its history and carries the total forward. A
// tally is therefore keyed by its start time, never by session, and counted once.
// The record has no timestamp; `time` is that of the record before it, and
// `ids` are the usage records this file has produced so far.
const TALLY_TOKENS = { input: 'inputTokens', cacheRead: 'cacheReadInputTokens', cacheWrite: 'cacheCreationInputTokens', output: 'outputTokens' };

// One model's token counts as Claude Code totals them. They are used only when
// all four are present and valid.
export function tallyTokens(entry) {
  const tokens = Object.fromEntries(TOKEN_KEYS.map(key => [key, entry?.[TALLY_TOKENS[key]]]));
  return TOKEN_KEYS.every(key => Number.isSafeInteger(tokens[key]) && tokens[key] >= 0) ? tokens : null;
}

export function observeClaudeCost(tallies, record, time, ids) {
  if (record?.type !== 'cost-state' || typeof record.sessionId !== 'string' || !time) return;
  if (!Number.isFinite(record.startTime) || !record.modelUsage || typeof record.modelUsage !== 'object') return;
  const models = new Map();
  for (const [model, entry] of Object.entries(record.modelUsage)) {
    const usd = Number.isFinite(entry?.costUSD) && entry.costUSD > 0 ? entry.costUSD : 0;
    const tokens = tallyTokens(entry);
    if (usd > 0 || tokens) models.set(modelName(model), { usd, tokens });
  }
  const usd = [...models.values()].reduce((sum, model) => sum + model.usd, 0);
  if (!(usd > 0)) return;
  const tally = tallies.get(record.startTime) ?? { usd: 0, sessions: new Set() };
  tallies.set(record.startTime, tally);
  tally.sessions.add(hash('claude-code', record.sessionId));
  // The total only grows. Keep the first snapshot to reach the highest value:
  // later copies of it can sit after usage the tally never saw.
  if (usd > tally.usd) Object.assign(tally, { usd, models, ids: new Set(ids),
    start: new Date(record.startTime).toISOString(), through: timestamp(time) });
}

// Divide a whole number of tokens evenly: the parts sum to `amount`.
const share = (amount, parts) => Array.from({ length: parts },
  (_, index) => Math.floor(amount / parts) + (index < amount % parts ? 1 : 0));

// What a tally counted beyond a model's transcript rows, by kind of token. A
// tally below its rows did not see all of them, so it says nothing about them.
function beyond(rows, tokens) {
  const have = rows.reduce((sum, event) => add(sum, event.tokens), zero());
  if (total(tokens) < total(have)) return null;
  return Object.fromEntries(TOKEN_KEYS.map(key => [key, Math.max(0, tokens[key] - have[key])]));
}

// Requests the transcript never recorded become rows of their own, under their
// model's name. Nothing says when they ran, so they are split evenly over each
// session and (UTC) day the tally covers. A row sits just after the first
// recorded reply of its session that day, so it never stands in for the reply
// to a typed message. One row stands for many requests.
function unrecordedRows(tally, model, tokens, covered, machineId) {
  const first = new Map();
  for (const event of covered) {
    const key = `${event.sessionId} ${event.timestamp.slice(0, 10)}`;
    if (!first.has(key)) first.set(key, event);
  }
  const slots = first.size
    ? [...first.values()].map(event => [event.sessionId, new Date(Date.parse(event.timestamp) + 1).toISOString()])
    : [[[...tally.sessions][0], tally.through]];
  const parts = Object.fromEntries(TOKEN_KEYS.map(key => [key, share(tokens[key], slots.length)]));
  return slots.map(([sessionId, time], index) => ({
    id: hash('claude-code', 'unrecorded', tally.start, model, sessionId, time.slice(0, 10)), sessionId, agent: 'claude-code',
    model, timestamp: time, tokens: Object.fromEntries(TOKEN_KEYS.map(key => [key, parts[key][index]])), machineId, aggregate: true,
  })).filter(event => total(event.tokens) > 0);
}

// Bring the usage each tally covers up to what the tally counted, model by
// model. Transcript rows keep their own counts; tokens beyond them are added
// as unrecorded rows, and the tally's dollars are spread over both in
// proportion to list price. Usage outside a tally keeps its list-price estimate.
export function applyClaudeTallies(events, tallies, machineId) {
  const claimed = new Set();
  const added = [];
  for (const tally of tallies.values()) {
    const inWindow = event => event.agent === 'claude-code' && !claimed.has(event.id)
      && event.timestamp >= tally.start && event.timestamp <= tally.through;
    // Sub-agent transcripts are separate files under the same session.
    const sessions = new Set(tally.sessions);
    for (const event of events) if (inWindow(event) && tally.ids.has(event.id)) sessions.add(event.sessionId);
    const covered = events.filter(event => inWindow(event) && (tally.ids.has(event.id) || sessions.has(event.sessionId)));
    let unplaced = 0;
    const placed = [];
    for (const [model, { usd, tokens }] of tally.models) {
      const recorded = covered.filter(event => event.model === model);
      // A tally below the transcript's list price did not see all of this usage.
      const listed = recorded.map(listPriceUsd);
      const fits = listed.some(value => value === null) || usd >= listed.reduce((sum, value) => sum + value, 0);
      const extra = tokens && beyond(recorded, tokens);
      const unrecorded = extra ? unrecordedRows(tally, model, extra, covered, machineId) : [];
      if (extra) for (const event of recorded) claimed.add(event.id);
      added.push(...unrecorded);
      const rows = [...recorded, ...unrecorded];
      // A model with neither rows nor token counts was still paid for in this usage.
      if (!rows.length) { unplaced += usd; continue; }
      if (fits && usd > 0 && allocateUsd(rows, usd)) placed.push(...rows);
    }
    const sum = placed.reduce((total, event) => total + event.recordedUsd, 0);
    if (sum > 0 && unplaced < sum) for (const event of placed) event.recordedUsd *= 1 + unplaced / sum;
    for (const event of placed) claimed.add(event.id);
  }
  events.push(...added);
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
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
