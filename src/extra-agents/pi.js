// Log format checked against the agent's own source: Pi: https://github.com/badlogic/pi-mono at 10abb0f. oh-my-pi: https://github.com/can1357/oh-my-pi at 95ebe3e.
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { timestamp, total } from '../core.js';
import { manners } from '../activity.js';
import { addActivity, addTool, addUsage, bareModel, files, records } from './io.js';

const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
// A count that is missing or is not a whole number reads as zero.
const whole = value => Number.isInteger(value) && value >= 0 ? value : 0;
const expand = (path, home) => path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;

// The last millisecond of the year 9999.
const LATEST = 253_402_300_799_999;
function millis(value) {
  try { return Date.parse(timestamp(text(value))); } catch { return null; }
}
// Pi stamps each message with its own time in milliseconds.
const epoch = value => Number.isSafeInteger(value) && value > 0 && value <= LATEST ? value : null;

// PI_AGENT_DIR names the sessions folder itself, or several separated by commas.
export function piRoots(home, env = {}) {
  const configured = (typeof env.PI_AGENT_DIR === 'string' ? env.PI_AGENT_DIR : '').split(',')
    .map(path => path.trim()).filter(Boolean).map(path => expand(path, home));
  return [...new Set(configured.length ? configured : [join(home, '.pi', 'agent', 'sessions')])];
}

// oh-my-pi is a fork of Pi that writes the same files to its own folder.
export function ohMyPiRoots(home) {
  return [join(home, '.omp', 'agent', 'sessions')];
}

// One model call, or the calls a tool or a summary made. Pi keeps the four
// counts apart already: input excludes both cache counts and output includes
// the thinking. Its own total is the four added up, so a total above them is
// thinking a provider left out of the output, and a total alone is split later
// by the mix of the session's other calls.
function call({ usage, model, time, stamp, id, line, aggregate = false }) {
  if (typeof usage !== 'object' || Array.isArray(usage)) throw new Error('Invalid usage.');
  const tokens = { input: whole(usage.input), cacheRead: whole(usage.cacheRead),
    cacheWrite: whole(usage.cacheWrite), output: whole(usage.output) };
  const sum = tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
  const declared = whole(usage.totalTokens);
  if (!Number.isSafeInteger(sum + declared)) throw new Error('Invalid token count.');
  if (!sum && !declared) return null;
  // The counts as Pi wrote them name the call; where Slopify puts a surplus does not.
  const written = [...Object.values(tokens), declared];
  if (sum) tokens.output += Math.max(0, declared - sum);
  const cost = usage.cost && typeof usage.cost === 'object' ? usage.cost.total : null;
  return { id, line, time, stamp, model: text(model), tokens, written, only: sum ? 0 : declared, aggregate,
    // Pi prices each call as it is made. A missing, negative or non-numeric cost is no price at all.
    usd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost + 0 : null };
}

// What tells one call from another in two files, once it has a time.
const shape = row => [row.model, row.tokens.input, row.tokens.output, row.tokens.cacheWrite, row.tokens.cacheRead, row.only];
const zero = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const add = (into, tokens) => { for (const key in into) into[key] += tokens[key]; return into; };

// Split a whole number of tokens by weight. The parts sum to `amount`.
function divide(amount, weights) {
  const sum = total(weights);
  const keys = Object.keys(weights);
  const largest = keys.reduce((best, key) => (weights[key] > weights[best] ? key : best));
  const parts = Object.fromEntries(keys.map(key => [key, key === largest ? 0 : Math.floor(amount * (weights[key] / sum))]));
  parts[largest] = amount - total(parts);
  return parts;
}

// The tool calls in what an assistant wrote: a toolCall part, or in oh-my-pi a
// call to a tool that Anthropic runs itself. Each has an id and a name; the
// arguments beside them are never opened.
function* invocations(content) {
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (part?.type === 'toolCall') yield part;
    else if (part?.type === 'anthropicServerTool' && part.block?.type === 'server_tool_use') yield part.block;
  }
}

function cyclic(parents) {
  const safe = new Set();
  for (const start of parents.keys()) {
    const path = new Set();
    for (let id = start; id && !safe.has(id); id = parents.get(id)) {
      if (path.has(id)) return true;
      path.add(id);
    }
    for (const id of path) safe.add(id);
  }
  return false;
}

// The orders in which a fork may have copied this file's calls, or null when
// the links between its entries cannot be trusted.
function replayOrders(links, usage) {
  const written = usage.map((_, index) => index);
  // The first session format has no links: the order in the file is the only history.
  if (links.every(([id, parent]) => !id && !parent)) return [written];
  const parents = new Map();
  for (const [id, parent] of links) {
    if (!id || parents.has(id)) return null;
    parents.set(id, parent);
  }
  if ([...parents.values()].some(parent => parent && !parents.has(parent)) || cyclic(parents)) return null;
  const calls = new Map(usage.map((row, index) => [row.id, index]));
  // Pi writes the current leaf last and leaves abandoned branches earlier in
  // the file. A Pi fork copies the branch that leads to the leaf.
  const branch = [];
  for (let id = links.at(-1)[0]; id; id = parents.get(id)) {
    if (calls.has(id)) branch.push(calls.get(id));
  }
  // An oh-my-pi fork copies the whole file instead, abandoned branches included.
  return [branch.reverse(), written];
}

async function readSession(path, primary, servers, out) {
  const { diagnostics } = out;
  const session = { path: resolve(path), header: null, usage: [], thanks: [], tools: [], marks: new Set(), inherited: 0, orders: null };
  const links = [];
  // The latest call made under each id, for the result that answers it.
  const issued = new Map();
  // A fork copies entries whole, so the time of an entry and the id of a call
  // in it name the same call in every copy. Some models repeat an id from one
  // reply to the next, or within one, or leave it out: the time keeps replies
  // apart, and within a reply the place among its calls stands in for the id.
  const invoke = (kind, calls, at, stamp) => {
    const time = millis(stamp);
    const seen = new Set();
    let place = -1;
    for (const call of calls) {
      place++;
      const own = text(call?.id);
      const tail = [kind, time, own && !seen.has(own) ? own : place];
      const row = { line: at, time: stamp, tail, mark: JSON.stringify(tail), name: call?.name, server: null };
      session.tools.push(row);
      session.marks.add(row.mark);
      if (own) { seen.add(own); issued.set(own, row); }
    }
  };
  // Every usable time in the file, in order, for a call that has none of its own.
  const times = [];
  // The model the session was using, for a summary that does not name its own.
  let current = null;
  const take = options => {
    try {
      const row = call(options);
      if (row) session.usage.push(row);
    } catch { diagnostics.invalidRecords++; }
  };
  const broken = diagnostics.malformedLines;
  let leading = true, line = -1, known = false, marked = null, boundary = null;
  for await (const record of records(path, diagnostics)) {
    line++;
    const object = record !== null && typeof record === 'object' && !Array.isArray(record);
    const type = object ? text(record.type) : null;
    // oh-my-pi writes a title line before the header. Anything else in front
    // of it, a broken line included, means the file has no header to trust.
    if (leading && (type !== 'title' || diagnostics.malformedLines !== broken)) {
      leading = false;
      if (type === 'session' && diagnostics.malformedLines === broken) {
        // parent is undefined when the session is not a fork, and null when the reference is unusable.
        session.header = { id: text(record.id), time: millis(record.timestamp), through: text(record.inheritedThroughEntryId),
          parent: Object.hasOwn(record, 'parentSession') ? text(record.parentSession) : undefined };
      }
    }
    if (!object || type === 'session' || type === 'title') continue;
    const id = text(record.id);
    const message = record.message && typeof record.message === 'object' ? record.message : null;
    const stamp = epoch(message?.timestamp);
    const time = millis(record.timestamp) ?? stamp;
    if (time !== null) times.push([line, time]);
    if (type === 'custom' && text(record.customType) === 'tan-fork-boundary') boundary = line;
    if (marked === null && id && id === session.header?.through) marked = line + 1;
    links.push([id, text(record.parentId)]);
    if (type === 'model_change') current = text(record.modelId) ?? current;
    // Model calls kept beside the conversation: a cache warm-up in Pi, a side
    // channel such as a title or a judgment in oh-my-pi, and the summaries that
    // compaction and a branch switch ask a model for. A compaction may take
    // several calls and names no model, so it is billed to the session's.
    if ((type === 'usage' || type === 'model_usage') && record.usage != null) {
      known = true;
      take({ usage: record.usage, model: record.model, time, stamp, id, line });
      continue;
    }
    if ((type === 'compaction' || type === 'branch_summary') && record.usage != null) {
      take({ usage: record.usage, model: current, time, stamp, id, line, aggregate: type === 'compaction' });
      continue;
    }
    if (!message || (type !== null && type !== 'message')) continue;
    known = true;
    if (message.role === 'user') {
      // oh-my-pi marks what the harness or another agent sent in the user's
      // name: a subagent's task, a continuation, a relayed result. Only the
      // words are tested here; none of them are kept.
      const typed = message.attribution !== 'agent' && message.synthetic !== true;
      const kinds = typed && id ? manners(message.content) : [];
      if (kinds.length) {
        const mark = JSON.stringify(['said', id, record.timestamp]);
        session.marks.add(mark);
        if (primary) session.thanks.push({ id, line, time: record.timestamp, mark, kinds });
      }
      continue;
    }
    if (message.role === 'toolResult') {
      const caller = issued.get(text(message.toolCallId));
      // oh-my-pi joins an MCP server and its tool with a single underscore, so
      // the name alone does not say where the server ends. The result does.
      const server = typeof message.toolName === 'string' && message.toolName.startsWith('mcp__') ? text(message.details?.serverName) : null;
      if (server) {
        servers.set(message.toolName, server);
        if (caller) caller.server = server;
      }
      // Pi lists here the calls a tool made to other tools while it ran. That is
      // how a codemode script reaches MCP tools, which appear nowhere else. They
      // belong with the reply that started the script, wherever a fork cut the file.
      const nested = message.nestedCalls?.calls;
      if (Array.isArray(nested)) invoke('nested', nested, caller?.line ?? line, record.timestamp);
      // The usage of the model calls the tool made itself, such as a script's
      // classifier and image calls. Pi keeps it out of the replies' usage, and
      // the result does not say which models they were.
      if (message.usage != null) take({ usage: message.usage, model: null, time, stamp, id, line, aggregate: true });
      continue;
    }
    if (message.role !== 'assistant') continue;
    current = text(message.model) ?? current;
    invoke('tool', invocations(message.content), line, record.timestamp);
    if (message.usage != null) take({ usage: message.usage, model: message.model, time, stamp, id, line });
  }
  if (line >= 0 && !session.header && !known) diagnostics.unsupportedLogFiles++;
  // A call with no time of its own takes the nearest earlier time in the file,
  // then the nearest later one, then the session's start.
  session.usage = session.usage.filter(row => {
    row.time ??= times.findLast(([at]) => at < row.line)?.[1] ?? times.find(([at]) => at > row.line)?.[1] ?? session.header?.time ?? null;
    if (row.time === null) diagnostics.invalidRecords++;
    row.key = JSON.stringify([row.time, ...shape(row)]);
    return row.time !== null;
  });
  // An oh-my-pi /tan clone marks where the entries it inherited end: in its
  // header, or in older files with a boundary entry. A header mark that names
  // no entry of the file marks nothing.
  const end = session.header?.through ? marked : boundary;
  if (end !== null) session.inherited = session.usage.filter(row => row.line < end).length;
  session.orders = replayOrders(links, session.usage);
  return session;
}

// How many of the fork's first calls are copies of the parent's. Only an
// unbroken run from the start counts, and only calls made before the fork.
function copiedPrefix(child, parent) {
  let longest = 0;
  for (const order of parent.orders) {
    let matched = 0;
    for (const index of order) {
      const theirs = parent.usage[index];
      const ours = child.usage[matched];
      if (!ours || theirs.time > child.header.time || theirs.key !== ours.key) break;
      // A /tan clone zeroes the cost of what it inherits, so there the cost says nothing.
      if (matched >= child.inherited && (theirs.usd ?? 0) !== (ours.usd ?? 0)) break;
      matched++;
    }
    longest = Math.max(longest, matched);
  }
  return longest;
}

// A fork starts as a copy of its parent's history. Work out, per file, how
// many leading calls belong to the parent. Whenever the family tree is unclear
// (no header, a parent that is not in this store, a loop) nothing is dropped.
function copiedCalls(sessions) {
  const byPath = new Map(sessions.map((session, index) => [session.path, index]));
  const byId = new Map();
  sessions.forEach((session, index) => {
    const id = session.header?.id;
    // An id that two files claim identifies neither.
    if (id) byId.set(id, byId.has(id) ? null : index);
  });
  const parents = new Map();
  const unclear = new Set();
  sessions.forEach((session, index) => {
    const header = session.header;
    if (!header || header.time === null || header.parent === null) { unclear.add(index); return; }
    if (header.parent === undefined) return;
    // Pi names the parent by file path, oh-my-pi by session id.
    const named = isAbsolute(header.parent) || /[\\/]/.test(header.parent) ? undefined : byId.get(header.parent);
    const parent = byPath.get(resolve(dirname(session.path), header.parent)) ?? named;
    if (parent == null || parent === index) unclear.add(index);
    else parents.set(index, parent);
  });
  const clear = index => {
    const seen = new Set();
    for (let at = index; ; at = parents.get(at)) {
      if (unclear.has(at) || seen.has(at)) return false;
      if (!parents.has(at)) return true;
      seen.add(at);
    }
  };
  const copied = new Map();
  for (const [index, parent] of parents) {
    if (clear(index) && sessions[index].orders && sessions[parent].orders) {
      copied.set(index, { parent, calls: copiedPrefix(sessions[index], sessions[parent]) });
    }
  }
  return copied;
}

// A call that has only a total takes the token mix of the calls before it in
// its file, else is all input. Calls written later never change its split, so
// an export taken part-way through a session holds the same row as a later one.
function splitTotals(sessions) {
  for (const session of sessions) {
    const mix = zero();
    for (const row of [...session.usage].sort((a, b) => a.line - b.line)) {
      if (!row.only) add(mix, row.tokens);
      else row.tokens = divide(row.only, total(mix) > 0 ? mix : { ...zero(), input: 1 });
    }
  }
}

// pi-subagents writes a transcript of every subagent run under
// subagent-artifacts/, whether or not the run keeps a session file. An
// assistant message in it is the very message the run's session file holds,
// when there is one: the same time stamp, model and counts. Only the calls no
// session file holds are kept.
function transcriptCalls(transcripts, sessions) {
  const stamped = new Set(), any = new Set(), unstamped = new Set();
  for (const row of sessions.flatMap(session => session.usage)) {
    const key = JSON.stringify(shape(row));
    any.add(key);
    if (row.stamp === null) unstamped.add(key);
    else stamped.add(JSON.stringify([row.stamp, key]));
  }
  for (const transcript of transcripts) {
    transcript.usage = transcript.usage.filter(row => {
      const key = JSON.stringify(shape(row));
      return !(unstamped.has(key) || (row.stamp === null ? any.has(key) : stamped.has(JSON.stringify([row.stamp, key]))));
    });
  }
}

function addCall(out, agent, id, row) {
  if (!total(row.tokens)) return;
  // Pi writes zero for a model it has no price for, and a /tan clone zeroes
  // what it inherits. Neither is what the call cost, so a zero is left to the estimate.
  const priced = row.usd > 0;
  addUsage(out, { agent, session: id, identity: row.id ? [id, 'entry', row.id] : [id, 'call', row.time, row.written],
    model: bareModel(row.model ?? 'unknown'), time: row.time, tokens: row.tokens },
  { ...(row.aggregate ? { aggregate: true } : {}), ...(priced ? { recordedUsd: row.usd } : {}) });
}

// <project>/<time>_<session>.jsonl, with subagent runs and /tan clones in
// folders beneath. The same reader serves oh-my-pi under its own agent id.
export async function scanPi(root, out, agent = 'pi') {
  const sessions = [], transcripts = [];
  // MCP tool name -> server, learned from results, for calls that never got one.
  const servers = new Map();
  for await (const path of files(root, out.diagnostics, name => name.endsWith('.jsonl'), 16)) {
    const parts = relative(root, path).split(sep);
    if (parts.includes('subagent-artifacts')) transcripts.push(await readSession(path, false, servers, out));
    // Deeper files are subagent runs and clones, where a "user" may be another model: no thank-yous from those.
    // Their tool calls are made nowhere else, so those count like their tokens do.
    else sessions.push(await readSession(path, parts.length <= 2, servers, out));
  }
  transcriptCalls(transcripts, sessions);
  splitTotals([...sessions, ...transcripts]);
  const copied = copiedCalls(sessions);
  sessions.forEach((session, index) => {
    const stem = basename(session.path, '.jsonl');
    const id = session.header?.id ?? stem.slice(stem.indexOf('_') + 1);
    const fork = copied.get(index);
    const skipped = fork?.calls ?? 0;
    session.usage.forEach((row, position) => { if (position >= skipped) addCall(out, agent, id, row); });
    // What was typed or called before the last copied call belongs to the parent,
    // and so does anything else the parent's own file holds.
    const from = skipped ? session.usage[skipped - 1].line : -1;
    const own = row => row.line > from && !(fork && sessions[fork.parent].marks.has(row.mark));
    for (const thanks of session.thanks.filter(own)) {
      for (const kind of thanks.kinds) addActivity(out, { agent, session: id, time: thanks.time, kind, requestId: thanks.id });
    }
    for (const tool of session.tools.filter(own)) {
      addTool(out, { agent, session: id, identity: [id, ...tool.tail], name: tool.name, time: tool.time,
        mcpServer: tool.server ?? servers.get(tool.name) ?? null });
    }
  });
  // A transcript is named by its run, its agent and its place in the run. Its
  // tool calls and messages are left to the session files.
  for (const transcript of transcripts) {
    const id = `subagent-artifacts/${basename(transcript.path, '.jsonl')}`;
    for (const row of transcript.usage) addCall(out, agent, id, row);
  }
}
