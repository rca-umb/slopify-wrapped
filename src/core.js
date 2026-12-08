import { createHash } from 'node:crypto';
import { canonicalModel } from './model-catalog.js';

export const TOKEN_KEYS = ['input', 'cacheRead', 'cacheWrite', 'output'];
export const SECRET_MODEL = 'a secret model';
export const SECRET_TOOL = 'a secret tool';
export const SECRET_MCP = 'a secret MCP server';
export const hash = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export const zero = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });

export function count(value) {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid token count.');
  return value;
}

export function total(tokens) {
  return count(TOKEN_KEYS.reduce((sum, key) => sum + tokens[key], 0));
}

export function add(left, right) {
  return Object.fromEntries(TOKEN_KEYS.map(key => [key, count(left[key] + right[key])]));
}

// Normalized buckets are mutually exclusive; cache reads still count toward the total.
export function claudeTokens(usage) {
  return {
    input: count(usage.input_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
    output: count(usage.output_tokens),
  };
}

// Codex input normally includes its caches. A record whose caches exceed it
// keeps them as separate buckets; a malformed count reads as zero.
export function codexTokens(usage) {
  const read = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const [input, cacheRead, cacheWrite, output] = [usage.input_tokens, usage.cached_input_tokens,
    usage.cache_write_input_tokens, usage.output_tokens].map(read);
  return { input: cacheRead + cacheWrite <= input ? input - cacheRead - cacheWrite : input, cacheRead, cacheWrite, output };
}

function publicName(value, maxLength) {
  if (typeof value !== 'string' || value.length > maxLength || !/^[a-zA-Z0-9][a-zA-Z0-9._:/@ -]*$/.test(value)) return 'unknown';
  // Provider/model labels may contain a slash. Endpoints and absolute file paths can identify the user.
  if (value.includes('://') || /(?:^|__|[ .])[A-Za-z]:\//.test(value) || /(?:__| )\//.test(value)) return 'unknown';
  return value;
}

export function modelName(value) {
  return publicName(value, 120);
}

export function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new Error('Invalid timestamp.');
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid timestamp.');
  return date.toISOString();
}

export function makeEvent({ agent, session, identity, model, time, tokens }) {
  total(tokens);
  return {
    id: hash(agent, identity), sessionId: hash(agent, session), agent,
    model: modelName(model), timestamp: timestamp(time), tokens,
  };
}

export function toolName(value) {
  return publicName(value, 255);
}

export function makeToolEvent({ agent, session, identity, name, time, mcpServer = null }) {
  const inferred = typeof name === 'string' ? name.match(/(?:^|\.)mcp__(.+?)__/)?.[1] : undefined;
  return { id: hash(agent, 'tool-call', identity), sessionId: hash(agent, session), agent,
    name: toolName(name), mcpServer: mcpServer || inferred ? toolName(mcpServer || inferred) : null,
    timestamp: timestamp(time) };
}

export function mergeToolEvents(...collections) {
  const unique = new Map();
  for (const event of collections.flat()) {
    const previous = unique.get(event.id);
    if (!previous) { unique.set(event.id, event); continue; }
    const secretServer = previous.mcpServer === SECRET_MCP || event.mcpServer === SECRET_MCP;
    const secretTool = previous.name === SECRET_TOOL || event.name === SECRET_TOOL || secretServer;
    const serverKey = previous.serverKey ?? (previous.machineId === event.machineId ? event.serverKey : undefined);
    unique.set(event.id, { ...previous, ...(serverKey ? { serverKey } : {}),
      name: secretTool ? SECRET_TOOL : previous.name === 'unknown' ? event.name : previous.name,
      mcpServer: secretServer ? SECRET_MCP : previous.mcpServer ?? event.mcpServer,
    });
  }
  return [...unique.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
}

export function mergeEvents(...collections) {
  const unique = new Map();
  for (const event of collections.flat()) {
    const previous = unique.get(event.id);
    if (!previous) { unique.set(event.id, event); continue; }
    // Repeated assistant blocks may contain a later, more complete usage snapshot.
    const tokens = Object.fromEntries(TOKEN_KEYS.map(key => [key, Math.max(previous.tokens[key], event.tokens[key])]));
    const complete = [previous, event].filter(row => TOKEN_KEYS.every(key => row.tokens[key] === tokens[key]));
    const preferred = complete[0] ?? previous;
    const details = {};
    const serviceTier = preferred.serviceTier ?? previous.serviceTier ?? event.serviceTier;
    if (serviceTier !== undefined) details.serviceTier = serviceTier;
    const duration = [preferred, previous, event].find(row => row.cacheWrite1h !== undefined || row.cacheWrite12h !== undefined);
    if (duration?.cacheWrite1h !== undefined) details.cacheWrite1h = duration.cacheWrite1h;
    if (duration?.cacheWrite12h !== undefined) details.cacheWrite12h = duration.cacheWrite12h;
    // A portable dollar amount applies only to the exact token snapshot it priced.
    if (previous.apiUsd !== undefined || event.apiUsd !== undefined) {
      details.apiUsd = complete.find(row => Number.isFinite(row.apiUsd))?.apiUsd ?? null;
    }
    // So does an agent's own recorded cost.
    const recorded = complete.find(row => Number.isFinite(row.recordedUsd))?.recordedUsd;
    if (recorded !== undefined) details.recordedUsd = recorded;
    const { cacheWrite1h, cacheWrite12h, recordedUsd, ...base } = previous;
    unique.set(event.id, {
      ...base, ...details,
      tokens,
      model: previous.model === SECRET_MODEL || event.model === SECRET_MODEL ? SECRET_MODEL
        : previous.model === 'unknown' ? event.model : previous.model,
      machineId: previous.machineId,
    });
  }
  return [...unique.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
}

function matchesGlob(value, pattern) {
  const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

export function applyPrivacy(events, { models = true, excludeModels = [] } = {}) {
  return events.map(event => ({ ...event,
    model: !models || excludeModels.some(pattern => matchesGlob(event.model, pattern)) ? SECRET_MODEL : event.model,
  }));
}

export function applyToolPrivacy(events, { tools = true, mcp = true, excludeTools = [], excludeMcp = [] } = {}) {
  return events.map(event => {
    const hidden = !tools || excludeTools.some(pattern => matchesGlob(event.name, pattern))
      || (event.mcpServer !== null && (!mcp || excludeMcp.some(pattern => matchesGlob(event.mcpServer, pattern))));
    return hidden ? { ...event, name: SECRET_TOOL, mcpServer: event.mcpServer === null ? null : SECRET_MCP } : { ...event };
  });
}

const dateFormatters = new Map();

export function dateParts(time, timezone, includeClock = false) {
  if (!dateFormatters.has(timezone)) dateFormatters.set(timezone, new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', hourCycle: 'h23',
  }));
  const parts = dateFormatters.get(timezone).formatToParts(new Date(time));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { year: Number(values.year), date: `${values.year}-${values.month}-${values.day}`,
    weekend: ['Sat', 'Sun'].includes(values.weekday),
    ...(includeClock ? { weekday: values.weekday, hour: Number(values.hour) } : {}) };
}

export function summarize(events, { year, timezone = 'UTC', toolEvents = [] } = {}) {
  const agents = new Map();
  const models = new Map();
  const days = new Map();
  const weekdays = new Map();
  const weekendModels = new Map();
  const lateDates = new Set();
  const sessions = new Set();
  let tokens = zero();
  let weekendTokens = 0;
  let eventCount = 0;
  for (const event of mergeEvents(events)) {
    const date = dateParts(event.timestamp, timezone, true);
    if (year !== undefined && date.year !== year) continue;
    const size = total(event.tokens);
    tokens = add(tokens, event.tokens);
    eventCount++;
    sessions.add(event.sessionId);
    const model = canonicalModel(event.model);
    agents.set(event.agent, count((agents.get(event.agent) ?? 0) + size));
    models.set(model, count((models.get(model) ?? 0) + size));
    days.set(date.date, count((days.get(date.date) ?? 0) + size));
    weekdays.set(date.weekday, count((weekdays.get(date.weekday) ?? 0) + size));
    // A row that sums many requests has no time of day of its own.
    if (size && date.hour === 3 && !event.aggregate) lateDates.add(date.date);
    if (date.weekend) {
      weekendTokens = count(weekendTokens + size);
      weekendModels.set(model, count((weekendModels.get(model) ?? 0) + size));
    }
  }
  const tools = new Map();
  const toolAgents = new Map();
  let toolCalls = 0;
  let mcpCalls = 0;
  const servers = new Map();
  for (const event of mergeToolEvents(toolEvents)) {
    if (year !== undefined && dateParts(event.timestamp, timezone).year !== year) continue;
    toolCalls = count(toolCalls + 1);
    if (event.mcpServer !== null) {
      mcpCalls = count(mcpCalls + 1);
      servers.set(event.mcpServer, count((servers.get(event.mcpServer) ?? 0) + 1));
    }
    sessions.add(event.sessionId);
    tools.set(event.name, count((tools.get(event.name) ?? 0) + 1));
    toolAgents.set(event.agent, count((toolAgents.get(event.agent) ?? 0) + 1));
  }
  const rank = map => [...map].map(([name, tokens]) => ({ name, tokens }))
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  const rankCalls = map => [...map].map(([name, calls]) => ({ name, calls }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
  return { year, timezone, tokens, totalTokens: total(tokens), sessions: sessions.size, events: eventCount,
    agents: rank(agents), models: rank(models), busiestDay: rank(days)[0] ?? null,
    weekendTokens, weekdayTokens: total(tokens) - weekendTokens,
    weekendModel: rank(weekendModels)[0] ?? null, busiestWeekday: rank(weekdays)[0] ?? null, lateNights: lateDates.size,
    toolCalls, mcpCalls, tools: rankCalls(tools), toolsByAgent: rankCalls(toolAgents), mcpServerCalls: rankCalls(servers) };
}
