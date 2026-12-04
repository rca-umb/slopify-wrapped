import { join } from 'node:path';
import { count, total } from '../core.js';
import { addUsage, bareModel, children, records } from './io.js';

const WIRE = 'wire.jsonl';
// The coding plan's own name for whichever model it is serving. Old logs name
// no model at all, and Kimi Code logs this one as "kimi-code/kimi-for-coding".
const DEFAULT_MODEL = 'kimi-for-coding';
// Both layouts count fresh input, cache reads and cache writes apart, so nothing
// is subtracted. Neither counts thinking apart from the output.
const LEGACY = { input: 'input_other', cacheRead: 'input_cache_read', cacheWrite: 'input_cache_creation' };
const TURN = { input: 'inputOther', cacheRead: 'inputCacheRead', cacheWrite: 'inputCacheCreation' };

const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const millis = value => Number.isSafeInteger(value) && value > 0 ? value : null;
// A count that is missing or is not a whole number reads as zero. One too large to add up is an error.
const tokens = value => Number.isInteger(value) && value >= 0 ? count(value) : 0;

// KIMI_DATA_DIR is one directory or a comma-separated list. Kimi CLI keeps its
// data in ~/.kimi and Kimi Code in ~/.kimi-code.
export function kimiRoots(home, env = {}) {
  const configured = (typeof env.KIMI_DATA_DIR === 'string' ? env.KIMI_DATA_DIR : '').split(',')
    .map(path => path.trim()).filter(Boolean)
    .map(path => path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path);
  return [...new Set(configured.length ? configured : [join(home, '.kimi'), join(home, '.kimi-code')])];
}

function usageRow(record) {
  if (record?.type === 'usage.record') {
    // Kimi Code also writes a running total for the session after each turn.
    // Only the turn records are new usage.
    if (record.usageScope !== 'turn' || record.usage == null) return null;
    return { usage: record.usage, names: TURN, time: millis(record.time),
      model: (text(record.model) ?? DEFAULT_MODEL).replace(/^kimi-code\//, '') };
  }
  if (record?.type === 'metadata') return null;
  const payload = record?.message?.type === 'StatusUpdate' ? record.message.payload : null;
  if (payload?.token_usage == null) return null;
  // The old clock is in seconds, with a fraction.
  return { usage: payload.token_usage, names: LEGACY, messageId: text(payload.message_id),
    time: Number.isFinite(record.timestamp) ? millis(Math.trunc(record.timestamp * 1000)) : null };
}

// Old logs never name the model. It is the one set in the data root's config.json.
async function configuredModel(root, diagnostics) {
  if ((await children(root, diagnostics)).some(entry => entry.isFile() && entry.name === 'config.json')) {
    for await (const config of records(join(root, 'config.json'), diagnostics)) return text(config?.model) ?? DEFAULT_MODEL;
  }
  return DEFAULT_MODEL;
}

async function scanWire(path, session, config, out) {
  let parsed = false;
  let recognised = false;
  for await (const record of records(path, out.diagnostics)) {
    parsed = true;
    if (typeof record?.type === 'string' || typeof record?.message?.type === 'string') recognised = true;
    const row = usageRow(record);
    if (!row) continue;
    const { usage, names } = row;
    let counted;
    let remainder = 0;
    try {
      if (typeof usage !== 'object' || Array.isArray(usage)) throw new Error('Invalid usage.');
      counted = { input: tokens(usage[names.input]), cacheRead: tokens(usage[names.cacheRead]),
        cacheWrite: tokens(usage[names.cacheWrite]), output: tokens(usage.output) };
      const sum = total(counted);
      // An old record may state a total larger than its buckets, on a copy written
      // before the output was known. The surplus is not counted as usage; it only
      // helps to recognise the complete copy of the same report.
      if (names === LEGACY) remainder = Math.max(0, tokens(usage.total) - sum);
      if (!sum) continue;
    } catch { out.diagnostics.invalidRecords++; continue; }
    if (!row.time) { out.diagnostics.invalidRecords++; continue; }
    // The same report can be written twice, and a whole data folder can be copied
    // from ~/.kimi to ~/.kimi-code. Two copies share the session, the message, the
    // instant and the counts; a copy without output stands its surplus in for it,
    // so that merging keeps the copy with the most output.
    const identity = [session, row.messageId ?? null, row.time, counted.input, counted.output || remainder,
      counted.cacheWrite, counted.cacheRead, counted.output ? remainder : 0];
    const model = row.model ?? (config.model ??= await configuredModel(config.root, out.diagnostics));
    addUsage(out, { agent: 'kimi-cli', session, identity, model: bareModel(model), time: row.time, tokens: counted });
  }
  if (parsed && !recognised) out.diagnostics.unsupportedLogFiles++;
}

// Kimi CLI:  sessions/<group>/<session>/wire.jsonl
// Kimi Code: sessions/<workspace>/<session>/agents/<agent>/wire.jsonl
export async function scanKimi(root, out) {
  const config = { root, model: undefined };
  const base = join(root, 'sessions');
  const hasWire = entries => entries.some(entry => entry.isFile() && entry.name === WIRE);
  for (const group of await children(base, out.diagnostics)) {
    if (!group.isDirectory()) continue;
    for (const session of await children(join(base, group.name), out.diagnostics)) {
      if (!session.isDirectory()) continue;
      const dir = join(base, group.name, session.name);
      const entries = await children(dir, out.diagnostics);
      const wires = hasWire(entries) ? [join(dir, WIRE)] : [];
      if (entries.some(entry => entry.isDirectory() && entry.name === 'agents')) {
        for (const agent of await children(join(dir, 'agents'), out.diagnostics)) {
          const folder = join(dir, 'agents', agent.name);
          if (agent.isDirectory() && hasWire(await children(folder, out.diagnostics))) wires.push(join(folder, WIRE));
        }
      }
      for (const path of wires) await scanWire(path, session.name, config, out);
    }
  }
}
