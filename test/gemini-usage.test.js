import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanExtraAgents } from '../src/extra-agents/index.js';
import { hash } from '../src/core.js';

const time = '2026-03-20T10:01:02.000Z';
const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-gemini-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(root, name, data) {
  await mkdir(dirname(join(root, name)), { recursive: true });
  await writeFile(join(root, name), Array.isArray(data) ? data.map(x => JSON.stringify(x)).join('\n') : JSON.stringify(data));
}
async function scan(options) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const result = await scanExtraAgents({ machineId: 'local-machine', vscodeDirs: [], geminiDirs: [], opencodeDirs: [],
    antigravityDirs: [], grokDirs: [], home: '/nonexistent-slopify-home', env: {}, diagnostics, ...options });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(privateText));
  return { ...result, diagnostics };
}
const reply = (id, tokens) => ({ type: 'gemini', model: 'gemini-2.5-pro', ...(id ? { id } : {}), timestamp: time, content: privateText, tokens });

test('Gemini reads a malformed or missing count as zero and a cache larger than the input as its own bucket', async t => {
  const root = await tree(t);
  await put(root, 'project/chats/session-a.json', { sessionId: 'a', messages: [
    reply('g1', { input: null, output: 6, cached: 0 }),
    reply('g2', { input: 40, output: 'x', thoughts: 3 }),
    // A legacy recording kept uncached input, and no total says so.
    reply('g3', { input: 10, cached: 90, output: 2 }),
    reply('g4', { input: 0, output: 0 }),
  ] });
  const { events, diagnostics } = await scan({ geminiDirs: [root] });
  // The scan drops rows that sum to zero.
  assert.deepEqual(events.map(event => event.tokens).filter(tokens => Object.values(tokens).some(Boolean)).sort((a, b) => a.input - b.input || a.output - b.output), [
    { input: 0, cacheRead: 0, cacheWrite: 0, output: 6 },
    { input: 10, cacheRead: 90, cacheWrite: 0, output: 2 },
    { input: 40, cacheRead: 0, cacheWrite: 0, output: 3 },
  ]);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Gemini names a session by its file and a message by its place when either has no ID', async t => {
  const root = await tree(t);
  const user = { type: 'user', timestamp: time, content: 'thanks' };
  // Lines, then a rewrite of the whole list: the messages without IDs line up by position.
  // A file in chats/ that is not a chat recording at all.
  await put(root, 'project/chats/settings.json', { theme: 'dark', note: privateText });
  await put(root, 'project/chats/session-nameless.jsonl', [{ projectHash: 'synthetic' }, user, reply(null, { input: 5, output: 1 }),
    { $set: { messages: [user, reply(null, { input: 5, output: 1 }), reply(null, { input: 7, output: 2 })] } }]);
  const { events, activityEvents, diagnostics } = await scan({ geminiDirs: [root] });
  assert.deepEqual(events.map(event => event.tokens.input).sort(), [5, 7]);
  assert.ok(events.every(event => event.sessionId === hash('gemini-cli', 'session-nameless')));
  // A typed turn without an ID cannot be told from its copies, so it is not counted as a thank-you.
  assert.deepEqual(activityEvents, []);
  assert.equal(diagnostics.unsupportedLogFiles, 1);
});
