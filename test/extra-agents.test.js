import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { scanExtraAgents } from '../src/extra-agents/index.js';
import { hash } from '../src/core.js';
import { estimateUsd } from '../src/pricing.js';

const time = '2026-03-20T10:01:02.000Z';
const ms = Date.parse(time);
const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-agents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(root, name, data) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  const content = Array.isArray(data) ? data.map(x => JSON.stringify(x)).join('\n') : JSON.stringify(data);
  await writeFile(path, name.endsWith('.gz') ? gzipSync(content) : content);
}
async function scan(options) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const result = await scanExtraAgents({ machineId: 'local-machine', vscodeDirs: [], geminiDirs: [], opencodeDirs: [],
    antigravityDirs: [], grokDirs: [], home: '/nonexistent-slopify-home', env: {}, diagnostics, ...options });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(privateText));
  assert.equal(diagnostics.unreadableFiles, 0);
  return { ...result, diagnostics };
}

test('VS Code reconstructs mutated requests, prefers model totals, and merges round and response tools', async t => {
  const root = await tree(t);
  const state = { sessionId: 'session', requests: [] };
  const request = { requestId: 'r1', modelId: 'copilot/gpt-5', timestamp: ms,
    message: { text: 'Please run it. Thanks!' }, modeInfo: { permissionLevel: 'autopilot' },
    response: [{ kind: 'toolInvocationSerialized', toolCallId: 'c1', toolId: 'file_search', invocationMessage: privateText }],
    result: { metadata: { promptTokens: 45, outputTokens: 89, toolCallRounds: [
      { timestamp: ms, toolCalls: [{ id: 'c1', name: 'file_search', arguments: privateText }, { id: 'c2', name: 'mcp__example__list' }] },
    ] } } };
  await put(root, 'workspace/chatSessions/session.jsonl.gz', [
    { kind: 0, v: state }, { kind: 2, k: ['requests'], v: [request, { ...request, requestId: 'discard' }] },
    { kind: 2, k: ['requests'], i: 1 },
    { kind: 1, k: ['requests', 0, 'modelTotals'], v: [{ model: 'gpt-5', inputTokens: 54, cachedTokens: 13, outputTokens: 2 }] },
    { kind: 2, k: ['requests'], v: [{ ...request, agent: { extensionId: { value: 'other.extension' } }, requestId: 'other' }] },
    { kind: 1, k: ['__proto__', 'ignored'], v: true },
  ]);
  const { events, toolEvents, activityEvents } = await scan({ vscodeDirs: [root] });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].tokens, { input: 41, cacheRead: 13, cacheWrite: 0, output: 2 });
  // Copilot in VS Code is priced like any other use of the model it names.
  assert.equal(events[0].model, 'gpt-5');
  assert.equal(events[0].serviceTier, undefined);
  assert.equal(estimateUsd(events[0]).toFixed(8), ((41 * 1.25 + 13 * 0.125 + 2 * 10) / 1e6).toFixed(8));
  assert.deepEqual(new Set(toolEvents.map(x => x.name)), new Set(['file_search','mcp__example__list']));
  assert.equal(toolEvents.length, 2);
  assert.deepEqual(activityEvents.filter(x => x.kind !== 'permission').map(x => x.kind), ['gratitude', 'please']);
  assert.equal(activityEvents.find(x => x.kind === 'permission').mode, 'autopilot');
});

test('VS Code transcript execution starts supply tools, with legacy request usage as a fallback', async t => {
  const root = await tree(t);
  await put(root, 'workspace/GitHub.copilot-chat/transcripts/s.jsonl', [
    { type: 'tool.execution_start', timestamp: time, data: { toolName: 'search', arguments: { key: privateText } } },
    { type: 'tool.execution_complete', timestamp: time, data: { toolName: 'search' } },
    { type: 'tool.execution_start', timestamp: time, data: { toolName: 'search' } },
  ]);
  await put(root, 'workspace/chatSessions/s.json', { requests: [
    { requestId: 'r', timestamp: ms, message: { text: 'Thanks' }, variableData: { variables: [{ secret: privateText }] },
      result: { metadata: { resolvedModel: 'gpt-5', promptTokens: 11, outputTokens: 2, summarization: { promptTokens: 9 } } },
      response: [{ kind: 'toolInvocationSerialized', toolId: 'search', toolCallId: 'call' }] },
  ] });
  const { events, toolEvents, activityEvents } = await scan({ vscodeDirs: [root] });
  assert.equal(toolEvents.length, 2);
  assert.equal(events.length, 1);
  assert.equal(events[0].tokens.input, 11);
  assert.equal(events[0].model, 'gpt-5');
  // Attached context does not stop a typed thank-you from counting.
  assert.deepEqual(activityEvents.map(event => event.kind), ['gratitude']);
});

test('Gemini deduplicates messages and tool IDs across both formats and excludes cached input from new input', async t => {
  const root = await tree(t);
  const user = { type: 'user', id: 'u1', timestamp: time, content: [{ text: 'thanks' }] };
  const first = { type: 'gemini', model: 'gemini-2.5-pro', id: 'g1', timestamp: time, content: privateText,
    toolCalls: [{ id: 'c1', name: 'ls', timestamp: time, args: { secret: privateText } }],
    tokens: { input: 110, cached: 10, output: 4, thoughts: 2, tool: 5, total: 121 } };
  const second = { ...first, id: 'g2', tokens: { input: 100, cached: 10, output: 6, total: 116 } };
  const metadata = { sessionId: 'same', projectHash: 'synthetic' };
  await put(root, 'project/chats/session-old.json', { ...metadata, messages: [user, first] });
  await put(root, 'project/chats/session-new.jsonl', [metadata, user, first, { $patch: { id: 'g1', content: privateText } },
    { $rewindTo: 'u1' }, { $set: { messages: [user, first, second] } }]);
  const { events, toolEvents, activityEvents } = await scan({ geminiDirs: [root] });
  assert.deepEqual(events.map(x => x.tokens.input).sort((a, b) => a - b), [100,105]);
  for (const event of events) {
    assert.equal(event.tokens.cacheRead, 10);
    assert.equal(event.tokens.output, 6);
  }
  assert.equal(toolEvents.length, 1);
  assert.equal(activityEvents.length, 1);
});

test('OpenCode merges legacy JSON and SQLite messages, tools and cache counts', async t => {
  const root = await tree(t);
  const db = new DatabaseSync(join(root, 'opencode.db'));
  db.exec('CREATE TABLE message (id TEXT, session_id TEXT, data TEXT); CREATE TABLE part (id TEXT, session_id TEXT, data TEXT)');
  const msg = { role: 'assistant', id: 'a', sessionID: 's', modelID: 'gpt-5', providerID: 'openai',
    time: { created: ms }, tokens: { input: 10, output: 7, reasoning: 2, cache: { read: 3, write: 1 }, total: 21 } };
  const part = { type: 'tool', tool: 'read', sessionID: 's', callID: 'c', state: { time: { start: ms }, input: privateText } };
  db.prepare('INSERT INTO message VALUES (?,?,?)').run('bad', 's', '{"role":"assistant","tokens":"invalid"}');
  db.prepare('INSERT INTO message VALUES (?,?,?)').run('a', 's', JSON.stringify(msg));
  db.prepare('INSERT INTO part VALUES (?,?,?)').run('p', 's', JSON.stringify(part));
  db.close();
  await put(root, 'storage/message/s/a.json', msg);
  await put(root, 'storage/part/a/p.json', part);
  const { events, toolEvents } = await scan({ opencodeDirs: [root] });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].tokens, { input: 10, cacheRead: 3, cacheWrite: 1, output: 7 });
  assert.equal(toolEvents.length, 1);
});

test('OpenCode v2 excludes copied fork messages and prefers available native Claude receipts', async t => {
  const root = await tree(t);
  const db = new DatabaseSync(join(root, 'opencode.db'));
  db.exec('CREATE TABLE session_v2 (id TEXT, fork_session_id TEXT, fork_boundary TEXT); CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)');
  db.prepare('INSERT INTO session_v2 VALUES (?,?,?)').run('branch', 'parent', JSON.stringify({ type: 'through', messageID: 'm1' }));
  const insert = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)');
  const data = { model: { id: 'gpt-5', providerID: 'custom' }, tokens: { input: 2, output: 3, reasoning: 1 } };
  for (const [id, session, seq] of [['m1','parent',1],['copied','branch',1],['new','branch',2]]) insert.run(id, session, 'assistant', seq, ms, JSON.stringify(data));
  insert.run('claude', 'native', 'assistant', 1, ms, JSON.stringify({ ...data, model: { id: 'opus', providerID: 'claude-agent' }, content: [{ native: { sessionID: 'native-session' }, text: privateText }] }));
  db.close();
  const { events } = await scan({ opencodeDirs: [root], nativeClaudeSessions: new Set([hash('claude-code','native-session')]) });
  assert.equal(events.length, 2);
  assert.ok(events.every(e => e.tokens.output === 4 && e.serviceTier === 'unknown'));
});

test('CLI exports local receipts for all three additional agents with model and tool names hidden', async t => {
  const root = await tree(t);
  await put(root, 'vs/work/chatSessions/session.json', { requests: [{ requestId: 'r', timestamp: ms,
    modelId: 'copilot/private', promptTokens: 7, completionTokens: 1 }] });
  await put(root, 'gem/project/chats/p/subagent.jsonl', [{ sessionId: 'sub', kind: 'subagent' },
    { type: 'user', id: 'machine', content: 'thanks', timestamp: time },
    { type: 'gemini', id: 'g', model: 'private', timestamp: time, tokens: { input: 2, output: 1 },
      toolCalls: [{ id: 'c', name: 'private_tool', args: { key: privateText } }] }]);
  await put(root, 'oc/storage/message/s/m.json', { id: 'm', sessionID: 's', role: 'assistant', modelID: 'private',
    time: { created: ms }, tokens: { input: 8, output: 3 } });
  const path = join(root, 'stats.json');
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'export', path,
    '--data-dir', join(root, 'data'), '--year', '2026', '--no-models', '--no-tools', '--vscode-dir', join(root, 'vs'),
    '--gemini-dir', join(root, 'gem'), '--opencode-dir', join(root, 'oc')], {
    encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, XDG_DATA_HOME: root,
      CLAUDE_CONFIG_DIR: root, CODEX_HOME: root },
  });
  assert.equal(result.status, 0, result.stderr);
  const portable = await readFile(path, 'utf8');
  assert.doesNotMatch(portable, /private|PRIVATE_MARKER/i);
  const data = JSON.parse(portable);
  assert.deepEqual(data.events.map(event => event.agent).sort(), ['gemini-cli', 'opencode', 'vscode-copilot']);
  assert.equal(data.toolEvents.length, 1);
  assert.equal(data.activityEvents.length, 0);
});
