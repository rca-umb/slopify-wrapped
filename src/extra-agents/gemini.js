import { basename, join } from 'node:path';
import { count } from '../core.js';
import { manners } from '../activity.js';
import { pricingFields } from '../pricing.js';
import { addActivity, addTool, addUsage, children, files, hasId, records } from './io.js';

const isSession = name => /\.(?:json|jsonl(?:\.(?:gz|zst|zstd))?)$/.test(name);

// A malformed count reads as zero, so the rest of the message still counts.
const amount = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function consumeMessage(message, session, out, turns) {
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
  // A message with no ID is known by its time and its counts as written, and by
  // its place among the messages that share both; one without a time, by its
  // place among those. A rewrite of the list starts those counts again, so its
  // copies line up even when it leaves out messages a rewind removed.
  const id = hasId(message.id) ? message.id : null;
  const key = typeof message.timestamp === 'string' ? JSON.stringify([message.timestamp, message.tokens ?? null]) : 'undated';
  const nth = turns.places.get(key) ?? 0;
  turns.places.set(key, nth + 1);
  const identity = id ? [session, id] : [session, 'at', key, nth];
  const common = { agent: 'gemini-cli', session, time: message.timestamp };
  if (['user', 'gemini'].includes(message.type)) turns.chat = true;
  if (message.type === 'user') {
    if (turns.automated || !id) return;
    if (turns.seen.has(id)) return;
    turns.seen.add(id);
    const content = message.content;
    // Attached files and images are parts without text; only typed words are read.
    const text = Array.isArray(content) ? content.filter(part => typeof part?.text === 'string').map(part => part.text).join(' ') : content;
    for (const kind of manners(text)) addActivity(out, { ...common, kind, requestId: id });
    return;
  }
  if (message.type !== 'gemini') return;
  if (Array.isArray(message.toolCalls)) {
    for (const tool of message.toolCalls) {
      if (!hasId(tool?.id) || !hasId(tool.name)) continue;
      addTool(out, { ...common, time: tool.timestamp ?? message.timestamp, name: tool.name, identity: [session, tool.id] });
    }
  }
  const usage = message.tokens;
  if (!usage || typeof usage !== 'object') return;
  try {
    const input = amount(usage.input);
    const cacheRead = amount(usage.cached);
    const tool = amount(usage.tool);
    const output = count(amount(usage.output) + amount(usage.thoughts));
    const inclusive = input + tool + output;
    // Some older recordings stored uncached input; the declared total says so,
    // and so does a cache count larger than the input it would sit inside.
    const separateCache = cacheRead > 0 && (usage.total === inclusive + cacheRead || cacheRead > input);
    const uncached = count(input - (separateCache ? 0 : cacheRead) + tool);
    addUsage(out, { ...common, identity, model: message.model,
      tokens: { input: uncached, cacheRead, cacheWrite: 0, output } },
    pricingFields(common.agent, usage, message));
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
      // A file that names no session is a session of its own.
      let session = basename(path).replace(/\.(?:json|jsonl(?:\.(?:gz|zst|zstd))?)$/, '');
      const turns = { seen: new Set(), automated: false, places: new Map(), chat: false };
      let parsed = false, named = false;
      for await (const record of records(path, out.diagnostics)) {
        parsed = true;
        if (record?.kind === 'subagent') turns.automated = true;
        if (hasId(record?.sessionId)) [session, named] = [record.sessionId, true];
        const messages = record?.messages ?? record?.$set?.messages;
        if (Array.isArray(messages)) {
          turns.places.clear();
          for (const message of messages) consumeMessage(message, session, out, turns);
        } else consumeMessage(record, session, out, turns);
        // Rewind and text/result patches change the displayed conversation, not purchased calls.
      }
      // Neither a session nor a chat message: not a chat recording at all.
      if (parsed && !named && !turns.chat) out.diagnostics.unsupportedLogFiles++;
    }
  }
}
