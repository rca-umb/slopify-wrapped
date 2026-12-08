import { readFile } from 'node:fs/promises';
import { MANNERS, PERMISSION_MODES, mergeActivityEvents } from './activity.js';
import { estimateUsd } from './pricing.js';
export { machineIdentity, writePrivate } from './collection.js';
import { modelName, toolName, SECRET_MODEL, TOKEN_KEYS, count, total, timestamp, mergeEvents, applyPrivacy,
  mergeToolEvents, applyToolPrivacy } from './core.js';

const ID = /^[a-f0-9]{64}$/;
const EVENT_KEYS = ['id', 'sessionId', 'agent', 'model', 'timestamp', 'tokens', 'machineId'];
const TOOL_KEYS = ['id', 'sessionId', 'agent', 'name', 'mcpServer', 'timestamp', 'machineId'];
export const AGENTS = ['claude-code', 'codex', 'copilot-cli', 'gemini-cli', 'vscode-copilot', 'opencode', 'antigravity', 'grok',
  'pi', 'oh-my-pi', 'hermes', 'amp', 'cline', 'qwen-code', 'kimi-cli', 'openclaw', 'deepseek-harness'];
const USAGE_DETAILS = ['serviceTier', 'cacheWrite1h', 'cacheWrite12h', 'apiUsd', 'recordedUsd', 'aggregate'];
const ACTIVITY_KEYS = ['id', 'sessionId', 'agent', 'kind', 'mode', 'timestamp', 'machineId'];
const SERVICE_TIERS = ['standard', 'priority', 'flex', 'batch', 'fast', 'ultrafast', 'unknown'];
const emptyCollection = () => ({ events: [], toolEvents: [], activityEvents: [] });

function usageDetails(event, tokens) {
  const details = {};
  if (event.serviceTier !== undefined && !SERVICE_TIERS.includes(event.serviceTier)) throw new Error('Unknown service tier.');
  if (count(event.cacheWrite1h) + count(event.cacheWrite12h) > tokens.cacheWrite) throw new Error('Invalid cache duration breakdown.');
  if (event.apiUsd !== undefined && event.apiUsd !== null && (!Number.isFinite(event.apiUsd) || event.apiUsd < 0 || event.apiUsd > Number.MAX_SAFE_INTEGER)) throw new Error('Invalid price estimate.');
  if (event.recordedUsd !== undefined && (!Number.isFinite(event.recordedUsd) || event.recordedUsd < 0 || event.recordedUsd > Number.MAX_SAFE_INTEGER)) throw new Error('Invalid recorded cost.');
  if (event.aggregate !== undefined && event.aggregate !== true) throw new Error('Invalid aggregate flag.');
  for (const key of USAGE_DETAILS) if (event[key] !== undefined) details[key] = event[key];
  return details;
}

function keys(value, allowed) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Unexpected export fields.');
}

function identifiers(event) {
  return [event.id, event.sessionId, event.machineId].every(id => typeof id === 'string' && ID.test(id))
    && AGENTS.includes(event.agent);
}

// A redacted snapshot can overlap a more recent local copy. Price the visible
// copy while its label is available, then let the redaction win the merge.
export function mergePrivateUsage(...groups) {
  const rows = groups.flat();
  const hidden = new Set(rows.filter(row => row.model === SECRET_MODEL).map(row => row.id));
  return mergeEvents(rows.map(row => hidden.has(row.id) && row.model !== SECRET_MODEL
    ? { ...row, apiUsd: estimateUsd(row) } : row));
}

// Records merge by id, so the version changes whenever a release changes how
// ids are made: a file from before then would be counted beside its own
// records under their new ids. Version 4 is the first with ids that are kept.
const FORMAT = 4;

export function decodeCollection(value) {
  keys(value, ['schemaVersion', 'events', 'toolEvents', 'activityEvents']);
  if (value.schemaVersion !== FORMAT) throw new Error('Unsupported export format.');
  if (![value.events, value.toolEvents, value.activityEvents].every(Array.isArray)) throw new Error('Missing records.');
  const events = value.events.map(event => {
    keys(event, [...EVENT_KEYS, ...USAGE_DETAILS]);
    if (!identifiers(event)
      || typeof event.model !== 'string' || event.model !== modelName(event.model)) {
      throw new Error('Invalid export record.');
    }
    keys(event.tokens, TOKEN_KEYS);
    if (!TOKEN_KEYS.every(key => Object.hasOwn(event.tokens, key))) throw new Error('Missing token counts.');
    const tokens = Object.fromEntries(TOKEN_KEYS.map(key => [key, count(event.tokens[key])]));
    total(tokens);
    // Reconstruct the allowlist so extra content can never enter stored stats.
    return { id: event.id, sessionId: event.sessionId, machineId: event.machineId,
      agent: event.agent, model: event.model, timestamp: timestamp(event.timestamp), tokens, ...usageDetails(event, tokens) };
  });
  const toolEvents = value.toolEvents.map(event => {
    keys(event, [...TOOL_KEYS, 'serverKey']);
    if (event.serverKey !== undefined && !(typeof event.serverKey === 'string' && ID.test(event.serverKey) && event.mcpServer !== null)) {
      throw new Error('Invalid private server identifier.');
    }
    if (!identifiers(event) || typeof event.name !== 'string' || event.name !== toolName(event.name)
      || !(event.mcpServer === null || (typeof event.mcpServer === 'string' && event.mcpServer === toolName(event.mcpServer)))) {
      throw new Error('Invalid tool record.');
    }
    return { id: event.id, sessionId: event.sessionId, machineId: event.machineId,
      agent: event.agent, name: event.name, mcpServer: event.mcpServer, timestamp: timestamp(event.timestamp),
      ...(event.serverKey ? { serverKey: event.serverKey } : {}) };
  });
  const activityEvents = value.activityEvents.map(event => {
    keys(event, ACTIVITY_KEYS);
    const validMode = event.kind === 'permission' && PERMISSION_MODES.includes(event.mode);
    const manner = MANNERS.includes(event.kind) && event.mode === null;
    if (!identifiers(event) || (!validMode && !manner)) throw new Error('Invalid activity record.');
    return { id: event.id, sessionId: event.sessionId, machineId: event.machineId,
      agent: event.agent, kind: event.kind, mode: event.mode, timestamp: timestamp(event.timestamp) };
  });
  return { events: mergePrivateUsage(events), toolEvents: mergeToolEvents(toolEvents), activityEvents: mergeActivityEvents(activityEvents) };
}

export function decodeExport(value) {
  return decodeCollection(value).events;
}

// Preserve the numeric estimate when the model label is removed. Never write a
// replacement price for a source whose model or service tier is unknown.
export function privateUsage(events, privacy) {
  return applyPrivacy(events, privacy).map((event, index) => event.model === events[index].model
    ? event : { ...event, apiUsd: estimateUsd(events[index]) });
}

export function encodeExport(events, privacy, toolEvents = [], activityEvents = []) {
  const safe = decodeCollection({ schemaVersion: FORMAT, events: privateUsage(mergePrivateUsage(events), privacy),
    toolEvents: applyToolPrivacy(mergeToolEvents(toolEvents), privacy), activityEvents });
  return `${JSON.stringify({ schemaVersion: FORMAT, ...safe }, null, 2)}\n`;
}

// `imported` marks this machine's own store of imports, which only a reset can replace.
export async function readCollection(path, { optional = false, imported = false } = {}) {
  let content;
  try { content = await readFile(path, 'utf8'); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return emptyCollection();
    throw new Error('Unable to read stats file.');
  }
  let value;
  try { value = JSON.parse(content); } catch {}
  const version = value?.schemaVersion;
  if (Number.isSafeInteger(version) && version > FORMAT) throw new Error('This stats file was made by a newer slopify-wrapped. Update slopify-wrapped to read it.');
  if (Number.isSafeInteger(version) && version < FORMAT) {
    throw new Error(imported
      ? 'The stats imported on this machine were made by an older slopify-wrapped, and its records do not merge with this version\'s. Run slopify-wrapped reset --yes, then import fresh exports.'
      : 'This stats file was made by an older slopify-wrapped, and its records do not merge with this version\'s. Export it again with the current version.');
  }
  try { return decodeCollection(value); }
  catch { throw new Error(`Invalid stats file: expected a version ${FORMAT} Slopify export with allowlisted stats only.`); }
}

export async function readExport(path, options) {
  return (await readCollection(path, options)).events;
}
