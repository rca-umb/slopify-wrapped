import { basename, join } from 'node:path';
import { canonicalModel } from '../model-catalog.js';
import { addUsage, children } from './io.js';
import { decode, message, messages, number, numbers, text } from './protobuf.js';

// Antigravity logs a model as a display name ("Gemini 3.8 Flash (High)"), an
// internal routing name, a placeholder or a bare number, depending on the build.
const PLACEHOLDERS = {
  16: 'gemini-3.1-pro-preview', 36: 'gemini-3.1-pro-preview', 37: 'gemini-3.1-pro-preview',
  18: 'gemini-3-flash-preview', 47: 'gemini-3-flash-preview', 84: 'gemini-3-flash-preview',
  20: 'gemini-3.5-flash', 132: 'gemini-3.5-flash', 133: 'gemini-3.5-flash', 187: 'gemini-3.5-flash',
  26: 'claude-opus-4-6', 35: 'claude-sonnet-4-6', 50: 'gemini-3.1-flash-lite',
  71: 'gemini-3.6-flash', 72: 'gemini-3.6-flash', 73: 'gemini-3.6-flash',
  298: 'gemini-3.7-flash', 299: 'gemini-3.7-flash', 300: 'gemini-3.7-flash',
  318: 'gemini-3.8-flash', 319: 'gemini-3.8-flash', 320: 'gemini-3.8-flash',
  402: 'claude-opus-5-5', 417: 'gemini-4-argon', 418: 'gemini-4-argon', 419: 'gemini-4-argon',
};
const NUMBERED = {
  246: 'gemini-2.5-pro', 312: 'gemini-2.5-flash', 313: 'gemini-2.5-flash', 329: 'gemini-2.5-flash',
  330: 'gemini-2.5-flash-lite', 281: 'claude-sonnet-4', 282: 'claude-sonnet-4', 290: 'claude-opus-4',
  291: 'claude-opus-4', 333: 'claude-sonnet-4-5', 334: 'claude-sonnet-4-5', 340: 'claude-haiku-4-5',
  341: 'claude-haiku-4-5', 342: 'gpt-oss-120b',
};
const NAMED = {
  'model_openai_gpt_oss_120b_medium': 'gpt-oss-120b',
  'gemini-pro-default': 'gemini-3.1-pro-preview', 'gemini-pro-agent': 'gemini-3.1-pro-preview',
  'gemini-3.1-pro': 'gemini-3.1-pro-preview', 'gemini-3-pro': 'gemini-3-pro-preview',
  'gemini-3-flash-agent': 'gemini-3.5-flash', 'gemini-3-flash-agent-a': 'gemini-3.5-flash',
  'gemini-3-flash-agent-b': 'gemini-3.5-flash', 'gemini-3-flash-a': 'gemini-3.5-flash',
  'gemini-3-flash-b': 'gemini-3.5-flash', 'gemini-3-flash-c': 'gemini-3-flash-preview',
  'gemini-3-flash': 'gemini-3-flash-preview',
  'claude-3.7-sonnet': 'claude-3-7-sonnet', 'claude-3.5-sonnet': 'claude-3-5-sonnet',
  'claude-3.5-haiku': 'claude-3-5-haiku',
};

const fromNumber = id => (id >= 1000 ? PLACEHOLDERS[id - 1000] : NUMBERED[id]) ?? null;

// A model ID for a logged label, or null when the label names nothing we can place.
export function antigravityModel(label) {
  if (typeof label !== 'string') return null;
  let name = label.trim().toLowerCase();
  const placeholder = /^model_placeholder_m(\d+)$/.exec(name);
  if (placeholder) return PLACEHOLDERS[placeholder[1]] ?? null;
  // "Gemini 3.8 Flash (High)": the effort setting is the same model at the same price.
  name = name.replace(/\s*\(.*$/, '').replace(/ /g, '-');
  if (NAMED[name]) return NAMED[name];
  if (!/^(?:gemini|claude|gpt)-[a-z0-9.-]{1,60}$/.test(name)) return null;
  name = name.replace(/-thinking$/, '').replace(/-(?:extra-low|minimal|low|medium|high)$/, '');
  return canonicalModel(NAMED[name] ?? name);
}

function seconds(bytes) {
  if (!bytes) return null;
  const fields = decode(bytes);
  const whole = number(fields, 1);
  if (!Number.isSafeInteger(whole) || whole <= 0) return null;
  const time = whole * 1000 + Math.floor(Math.min(number(fields, 2) ?? 0, 999_999_999) / 1e6);
  return Number.isSafeInteger(time) && time < 8.64e15 ? time : null;
}

function usage(bytes) {
  const fields = decode(bytes);
  const at = wanted => number(fields, wanted) ?? 0;
  const [input, allOutput, cacheWrite, cacheRead, reasoning, visible] = [2, 3, 4, 5, 9, 10].map(at);
  const tokens = { input, cacheRead, cacheWrite, output: Math.max(allOutput, visible + reasoning) };
  if (!Object.values(tokens).every(Number.isSafeInteger)) throw new Error('Invalid token count.');
  // The same response can be written under several identifiers; any one in common marks a copy.
  const keys = [['response', 11], ['provider', 12], ['message', 7]]
    .map(([kind, wanted]) => [kind, text(fields, wanted)]).filter(([, value]) => value)
    .map(([kind, value]) => `${kind}:${value}`);
  return { tokens, keys, modelId: number(fields, 1) || null, raw: [input, allOutput, cacheWrite, cacheRead, reasoning, visible] };
}

const sameCounts = (a, b) => a.modelId === b.modelId && a.raw.every((value, index) => value === b.raw[index]);

// The list of retries repeats the attempt that succeeded. Drop that one mirror.
function attempts(primary, retryBlobs) {
  const retries = retryBlobs.map(blob => message(decode(blob), 2)).filter(Boolean).map(usage);
  const mirror = primary ? retries.findIndex(retry => sameCounts(retry, primary)
    && retry.keys.every(key => primary.keys.includes(key))) : -1;
  if (mirror >= 0) retries.splice(mirror, 1);
  return retries;
}

function generation(blob) {
  const root = decode(blob);
  const call = message(root, 1);
  if (!call) throw new Error('Missing generation.');
  const fields = decode(call);
  const primary = message(fields, 4);
  const made = message(fields, 9);
  const first = primary ? usage(primary) : null;
  return { usage: first, retries: attempts(first, messages(fields, 17)),
    label: text(fields, 19) ?? text(fields, 21), modelId: number(fields, 3) || null,
    time: made ? seconds(message(decode(made), 4)) : null, steps: numbers(root, 2) };
}

function step(blob) {
  const fields = decode(blob);
  const primary = message(fields, 9);
  const info = message(fields, 24);
  const model = info ? decode(info) : [];
  const first = primary ? usage(primary) : null;
  return { usage: first, retries: attempts(first, messages(fields, 28)),
    label: text(model, 12) ?? text(model, 8), modelId: number(model, 1) || null,
    time: seconds(message(fields, 8) ?? message(fields, 1)) };
}

// The model a row names: null when it names one we cannot place, undefined when it names none.
function rowModel(row) {
  if (!row.label && !row.modelId) return undefined;
  return antigravityModel(row.label) ?? (row.modelId ? fromNumber(row.modelId) : null);
}

function readRows(db, sql, parse, diagnostics) {
  const rows = [];
  for (const row of db.prepare(sql).iterate()) {
    try {
      if (!Number.isSafeInteger(row.idx) || !(row.data instanceof Uint8Array)) throw new Error('Invalid row.');
      rows.push({ idx: row.idx, ...parse(row.data) });
    } catch { diagnostics.invalidRecords++; }
  }
  return rows;
}

// One conversation database. Only the two metadata columns are selected, so the
// conversation itself stays inside SQLite; within them only numbered counters,
// identifiers, model labels and times are decoded.
async function conversation(path, session, out) {
  let db;
  const found = [];
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN;');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('gen_metadata','steps','trajectory_metadata_blob')").all().map(row => row.name));
    // Either table alone is a record of calls; a database with steps and no generations still has their usage.
    if (!tables.has('gen_metadata') && !tables.has('steps')) {
      if (tables.size) out.diagnostics.unsupportedLogFiles++;
      return found;
    }
    let started = null;
    if (tables.has('trajectory_metadata_blob')) {
      for (const row of db.prepare('SELECT data FROM trajectory_metadata_blob ORDER BY rowid').iterate()) {
        try { started ??= seconds(message(decode(row.data), 2)); } catch { /* undated */ }
      }
    }
    const generations = tables.has('gen_metadata')
      ? readRows(db, 'SELECT idx, data FROM gen_metadata ORDER BY idx', generation, out.diagnostics) : [];
    const steps = tables.has('steps')
      ? readRows(db, 'SELECT idx, metadata AS data FROM steps WHERE metadata IS NOT NULL ORDER BY idx', step, out.diagnostics) : [];

    const stepKey = idx => `step:${session}:${idx}`;
    const links = row => row.steps.length ? row.steps.map(stepKey) : [`gen:${session}:${row.idx}`];
    // A copy that carries no time of its own takes it from the copy that does.
    const times = new Map();
    const learn = (keys, time) => { for (const key of keys) times.set(key, Math.min(times.get(key) ?? Infinity, time)); };
    for (const row of steps) if (row.time) learn([stepKey(row.idx), ...[row.usage, ...row.retries].flatMap(item => item?.keys ?? [])], row.time);
    for (const row of generations) if (row.time) learn([...links(row), ...[row.usage, ...row.retries].flatMap(item => item?.keys ?? [])], row.time);

    // `sure` ranks where a model name came from: 2 the row itself, 1 the row before it, 0 a guess.
    const add = (item, row, model, sure, fallback, linked, table) => {
      if (!item || !Object.values(item.tokens).some(Boolean)) return;
      const keys = item.keys.length ? item.keys : fallback;
      const known = [...keys, ...linked].map(key => times.get(key)).find(time => time !== undefined);
      const time = row.time ?? known ?? null;
      const own = item.modelId ? fromNumber(item.modelId) : null;
      const named = own ?? (!item.modelId || item.modelId === row.modelId ? model : null);
      found.push({ session, tokens: item.tokens, keys, model: named, sure: own ? 2 : named ? sure : 0, time, dated: time ? 1 : 0, table, idx: row.idx });
      if (time) learn(keys, time);
    };
    // A step that names no model is assumed to have used the conversation's latest one,
    // unless the generation it belongs to says otherwise.
    const lastModel = generations.map(rowModel).findLast(Boolean) ?? null;
    for (const row of steps) {
      const own = rowModel(row);
      const [model, sure] = own === undefined ? [lastModel, 0] : [own, 2];
      add(row.usage, row, model, sure, [stepKey(row.idx)], [stepKey(row.idx)], 'steps');
      row.retries.forEach((retry, index) => add(retry, row, model, sure, [`retry:${stepKey(row.idx)}:${index}`], [], 'steps'));
    }
    let current = null;
    for (const row of generations) {
      // A continuation row names no model: it carries on with the one before it.
      const own = rowModel(row) ?? (row.usage?.modelId ? fromNumber(row.usage.modelId) : rowModel(row));
      const sure = own === undefined ? 1 : 2;
      if (own !== undefined) current = own;
      add(row.usage, row, current, sure, links(row), links(row), 'generations');
      row.retries.forEach((retry, index) => add(retry, row, current, sure, [`retry:gen:${session}:${row.idx}:${index}`], [], 'generations'));
    }
    // An undated row takes the time of the nearest dated row before it in its
    // table, else after it, else the conversation's start.
    for (const item of found) {
      if (item.time) continue;
      const near = found.filter(other => other.dated && other.table === item.table);
      item.time = near.filter(other => other.idx < item.idx).sort((a, b) => b.idx - a.idx)[0]?.time
        ?? near.filter(other => other.idx > item.idx).sort((a, b) => a.idx - b.idx)[0]?.time ?? started;
    }
    for (const item of found.filter(item => !item.time)) {
      out.diagnostics.invalidRecords++;
      found.splice(found.indexOf(item), 1);
    }
  } catch { out.diagnostics.unreadableFiles++; }
  finally { db?.close(); }
  return found;
}

const RANK = { response: 3, provider: 2, message: 1 };
const rank = key => RANK[key.slice(0, key.indexOf(':'))] ?? 0;

// The app, the CLI and their backups each keep a database for a conversation,
// and a database lists a response under both its step and its generation.
function merge(found) {
  const slots = [];
  const index = new Map();
  const join = (target, copy) => {
    for (const key of Object.keys(target.tokens)) target.tokens[key] = Math.max(target.tokens[key], copy.tokens[key]);
    if (copy.model && copy.sure > target.sure) [target.model, target.sure] = [copy.model, copy.sure];
    if (copy.dated > target.dated || (copy.dated === target.dated && copy.time < target.time)) {
      target.time = copy.time;
      target.dated = copy.dated;
    }
    for (const key of copy.keys) if (!target.keys.includes(key)) target.keys.push(key);
  };
  for (const item of found) {
    const matches = [...new Set(item.keys.map(key => index.get(key)).filter(slot => slot !== undefined))].sort((a, b) => a - b);
    const [at = slots.length] = matches;
    if (at === slots.length) slots.push({ ...item, tokens: { ...item.tokens }, keys: [...item.keys] });
    else join(slots[at], item);
    for (const other of matches.slice(1)) {
      if (slots[other]) join(slots[at], slots[other]);
      slots[other] = null;
    }
    for (const key of slots[at].keys) index.set(key, at);
  }
  return slots.filter(Boolean);
}

export async function scanAntigravity(roots, out) {
  const found = [];
  const seen = new Set();
  for (const root of roots) {
    // A data directory holds conversations/; the conversations directory itself also works.
    const entries = await children(root, out.diagnostics);
    const dir = entries.some(entry => entry.isDirectory() && entry.name === 'conversations') ? join(root, 'conversations') : root;
    for (const entry of dir === root ? entries : await children(dir, out.diagnostics)) {
      if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
      const path = join(dir, entry.name);
      if (seen.has(path)) continue;
      seen.add(path);
      out.diagnostics.files++;
      found.push(...await conversation(path, basename(entry.name, '.db'), out));
    }
  }
  for (const item of merge(found)) {
    const [identity] = [...item.keys].sort((a, b) => rank(b) - rank(a) || a.localeCompare(b));
    addUsage(out, { agent: 'antigravity', session: item.session, identity: ['usage', identity],
      model: item.model ?? 'unknown', time: item.time, tokens: item.tokens });
  }
}
