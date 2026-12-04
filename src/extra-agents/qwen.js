// Log format checked against the agent's own source: https://github.com/QwenLM/qwen-code at b19b4f2.
import { basename, join } from 'node:path';
import { manners } from '../activity.js';
import { addActivity, addTool, addUsage, bareModel, children, files, hasId, records } from './io.js';

const isChat = name => name.endsWith('.jsonl');
const isAgentLog = name => /^agent-.+\.jsonl$/.test(name);
// Qwen writes plain strings; blanks around one are not part of the value.
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
// A count that is not a whole number is treated as one that was never recorded.
const whole = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

// The prompt count is the whole prompt, cache reads included. Whether thinking
// is inside the candidate count depends on the provider behind Qwen Code:
// OpenAI-compatible ones include it, Gemini-style ones record it beside it.
// The recorded total tells the two apart, so thinking is added only as far as
// the total has room left after the prompt and the candidates.
export function qwenUsage(usage) {
  const recordedPrompt = whole(usage.promptTokenCount);
  const prompt = recordedPrompt ?? 0;
  const total = whole(usage.totalTokenCount) ?? 0;
  const thoughts = whole(usage.thoughtsTokenCount) ?? 0;
  const cacheRead = Math.min(whole(usage.cachedContentTokenCount) ?? 0, prompt);
  const hasCandidates = usage.candidatesTokenCount !== undefined;
  let output = 0;
  if (hasCandidates) {
    const candidates = whole(usage.candidatesTokenCount) ?? 0;
    output = total > prompt ? Math.min(candidates, total - prompt) : candidates;
  } else if (recordedPrompt !== null) {
    // Qwen Code's own ledger reads total minus prompt as output with thinking.
    output = Math.max(total - prompt, 0);
  }
  const unexplained = Math.max(total - prompt - output, 0);
  // With no total there is nothing to bound thinking by. It is taken to be
  // inside the candidates when those are recorded, and counted when they are not.
  const alone = !hasCandidates && total === 0;
  const thinking = alone ? thoughts : Math.min(thoughts, unexplained);
  return { input: prompt - cacheRead, cacheRead, output, thinking, rest: alone ? thinking : unexplained };
}

// The words a person typed in this record, or null. Qwen Code's own test for a
// real prompt (services/last-user-prompt-time.ts) is a user record with no
// agent, no sidechain mark and no provenance other than "real_user"; cron
// prompts, notifications, goal turns and agent messages all carry a subtype.
// The typed query is the first text part: file contents pulled in by @ and a
// hook's context follow it as further parts. A message sent while the model was
// working is wrapped for the model, so its own display text is read instead.
function typed(record) {
  if (record.agentId !== undefined || record.isSidechain === true) return null;
  if (record.provenance !== undefined && record.provenance !== 'real_user') return null;
  if (record.subtype !== undefined && record.subtype !== 'mid_turn_user_message') return null;
  const shown = record.systemPayload?.displayText;
  if (record.subtype !== undefined && typeof shown === 'string') return shown;
  const parts = record.message?.parts;
  if (!Array.isArray(parts)) return null;
  return parts.find(part => typeof part?.text === 'string' && part.thought !== true)?.text ?? null;
}

// Returns whether the line is a Qwen chat record at all.
function consume(record, context, out) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const type = text(record.type);
  if (!type) return false;
  // /branch copies a session's records into a new session and marks each copy
  // with where it came from. Qwen Code's own usage reader skips them too.
  if (record.forkedFrom != null) return true;
  const session = text(record.sessionId) ?? context.fallback;
  // Only a written time counts: a number, or no time at all, is rejected.
  const time = text(record.timestamp);
  // Every record is written with a random UUID of its own. Archiving renames
  // the file, so a copy left behind carries the same ones.
  const uuid = text(record.uuid);
  const common = { agent: 'qwen-code', session, time };

  if (type === 'system') {
    // A custom command's prompt is recorded as the next user message.
    const payload = record.systemPayload;
    if (record.subtype === 'slash_command' && payload?.phase === 'invocation') context.expansion = payload.sentToModel === true;
    return true;
  }
  if (type === 'user') {
    const expanded = context.expansion && record.subtype === undefined;
    if (record.subtype === undefined) context.expansion = false;
    const words = context.sidechain || expanded ? null : typed(record);
    for (const kind of manners(words)) addActivity(out, { ...common, kind, requestId: uuid ?? time });
    return true;
  }
  // Tool results are records of their own (type "tool_result") and add nothing.
  if (type !== 'assistant') return true;
  context.expansion = false;

  // One model response is one record; each call it made is a functionCall part.
  // Calls a skill invocation made on the person's behalf are not the model's.
  const parts = record.message?.parts;
  if (Array.isArray(parts) && record.clientInitiatedSkills !== true) {
    parts.forEach((part, index) => {
      const call = part?.functionCall;
      if (!call || typeof call !== 'object') return;
      // Some providers number their calls afresh in every response. Qwen Code
      // now renames a repeated ID, but a record written before it did may not
      // have been, so the record is part of the identity.
      addTool(out, { ...common, name: call.name, identity: [session, uuid ?? time, hasId(call.id) ? call.id : index] });
    });
  }

  const usage = record.usageMetadata;
  // A subagent's rounds carry usage but no model name, so they are not counted.
  if (usage == null || context.sidechain) return true;
  if (typeof usage !== 'object' || Array.isArray(usage)) { out.diagnostics.invalidRecords++; return true; }
  const { input, cacheRead, output, thinking, rest } = qwenUsage(usage);
  const tokens = { input, cacheRead, cacheWrite: 0, output: output + thinking };
  // Tokens the total reports but no count explains cannot be placed in a bucket.
  if (!input && !cacheRead && !tokens.output) return true;
  // A record without a UUID falls back to its moment and counts: an archived
  // session is a copy of the live file, so the same moment with the same
  // counts is the same request.
  addUsage(out, { ...common, identity: uuid ? [session, uuid] : [session, time, input, output, cacheRead, rest],
    model: bareModel(text(record.model) ?? 'unknown'), tokens });
  return true;
}

// QWEN_DATA_DIR replaces the default and may list several folders, comma-separated.
export function qwenRoots(home, env = {}) {
  const configured = (env.QWEN_DATA_DIR ?? '').split(',').map(path => path.trim()).filter(Boolean)
    .map(path => path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path);
  return configured.length ? [...new Set(configured)] : [join(home, '.qwen')];
}

async function scanFile(path, context, out) {
  let parsed = false;
  let known = false;
  for await (const record of records(path, out.diagnostics)) {
    parsed = true;
    if (consume(record, context, out)) known = true;
  }
  if (parsed && !known) out.diagnostics.unsupportedLogFiles++;
}

// projects/<project>/chats/<session>.jsonl, and chats/archive/ once Qwen Code
// has archived the session. Deeper or differently named folders are not chats.
// A subagent writes its own records to subagents/<session>/agent-<id>.jsonl
// under the session that started it; only its tool calls are read.
export async function scanQwen(root, out) {
  const base = join(root, 'projects');
  for (const project of await children(base, out.diagnostics)) {
    if (!project.isDirectory()) continue;
    const chats = join(base, project.name, 'chats');
    for (const dir of [chats, join(chats, 'archive')]) {
      for await (const path of files(dir, out.diagnostics, isChat)) {
        // A record without a session ID belongs to its file, wherever the file sits.
        await scanFile(path, { fallback: `${project.name}-${basename(path, '.jsonl')}` }, out);
      }
    }
    const agents = join(base, project.name, 'subagents');
    for (const session of await children(agents, out.diagnostics)) {
      if (!session.isDirectory()) continue;
      for await (const path of files(join(agents, session.name), out.diagnostics, isAgentLog)) {
        await scanFile(path, { fallback: `${project.name}-${session.name}`, sidechain: true }, out);
      }
    }
  }
}
