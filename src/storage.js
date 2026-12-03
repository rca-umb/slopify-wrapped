import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { hash, modelName, TOKEN_KEYS, count, total, timestamp, mergeEvents, applyPrivacy } from './core.js';

const ID = /^[a-f0-9]{64}$/;
const EVENT_KEYS = ['id', 'sessionId', 'agent', 'model', 'timestamp', 'tokens', 'machineId'];

function keys(value, allowed) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Unexpected export fields.');
}

export function decodeExport(value) {
  keys(value, ['schemaVersion', 'events']);
  if (value.schemaVersion !== 1 || !Array.isArray(value.events)) throw new Error('Unsupported export format.');
  const events = value.events.map(event => {
    keys(event, EVENT_KEYS);
    if (![event.id, event.sessionId, event.machineId].every(id => typeof id === 'string' && ID.test(id))
      || !['claude-code', 'codex', 'copilot-cli'].includes(event.agent)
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
  return mergeEvents(events);
}

export function encodeExport(events, privacy) {
  const safe = decodeExport({ schemaVersion: 1, events: applyPrivacy(mergeEvents(events), privacy) });
  return `${JSON.stringify({ schemaVersion: 1, events: safe }, null, 2)}\n`;
}

export async function readExport(path, { optional = false } = {}) {
  let content;
  try { content = await readFile(path, 'utf8'); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return [];
    throw new Error('Unable to read stats file.');
  }
  try { return decodeExport(JSON.parse(content)); }
  catch { throw new Error('Invalid stats file: expected a version 1 Slopify export with usage fields only.'); }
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
