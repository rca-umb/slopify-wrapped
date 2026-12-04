import { lstat } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { count, total } from '../core.js';
import { addUsage, bareModel, children, records } from './io.js';

const EXTENSION = 'saoudrizwan.claude-dev';
const EDITORS = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium'];

// ~/.cline for the CLI, and the extension's storage inside each editor. Every
// candidate is returned on every system: a folder that is not there costs nothing.
export function clineRoots(home, env = {}, platform = process.platform) {
  const path = platform === 'win32' ? win32 : posix;
  const configured = (env.CLINE_DATA_DIR ?? '').split(',').map(entry => entry.trim()).filter(Boolean);
  if (configured.length) {
    return [...new Set(configured.map(entry => entry === '~' ? home : entry.startsWith('~/') ? home && path.join(home, entry.slice(2)) : entry)
      .filter(Boolean))];
  }
  const storage = (base, editor) => path.join(base, editor, 'User', 'globalStorage', EXTENSION);
  const roots = [];
  if (home) {
    roots.push(path.join(home, '.cline'));
    for (const editor of EDITORS) {
      roots.push(storage(path.join(home, 'Library', 'Application Support'), editor),
        storage(env.XDG_CONFIG_HOME || path.join(home, '.config'), editor));
    }
  }
  const profile = env.USERPROFILE || home;
  const appData = env.APPDATA || (profile && path.join(profile, 'AppData', 'Roaming'));
  if (appData) roots.push(...EDITORS.map(editor => storage(appData, editor)));
  return [...new Set(roots)];
}

// The extension's task format, which CLI releases up to 2.8 also wrote under
// data/, and the CLI's own session transcripts.
const LAYOUTS = [
  [['tasks'], 'task', () => 'ui_messages.json'],
  [['data', 'tasks'], 'task', () => 'ui_messages.json'],
  [['data', 'sessions'], 'cli', id => `${id}.messages.json`],
  [['sessions'], 'cli', id => `${id}.messages.json`],
];

const plain = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const word = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const millis = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/;

// Cline stores what it worked a request out to cost, in dollars, as a number or
// as a numeric string. It writes zero when it has no price for the model, so a
// zero is left to the estimate.
function dollars(value) {
  const text = word(value);
  const usd = typeof value === 'number' ? value : text && /^\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
  return Number.isFinite(usd) && usd > 0 ? usd : null;
}

// One request in a task: its counters are a JSON string that also holds the
// prompt, so only the named numbers are taken from it. Totals for deleted
// requests and for subagents are separate rows, and are left alone.
function taskRequest(message) {
  if (word(message.type) !== 'say' || word(message.say) !== 'api_req_started') return null;
  if (message.partial === true || typeof message.text !== 'string') return null;
  let metrics;
  try { metrics = plain(JSON.parse(message.text)); } catch { return null; }
  if (!metrics) return null;
  return { metrics, keys: ['tokensIn', 'cacheReads', 'cacheWrites', 'tokensOut'], cacheInside: false,
    time: millis(message.ts), model: plain(message.modelInfo)?.modelId,
    ids: [metrics.requestId, metrics.id, message.requestId, message.id] };
}

// One assistant message in a CLI transcript.
function cliRequest(message) {
  const metrics = plain(message.metrics);
  if (word(message.role) !== 'assistant' || !metrics) return null;
  // An ISO time stands in only where `ts` is absent, never for a broken one.
  const written = word(message.timestamp);
  const time = Object.hasOwn(message, 'ts') ? millis(message.ts)
    : written && ISO_TIME.test(written) ? millis(Date.parse(written)) : null;
  return { metrics, keys: ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'], cacheInside: true,
    time, model: plain(message.modelInfo)?.id, ids: [message.requestId, message.id, message.messageId] };
}

function consume(messages, kind, session, out) {
  const seen = new Map();
  for (const message of messages) {
    const request = plain(message) && (kind === 'task' ? taskRequest(message) : cliRequest(message));
    if (!request) continue;
    const { metrics, keys } = request;
    // A request that has not finished has no counters yet.
    if (keys.some(key => metrics[key] == null)) continue;
    let tokens;
    try {
      const [prompt, cacheRead, cacheWrite, output] = keys.map(key => count(metrics[key]));
      // The CLI counts both cache buckets inside its input; the extension does not.
      // A cache larger than the input it belongs to is a broken row, not a zero.
      tokens = { input: request.cacheInside ? count(prompt - cacheRead - cacheWrite) : prompt, cacheRead, cacheWrite, output };
      if (!total(tokens)) continue;
    } catch { out.diagnostics.invalidRecords++; continue; }
    if (request.time === null) { out.diagnostics.invalidRecords++; continue; }
    const id = request.ids.map(word).find(Boolean);
    const name = word(request.model);
    // Every row of a file is a request of its own, so rows that share an ID or a
    // millisecond are kept apart by their order. Nothing here names the root or
    // the layout: the same task read from another folder gets the same identity.
    const key = id ? `id ${id}` : `at ${request.time}`;
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    const usd = dollars(metrics.cost);
    addUsage(out, { agent: 'cline', session: `${kind}:${session}`, identity: [`${kind}:${session}`, id ? 'id' : 'at', id ?? request.time, nth],
      model: name && name.toLowerCase() !== 'unknown' ? bareModel(name) : 'unknown', time: request.time, tokens },
    usd === null ? {} : { recordedUsd: usd });
  }
}

export async function scanCline(root, out) {
  for (const [folders, kind, fileName] of LAYOUTS) {
    const base = join(root, ...folders);
    for (const entry of await children(base, out.diagnostics)) {
      if (!entry.isDirectory()) continue;
      const dir = join(base, entry.name);
      const name = fileName(entry.name);
      if (!(await children(dir, out.diagnostics)).some(file => file.isFile() && file.name === name)) continue;
      const path = join(dir, name);
      // Cline rewrites the whole file in place; one caught empty is not yet written.
      if (await lstat(path).then(stats => stats.size === 0, () => false)) continue;
      for await (const document of records(path, out.diagnostics)) {
        const messages = kind === 'task' ? document : document?.messages;
        if (Array.isArray(messages)) consume(messages, kind, entry.name, out);
        else out.diagnostics.unsupportedLogFiles++;
      }
    }
  }
}
