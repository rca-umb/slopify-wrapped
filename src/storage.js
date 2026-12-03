import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { hash, modelName, toolName, TOKEN_KEYS, count, total, timestamp, mergeEvents, applyPrivacy,
  mergeToolEvents, applyToolPrivacy } from './core.js';

const ID = /^[a-f0-9]{64}$/;
const EVENT_KEYS = ['id', 'sessionId', 'agent', 'model', 'timestamp', 'tokens', 'machineId'];
const TOOL_KEYS = ['id', 'sessionId', 'agent', 'name', 'mcpServer', 'timestamp', 'machineId'];
const AGENTS = ['claude-code', 'codex', 'copilot-cli'];

function keys(value, allowed) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Unexpected export fields.');
}

function identifiers(event) {
  return [event.id, event.sessionId, event.machineId].every(id => typeof id === 'string' && ID.test(id))
    && AGENTS.includes(event.agent);
}

export function decodeCollection(value) {
  keys(value, ['schemaVersion', 'events', 'toolEvents']);
  if (![1, 2].includes(value.schemaVersion) || !Array.isArray(value.events)) throw new Error('Unsupported export format.');
  if (value.schemaVersion === 1) keys(value, ['schemaVersion', 'events']);
  if (value.schemaVersion === 2 && !Array.isArray(value.toolEvents)) throw new Error('Missing tool records.');
  const events = value.events.map(event => {
    keys(event, EVENT_KEYS);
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
      agent: event.agent, model: event.model, timestamp: timestamp(event.timestamp), tokens };
  });
  const toolEvents = (value.toolEvents ?? []).map(event => {
    keys(event, TOOL_KEYS);
    if (!identifiers(event) || typeof event.name !== 'string' || event.name !== toolName(event.name)
      || !(event.mcpServer === null || (typeof event.mcpServer === 'string' && event.mcpServer === toolName(event.mcpServer)))) {
      throw new Error('Invalid tool record.');
    }
    return { id: event.id, sessionId: event.sessionId, machineId: event.machineId,
      agent: event.agent, name: event.name, mcpServer: event.mcpServer, timestamp: timestamp(event.timestamp) };
  });
  return { events: mergeEvents(events), toolEvents: mergeToolEvents(toolEvents) };
}

export function decodeExport(value) {
  return decodeCollection(value).events;
}

export function encodeExport(events, privacy, toolEvents = []) {
  const safe = decodeCollection({ schemaVersion: 2,
    events: applyPrivacy(mergeEvents(events), privacy), toolEvents: applyToolPrivacy(mergeToolEvents(toolEvents), privacy) });
  return `${JSON.stringify({ schemaVersion: 2, ...safe }, null, 2)}\n`;
}

export async function readCollection(path, { optional = false } = {}) {
  let content;
  try { content = await readFile(path, 'utf8'); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return { events: [], toolEvents: [] };
    throw new Error('Unable to read stats file.');
  }
  try { return decodeCollection(JSON.parse(content)); }
  catch { throw new Error('Invalid stats file: expected a version 1 or 2 Slopify export with allowlisted stats only.'); }
}

export async function readExport(path, options) {
  return (await readCollection(path, options)).events;
}

export async function writePrivate(path, content, { overwrite = true } = {}) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (!overwrite) {
    try { await writeFile(path, content, { mode: 0o600, flag: 'wx' }); return; }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('Output file already exists. Choose a new filename.');
      throw new Error('Unable to write output file.');
    }
  }
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } catch { throw new Error('Unable to save stats.'); }
  finally { await unlink(temporary).catch(() => {}); }
}

export async function machineIdentity(dataDir) {
  const path = join(dataDir, 'machine-id');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const id = hash(randomUUID());
  try { await writeFile(path, `${id}\n`, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw new Error('Unable to save machine identity.'); }
  const existing = (await readFile(path, 'utf8')).trim();
  if (!ID.test(existing)) throw new Error('Invalid machine identity file.');
  return existing;
}
