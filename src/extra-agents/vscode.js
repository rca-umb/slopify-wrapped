import { basename, join } from 'node:path';
import { TOKEN_KEYS } from '../core.js';
import { manners } from '../activity.js';
import { addActivity, addUsage, addTool, children, files, hasId, records } from './io.js';

// The size of a Copilot call when no call on the machine has a token figure.
// Agent mode sends its instructions and every tool's schema with each call:
// 16 recorded calls on one developer's machine averaged 25,140 prompt and
// 1,845 output tokens, and most single-round prompts ran 15,000 to 32,000.
export const TYPICAL_COPILOT_CALL = { input: 25_000, output: 1_800 };

// Stable, Insiders and VSCodium keep chats in the same layout under their own
// folder. A window with no folder open keeps its chats in global storage.
export const vscodeStores = base => ['Code', 'Code - Insiders', 'VSCodium'].flatMap(app => [
  join(base, app, 'User', 'workspaceStorage'), join(base, app, 'User', 'globalStorage', 'emptyWindowChatSessions')]);

const atom = true;
const extensionSchema = { value: atom };
const usageSchema = { prompt_tokens: atom, completion_tokens: atom, prompt_tokens_details: { cached_tokens: atom } };
const requestSchema = {
  requestId: atom, modelId: atom, timestamp: atom, responseTimestamp: atom,
  agent: { id: atom, extensionId: extensionSchema },
  message: { text: manners }, modeInfo: { permissionLevel: atom },
  result: { metadata: { promptTokens: atom, outputTokens: atom, resolvedModel: atom, modelMessageId: atom,
    toolCallRounds: [{ id: atom, modelId: atom, phaseModelId: atom, toolCalls: [{ id: atom, name: atom }], timestamp: atom }],
    summaries: [{ toolCallRoundId: atom, model: atom, usage: usageSchema }],
    summary: { toolCallRoundId: atom, model: atom, usage: usageSchema } } },
  promptTokens: atom, completionTokens: atom, lastCallCompletionTokens: atom,
  modelTotals: [{ model: atom, inputTokens: atom, cachedTokens: atom, outputTokens: atom }],
  response: [{ kind: atom, toolId: atom, toolCallId: atom }],
};
const schema = { sessionId: atom, responderUsername: atom, requests: [requestSchema] };

// The mutation journal can contain entire chats. Retain only the projected state.
// Array positions are meaningful even when a response part contains no usage.
function project(value, shape) {
  if (typeof shape === 'function') return shape(value);
  if (shape === extensionSchema && hasId(value)) return { value };
  if (shape === atom) return ['number', 'string'].includes(typeof value) ? value : undefined;
  if (Array.isArray(shape)) return Array.isArray(value) ? value.map(item => project(item, shape[0])) : [];
  const result = Object.create(null);
  if (value && typeof value === 'object') {
    for (const key of Object.keys(shape)) if (Object.hasOwn(value, key)) result[key] = project(value[key], shape[key]);
  }
  return result;
}

function fieldShape(shape, key) {
  if (Array.isArray(shape)) return Number.isSafeInteger(key) && key >= 0 ? shape[0] : undefined;
  return typeof shape === 'object' && typeof key === 'string' && Object.hasOwn(shape, key) ? shape[key] : undefined;
}

function apply(state, entry) {
  if (entry?.kind === 0) return project(entry.v, schema);
  if (!(state && Array.isArray(entry?.k) && entry.k.length)) return state;
  let parent = state;
  let shape = schema;
  for (let i = 0; i < entry.k.length; i++) {
    const key = entry.k[i];
    shape = fieldShape(shape, key);
    if (!shape || !parent || (Array.isArray(parent) && key >= parent.length)) return state;
    if (i < entry.k.length - 1) { parent = parent[key]; continue; }
    if (entry.kind === 1) parent[key] = project(entry.v, shape);
    if (entry.kind === 3) delete parent[key];
    if (entry.kind === 2 && Array.isArray(shape)) {
      const array = parent[key] ??= [];
      if (entry.i !== undefined) {
        if (!Number.isSafeInteger(entry.i) || entry.i < 0 || entry.i > array.length) return state;
        array.length = entry.i;
      }
      if (Array.isArray(entry.v)) for (const item of entry.v) array.push(project(item, shape[0]));
    }
  }
  return state;
}

function isCopilot(request, responder, transcript) {
  const extension = request.agent?.extensionId?.value;
  if (hasId(extension)) return /^github\.copilot(?:-chat)?$/i.test(extension);
  return /^github\.copilot(?:[.-]|$)/i.test(request.agent?.id ?? '')
    || /^copilot\//i.test(request.modelId ?? '') || /^GitHub Copilot$/i.test(responder ?? '')
    || hasId(request.result?.metadata?.modelMessageId) || transcript;
}

const agent = 'vscode-copilot';
const figure = value => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);
// The picker's ID carries a vendor prefix (copilot/gpt-5); the model is what follows it.
const modelOf = name => (typeof name === 'string' ? name.replace(/^copilot\//i, '') : undefined);
// Rounds name the model bare (gpt-5.4), the result with its release date (gpt-5.4-2026-03-05).
const family = model => model?.replace(/-\d{4}-\d{2}-\d{2}$/, '') ?? '';
// OpenAI-style prompt counts include the cached part. A cache larger than the
// prompt means this record counts them apart.
function promptTokens(prompt, cached, output) {
  const [all, read] = [figure(prompt) ?? 0, figure(cached) ?? 0];
  return { input: read <= all ? all - read : all, cacheRead: read, cacheWrite: 0, output: figure(output) ?? 0 };
}

// Every model call a request made. Copilot's tool-calling loop makes one call
// per tool-call round. The result's promptTokens/outputTokens pair (and the
// request's promptTokens) is the latest call's usage; the request's
// completionTokens is the output of all its calls added up. Fields left
// undefined have no figure and are estimated once every request is read.
function modelCalls(session, request) {
  const meta = request.result?.metadata;
  const model = modelOf(meta?.resolvedModel ?? request.modelId);
  const rounds = meta?.toolCallRounds ?? [];
  const prompt = figure(meta?.promptTokens) ?? figure(request.promptTokens);
  let last = figure(meta?.outputTokens) ?? figure(request.lastCallCompletionTokens);
  const whole = figure(request.completionTokens);
  const n = rounds.length || ((prompt ?? last ?? whole) === undefined ? 0 : 1);
  if (n === 1 && whole !== undefined) last = Math.max(last ?? 0, whole);
  // Output not owed to the latest call belongs to the others, split evenly.
  // A total no larger than the latest call's says nothing about the others.
  const shared = last === undefined ? n : n - 1;
  const rest = shared && whole !== undefined && !(whole <= last) ? whole - (last ?? 0) : undefined;
  // A round without a time of its own took place after the one before it.
  let time = request.timestamp ?? request.responseTimestamp;
  const times = rounds.map(round => (time = (figure(round?.timestamp) > 0 ? round.timestamp : time)));
  const first = times.find(at => at !== undefined);
  // A call is named by its place in the request: the request's output so far is
  // written before its rounds are, and counts as the first call until they are.
  return Array.from({ length: n }, (_, i) => {
    const round = rounds[i], latest = i === n - 1;
    const output = latest && last !== undefined ? last
      : rest === undefined ? undefined : Math.floor(rest / shared) + (i < rest % shared ? 1 : 0);
    return { session, identity: [session, request.requestId, 'call', i],
      model: modelOf(round?.modelId ?? round?.phaseModelId) ?? model, time: times[i] ?? first ?? time,
      input: latest ? prompt : undefined, output, recorded: latest && last !== undefined };
  });
}

function consume(session, request, responder, out, transcriptTools, calls) {
  if (!hasId(request?.requestId) || !isCopilot(request, responder, transcriptTools.has(session))) return;
  const time = request.timestamp ?? request.responseTimestamp;
  const common = { agent, session, time };
  const mode = request.modeInfo?.permissionLevel;
  if (['default', 'autoApprove', 'autopilot'].includes(mode)) addActivity(out, { ...common, kind: 'permission', mode });
  for (const kind of request.message?.text ?? []) addActivity(out, { ...common, kind, requestId: request.requestId });
  const meta = request.result?.metadata;
  // A workspace transcript records actual execution starts. Use request tool data
  // when the session has no transcript tool events.
  if (!transcriptTools.has(session)) {
    for (const part of request.response ?? []) {
      if (part?.kind !== 'toolInvocationSerialized' || !hasId(part.toolCallId) || !hasId(part.toolId)) continue;
      addTool(out, { ...common, identity: [session, part.toolCallId], name: part.toolId });
    }
    for (const round of meta?.toolCallRounds ?? []) {
      for (const call of round?.toolCalls ?? []) {
        if (!hasId(call?.id) || !hasId(call.name)) continue;
        addTool(out, { ...common, time: round.timestamp ?? time, identity: [session, call.id], name: call.name });
      }
    }
  }
  const mine = modelCalls(session, request);
  calls.push(...mine);
  // Whole-turn totals per model are complete. They replace the figures of their
  // model's calls, split evenly, so the calls keep their ids when the totals
  // arrive. A model no call names is a row of its own, and holds the calls no
  // total names.
  if (request.modelTotals?.length) {
    for (const call of mine) call.tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    for (const row of request.modelTotals) {
      const tokens = promptTokens(row?.inputTokens, row?.cachedTokens, row?.outputTokens);
      const named = mine.filter(call => family(call.model) === family(modelOf(row?.model)));
      if (!named.length) {
        addUsage(out, { ...common, identity: [session, request.requestId, row?.model ?? 'unknown'], model: row?.model, tokens });
      }
      named.forEach((call, i) => {
        for (const kind of TOKEN_KEYS) call.tokens[kind] += Math.floor(tokens[kind] / named.length) + (i < tokens[kind] % named.length ? 1 : 0);
      });
    }
    return;
  }
  // Compacting a long chat is a call of its own, outside the rounds. One
  // compaction can be listed on more than one request: it is known by its round,
  // or else by its model and counts as written.
  for (const summary of [...meta?.summaries ?? [], meta?.summary]) {
    const usage = summary?.usage;
    if (!usage) continue;
    const round = meta.toolCallRounds?.find(item => hasId(item?.id) && item.id === summary.toolCallRoundId);
    addUsage(out, { ...common, time: figure(round?.timestamp) > 0 ? round.timestamp : time,
      identity: [session, 'summary', ...hasId(summary.toolCallRoundId) ? [summary.toolCallRoundId]
        : [summary.model, usage.prompt_tokens, usage.prompt_tokens_details?.cached_tokens, usage.completion_tokens]],
      model: modelOf(summary.model ?? meta.resolvedModel ?? request.modelId),
      tokens: promptTokens(usage.prompt_tokens, usage.prompt_tokens_details?.cached_tokens, usage.completion_tokens) });
  }
}

// Calls with no figure take the average recorded call of the same model, then
// of every model, then TYPICAL_COPILOT_CALL.
function addCalls(out, calls) {
  const samples = new Map(), all = { input: [], output: [] };
  const seen = new Set();
  for (const call of calls) {
    const key = JSON.stringify(call.identity);
    if (call.tokens || seen.has(key)) continue;
    seen.add(key);
    const mine = samples.get(family(call.model)) ?? { input: [], output: [] };
    samples.set(family(call.model), mine);
    if (call.input !== undefined) mine.input.push(call.input), all.input.push(call.input);
    if (call.recorded) mine.output.push(call.output), all.output.push(call.output);
  }
  const mean = list => Math.round(list.reduce((sum, value) => sum + value, 0) / list.length);
  const typical = (model, kind) => {
    const list = [samples.get(family(model))?.[kind], all[kind]].find(values => values?.length);
    return list ? mean(list) : TYPICAL_COPILOT_CALL[kind];
  };
  // A copy of the chat that has the request's whole-turn totals is its record.
  const totalled = new Set(calls.filter(call => call.tokens).map(call => JSON.stringify(call.identity)));
  for (const call of calls) {
    if (!call.tokens && totalled.has(JSON.stringify(call.identity))) continue;
    const tokens = call.tokens ?? { input: call.input ?? typical(call.model, 'input'), cacheRead: 0, cacheWrite: 0,
      output: call.output ?? typical(call.model, 'output') };
    addUsage(out, { agent, session: call.session, identity: call.identity, model: call.model, time: call.time, tokens });
  }
}

// Every store is read before any estimate is made, so calls with no figure are
// measured against all the recorded ones.
export async function scanVsCode(roots, out) {
  const transcriptDirs = [], directories = [];
  for (const root of new Set([roots].flat())) {
    // A chatSessions or emptyWindowChatSessions folder holds the chats themselves.
    if (/chatSessions$/i.test(basename(root))) { directories.push(root); continue; }
    for (const workspace of await children(root, out.diagnostics)) {
      if (workspace.isDirectory()) {
        directories.push(join(root, workspace.name, 'chatSessions'));
        for (const item of await children(join(root, workspace.name), out.diagnostics)) {
          if (item.isDirectory() && item.name.toLowerCase() === 'github.copilot-chat') {
            transcriptDirs.push(join(root, workspace.name, item.name, 'transcripts'));
          }
        }
      }
    }
  }
  const transcriptTools = new Set();
  const sessionName = path => basename(path).replace(/\.jsonl?(?:\.(?:gz|zst|zstd))?$/, '');
  for (const dir of transcriptDirs) {
    for await (const path of files(dir, out.diagnostics, name => /\.jsonl(?:\.(?:gz|zst|zstd))?$/.test(name))) {
      const session = sessionName(path);
      let ordinal = 0;
      for await (const record of records(path, out.diagnostics)) {
        if (record?.type !== 'tool.execution_start' || !hasId(record.data?.toolName) || record.checkpoint === true) continue;
        const time = record.occurredAt ?? record.timestamp;
        const id = record.data.toolCallId ?? record.id ?? ['start', ordinal++, time];
        const before = out.toolEvents.length;
        addTool(out, { agent, session, time, identity: [session, id], name: record.data.toolName,
          mcpServer: record.data.mcpConfigServerName ?? record.data.mcpServerName });
        if (out.toolEvents.length > before) transcriptTools.add(session);
      }
    }
  }
  const calls = [];
  for (const dir of directories) {
    for await (const path of files(dir, out.diagnostics, name => /\.jsonl(?:\.(?:gz|zst|zstd))?$|\.json$/.test(name))) {
      let state;
      let parsed = false, recognized = false;
      for await (const record of records(path, out.diagnostics)) {
        parsed = true;
        recognized ||= Array.isArray(record?.requests) || (record?.kind === 0 && Array.isArray(record.v?.requests));
        state = path.endsWith('.json') ? project(record, schema) : apply(state, record);
      }
      if (parsed && !recognized) out.diagnostics.unsupportedLogFiles++;
      const session = state?.sessionId ?? sessionName(path);
      for (const req of state?.requests ?? []) consume(session, req, state.responderUsername, out, transcriptTools, calls);
    }
  }
  addCalls(out, calls);
}
