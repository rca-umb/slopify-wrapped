import { basename, join } from 'node:path';
import { count } from '../core.js';
import { isGratitude } from '../activity.js';
import { addActivity, addUsage, addTool, children, files, hasId, records } from './io.js';

const atom = true;
const extensionSchema = { value: atom };
const requestSchema = {
  requestId: atom, modelId: atom, timestamp: atom, responseTimestamp: atom,
  agent: { id: atom, extensionId: extensionSchema },
  message: { text: isGratitude }, modeInfo: { permissionLevel: atom },
  variableData: { variables: [{}] },
  result: { metadata: { promptTokens: atom, outputTokens: atom, resolvedModel: atom, modelMessageId: atom,
    toolCallRounds: [{ toolCalls: [{ id: atom, name: atom }], timestamp: atom }] } },
  promptTokens: atom, completionTokens: atom,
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

function consume(session, request, responder, out, transcriptTools) {
  if (!hasId(request?.requestId) || !isCopilot(request, responder, transcriptTools.has(session))) return;
  const agent = 'vscode-copilot';
  const time = request.timestamp ?? request.responseTimestamp;
  const common = { agent, session, time };
  const mode = request.modeInfo?.permissionLevel;
  if (['default', 'autoApprove', 'autopilot'].includes(mode)) addActivity(out, { ...common, kind: 'permission', mode });
  const gratitudeId = request.message?.text === true && !request.variableData?.variables?.length
    ? addActivity(out, { ...common, kind: 'gratitude', requestId: request.requestId }) : undefined;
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
  // Current whole-turn model totals take precedence over the older single-pair fallback.
  const hasTotals = (request.modelTotals?.length ?? 0) > 0;
  const fallback = meta?.promptTokens != null && meta?.outputTokens != null
    ? { inputTokens: meta.promptTokens, outputTokens: meta.outputTokens } : {
      inputTokens: request.promptTokens, outputTokens: request.completionTokens,
    };
  const rows = hasTotals ? request.modelTotals : [{ ...fallback, model: meta?.resolvedModel ?? request.modelId }];
  for (const [i, row] of rows.entries()) {
    if (row?.inputTokens == null || row.outputTokens == null) continue;
    try {
      const cached = count(row.cachedTokens);
      const tokens = { input: count(count(row.inputTokens) - cached), cacheRead: cached,
        cacheWrite: 0, output: count(row.outputTokens) };
      addUsage(out, { ...common, identity: [session, request.requestId, row.model ?? 'unknown'], model: row.model, tokens },
        { serviceTier: 'unknown', ...(i === 0 && gratitudeId ? { gratitudeId } : {}) });
    } catch { out.diagnostics.invalidRecords++; }
  }
}

export async function scanVsCode(root, out) {
  const transcriptDirs = [];
  const directories = basename(root) === 'chatSessions' ? [root] : [];
  if (!directories.length) {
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
        addTool(out, { agent: 'vscode-copilot', session, time, identity: [session, id], name: record.data.toolName,
          mcpServer: record.data.mcpConfigServerName ?? record.data.mcpServerName });
        if (out.toolEvents.length > before) transcriptTools.add(session);
      }
    }
  }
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
      for (const req of state?.requests ?? []) consume(session, req, state.responderUsername, out, transcriptTools);
    }
  }
}
