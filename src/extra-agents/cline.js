// Log format checked against the agent's own source: https://github.com/cline/cline at fa6a345 (SDK and CLI, 4.1.28) and e1bdeef (classic extension, 3.89.2).
import { lstat } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { count, total } from '../core.js';
import { manners } from '../activity.js';
import { addActivity, addTool, addUsage, bareModel, children, records } from './io.js';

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

// The extension has no tool-call record of its own: a call is the row that
// shows it, an `ask` when it waited for approval and a `say` when it ran
// unasked. Rows that carry no name are named for the one tool that writes them.
const EITHER_ROW = new Map([['command', 'execute_command'], ['browser_action_launch', 'browser_action'], ['use_subagents', 'use_subagents']]);
const ASK_ROW = new Map([['followup', 'ask_followup_question'], ['plan_mode_respond', 'plan_mode_respond'], ['new_task', 'new_task'],
  ['condense', 'condense'], ['report_bug', 'report_bug']]);
const SAY_ROW = new Map([['browser_action', 'browser_action'], ['completion_result', 'attempt_completion'],
  ['load_mcp_documentation', 'load_mcp_documentation'], ['generate_explanation', 'generate_explanation']]);
const MCP_WRAPPERS = ['use_mcp_tool', 'access_mcp_resource'];

// A row's text also holds the path, command, diff or arguments, so only the
// name is taken from it, and for an MCP call the server's name.
function taskTool(row) {
  const type = word(row.type);
  const kind = type === 'ask' ? word(row.ask) : type === 'say' ? word(row.say) : null;
  // A row still being streamed is rewritten, or replaced, when the call is whole.
  if (!kind || row.partial === true) return null;
  if (kind !== 'tool' && kind !== 'use_mcp_server') {
    const name = EITHER_ROW.get(kind) ?? (type === 'ask' ? ASK_ROW : SAY_ROW).get(kind);
    return name ? { name } : null;
  }
  let detail;
  try { detail = plain(JSON.parse(row.text)); } catch { return null; }
  if (kind === 'tool') return word(detail?.tool) ? { name: detail.tool, read: detail.tool === 'readFile', asked: type === 'ask' } : null;
  return MCP_WRAPPERS.includes(detail?.type) ? { name: detail.type, mcpServer: word(detail.serverName) } : null;
}

// The time of a CLI message. An ISO time stands in only where `ts` is absent,
// never for a broken one.
function cliTime(message) {
  const written = word(message.timestamp);
  return Object.hasOwn(message, 'ts') ? millis(message.ts)
    : written && ISO_TIME.test(written) ? millis(Date.parse(written)) : null;
}

// One assistant message in a CLI transcript.
function cliRequest(message, time) {
  const metrics = plain(message.metrics);
  if (word(message.role) !== 'assistant' || !metrics) return null;
  return { metrics, keys: ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'], cacheInside: true,
    time, model: plain(message.modelInfo)?.id, ids: [message.requestId, message.id, message.messageId] };
}

// The calls of one assistant message: its `tool_use` blocks, and the calls a
// provider ran by itself, which are kept beside the content.
function cliTools(message) {
  const calls = [];
  if (Array.isArray(message.content)) {
    for (const block of message.content) if (plain(block)?.type === 'tool_use') calls.push([block.id, block.name]);
  }
  const outside = plain(message.metadata)?.modelToolActivities;
  if (Array.isArray(outside)) {
    for (const activity of outside) if (word(plain(activity)?.toolCallId)) calls.push([activity.toolCallId, activity.toolName]);
  }
  return calls;
}

// Splits a text around every <tag ...>...</tag> in it, by position, so a long
// paste costs one pass.
function cut(text, tag) {
  const inside = [];
  let outside = '';
  let at = 0;
  for (;;) {
    const open = text.indexOf(`<${tag}`, at);
    const body = open < 0 ? -1 : text.indexOf('>', open);
    const close = body < 0 ? -1 : text.indexOf(`</${tag}>`, body);
    if (close < 0) return { inside, outside: outside + text.slice(at) };
    outside += text.slice(at, open);
    inside.push(text.slice(body + 1, close));
    at = close + tag.length + 3;
  }
}

const words = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';

// Messages the runtime writes in the user's name: compaction summaries,
// reminders and notices, and prompts it makes up to carry on.
const RUNTIME_KINDS = ['compaction', 'compaction_summary', 'auto_compaction', 'manual_compaction', 'compaction_budget_emergency',
  'completion_reminder', 'loop_detection_notice', 'mistake_stop_notice', 'recovery_notice'];
const RUNTIME_ROLES = ['system', 'status', 'error'];
const RUNTIME_PROMPT = /^(?:\[TASK RESUMPTION\]|System-delivered teammate async run updates:|The user approved switching to act mode\.)/;

// What the human typed in a CLI message. The runtime wraps it in <user_input>,
// puts a notice of a mode switch or a command's instructions in front, and
// attached files behind; a tool's result is a user message too.
function typed(message) {
  const about = plain(message.metadata) ?? {};
  if (RUNTIME_KINDS.includes(about.kind) || RUNTIME_ROLES.includes(word(about.displayRole)?.toLowerCase())) return null;
  if (Array.isArray(message.content) && message.content.some(block => ['tool_result', 'tool-result'].includes(block?.type))) return null;
  const said = cut(cut(words(message.content), 'mode_notice').outside, 'user_command').outside;
  const wrapped = cut(said, 'user_input').inside;
  const text = (wrapped.length ? wrapped.join('\n') : said).trim();
  return RUNTIME_PROMPT.test(text) ? null : text;
}

// Written after the history of a classic task that the SDK extension resumed.
const MIGRATED = 'Warning: this is a legacy conversation, which means tool names may have changed.';

// A fork, a restore or a restart seeds a new session with the messages of
// another, each under its own ID and time. They belong to the session that is
// read first.
const INHERITED = new WeakMap();
function inherited(out, message, scope) {
  const id = word(message.id);
  if (!id || millis(message.ts) === null) return false;
  if (!INHERITED.has(out)) INHERITED.set(out, new Map());
  const owners = INHERITED.get(out);
  const key = `${message.ts} ${id}`;
  const owner = owners.get(key) ?? scope;
  owners.set(key, owner);
  return owner !== scope;
}

function position(seen, key) {
  const nth = seen.get(key) ?? 0;
  seen.set(key, nth + 1);
  return nth;
}

function addRequest(out, request, scope, seen) {
  const { metrics, keys } = request;
  // A request that has not finished has no counters yet.
  if (keys.some(key => metrics[key] == null)) return;
  let tokens;
  try {
    const [prompt, cacheRead, cacheWrite, output] = keys.map(key => count(metrics[key]));
    // The CLI counts both cache buckets inside its input; the extension does not.
    // A cache larger than the input it belongs to is a broken row, not a zero.
    tokens = { input: request.cacheInside ? count(prompt - cacheRead - cacheWrite) : prompt, cacheRead, cacheWrite, output };
    if (!total(tokens)) return;
  } catch { out.diagnostics.invalidRecords++; return; }
  if (request.time === null) { out.diagnostics.invalidRecords++; return; }
  const id = request.ids.map(word).find(Boolean);
  const name = word(request.model);
  // Every row of a file is a request of its own, so rows that share an ID or a
  // millisecond are kept apart by their order. Nothing here names the root or
  // the layout: the same task read from another folder gets the same identity.
  const nth = position(seen, id ? `id ${id}` : `at ${request.time}`);
  const usd = dollars(metrics.cost);
  addUsage(out, { agent: 'cline', session: scope, identity: [scope, id ? 'id' : 'at', id ?? request.time, nth],
    model: name && name.toLowerCase() !== 'unknown' ? bareModel(name) : 'unknown', time: request.time, tokens },
  usd === null ? {} : { recordedUsd: usd });
}

function consumeTask(rows, session, out) {
  const scope = `task:${session}`;
  const seen = new Map();
  // Since 3.78 a file read that waited for approval is logged again when it is
  // done, as a `say` straight after its `ask`.
  let readAsked = false;
  for (const row of rows) {
    if (!plain(row)) continue;
    if (word(row.say) === 'api_req_started') readAsked = false;
    const request = taskRequest(row);
    if (request) { addRequest(out, request, scope, seen); continue; }
    // Rows have no ID. Their time is set once and never rewritten, so it and
    // the order of rows that share it name a row wherever the task is read.
    const time = millis(row.ts);
    const tool = taskTool(row);
    if (tool) {
      const repeat = readAsked && tool.read && !tool.asked;
      readAsked = tool.read === true && tool.asked;
      if (repeat) continue;
      if (time === null) { out.diagnostics.invalidToolRecords++; continue; }
      addTool(out, { agent: 'cline', session: scope, identity: [scope, 'tool', time, position(seen, `tool ${time}`)],
        name: tool.name, time, mcpServer: tool.mcpServer });
      continue;
    }
    // The task as it was typed, and whatever was typed afterwards, also while
    // approving or rejecting a tool. Picking an offered answer writes no row.
    if (time === null || word(row.type) !== 'say' || !['task', 'user_feedback'].includes(row.say) || row.partial === true) continue;
    const nth = position(seen, `typed ${time}`);
    for (const kind of manners(row.text)) addActivity(out, { agent: 'cline', session: scope, time, kind, requestId: `${time} ${nth}` });
  }
}

function consumeCli(messages, session, out, since) {
  const scope = `cli:${session}`;
  const seen = new Map();
  // Everything up to the notice was converted from the classic task's files,
  // with the task's whole usage written on the last reply.
  const own = messages.findIndex(message => plain(message) && word(message.role) === 'user' && words(message.content).includes(MIGRATED)) + 1;
  for (const message of messages.slice(own)) {
    if (!plain(message)) continue;
    const time = cliTime(message);
    if (since && !(time >= since)) continue;
    if (inherited(out, message, scope)) continue;
    const request = cliRequest(message, time);
    if (request) addRequest(out, request, scope, seen);
    // Shown in the transcript only, never part of the conversation.
    if (plain(message.metadata)?.displayOnly === true) continue;
    const role = word(message.role);
    if (role === 'assistant') {
      cliTools(message).forEach(([call, name], index) => {
        if (!word(name)) return;
        if (time === null) { out.diagnostics.invalidToolRecords++; return; }
        const id = word(call);
        // An MCP tool is offered to the model as <server>__<tool>.
        const server = /^(?!mcp__)(.+?)__./.exec(name)?.[1];
        addTool(out, { agent: 'cline', session: scope, name, time, mcpServer: server,
          identity: id ? [scope, 'tool', id, position(seen, `tool ${id}`)] : [scope, 'tool in', word(message.id) ?? time, index] });
      });
    } else if (role === 'user' && time !== null && word(message.id)) {
      for (const kind of manners(typed(message))) addActivity(out, { agent: 'cline', session: scope, time, kind, requestId: message.id.trim() });
    }
  }
}

// A transcript imported from Claude Code, Codex or OpenCode is that agent's
// history. Only what was added after the import, whose time is in the session's
// manifest, is Cline's.
async function importedAt(document, dir, session, listing, out) {
  if (word(plain(document.origin)?.mode) !== 'import') return 0;
  let at = Infinity;
  if (listing.some(file => file.isFile() && file.name === `${session}.json`)) {
    for await (const manifest of records(join(dir, `${session}.json`), out.diagnostics)) {
      const written = word(plain(plain(plain(manifest)?.metadata)?.importedFrom)?.importedAt);
      if (written && ISO_TIME.test(written)) at = millis(Date.parse(written)) ?? Infinity;
    }
  }
  return at;
}

export async function scanCline(root, out) {
  for (const [folders, kind, fileName] of LAYOUTS) {
    const base = join(root, ...folders);
    for (const entry of await children(base, out.diagnostics)) {
      if (!entry.isDirectory()) continue;
      const dir = join(base, entry.name);
      const name = fileName(entry.name);
      const listing = await children(dir, out.diagnostics);
      if (!listing.some(file => file.isFile() && file.name === name)) continue;
      const path = join(dir, name);
      // Cline rewrites the whole file in place; one caught empty is not yet written.
      if (await lstat(path).then(stats => stats.size === 0, () => false)) continue;
      for await (const document of records(path, out.diagnostics)) {
        const messages = kind === 'task' ? document : document?.messages;
        if (!Array.isArray(messages)) out.diagnostics.unsupportedLogFiles++;
        else if (kind === 'task') consumeTask(messages, entry.name, out);
        else consumeCli(messages, entry.name, out, await importedAt(document, dir, entry.name, listing, out));
      }
    }
  }
}
