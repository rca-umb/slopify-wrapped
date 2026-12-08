import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { scanExtraAgents } from '../src/extra-agents/index.js';
import { hash, total } from '../src/core.js';
import { estimateUsd } from '../src/pricing.js';

const ms = Date.parse('2026-03-20T10:01:02.000Z');
const DAY = 86_400_000;
const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-opencode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(root, name, data) {
  await mkdir(dirname(join(root, name)), { recursive: true });
  await writeFile(join(root, name), JSON.stringify(data));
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
const step = (input, output, cost) => ({ type: 'step-finish', reason: 'tool-calls', cost,
  tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 } } });

test('OpenCode counts every step of a multi-step reply once, across SQLite and JSON copies, at the recorded cost', async t => {
  const root = await tree(t);
  const db = new DatabaseSync(join(root, 'opencode.db'));
  db.exec(`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT)`);
  // The message keeps only its last step's tokens and the sum of the steps' costs.
  const reply = { role: 'assistant', id: 'msg_1', sessionID: 's', modelID: 'some-model', providerID: 'custom', cost: 0.03,
    time: { created: ms }, tokens: { input: 300, output: 30, reasoning: 0, cache: { read: 0, write: 0 } } };
  // No steps survive for this one, and one of its counts is missing.
  const single = { role: 'assistant', id: 'msg_2', sessionID: 's', modelID: 'gpt-5', providerID: 'openai', cost: 0.5,
    time: { created: ms + 5000 }, tokens: { output: 7, reasoning: 1, cache: { read: 4, write: null } } };
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg_1', 's', ms, JSON.stringify({ ...reply, id: undefined, sessionID: undefined }));
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg_2', 's', ms + 5000, JSON.stringify(single));
  const part = db.prepare('INSERT INTO part VALUES (?,?,?,?,?)');
  part.run('prt_1', 'msg_1', 's', ms + 1000, JSON.stringify(step(100, 10, 0.01)));
  part.run('prt_2', 'msg_1', 's', ms + 2000, JSON.stringify({ type: 'text', text: privateText }));
  part.run('prt_3', 'msg_1', 's', ms + 3000, JSON.stringify(step(300, 30, 0.02)));
  db.close();
  // The older JSON store holds the same reply and steps.
  await put(root, 'storage/message/s/msg_1.json', reply);
  await put(root, 'storage/part/msg_1/prt_1.json', { ...step(100, 10, 0.01), id: 'prt_1', sessionID: 's', messageID: 'msg_1' });
  await put(root, 'storage/part/msg_1/prt_3.json', { ...step(300, 30, 0.02), id: 'prt_3', sessionID: 's', messageID: 'msg_1' });

  const { events } = await scan({ opencodeDirs: [root] });
  assert.deepEqual(events.map(event => [event.timestamp, event.tokens.input, event.tokens.output, event.recordedUsd]), [
    [new Date(ms + 1000).toISOString(), 100, 10, 0.01],
    [new Date(ms + 3000).toISOString(), 300, 30, 0.02],
    [new Date(ms + 5000).toISOString(), 0, 8, 0.5],
  ]);
  assert.equal(events[2].tokens.cacheRead, 4);
  // A provider outside the verified list is still priced by what OpenCode recorded.
  assert.equal(events[0].serviceTier, 'unknown');
  assert.equal(estimateUsd(events[0]), 0.01);
  assert.ok(events.every(event => event.sessionId === hash('opencode', 's') && !event.aggregate));
});

test('OpenCode adds what a session\'s running totals hold beyond its messages, spread over its days', async t => {
  const root = await tree(t);
  const db = new DatabaseSync(join(root, 'opencode.db'));
  db.exec(`CREATE TABLE session_v2 (id TEXT, fork_session_id TEXT, fork_boundary TEXT, model TEXT, cost REAL,
      tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER,
      time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)`);
  const session = db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const model = JSON.stringify({ id: 'claude-sonnet-4-5', providerID: 'anthropic' });
  // Messages hold 100+10 in and 20+5 out (with 2 reasoning); the totals hold more.
  session.run('main', null, null, model, 1.5, 151, 40, 3, 50, 0, ms, ms + DAY);
  // A fork starts from zero: the messages it copied are its parent's.
  session.run('fork', 'main', JSON.stringify({ type: 'through', messageID: 'a1' }), model, 0.1, 7, 1, 0, 0, 0, ms + DAY, ms + DAY);
  // Nothing in this one but calls that wrote no message.
  session.run('titles', null, null, null, 0, 12, 3, 0, 0, 0, ms, ms);
  const message = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)');
  const tokens = (input, output, reasoning = 0) => ({ input, output, reasoning, cache: { read: 0, write: 0 } });
  message.run('a1', 'main', 'assistant', 1, ms, JSON.stringify({ model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' }, cost: 1, tokens: tokens(100, 20, 2) }));
  // A compaction that failed after its calls were billed.
  message.run('c1', 'main', 'compaction', 2, ms + DAY, JSON.stringify({ status: 'failed', cost: 0.2, tokens: tokens(10, 5) }));
  message.run('c2', 'main', 'compaction', 3, ms + DAY, JSON.stringify({ status: 'running', summary: privateText }));
  message.run('copy', 'fork', 'assistant', 1, ms, JSON.stringify({ model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' }, cost: 1, tokens: tokens(100, 20, 2) }));
  message.run('f1', 'fork', 'assistant', 2, ms + DAY, JSON.stringify({ model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' }, cost: 0.1, tokens: tokens(7, 1) }));
  db.close();

  const { events } = await scan({ opencodeDirs: [root] });
  const own = events.filter(event => !event.aggregate);
  assert.deepEqual(own.map(event => [event.sessionId === hash('opencode', 'fork'), event.tokens.input, event.tokens.output, event.recordedUsd]),
    [[false, 100, 22, 1], [false, 10, 5, 0.2], [true, 7, 1, 0.1]]);
  const extra = events.filter(event => event.aggregate);
  // main: 41 in, 50 cache read, 16 out, $0.30 beyond its messages, over its two days.
  const main = extra.filter(event => event.sessionId === hash('opencode', 'main'));
  assert.deepEqual(main.map(event => [event.timestamp, event.model, event.tokens]), [
    ['2026-03-20T12:00:00.000Z', 'claude-sonnet-4-5', { input: 21, cacheRead: 25, cacheWrite: 0, output: 8 }],
    ['2026-03-21T12:00:00.000Z', 'claude-sonnet-4-5', { input: 20, cacheRead: 25, cacheWrite: 0, output: 8 }],
  ]);
  assert.equal(Number(main.reduce((sum, event) => sum + event.recordedUsd, 0).toFixed(6)), 0.3);
  const [titles] = extra.filter(event => event.sessionId === hash('opencode', 'titles'));
  assert.deepEqual([titles.timestamp, titles.model, titles.tokens, titles.recordedUsd, titles.serviceTier],
    ['2026-03-20T12:00:00.000Z', 'unknown', { input: 12, cacheRead: 0, cacheWrite: 0, output: 3 }, undefined, 'unknown']);
  assert.equal(extra.length, 3);
  assert.equal(extra.reduce((sum, event) => sum + total(event.tokens), 0), 41 + 50 + 16 + 15);
});

test('OpenCode counts a migrated session by its old steps and adds only what its totals hold beyond the old messages', async t => {
  const root = await tree(t);
  const db = new DatabaseSync(join(root, 'opencode.db'));
  db.exec(`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE session_v2 (id TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
      tokens_cache_read INTEGER, tokens_cache_write INTEGER);
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)`);
  const tokens = (input, output) => ({ input, output, reasoning: 0, cache: { read: 0, write: 0 } });
  const message = db.prepare('INSERT INTO message VALUES (?,?,?,?)');
  const part = db.prepare('INSERT INTO part VALUES (?,?,?,?,?)');
  // Each old message keeps its last step's tokens and the sum of its steps' costs.
  message.run('msg_1', 's', ms, JSON.stringify({ role: 'assistant', modelID: 'gpt-5', providerID: 'openai', cost: 0.03, time: { created: ms }, tokens: tokens(300, 30) }));
  part.run('prt_1', 'msg_1', 's', ms, JSON.stringify(step(100, 10, 0.01)));
  part.run('prt_2', 'msg_1', 's', ms, JSON.stringify(step(300, 30, 0.02)));
  // A subtask reply the migration leaves out of the new messages, but not out of the totals.
  message.run('msg_2', 's', ms, JSON.stringify({ role: 'assistant', modelID: 'gpt-5', providerID: 'openai', cost: 0.007, time: { created: ms }, tokens: tokens(50, 5) }));
  part.run('prt_3', 'msg_2', 's', ms, JSON.stringify(step(20, 2, 0.002)));
  part.run('prt_4', 'msg_2', 's', ms, JSON.stringify(step(50, 5, 0.005)));
  // The migration copies msg_1 with its last step's tokens. The totals sum every old
  // message's own tokens (300+50 in, 30+5 out) and then a title call (9 in, 1 out) after it.
  db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run('msg_1', 's', 'assistant', 0, ms,
    JSON.stringify({ model: { id: 'gpt-5', providerID: 'openai' }, cost: 0.03, tokens: tokens(300, 30) }));
  db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?)').run('s', 0.04, 359, 36, 0, 0, 0);
  db.close();
  const { events } = await scan({ opencodeDirs: [root] });
  assert.deepEqual(events.map(event => [event.tokens.input, event.tokens.output, event.aggregate ?? false])
    .sort((a, b) => a[0] - b[0]), [[9, 1, true], [20, 2, false], [50, 5, false], [100, 10, false], [300, 30, false]]);
  assert.equal(Number(events.find(event => event.aggregate).recordedUsd.toFixed(6)), 0.003);
});

test('OpenCode dates a message that has no time by its neighbour in the session', async t => {
  const root = await tree(t);
  const tokens = { input: 5, output: 1, reasoning: 0, cache: { read: 0, write: 0 } };
  await put(root, 'storage/message/s/msg_1.json', { role: 'assistant', id: 'msg_1', sessionID: 's', modelID: 'gpt-5', time: { created: ms }, tokens });
  await put(root, 'storage/message/s/msg_2.json', { role: 'assistant', id: 'msg_2', sessionID: 's', modelID: 'gpt-5', time: {}, tokens });
  await put(root, 'storage/message/s/msg_0.json', { role: 'assistant', id: 'msg_0', sessionID: 's', modelID: 'gpt-5', tokens });
  const { events, diagnostics } = await scan({ opencodeDirs: [root] });
  assert.deepEqual(events.map(event => event.timestamp), Array(3).fill(new Date(ms).toISOString()));
  assert.equal(diagnostics.invalidRecords, 0);
});
