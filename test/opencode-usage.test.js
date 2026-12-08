import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { scanExtraAgents } from '../src/extra-agents/index.js';
import { hash, mergeEvents, total } from '../src/core.js';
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

// OpenCode's stores as a session grows, stage by stage: a reply read as its
// message only, then with its first step, its second step, its last tokens; a
// newer session with running totals, a compaction, a second day; then a JSON
// copy of the older store and a fork.
async function growth(t, stage, { early = false, lost = false } = {}) {
  const root = await tree(t);
  const db = new DatabaseSync(join(root, 'opencode.db'));
  db.exec(`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE session_v2 (id TEXT, fork_session_id TEXT, fork_boundary TEXT, model TEXT, cost REAL, tokens_input INTEGER,
      tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)`);
  const tokens = (input, output) => ({ input, output, reasoning: 0, cache: { read: 0, write: 0 } });
  const reply = (usage, cost) => ({ role: 'assistant', id: 'msg_1', sessionID: 'a', modelID: 'gpt-5', providerID: 'openai',
    cost, time: { created: ms }, tokens: usage });
  const first = stage >= 3 ? reply(tokens(300, 30), 0.03) : reply(tokens(100, 10), 0.01);
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg_1', 'a', ms, JSON.stringify(first));
  const steps = [['prt_1', step(100, 10, 0.01)], ['prt_2', step(300, 30, 0.02)]].slice(0, Math.max(0, stage)).slice(0, lost ? 1 : 2);
  const part = db.prepare('INSERT INTO part VALUES (?,?,?,?,?)');
  steps.forEach(([id, data], index) => part.run(id, 'msg_1', 'a', ms + 1000 * (index + 1), JSON.stringify(data)));
  if (stage >= 1) part.run('prt_3', 'msg_1', 'a', ms, JSON.stringify({ type: 'tool', tool: 'read', callID: 'call_1', state: { time: { start: ms } } }));
  if (stage >= 4) {
    const model = JSON.stringify({ id: 'claude-sonnet-4-5', providerID: 'anthropic' });
    const later = stage >= 5;
    // Totals: b1 and c1, a title call (9 in, 1 out) and, from the second day, b2.
    db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('b', null, null, model, later ? 1.4 : 1.3,
      later ? 149 : 119, later ? 32 : 26, 0, 0, 0, ms, ms + (later ? DAY : 0));
    const message = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)');
    message.run('b1', 'b', 'assistant', 1, ms, JSON.stringify({ model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' }, cost: 1, tokens: tokens(100, 20) }));
    message.run('c1', 'b', 'compaction', 2, ms, JSON.stringify({ status: 'failed', cost: 0.2, tokens: tokens(10, 5) }));
    if (later && !early) message.run('b2', 'b', 'assistant', 3, ms + DAY, JSON.stringify({ model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' }, cost: 0.1, tokens: tokens(30, 6) }));
    if (stage >= 6) {
      db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('f', 'b', JSON.stringify({ type: 'through', messageID: 'b1' }),
        model, 0.1, 7, 1, 0, 0, 0, ms + DAY, ms + DAY);
      message.run('copy', 'f', 'assistant', 1, ms, JSON.stringify({ model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' }, cost: 1, tokens: tokens(100, 20) }));
      message.run('f1', 'f', 'assistant', 2, ms + DAY, JSON.stringify({ model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' }, cost: 0.1, tokens: tokens(7, 1) }));
      await put(root, 'storage/message/a/msg_1.json', first);
      for (const [id, data] of steps) await put(root, `storage/part/msg_1/${id}.json`, { ...data, id, sessionID: 'a', messageID: 'msg_1' });
      await put(root, 'storage/part/msg_1/prt_3.json', { type: 'tool', tool: 'read', callID: 'call_1', sessionID: 'a', messageID: 'msg_1' });
    }
  }
  db.close();
  return scan({ opencodeDirs: [root] });
}
const sum = rows => rows.reduce((all, event) => all + total(event.tokens), 0);
function grows(before, after) {
  for (const kind of ['events', 'toolEvents', 'activityEvents']) {
    const later = new Set(after[kind].map(row => row.id));
    assert.deepEqual(before[kind].filter(row => !later.has(row.id)), [], kind);
  }
  return sum(mergeEvents(before.events, after.events)) - sum(after.events);
}

test('OpenCode keeps every row of a session scanned part-way when the session grows, at no more than its later figures', async t => {
  const stages = [];
  for (let stage = 0; stage <= 6; stage++) stages.push(await growth(t, stage));
  stages.forEach((before, stage) => {
    // Nothing says on which day b's title call (9 in, 1 out) was made, so it is spread over the days b was
    // used. Stage 5 adds a second day, and the first day's share falls from 9 in to 5: the merge keeps 9.
    const fell = stage === 4 ? 4 : 0;
    assert.equal(grows(before, stages.at(-1)), fell, `stage ${stage}`);
    if (stage < 6) assert.equal(grows(before, stages[stage + 1]), fell, `stage ${stage} to ${stage + 1}`);
  });
  const extra = stages.at(-1).events.filter(event => event.aggregate);
  assert.deepEqual(extra.map(event => [event.timestamp, event.tokens.input, event.tokens.output]),
    [['2026-03-20T12:00:00.000Z', 5, 1], ['2026-03-21T12:00:00.000Z', 4, 0]]);
  assert.equal(sum(stages.at(-1).events), 100 + 10 + 300 + 30 + 120 + 15 + 36 + 10 + 8);
});

// Exports from this version on are merged by these ids: changing one counts its row twice.
test('OpenCode row ids stay as exports from this version wrote them', async t => {
  const { events, toolEvents } = await growth(t, 6);
  // msg_1 (its first step), its second step, b1, c1, b2, f1 and b's surplus on each of its two days.
  assert.deepEqual(events.map(event => event.id).sort(), [
    '1e62392a85fccf203389746fb88f1742e46a5b81d66fc7b89781be6e82a8eddf',
    '36df02881a8ec0685976628a5471c162fb8c8eb9e51ef5af5c9e5bc2a96e3b9b',
    '6b495192b55294c1f7840174acb603ecac28b72f6d1f58493b743cca5d937447',
    'b79ae206162e9a8015630397c4422e3b5ebf9977d222ffc29fe96c58ee035876',
    'bc154abdc2c969fa8fe0a8851a60280170080dbdf26ba864277afb20d12c9dff',
    'cb2e87146d4b525bd2e031044777539331da10defd0be2bc293a413d5f5b914b',
    'e504c8848791a0dd545d62926536f967f107b165a0534b7148dcb34c453267fd',
    'fade6b740a984747bfcb898a34484695b6f3252af9f7766637c8e1234434e9bc',
  ]);
  assert.deepEqual(toolEvents.map(event => event.id), ['a3602788fed29f247e0dabef7a802b0f1baa3d35bf2884622fa97369598d98fb']);
});

// Where the logs give a figure that later falls, the merge keeps the larger.
test('OpenCode merges a part-way scan above the later one only where a figure fell', async t => {
  // Totals that already hold b2 (30 in, 6 out) before its message is written count it in the surplus, on b's
  // one day, until it is: 36. Then the title call's share of that day also falls from 9 in to 5, as b gains a day: 4.
  assert.equal(grows(await growth(t, 5, { early: true }), await growth(t, 5)), 40);
  // msg_1's second step part goes missing: its message still holds that step's 300 in and 30 out, so the
  // row under msg_1's id counts them, 100 + 200 in and 10 + 20 out, and the step's own row is gone.
  const whole = await growth(t, 6), lost = await growth(t, 6, { lost: true });
  assert.equal(sum(whole.events) - sum(lost.events), 110);
  assert.deepEqual(whole.events.filter(row => !lost.events.some(other => other.id === row.id)).map(row => row.tokens.input), [300]);
  // The merge keeps both: 330 above the later scan, 220 above the reply's real 440.
  assert.equal(sum(mergeEvents(whole.events, lost.events)) - sum(lost.events), 330);
});

test('OpenCode counts what a reply\'s message holds beyond its surviving steps once, beside the session\'s surplus', async t => {
  const root = await tree(t);
  const db = new DatabaseSync(join(root, 'opencode.db'));
  db.exec(`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE session_v2 (id TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
      tokens_cache_read INTEGER, tokens_cache_write INTEGER)`);
  // Two steps of 100/10 ($0.01) and 300/30 ($0.02); the second step's part is lost.
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg_1', 's', ms, JSON.stringify({ role: 'assistant', modelID: 'gpt-5',
    providerID: 'openai', cost: 0.03, time: { created: ms }, tokens: { input: 300, output: 30, reasoning: 0, cache: { read: 0, write: 0 } } }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('prt_1', 'msg_1', 's', ms, JSON.stringify(step(100, 10, 0.01)));
  // The totals hold the message's own 300/30 ($0.03) and a title call of 9/1 ($0.005).
  db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?)').run('s', 0.035, 309, 31, 0, 0, 0);
  db.close();
  const { events } = await scan({ opencodeDirs: [root] });
  // The reply: the larger of its message (300/30) and its steps (100/10). The surplus: 309/31 less the
  // message's 300/30, so the 200/20 the steps lack is counted once, on the reply.
  assert.deepEqual(events.map(event => [event.tokens.input, event.tokens.output, Number(event.recordedUsd.toFixed(6)), event.aggregate ?? false]),
    [[300, 30, 0.03, false], [9, 1, 0.005, true]]);
  assert.equal(events[0].id, hash('opencode', ['s', 'msg_1']));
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
