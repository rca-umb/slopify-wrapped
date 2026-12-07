import { readFile } from 'node:fs/promises';
import { TOKEN_KEYS, add, claudeTokens, hash, modelName, timestamp, total, zero } from '../core.js';
import { tallyTokens } from './claude.js';

// Claude Code deletes old transcripts, but its stats cache keeps the token
// totals it counted from them: one figure per model for each UTC day, and a
// lifetime figure per model by kind of token. Where the cache holds more than
// the transcripts still on disk, the difference is usage whose transcripts are
// gone, and this is the only record of it.
//
// The cache counts a response once for every transcript line it was written
// as, so its figures run high. The size of that is measured from the
// transcripts that survive, model by model.
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const FALLBACK_FACTOR = 2; // when no transcript survives to measure from
// The UTC day a cache date names, or undefined if it is not a real date.
function day(value) {
  const date = typeof value === 'string' ? value.slice(0, 10) : '';
  const time = DAY.test(date) ? Date.parse(`${date}T12:00:00Z`) : NaN;
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(date) ? date : undefined;
}
const cell = (date, model) => `${date} ${model}`;
const bump = (map, key, amount) => map.set(key, (map.get(key) ?? 0) + amount);

export async function readClaudeStats(path) {
  let value;
  try { value = JSON.parse(await readFile(path, 'utf8')); }
  catch { return null; }
  if (!value || typeof value !== 'object') return null;
  const list = rows => (Array.isArray(rows) ? rows : []);
  const cells = new Map();
  for (const row of list(value.dailyModelTokens)) {
    const date = day(row?.date);
    if (!date || !row.tokensByModel || typeof row.tokensByModel !== 'object') continue;
    for (const [model, tokens] of Object.entries(row.tokensByModel)) {
      if (Number.isSafeInteger(tokens) && tokens > 0) bump(cells, cell(date, modelName(model)), tokens);
    }
  }
  const lifetime = new Map();
  for (const [model, entry] of Object.entries(value.modelUsage && typeof value.modelUsage === 'object' ? value.modelUsage : {})) {
    const tokens = tallyTokens(entry);
    if (tokens) lifetime.set(modelName(model), add(lifetime.get(modelName(model)) ?? zero(), tokens));
  }
  return { cells, lifetime, active: list(value.dailyActivity).map(row => day(row?.date)).filter(Boolean),
    first: day(value.firstSessionDate), through: day(value.lastComputedDate) };
}

// Count a transcript line the way the stats cache does: every assistant line
// with usage, by UTC day and model. Sub-agent lines count from their own files.
export function observeClaudeLine(lines, record, subagent) {
  if (record?.type !== 'assistant' || !record.message?.usage || typeof record.message.usage !== 'object') return;
  if (record.message.model === '<synthetic>' || (record.isSidechain && !subagent)) return;
  bump(lines, cell(timestamp(record.timestamp).slice(0, 10), modelName(record.message.model)), total(claudeTokens(record.message.usage)));
}

// Split a whole number of tokens by weight. The parts sum to `amount`.
function divide(amount, weights) {
  const sum = total(weights);
  const [largest] = TOKEN_KEYS.toSorted((a, b) => weights[b] - weights[a]);
  const parts = Object.fromEntries(TOKEN_KEYS.map(key => [key, key === largest ? 0 : Math.floor(amount * (weights[key] / sum))]));
  parts[largest] = Math.max(0, amount - total(parts));
  return parts;
}

// Every Claude folder given is counted as one: a transcript moved from one
// folder to another is still on disk. `lines` is all their transcripts counted
// line by line, and `recorded` the same transcripts counted once per response.
export function claudeStatsRows(caches, lines, recorded, machineId) {
  const cells = new Map(), lifetime = new Map(), active = new Set(), every = new Map(), once = new Map(), oneHour = new Map();
  let first, through;
  for (const stats of caches) {
    for (const [key, tokens] of stats.cells) bump(cells, key, tokens);
    for (const [model, tokens] of stats.lifetime) lifetime.set(model, add(lifetime.get(model) ?? zero(), tokens));
    for (const date of stats.active) active.add(date);
    if (stats.first && !(first <= stats.first)) first = stats.first;
    if (stats.through && !(through >= stats.through)) through = stats.through;
  }
  for (const [key, tokens] of lines) bump(every, key.slice(11), tokens);
  for (const event of recorded) {
    once.set(event.model, add(once.get(event.model) ?? zero(), event.tokens));
    bump(oneHour, event.model, event.cacheWrite1h ?? 0);
  }
  const sum = map => [...map.values()].reduce((whole, tokens) => add(whole, tokens), zero());
  const allEvery = [...every.values()].reduce((whole, tokens) => whole + tokens, 0), allOnce = sum(once), allLifetime = sum(lifetime);

  // How many times over the cache counted this model's usage.
  const factor = model => {
    const mine = once.has(model) && every.get(model) > 0 && total(once.get(model)) > 0;
    const measured = mine ? every.get(model) / total(once.get(model))
      : total(allOnce) > 0 && allEvery > 0 ? allEvery / total(allOnce) : FALLBACK_FACTOR;
    return Math.max(1, measured);
  };
  // The cache's daily figures do not say what kind of token they were. Use the
  // model's own mix where any of it is still recorded.
  const mix = model => [once.get(model), lifetime.get(model), allOnce, allLifetime].find(tokens => tokens && total(tokens) > 0)
    ?? { ...zero(), input: 1 };
  const longWrites = model => {
    const [writes, long] = once.get(model)?.cacheWrite > 0 ? [once.get(model).cacheWrite, oneHour.get(model)]
      : [allOnce.cacheWrite, [...oneHour.values()].reduce((whole, tokens) => whole + tokens, 0)];
    return writes > 0 ? Math.min(1, long / writes) : 0;
  };

  // Counted by the cache and absent from the transcripts, still inflated.
  const dated = new Map(), undated = new Map();
  for (const [key, tokens] of cells) if (tokens > (lines.get(key) ?? 0)) dated.set(key, tokens - (lines.get(key) ?? 0));
  // Lifetime usage from before the cache kept daily figures has no date. It
  // belongs to the days the cache saw activity on and has no figure for.
  const firstCell = [...cells.keys()].map(key => key.slice(0, 10)).sort()[0];
  const early = date => !firstCell || date < firstCell;
  let days = [...active].filter(early).sort();
  if (!days.length) days = [first ?? firstCell ?? through].filter(Boolean);
  for (const [model, tokens] of days.length ? lifetime : []) {
    let rest = total(tokens);
    for (const [key, counted] of cells) if (key.slice(11) === model) rest -= counted;
    for (const [key, counted] of lines) if (key.slice(11) === model && early(key.slice(0, 10))) rest -= counted;
    days.forEach((date, index) => {
      const part = Math.floor(rest / days.length) + (index < rest % days.length ? 1 : 0);
      if (part > 0) bump(undated, cell(date, model), part);
    });
  }

  const rows = [];
  for (const [kind, gaps] of [['day', dated], ['undated', undated]]) {
    for (const [key, inflated] of gaps) {
      const date = key.slice(0, 10), model = key.slice(11);
      const tokens = divide(Math.round(inflated / factor(model)), mix(model));
      if (!(total(tokens) > 0)) continue;
      const long = Math.floor(tokens.cacheWrite * longWrites(model));
      // One row stands for a day of requests, with no session or time of day.
      rows.push({ id: hash('claude-code', 'stats-cache', kind, date, model), sessionId: hash('claude-code', 'stats-cache', date),
        agent: 'claude-code', model, timestamp: `${date}T12:00:00.000Z`, tokens, machineId, aggregate: true,
        ...(long > 0 ? { cacheWrite1h: long } : {}) });
    }
  }
  return rows;
}
