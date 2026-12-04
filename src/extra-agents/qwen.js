import { basename, join } from 'node:path';
import { addUsage, bareModel, children, files, records } from './io.js';

const isChat = name => name.endsWith('.jsonl');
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

// Returns whether the line is a Qwen chat record at all.
function consume(record, fallbackSession, out) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const type = text(record.type);
  if (!type) return false;
  const usage = record.usageMetadata;
  if (type !== 'assistant' || usage == null) return true;
  if (typeof usage !== 'object' || Array.isArray(usage)) { out.diagnostics.invalidRecords++; return true; }
  const { input, cacheRead, output, thinking, rest } = qwenUsage(usage);
  const tokens = { input, cacheRead, cacheWrite: 0, output: output + thinking };
  // Tokens the total reports but no count explains cannot be placed in a bucket.
  if (!input && !cacheRead && !tokens.output) return true;
  const session = text(record.sessionId) ?? fallbackSession;
  // Only a written time counts: a number, or no time at all, is rejected by addUsage.
  const time = text(record.timestamp);
  // Records have no ID that the reference reads. An archived session is a copy
  // of the live file, so the same moment with the same counts is the same request.
  addUsage(out, { agent: 'qwen-code', session, identity: [session, time, input, output, cacheRead, rest],
    model: bareModel(text(record.model) ?? 'unknown'), time, tokens });
  return true;
}

// QWEN_DATA_DIR replaces the default and may list several folders, comma-separated.
export function qwenRoots(home, env = {}) {
  const configured = (env.QWEN_DATA_DIR ?? '').split(',').map(path => path.trim()).filter(Boolean)
    .map(path => path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path);
  return configured.length ? [...new Set(configured)] : [join(home, '.qwen')];
}

// projects/<project>/chats/<session>.jsonl, and chats/archive/ once Qwen Code
// has archived the session. Deeper or differently named folders are not chats.
export async function scanQwen(root, out) {
  const base = join(root, 'projects');
  for (const project of await children(base, out.diagnostics)) {
    if (!project.isDirectory()) continue;
    const chats = join(base, project.name, 'chats');
    for (const dir of [chats, join(chats, 'archive')]) {
      for await (const path of files(dir, out.diagnostics, isChat)) {
        // A record without a session ID belongs to its file, wherever the file sits.
        const fallback = `${project.name}-${basename(path, '.jsonl')}`;
        let parsed = false;
        let known = false;
        for await (const record of records(path, out.diagnostics)) {
          parsed = true;
          if (consume(record, fallback, out)) known = true;
        }
        if (parsed && !known) out.diagnostics.unsupportedLogFiles++;
      }
    }
  }
}
