import { basename, join } from 'node:path';
import { count } from '../core.js';
import { isGratitude } from '../activity.js';
import { pricingFields } from '../pricing.js';
import { addActivity, addTool, addUsage, children, files, hasId, records } from './io.js';

const isSession = name => /\.(?:json|jsonl(?:\.(?:gz|zst|zstd))?)$/.test(name);

function consumeMessage(message, session, out, turns) {
  if (!hasId(message?.id)) return;
  const common = { agent: 'gemini-cli', session, time: message.timestamp };
  if (message.type === 'user') {
    if (turns.automated) return;
    if (turns.seen.has(message.id)) return;
    turns.seen.add(message.id);
    turns.pending = undefined;
    const content = message.content;
    const text = Array.isArray(content) && content.every(part => part && Object.keys(part).length === 1 && typeof part.text === 'string')
      ? content.map(part => part.text).join(' ') : content;
    if (isGratitude(text)) turns.pending = addActivity(out, { ...common, kind: 'gratitude', requestId: message.id });
    return;
  }
  if (message.type !== 'gemini') return;
  if (!turns.seen.has(message.id)) {
    turns.seen.add(message.id);
    if (turns.pending) turns.replies.set(message.id, turns.pending);
    turns.pending = undefined;
  }
  if (Array.isArray(message.toolCalls)) {
    for (const tool of message.toolCalls) {
      if (!hasId(tool?.id) || !hasId(tool.name)) continue;
      addTool(out, { ...common, time: tool.timestamp ?? message.timestamp, name: tool.name, identity: [session, tool.id] });
    }
  }
  if (!message.tokens) return;
  try {
    const usage = message.tokens;
    if (usage.input == null || usage.output == null) throw new Error('Missing counts');
    const input = count(usage.input);
    const cacheRead = count(usage.cached);
    const tool = count(usage.tool);
    const output = count(count(usage.output) + count(usage.thoughts));
    const inclusive = input + tool + output;
    // Some older recordings stored uncached input; the declared total disambiguates it.
    const separateCache = cacheRead > 0 && usage.total === inclusive + cacheRead;
    const uncached = count(input - (separateCache ? 0 : cacheRead) + tool);
    if (!separateCache && cacheRead > input) throw new Error('Invalid cache count');
    const gratitudeId = turns.replies.get(message.id);
    addUsage(out, { ...common, identity: [session, message.id], model: message.model,
      tokens: { input: uncached, cacheRead, cacheWrite: 0, output } },
    { ...pricingFields(common.agent, usage, message), ...(gratitudeId ? { gratitudeId } : {}) });
  } catch { out.diagnostics.invalidRecords++; }
}

export async function scanGemini(root, out) {
  // Normally tmp/<project>/chats. Accept a single chats directory as an override.
  const directories = basename(root) === 'chats' ? [root] : [];
  if (!directories.length) {
    for (const project of await children(root, out.diagnostics)) {
      if (project.isDirectory()) directories.push(join(root, project.name, 'chats'));
    }
  }
  for (const dir of directories) {
    for await (const path of files(dir, out.diagnostics, isSession, 1)) {
      let session;
      let parsed = false;
      const turns = { seen: new Set(), replies: new Map(), pending: undefined, automated: false };
      for await (const record of records(path, out.diagnostics)) {
        parsed = true;
        if (record?.kind === 'subagent') turns.automated = true;
        if (hasId(record?.sessionId)) session = record.sessionId;
        if (!session) continue;
        const messages = record?.messages ?? record?.$set?.messages;
        if (Array.isArray(messages)) {
          for (const message of messages) consumeMessage(message, session, out, turns);
        } else consumeMessage(record, session, out, turns);
        // Rewind and text/result patches change the displayed conversation, not purchased calls.
      }
      if (parsed && !session) out.diagnostics.unsupportedLogFiles++;
    }
  }
}
