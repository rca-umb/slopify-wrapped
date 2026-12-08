import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scan } from '../src/scan.js';
import { codexTokens, hash, mergeEvents, TOKEN_KEYS, total } from '../src/core.js';
import { machineId } from './helpers.js';

const usage = (input_tokens, cached_input_tokens, output_tokens) => ({ input_tokens, cached_input_tokens, output_tokens, total_tokens: input_tokens + output_tokens });
const meta = (id, time) => ({ type: 'session_meta', timestamp: time, payload: { id } });
const context = time => ({ type: 'turn_context', timestamp: time, payload: { model: 'gpt-5.4' } });
const count = (time, cumulative, last) => ({ type: 'event_msg', timestamp: time,
  payload: { type: 'token_count', info: { total_token_usage: cumulative, ...(last ? { last_token_usage: last } : {}) } } });
const copied = (time, owner, responseId, call) => ({ type: 'token_usage_record', timestamp: time,
  payload: { thread_id: owner, response_id: responseId, usage: call } });
const tokensOf = (events, thread) => events.filter(event => event.sessionId === hash('codex', thread))
  .reduce((sum, event) => sum + total(event.tokens), 0);
const seconds = time => Date.parse(time) / 1000;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-codex-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = join(root, 'sessions');
  await mkdir(sessions);
  const writeRollout = (name, records) => writeFile(join(sessions, `rollout-${name}.jsonl`), records.map(record => JSON.stringify(record)).join('\n'));
  // threads: [id, tokens_used, created, updated, parent]
  const writeState = threads => {
    const database = new DatabaseSync(join(root, 'state_5.sqlite'));
    try {
      database.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT,
        title TEXT, tokens_used INTEGER, first_user_message TEXT, model TEXT, attached_thread_parent_id TEXT)`);
      const insert = database.prepare("INSERT INTO threads VALUES (?, '/private/path', ?, ?, 'cli', 'PRIVATE_TITLE', ?, 'PRIVATE_MESSAGE', 'gpt-5.4', ?)");
      for (const [id, tokens, created, updated, parent = null] of threads) insert.run(id, seconds(created), seconds(updated), tokens, parent);
    } finally { database.close(); }
  };
  const run = () => scan({ codexDirs: [sessions], machineId });
  return { writeRollout, writeState, run };
}

test('Codex caches larger than their input are separate buckets, and a malformed count reads as zero', () => {
  assert.deepEqual(codexTokens({ input_tokens: 100, cached_input_tokens: 150, output_tokens: 10 }), { input: 100, cacheRead: 150, cacheWrite: 0, output: 10 });
  assert.deepEqual(codexTokens({ input_tokens: 100, cached_input_tokens: 40, output_tokens: '10' }), { input: 60, cacheRead: 40, cacheWrite: 0, output: 0 });
});

test('Codex counts a reset counter without a per-call figure, and ignores a malformed running total', async t => {
  const { writeRollout, run } = await fixture(t);
  await writeRollout('reset', [meta('thread-r', '2026-06-01T09:00:00Z'), context('2026-06-01T09:00:00Z'),
    count('2026-06-01T09:01:00Z', usage(1000, 0, 100), usage(1000, 0, 100)),
    // The counter starts over and names no call: the new total is the usage since.
    count('2026-06-01T09:02:00Z', usage(300, 0, 30))]);
  await writeRollout('malformed', [meta('thread-m', '2026-06-01T09:00:00Z'), context('2026-06-01T09:00:00Z'),
    count('2026-06-01T09:01:00Z', usage(1000, 0, 100), usage(1000, 0, 100)),
    count('2026-06-01T09:02:00Z', { input_tokens: 'x', output_tokens: 150 }, usage(500, 0, 50)),
    count('2026-06-01T09:03:00Z', usage(2000, 0, 200), usage(500, 0, 50))]);
  const result = await run();
  assert.equal(tokensOf(result.events, 'thread-r'), 1430);
  assert.equal(tokensOf(result.events, 'thread-m'), 2200);
  assert.equal(result.diagnostics.counterResets, 1);
});

test('Codex usage copied from another thread counts once when that thread has no rollout in the scan', async t => {
  const { writeRollout, run } = await fixture(t);
  await writeRollout('parent', [meta('thread-a', '2026-06-01T09:00:00Z'), context('2026-06-01T09:00:00Z'),
    count('2026-06-01T09:01:00Z', usage(1000, 800, 50), usage(1000, 800, 50))]);
  for (const child of ['child-e', 'child-f']) {
    await writeRollout(child, [meta(child, '2026-06-01T10:00:00Z'), context('2026-06-01T10:00:00Z'),
      copied('2026-06-01T10:00:00Z', 'ghost', 'resp-g', usage(300, 0, 30)),
      copied('2026-06-01T10:00:00Z', 'thread-a', 'resp-a', usage(1000, 800, 50))]);
  }
  const result = await run();
  assert.equal(tokensOf(result.events, 'ghost'), 330);
  assert.equal(tokensOf(result.events, 'thread-a'), 1050);
  assert.equal(result.events.filter(event => event.agent === 'codex').length, 2);
});

test('the Codex thread index adds what a thread counted beyond its rollout, and nothing for a whole rollout', async t => {
  const { writeRollout, writeState, run } = await fixture(t);
  const whole = [count('2026-06-01T09:01:00Z', usage(1000, 800, 50), usage(1000, 800, 50)),
    count('2026-06-02T09:01:00Z', usage(2000, 1600, 100), usage(1000, 800, 50))];
  await writeRollout('a', [meta('thread-a', '2026-06-01T09:00:00Z'), context('2026-06-01T09:00:00Z'), ...whole]);
  // Thread b's rollout lost its later calls.
  await writeRollout('b', [meta('thread-b', '2026-06-01T09:00:00Z'), context('2026-06-01T09:00:00Z'), ...whole]);
  writeState([['thread-a', 2100, '2026-06-01T09:00:00Z', '2026-06-02T10:00:00Z'],
    ['thread-b', 5000, '2026-06-01T09:00:00Z', '2026-06-03T10:00:00Z'],
    // No rollout at all.
    ['thread-c', 3000, '2026-06-05T10:00:00Z', '2026-06-06T10:00:00Z'],
    // A fork of thread-a: its counter carries the parent's 2100.
    ['thread-d', 2600, '2026-06-07T10:00:00Z', '2026-06-07T11:00:00Z', 'thread-a']]);
  const result = await run();
  assert.equal(tokensOf(result.events, 'thread-a'), 2100);
  assert.equal(tokensOf(result.events, 'thread-b'), 5000);
  assert.equal(tokensOf(result.events, 'thread-c'), 3000);
  assert.equal(tokensOf(result.events, 'thread-d'), 500);
  const added = result.events.filter(event => event.aggregate);
  assert.ok(added.every(event => event.agent === 'codex' && event.model === 'gpt-5.4'));
  // Split by the thread's own mix (4:16:1) and spread over its days.
  assert.deepEqual(added.filter(event => event.sessionId === hash('codex', 'thread-b')).map(event => [event.timestamp, event.tokens]), [
    ['2026-06-01T09:01:00.001Z', { input: 276, cacheRead: 1105, cacheWrite: 0, output: 69 }],
    ['2026-06-02T09:01:00.001Z', { input: 276, cacheRead: 1105, cacheWrite: 0, output: 69 }]]);
  assert.deepEqual(added.filter(event => event.sessionId === hash('codex', 'thread-c')).map(event => event.timestamp),
    ['2026-06-05T10:00:00.000Z', '2026-06-06T10:00:00.000Z']);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private/);
  assert.deepEqual((await run()).events.map(event => event.id), result.events.map(event => event.id));
});

// Ids are a promise to every export made from this version on: a later scan
// of the same records gives every row, tool call and message the id pinned here.
function pinned(result, { events, tools = [], activities = [] }) {
  for (const [kind, ids] of [['events', events], ['toolEvents', tools], ['activityEvents', activities]]) {
    assert.deepEqual([...new Set(result[kind].map(event => event.id))].sort(), ids, kind);
  }
}

// A scan taken part-way through a session merges exactly with one taken later:
// every row, tool call and message it had keeps its id, and nothing is counted twice.
function grows(short, full) {
  for (const kind of ['events', 'toolEvents', 'activityEvents']) {
    const later = new Set(full[kind].map(event => event.id));
    for (const event of short[kind]) assert.ok(later.has(event.id), `${kind} ${event.id}`);
  }
  const sum = rows => Object.fromEntries(TOKEN_KEYS.map(key => [key, rows.reduce((whole, event) => whole + event.tokens[key], 0)]));
  assert.deepEqual(sum(mergeEvents(short.events, full.events)), sum(mergeEvents(full.events)));
}

const PINNED_CODEX = {
  events: [
    '22562cf0feda446186b64ffdb3cfaa54412509e524ab56f562a344c51256b95b',
    '3489d69b0bceada7cf8d2b10add7f5060ca1a4c52b7c3959713c37e6d800c7b3',
    '4bbf4132365795e6fb64c4203ca58a64a467f940fc9afd61124aa8effff371bf',
    '8f9c82b80ee158de08e46c2eaf0a4da34c2c84ada52a93dce901b5b6e3eec9fe',
    'a173033c3e608ec3c633c8a19e107e6606fc5480e83ed6c70d612b51b7ecc7bd',
    'a3f3873e4298c2d2d03ad25e5d30d80907ca8577bf9662897aae4bb4ca328bfd',
    'a8b7c3dbc8e2c6d086b1af9e0a82bd955260d8c997522fd3fcceb087fa401686',
    'e83dff60e5fc63d38be3a4b47c548d9a53ee68e9cb63a68653721aa21db02bbc',
    'f291ef7041784ec0d95bda9ddbb3e388aff1530de954380895d761375a7a0b69'],
  tools: [
    '66c2eb87482a532c72018630c3653d07f4d4614677a71197e44f6b60e87b2af0'],
  activities: [
    '900a23abfb682bcc4f72658aabfaa32287419f50e09aff2fbe52d76243c43c07',
    'e94e0872091894c623f0b20a863b5076c7505dbd0e6f7dc12f24b6382b4d2d03'],
};

test('Codex reads a running total with more cached than input as no running total, so it fakes no reset', async t => {
  const at = minute => `2026-06-01T09:0${minute}:00Z`;
  for (const withLast of [false, true]) {
    const { writeRollout, run } = await fixture(t);
    const call = (input, output) => (withLast ? usage(input, 0, output) : undefined);
    await writeRollout('r', [meta('thread-r', at(0)), context(at(0)), count(at(1), usage(1000, 0, 100), call(1000, 100)),
      // 1600 cached inside an input of 1500 cannot be: read as a running total it would look larger than the next.
      count(at(2), usage(1500, 1600, 150), call(500, 50)), count(at(3), usage(2000, 0, 200), call(500, 50))]);
    const { events, diagnostics } = await run();
    assert.equal(tokensOf(events, 'thread-r'), 2200);
    assert.equal(diagnostics.counterResets, 0);
  }
});

test('Codex gives its rows, tool calls and messages the ids exports from this version on rely on', async t => {
  const { writeRollout, run } = await fixture(t);
  const at = minute => `2026-06-01T09:${String(minute).padStart(2, '0')}:00Z`;
  const typed = { type: 'response_item', timestamp: at(0), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'thanks, please go on' }] } };
  const call = { type: 'response_item', timestamp: at(1), payload: { type: 'function_call', call_id: 'call-1', name: 'exec_command', arguments: 'PRIVATE' } };
  await writeRollout('pinned', [meta('thread-p', at(0)), context(at(0)), typed, call,
    count(at(1), usage(1000, 800, 50), usage(1000, 800, 50)),
    // Caches above the input, and a malformed running total.
    count(at(2), usage(1500, 1000, 80), usage(500, 600, 30)),
    count(at(3), usage(2000, 1200, 100), usage(500, 200, 20)),
    count(at(4), { input_tokens: 'x', output_tokens: 150 }, usage(500, 0, 50)),
    count(at(5), usage(3000, 1200, 200), usage(500, 0, 50)),
    copied(at(6), 'thread-p', 'resp-1', usage(400, 100, 10)),
    // A reset counter with and without a per-call figure.
    count(at(7), usage(300, 0, 30), usage(300, 0, 30)),
    count(at(8), usage(100, 0, 10))]);
  await writeRollout('fork', [{ type: 'session_meta', timestamp: at(9), payload: { id: 'thread-f', forked_from_id: 'thread-p' } }, context(at(9)),
    count(at(1), usage(1000, 800, 50), usage(1000, 800, 50)), count(at(10), usage(1700, 800, 90), usage(700, 0, 40))]);
  pinned(await run(), PINNED_CODEX);
});

test('Codex rows keep their ids as a thread grows, resets, is forked, and the thread it copied a call from turns up', async t => {
  const at = minute => `2026-06-01T09:${String(minute).padStart(2, '0')}:00Z`;
  const records = [meta('thread-g', at(0)), context(at(0)),
    count(at(1), usage(1000, 800, 50), usage(1000, 800, 50)),
    // A call of another thread, copied in.
    copied(at(2), 'thread-o', 'resp-o1', usage(400, 100, 10)),
    count(at(3), usage(1500, 1000, 80), usage(500, 200, 30)),
    count(at(4), { input_tokens: 'x', output_tokens: 150 }, usage(500, 0, 50)),
    count(at(5), usage(2000, 1200, 100), usage(500, 200, 20)),
    // A reset counter, with and without a per-call figure.
    count(at(6), usage(300, 0, 30), usage(300, 0, 30)),
    count(at(7), usage(500, 0, 50))];
  const scanOf = async (cut, more) => {
    const { writeRollout, writeState, run } = await fixture(t);
    await writeRollout('g', records.slice(0, cut));
    if (more) {
      await writeRollout('o', [meta('thread-o', at(2)), context(at(2)), copied(at(2), 'thread-o', 'resp-o1', usage(400, 100, 10))]);
      await writeRollout('fork', [{ type: 'session_meta', timestamp: at(8), payload: { id: 'thread-f', forked_from_id: 'thread-g' } }, context(at(8)),
        count(at(1), usage(1000, 800, 50), usage(1000, 800, 50)), count(at(9), usage(1700, 800, 90), usage(700, 0, 40))]);
    }
    // The thread index's total arrives, holding more than the rollout.
    await writeState([['thread-g', more ? 99_999 : 100, at(0), at(9)]]);
    return run();
  };
  const full = await scanOf(records.length, true);
  for (const cut of [3, 4, 5, 6, 7, 8]) grows(await scanOf(cut, false), full);
});

test('Codex spreads what the thread index holds beyond a rollout over the thread\'s days, so an export merges exactly until the thread reaches a new day', async t => {
  // The index holds 1100 more than the rollout, then and later.
  const scanOf = async calls => {
    const { writeRollout, writeState, run } = await fixture(t);
    const all = [count('2026-06-01T09:01:00Z', usage(1000, 0, 100), usage(1000, 0, 100)),
      count('2026-06-01T09:02:00Z', usage(2000, 0, 200), usage(1000, 0, 100)), count('2026-06-02T09:01:00Z', usage(3000, 0, 300), usage(1000, 0, 100))];
    await writeRollout('d', [meta('thread-d', '2026-06-01T09:00:00Z'), context('2026-06-01T09:00:00Z'), ...all.slice(0, calls)]);
    await writeState([['thread-d', 1100 * (calls + 1), '2026-06-01T09:00:00Z', '2026-06-02T10:00:00Z']]);
    return run();
  };
  const [one, two, three] = [await scanOf(1), await scanOf(2), await scanOf(3)];
  assert.deepEqual(three.events.filter(event => event.aggregate).map(event => [event.timestamp, event.tokens]), [
    ['2026-06-01T09:01:00.001Z', { input: 500, cacheRead: 0, cacheWrite: 0, output: 50 }],
    ['2026-06-02T09:01:00.001Z', { input: 500, cacheRead: 0, cacheWrite: 0, output: 50 }]]);
  // Growth within the same day merges exactly.
  grows(one, two);
  // Reaching a new day moves half of the first day's share onto it. The earlier
  // export's first-day row is the larger, so merging it may keep the 550 that moved twice, but no more.
  const sum = rows => Object.fromEntries(TOKEN_KEYS.map(key => [key, rows.reduce((whole, event) => whole + event.tokens[key], 0)]));
  const [merged, alone] = [sum(mergeEvents(two.events, three.events)), sum(mergeEvents(three.events))];
  const moved = { input: 500, cacheRead: 0, cacheWrite: 0, output: 50 };
  for (const key of TOKEN_KEYS) assert.ok(merged[key] >= alone[key] && merged[key] - alone[key] <= moved[key], key);
});
