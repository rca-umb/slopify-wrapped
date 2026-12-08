// Log format checked against the agent's own source: https://github.com/cline/cline at fa6a345 (SDK and CLI, 4.1.28) and e1bdeef (classic extension, 3.89.2);
// sub-agent transcripts, the session's running total, and the rows that total many requests at 1abc0b8.
import { lstat } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { TOKEN_KEYS } from '../core.js';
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
const LAST_TIME = Date.parse('9999-12-31T23:59:59.999Z');
const millis = value => Number.isSafeInteger(value) && value > 0 && value <= LAST_TIME ? value : null;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/;
const isoMillis = value => word(value) && ISO_TIME.test(word(value)) ? millis(Date.parse(word(value))) : null;
// A classic task is named for the moment it began, and a CLI session's name starts with it.
const startOf = session => millis(Number(/^(\d{13})(?:_|$)/.exec(session)?.[1]));

// The time a record without a usable one of its own stands in with: the
// nearest earlier record's in the same file, then the nearest later one's,
// then the session's start.
function standIns(times, start) {
  const earlier = [], later = [];
  for (let index = 0, last = null; index < times.length; index++) { earlier[index] = last; last = times[index] ?? last; }
  for (let index = times.length - 1, last = null; index >= 0; index--) { later[index] = last; last = times[index] ?? last; }
  return index => times[index] ?? earlier[index] ?? later[index] ?? start;
}

// What names a record in its file: its own time, else the time of the nearest
// earlier record that has one. Unlike a stand-in, records added later never change it.
function anchors(times) {
  let last = null;
  return times.map(time => (time === null ? `after ${last}` : (last = time)));
}

// Cline stores what it worked a request out to cost, in dollars, as a number or
// as a numeric string. It writes zero when it has no price for the model, so a
// zero is left to the estimate.
function dollars(value) {
  const text = word(value);
  const usd = typeof value === 'number' ? value : text && /^\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
  return Number.isFinite(usd) && usd > 0 ? usd : null;
}

// One request in a task, or a row that totals many: the requests a checkpoint
// restore deleted from the task, and each batch of subagents. Cline's own total
// is the sum of all three kinds; a later deletion that takes an earlier total
// with it folds that total into its own. The counters are a JSON string that
// also holds the prompt, so only the named numbers are taken from it.
const TASK_USAGE = ['api_req_started', 'deleted_api_reqs', 'subagent_usage'];
function taskUsage(message) {
  const kind = word(message.say);
  if (word(message.type) !== 'say' || !TASK_USAGE.includes(kind) || typeof message.text !== 'string') return null;
  let metrics;
  try { metrics = plain(JSON.parse(message.text)); } catch { return null; }
  if (!metrics) return null;
  const many = kind !== 'api_req_started';
  return { metrics, keys: ['tokensIn', 'cacheReads', 'cacheWrites', 'tokensOut'], cacheInside: false, partial: message.partial === true,
    model: plain(message.modelInfo)?.modelId, aggregate: many && kind, ids: many ? [] : [metrics.requestId, metrics.id, message.requestId, message.id] };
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

// The time of a CLI message: its `ts`, or else the ISO time older transcripts wrote.
const cliTime = message => millis(message.ts) ?? isoMillis(message.timestamp);

// One assistant message in a CLI transcript.
const CLI_KEYS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'];
function cliRequest(message, time) {
  const metrics = plain(message.metrics);
  if (word(message.role) !== 'assistant' || !metrics) return null;
  return { metrics, keys: CLI_KEYS, cacheInside: true, time, model: plain(message.modelInfo)?.id, ids: [message.requestId, message.id, message.messageId] };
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

// The classic tasks this scan has read, and the rows counted so far from the
// converted copies of tasks it had not read yet. Roots are read one by one, so
// a task may turn up after its copy.
const CLASSIC = new WeakMap();
function classic(out) {
  if (!CLASSIC.has(out)) CLASSIC.set(out, { read: new Set(), copies: new Map() });
  return CLASSIC.get(out);
}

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

const counter = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const modelName = value => word(value) && word(value).toLowerCase() !== 'unknown' ? bareModel(word(value)) : 'unknown';
const size = tokens => TOKEN_KEYS.reduce((sum, key) => sum + tokens[key], 0);

// The CLI counts both cache buckets inside its input, and the extension does
// not. Some of the CLI's sources leave the cache out of the input too, which a
// cache larger than the input gives away.
function buckets(prompt, cacheRead, cacheWrite, output, cacheInside) {
  return { input: cacheInside && cacheRead + cacheWrite <= prompt ? prompt - cacheRead - cacheWrite : prompt, cacheRead, cacheWrite, output };
}

// A request is known by Cline's ID for it, else by its anchor, and by its place
// among the requests of its file that share that. Every request is numbered,
// counted or not, so one that starts to be counted renumbers no other; and the
// same task read from another folder gets the same identity.
function identify(request, anchor, scope, seen, prefix = []) {
  const id = request.ids.map(word).find(Boolean);
  const [kind, key] = request.aggregate ? [request.aggregate, anchor] : id ? ['id', id] : ['at', anchor];
  return [scope, ...prefix, kind, key, position(seen, `${kind} ${key}`)];
}

function addRequest(out, request, scope, identity) {
  const { metrics, keys } = request;
  // A request that has not finished has no counters yet. One that is missing
  // a counter, or has one that is not a count, still has the rest.
  if (keys.every(key => metrics[key] == null)) return;
  const tokens = buckets(...keys.map(key => counter(metrics[key])), request.cacheInside);
  const broken = keys.some(key => metrics[key] != null && counter(metrics[key]) !== metrics[key]);
  if (!Number.isSafeInteger(size(tokens)) || (!size(tokens) && broken)) { out.diagnostics.invalidRecords++; return; }
  if (!size(tokens)) return;
  if (request.time === null) { out.diagnostics.invalidRecords++; return; }
  const usd = dollars(metrics.cost);
  addUsage(out, { agent: 'cline', session: scope, identity, model: modelName(request.model), time: request.time, tokens },
    { ...(usd === null ? {} : { recordedUsd: usd }), ...(request.aggregate ? { aggregate: true } : {}) });
}

function consumeTask(rows, session, out) {
  const scope = `task:${session}`;
  const seen = new Map();
  // A task read now stands for any converted copy of it already counted.
  const { read, copies } = classic(out);
  read.add(session);
  for (const event of copies.get(session) ?? []) if (out.events.includes(event)) out.events.splice(out.events.indexOf(event), 1);
  copies.delete(session);
  const times = rows.map(row => plain(row) ? millis(row.ts) : null);
  const placed = standIns(times, startOf(session));
  const anchor = anchors(times);
  // A row being streamed is rewritten in place, under the same time, when it is whole.
  const whole = new Set(rows.filter(row => plain(row) && row.partial !== true && TASK_USAGE.includes(word(row.say))).map(row => row.ts));
  // Since 3.78 a file read that waited for approval is logged again when it is
  // done, as a `say` straight after its `ask`.
  let readAsked = false;
  for (const [index, row] of rows.entries()) {
    if (!plain(row)) continue;
    if (word(row.say) === 'api_req_started') readAsked = false;
    const usage = taskUsage(row);
    if (usage) {
      if (!(usage.partial && whole.has(row.ts))) addRequest(out, { ...usage, time: placed(index) }, scope, identify(usage, anchor[index], scope, seen));
      continue;
    }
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

// Every counter of every message as written, the way Cline adds up its own total.
function tally(used, metrics) {
  if (plain(metrics)) for (const key of CLI_KEYS) used[key] += Number.isFinite(metrics[key]) ? Math.max(0, metrics[key]) : 0;
}

// One transcript of a CLI session: the session's own, or one of its sub-agents'
// or teammates', of which only the usage is read.
function consumeCli(messages, out, { scope, session, since, start, used, seen, prefix, usageOnly }) {
  const times = messages.map(message => plain(message) ? cliTime(message) : null);
  const placed = standIns(times, start);
  const anchor = anchors(times);
  // Everything up to the notice was converted from the classic task's files,
  // with the task's whole usage written on the last reply.
  const converted = usageOnly ? 0 : messages.findIndex(message => plain(message) && word(message.role) === 'user' && words(message.content).includes(MIGRATED)) + 1;
  for (const [index, message] of messages.entries()) {
    if (!plain(message)) continue;
    tally(used, message.metrics);
    const request = cliRequest(message, placed(index));
    if (index < converted) {
      // The task's own files are counted instead when this scan reads them.
      if (!request) continue;
      const identity = identify({ ...request, aggregate: 'converted' }, anchor[index], scope, seen);
      if (classic(out).read.has(session)) continue;
      const before = out.events.length;
      addRequest(out, { ...request, aggregate: 'converted' }, scope, identity);
      const { copies } = classic(out);
      copies.set(session, [...copies.get(session) ?? [], ...out.events.slice(before)]);
      continue;
    }
    const identity = request && identify(request, anchor[index], scope, seen, prefix);
    if (since && !(placed(index) >= since)) continue;
    if (inherited(out, message, scope)) continue;
    if (request) addRequest(out, request, scope, identity);
    // Shown in the transcript only, never part of the conversation.
    if (usageOnly || plain(message.metadata)?.displayOnly === true) continue;
    const time = cliTime(message);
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

// Cline keeps the session's running total, sub-agents and teammates included,
// in its manifest, and never lowers it. What it holds beyond every transcript
// in the folder is usage whose messages are gone. Nothing says when that was,
// so it is spread evenly over the days the session has usage on.
const RUNNING_TOTAL = [...CLI_KEYS, 'totalCost'];
function addBeyond(out, scope, manifest, used, days) {
  const metadata = plain(manifest.metadata);
  const totals = [metadata?.aggregateUsage, metadata?.usage].map(plain).filter(usage => usage && RUNNING_TOTAL.every(key => Number.isFinite(usage[key])));
  if (!totals.length || !days.length) return;
  const beyond = CLI_KEYS.map(key => Math.round(Math.max(0, Math.max(...totals.map(usage => usage[key])) - used[key])));
  if (!beyond.every(Number.isSafeInteger)) return;
  // Read the way each message is.
  const tokens = buckets(...beyond, true);
  days.forEach((date, index) => {
    const part = Object.fromEntries(TOKEN_KEYS.map(key => [key, Math.floor(tokens[key] / days.length) + (index < tokens[key] % days.length ? 1 : 0)]));
    if (size(part)) {
      addUsage(out, { agent: 'cline', session: scope, identity: [scope, 'beyond', date], model: modelName(manifest.model),
        time: `${date}T12:00:00.000Z`, tokens: part }, { aggregate: true });
    }
  });
}

const empty = path => lstat(path).then(stats => stats.size === 0, () => false);
const messagesIn = document => Array.isArray(document) ? document : plain(document)?.messages;
const TRANSCRIPT = '.messages.json';

async function consumeSession(document, messages, dir, session, listing, out) {
  let manifest = null;
  if (listing.some(file => file.isFile() && file.name === `${session}.json`)) {
    for await (const value of records(join(dir, `${session}.json`), out.diagnostics)) manifest = plain(value);
  }
  // A transcript imported from Claude Code, Codex or OpenCode is that agent's
  // history. Only what was added after the import, whose time is in the
  // session's manifest, is Cline's.
  const imported = word(plain(plain(document)?.origin)?.mode) === 'import';
  const since = imported ? isoMillis(plain(plain(manifest?.metadata)?.importedFrom)?.importedAt) ?? Infinity : 0;
  const start = isoMillis(manifest?.started_at) ?? startOf(session);
  const options = { scope: `cli:${session}`, session, since, start, used: Object.fromEntries(CLI_KEYS.map(key => [key, 0])) };
  const before = out.events.length;
  consumeCli(messages, out, { ...options, seen: new Map(), prefix: [] });
  // Each sub-agent and teammate keeps a transcript of its own beside the session's.
  for (const file of listing) {
    if (!file.isFile() || !file.name.endsWith(TRANSCRIPT) || file.name === `${session}${TRANSCRIPT}`) continue;
    const path = join(dir, file.name);
    if (await empty(path)) continue;
    for await (const transcript of records(path, out.diagnostics)) {
      const list = messagesIn(transcript);
      if (!Array.isArray(list)) out.diagnostics.unsupportedLogFiles++;
      else consumeCli(list, out, { ...options, seen: new Map(), prefix: ['agent', file.name.slice(0, -TRANSCRIPT.length)], usageOnly: true });
    }
  }
  const days = new Set(out.events.slice(before).map(event => event.timestamp.slice(0, 10)));
  if (!days.size && start) days.add(new Date(start).toISOString().slice(0, 10));
  if (manifest) addBeyond(out, options.scope, manifest, options.used, [...days].sort());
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
      if (await empty(path)) continue;
      for await (const document of records(path, out.diagnostics)) {
        const messages = kind === 'task' ? document : messagesIn(document);
        if (!Array.isArray(messages)) out.diagnostics.unsupportedLogFiles++;
        else if (kind === 'task') consumeTask(messages, entry.name, out);
        else await consumeSession(document, messages, dir, entry.name, listing, out);
      }
    }
  }
}
