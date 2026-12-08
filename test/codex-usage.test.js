import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scan } from '../src/scan.js';
import { codexTokens, hash, total } from '../src/core.js';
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
