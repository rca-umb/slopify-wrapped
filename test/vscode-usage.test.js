import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanExtraAgents } from '../src/extra-agents/index.js';
import { TYPICAL_COPILOT_CALL } from '../src/extra-agents/vscode.js';

const ms = Date.parse('2026-03-20T10:00:00.000Z');
const at = offset => new Date(ms + offset).toISOString();
const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const others = { geminiDirs: [], opencodeDirs: [], antigravityDirs: [], grokDirs: [], piDirs: [], ohMyPiDirs: [],
  hermesDirs: [], ampDirs: [], clineDirs: [], qwenDirs: [], kimiDirs: [], openClawDirs: [], deepSeekDirs: [] };

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-vscode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(root, name, data) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Array.isArray(data) ? data.map(x => JSON.stringify(x)).join('\n') : JSON.stringify(data));
}
async function scan(options) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const result = await scanExtraAgents({ machineId: 'local-machine', home: '/nonexistent-slopify-home', env: {},
    diagnostics, ...others, ...options });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(privateText));
  assert.equal(diagnostics.invalidRecords, 0);
  return result.events;
}
const round = (id, offset, extra = {}) => ({ id, timestamp: offset === undefined ? undefined : ms + offset,
  response: privateText, toolCalls: [{ id: `${id}-tool`, name: 'read_file', arguments: privateText }], ...extra });
const request = (requestId, rounds, metadata = {}, extra = {}) => ({ requestId, modelId: 'copilot/gpt-5', timestamp: ms,
  message: { text: privateText }, result: { metadata: { resolvedModel: 'gpt-5-2025-08-07', toolCallRounds: rounds, ...metadata } },
  ...extra });
const tokens = events => events.map(event => [event.tokens.input, event.tokens.output]);

test('VS Code counts one row per model call, estimating the calls with no figure', async t => {
  const root = await tree(t);
  await put(root, 'w/chatSessions/one.json', { sessionId: 'one', requests: [
    // The pair is the latest call's; completionTokens is every call's output.
    request('r1', [round('a', 0), round('b', 1000), round('c')], { promptTokens: 900, outputTokens: 30 }, { completionTokens: 90 }),
    request('r2', [round('d', 5000, { modelId: 'gpt-5' })], { promptTokens: 300, outputTokens: 10 }, { completionTokens: 10 }),
  ] });
  await put(root, 'w/chatSessions/two.json', { sessionId: 'two', requests: [
    request('r3', [round('e', 9000), round('f', 9500)], { resolvedModel: undefined }, { modelId: 'copilot/other-model' }),
  ] });
  const events = await scan({ vscodeDirs: [root] });
  const first = events.filter(e => e.timestamp < at(5000));
  assert.equal(events.length, 6);
  // Same model's average recorded input, (900 + 300) / 2. The output after the
  // latest call's 30 is split evenly over the other calls.
  assert.deepEqual(tokens(first), [[600, 30], [600, 30], [900, 30]]);
  // A round without its own time took place after the one before it.
  assert.deepEqual(first.map(e => e.timestamp), [at(0), at(1000), at(1000)]);
  // No call of this model has a figure: the average of every recorded call.
  assert.deepEqual(tokens(events.filter(e => e.model === 'other-model')), [[600, 20], [600, 20]]);
  assert.equal(events.find(e => e.timestamp === at(5000)).model, 'gpt-5');
  assert.ok(events.every(e => e.agent === 'vscode-copilot' && !e.aggregate && e.tokens.cacheRead === 0));
  const again = await scan({ vscodeDirs: [root] });
  assert.deepEqual(again.map(e => [e.id, e.tokens]), events.map(e => [e.id, e.tokens]));
  assert.equal(new Set(events.map(e => e.id)).size, 6);
});

test('VS Code counts calls at a typical size when no call on the machine has a figure', async t => {
  const root = await tree(t);
  await put(root, 'w/chatSessions/s.json', { requests: [request('r', [round('a', 0), round('b', 10)])] });
  const events = await scan({ vscodeDirs: [root] });
  assert.deepEqual(tokens(events), [[TYPICAL_COPILOT_CALL.input, TYPICAL_COPILOT_CALL.output],
    [TYPICAL_COPILOT_CALL.input, TYPICAL_COPILOT_CALL.output]]);
});

test('VS Code estimates the other calls when the output total is only the latest call', async t => {
  const root = await tree(t);
  await put(root, 'w/chatSessions/s.json', { requests: [
    request('r', [round('a', 0), round('b', 10)], { promptTokens: 800, outputTokens: 40 }, { completionTokens: 40 })] });
  assert.deepEqual(tokens(await scan({ vscodeDirs: [root] })), [[800, 40], [800, 40]]);
});

test('VS Code counts the calls of a request that ended in an error', async t => {
  const root = await tree(t);
  // A cancelled request keeps its rounds and its output so far, but no latest-call pair.
  await put(root, 'w/chatSessions/s.json', { requests: [{ requestId: 'r', modelId: 'copilot/gpt-5', timestamp: ms, completionTokens: 7,
    result: { errorDetails: { code: 'canceled', message: privateText },
      metadata: { toolCallRounds: [round('a', 0), { id: 'b', timestamp: ms + 10, response: '', toolCalls: [] }] } } }] });
  const events = await scan({ vscodeDirs: [root] });
  assert.deepEqual(tokens(events), [[TYPICAL_COPILOT_CALL.input, 4], [TYPICAL_COPILOT_CALL.input, 3]]);
  assert.equal(events[0].model, 'gpt-5');
});

test('VS Code takes whole-turn model totals as complete, with oversized caches as their own bucket', async t => {
  const root = await tree(t);
  await put(root, 'w/chatSessions/s.json', { requests: [request('r', [round('a', 0), round('b', 10)],
    { promptTokens: 900, outputTokens: 30 }, { completionTokens: 90, modelTotals: [
      { model: 'gpt-5', inputTokens: 100, cachedTokens: 40, outputTokens: 5 },
      { model: 'gpt-5-mini', inputTokens: 10, cachedTokens: 50, outputTokens: 1 },
    ] })] });
  const events = await scan({ vscodeDirs: [root] });
  assert.deepEqual(events.map(e => [e.model, e.tokens]).sort(), [
    ['gpt-5', { input: 60, cacheRead: 40, cacheWrite: 0, output: 5 }],
    ['gpt-5-mini', { input: 10, cacheRead: 50, cacheWrite: 0, output: 1 }],
  ]);
});

test('VS Code counts a compaction call once, however many requests list it', async t => {
  const root = await tree(t);
  const summary = { toolCallRoundId: 'a', text: privateText, model: 'gpt-5-mini',
    usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 200 } } };
  await put(root, 'w/chatSessions/s.json', { requests: [
    request('r1', [round('a', 0)], { promptTokens: 400, outputTokens: 20, summaries: [summary] }),
    request('r2', [round('b', 100)], { promptTokens: 500, outputTokens: 10, summaries: [{ ...summary }] }, { timestamp: ms + 50 }),
  ] });
  const events = await scan({ vscodeDirs: [root] });
  const compaction = events.filter(e => e.model === 'gpt-5-mini');
  assert.deepEqual(compaction.map(e => [e.timestamp, e.tokens]), [[at(0), { input: 800, cacheRead: 200, cacheWrite: 0, output: 50 }]]);
  assert.deepEqual(tokens(events.filter(e => e.model !== 'gpt-5-mini')), [[400, 20], [500, 10]]);
});

test('VS Code reads empty-window chats and the Insiders and VSCodium folders by default', async t => {
  const root = await tree(t);
  const base = process.platform === 'darwin' ? join(root, 'Library', 'Application Support')
    : process.platform === 'win32' ? join(root, 'AppData', 'Roaming') : join(root, '.config');
  const chat = id => ({ sessionId: id, requests: [request(id, [round(id, 0)], { promptTokens: 100, outputTokens: 1 })] });
  await put(base, 'Code/User/globalStorage/emptyWindowChatSessions/a.jsonl', [{ kind: 0, v: chat('a') }]);
  await put(base, 'Code - Insiders/User/workspaceStorage/w/chatSessions/b.json', chat('b'));
  await put(base, 'VSCodium/User/workspaceStorage/w/chatSessions/c.json', chat('c'));
  const { vscodeDirs, ...rest } = others;
  assert.equal(vscodeDirs, undefined);
  assert.equal((await scan({ ...rest, home: root })).length, 3);
  // A directory given by hand may be the empty-window folder itself.
  assert.equal((await scan({ vscodeDirs: [join(base, 'Code/User/globalStorage/emptyWindowChatSessions')] })).length, 1);
});
