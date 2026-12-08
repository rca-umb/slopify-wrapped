import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FALLBACK_REQUEST, copilotTokens } from '../src/adapters/copilot.js';
import { scan } from '../src/scan.js';
import { hash, mergeEvents, total } from '../src/core.js';
import { machineId } from './helpers.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-copilot-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const copilotDir = join(root, 'session-state');
  const db = join(root, 'session-store.db');
  const writeLog = async (session, records) => {
    await mkdir(join(copilotDir, session), { recursive: true });
    await writeFile(join(copilotDir, session, 'events.jsonl'), records.map(record => JSON.stringify(record)).join('\n'));
  };
  // rows: [rowid, session, created_at, model, input, output, cacheRead]
  const writeDatabase = rows => {
    const database = new DatabaseSync(db);
    try {
      database.exec(`CREATE TABLE assistant_usage_events (session_id TEXT, turn_index INTEGER, model TEXT, input_tokens INTEGER,
        output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, created_at TEXT)`);
      const insert = database.prepare('INSERT INTO assistant_usage_events (rowid, session_id, turn_index, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, created_at) VALUES (?, ?, 0, ?, ?, ?, ?, 0, 0, ?)');
      insert.setReadBigInts(true);
      for (const [rowid, session, time, model, input, output, cacheRead = 0] of rows) insert.run(rowid, session, model, input, output, cacheRead, time);
    } finally { database.close(); }
  };
  const run = () => scan({ copilotDirs: [copilotDir], copilotDbs: [db], machineId });
  return { db, writeLog, writeDatabase, run };
}

const at = (hour, minute = 0, date = '2026-06-01') => `${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`;
const start = (session, time, model) => ({ type: 'session.start', id: `${session}-start`, timestamp: time, data: { sessionId: session, selectedModel: model } });
const resume = time => ({ type: 'session.resume', timestamp: time, data: {} });
const reply = (id, time, outputTokens, model) => ({ type: 'assistant.message', id, timestamp: time,
  data: { outputTokens, content: 'PRIVATE_REPLY', ...(model ? { model } : {}) } });
const shutdown = (id, time, modelMetrics) => ({ type: 'session.shutdown', id, timestamp: time, data: { modelMetrics } });
const plain = (inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0) =>
  ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens: 0 });
const details = (input, cacheRead, cacheWrite, output) => ({ input: { tokenCount: input }, cache_read: { tokenCount: cacheRead },
  cache_write: { tokenCount: cacheWrite }, output: { tokenCount: output } });
const receipt = (id, time, usage) => ({ type: 'session.usage_record', id, timestamp: time, data: { usage } });
const tokensOf = (events, session) => events.filter(event => event.sessionId === hash('copilot-cli', session))
  .reduce((sum, event) => sum + total(event.tokens), 0);

test('Copilot input and output that cannot hold their caches and reasoning keep them as separate buckets', () => {
  assert.deepEqual(copilotTokens({ inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: 50, outputTokens: 10, reasoningTokens: 4 }),
    { input: 100, cacheRead: 80, cacheWrite: 50, output: 10 });
  assert.deepEqual(copilotTokens({ inputTokens: 100, cacheReadTokens: 80, outputTokens: 10, reasoningTokens: 25 }),
    { input: 20, cacheRead: 80, cacheWrite: 0, output: 35 });
});

test('a compaction counts once from its own record, though later summaries bill it again', async t => {
  const { writeLog, run } = await fixture(t);
  // The compaction's own record: 550 tokens, one AI credit.
  const compaction = (time, copilotUsage) => ({ type: 'session.compaction_complete', id: `compaction-${time}`, timestamp: time,
    data: { success: true, summaryContent: 'PRIVATE_SUMMARY', compactionTokensUsed: { inputTokens: 500, outputTokens: 50,
      cacheReadTokens: 400, cacheWriteTokens: 0, model: 'claude-sonnet-4.6', ...(copilotUsage ? { copilotUsage } : {}) } } });
  const billed = { tokenDetails: [{ tokenType: 'input', tokenCount: 3 }, { tokenType: 'cache_read', tokenCount: 400 },
    { tokenType: 'cache_write', tokenCount: 97 }, { tokenType: 'output', tokenCount: 50 }], totalNanoAiu: 1e9 };
  await writeLog('carry', [start('carry', at(0)),
    reply('r1', at(0, 1), 10, 'gpt-5.4'),
    shutdown('s1', at(0, 2), { 'gpt-5.4': { requests: { count: 1 }, usage: plain(1000, 10, 900) } }),
    resume(at(1)), reply('r2', at(1, 1), 20, 'claude-sonnet-4.6'), compaction(at(1, 2), billed),
    // Billed counts: this stretch's call plus the compaction.
    shutdown('s2', at(1, 3), { 'claude-sonnet-4.6': { requests: { count: 1 }, usage: plain(2000, 20, 1500, 400),
      tokenDetails: details(103, 1900, 497, 70), totalNanoAiu: 3e9 } }),
    // Resuming carries the compaction into the next summary, here on a model with no calls.
    resume(at(2)), reply('r3', at(2, 1), 5, 'gpt-5.4'),
    shutdown('s3', at(2, 2), { 'claude-sonnet-4.6': { requests: { count: 0 }, usage: plain(0, 0),
      tokenDetails: details(3, 400, 97, 50), totalNanoAiu: 1e9 }, 'gpt-5.4': { requests: { count: 1 }, usage: plain(300, 5, 200) } }),
  ]);
  // A compaction in a stretch whose summary has no billed counts.
  await writeLog('plain', [start('plain', at(3)), compaction(at(3, 1)),
    shutdown('p1', at(3, 2), { 'gpt-5.4': { requests: { count: 1 }, usage: plain(1000, 10, 900) } })]);
  // Logs without a compaction record: what the billed counts hold beyond the
  // plain usage counts once, though the next summary carries it again.
  await writeLog('bare', [start('bare', at(4)),
    shutdown('b1', at(4, 1), { 'claude-sonnet-4.6': { requests: { count: 1 }, usage: plain(1000, 10), tokenDetails: details(1100, 0, 0, 30) } }),
    resume(at(5)),
    shutdown('b2', at(5, 1), { 'claude-sonnet-4.6': { requests: { count: 1 }, usage: plain(500, 5), tokenDetails: details(600, 0, 0, 25) } })]);
  const result = await run();
  assert.equal(tokensOf(result.events, 'carry'), 1010 + 2020 + 550 + 305);
  assert.equal(tokensOf(result.events, 'plain'), 1010 + 550);
  assert.equal(tokensOf(result.events, 'bare'), 1010 + 120 + 505);
  const carried = result.events.filter(event => event.sessionId === hash('copilot-cli', 'carry'));
  // Credits: the compaction's own, then each summary's less the compaction it repeats.
  assert.equal(carried.reduce((sum, event) => sum + (event.recordedUsd ?? 0), 0).toFixed(6), '0.030000');
  assert.deepEqual(carried.find(event => event.timestamp === '2026-06-01T01:02:00.000Z').tokens,
    { input: 3, cacheRead: 400, cacheWrite: 97, output: 50 });
  assert.deepEqual(result.events.filter(event => event.aggregate).map(event => total(event.tokens)), [120]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('a stretch that never reached a summary is counted from its replies', async t => {
  const { writeLog, run } = await fixture(t);
  const killed = [start('killed', at(10), 'gpt-5.4'),
    reply('k1', at(10, 1), 30, 'gpt-5.4'), reply('k2', at(10, 2), 40),
    // Resumed with no shutdown: the first process never summarized its calls.
    resume(at(11)), reply('k3', at(11, 1), 7, 'mystery-model')];
  await writeLog('killed', killed);
  // Before any finished stretch is known, one request reads the built-in average.
  const alone = await run();
  assert.equal(alone.events.length, 3);
  assert.equal(tokensOf(alone.events, 'killed'), 3 * total({ ...FALLBACK_REQUEST, output: 0 }) + 30 + 40 + 7);
  await writeLog('done', [start('done', at(9)), reply('d1', at(9, 1), 20, 'gpt-5.4'), reply('d2', at(9, 2), 20, 'gpt-5.4'),
    reply('d3', at(9, 3), 10, 'claude-sonnet-4.6'),
    shutdown('d', at(9, 4), { 'gpt-5.4': { requests: { count: 2 }, usage: plain(1000, 40, 900) },
      'claude-sonnet-4.6': { requests: { count: 1 }, usage: plain(200, 10, 0, 100) } })]);
  const result = await run();
  const estimated = result.events.filter(event => event.sessionId === hash('copilot-cli', 'killed'))
    .map(event => [event.timestamp.slice(11, 16), event.model, event.tokens]);
  // gpt-5.4 averaged 50 uncached and 450 cached input per request; all models
  // averaged 67, 300 and 33.
  assert.deepEqual(estimated, [
    ['10:01', 'gpt-5.4', { input: 50, cacheRead: 450, cacheWrite: 0, output: 30 }],
    ['10:02', 'gpt-5.4', { input: 50, cacheRead: 450, cacheWrite: 0, output: 40 }],
    ['11:01', 'mystery-model', { input: 67, cacheRead: 300, cacheWrite: 33, output: 7 }]]);
  assert.ok(result.events.every(event => !event.aggregate));
  assert.equal(tokensOf(result.events, 'done'), 1040 + 210);
  assert.deepEqual((await run()).events.map(event => event.id), result.events.map(event => event.id));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('a summary after per-call records adds only what it holds beyond them, spread over their days', async t => {
  const { writeLog, run } = await fixture(t);
  const usage = { model: 'gpt-5.4', inputTokens: 1000, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 0 };
  await writeLog('mixed', [start('mixed', at(8)),
    receipt('m1', at(9, 0, '2026-06-01'), usage), receipt('m2', at(9, 0, '2026-06-02'), usage),
    // A running total: three calls, two of them recorded.
    shutdown('t1', at(18, 0, '2026-06-02'), { 'gpt-5.4': { requests: { count: 3 }, usage: plain(3000, 150, 2400) } }),
    resume(at(8, 0, '2026-06-03')), receipt('m3', at(9, 0, '2026-06-03'), usage),
    // Four calls, every one now counted.
    shutdown('t2', at(18, 0, '2026-06-03'), { 'gpt-5.4': { requests: { count: 4 }, usage: plain(4000, 200, 3200) } })]);
  // A compaction that also has a per-call record counts once.
  const compacted = { model: 'claude-sonnet-4.6', inputTokens: 500, outputTokens: 50, cacheReadTokens: 400 };
  await writeLog('twice', [start('twice', at(8)), receipt('c1', at(9), compacted),
    { type: 'session.compaction_complete', timestamp: at(9, 1), data: { success: true, compactionTokensUsed: compacted } }]);
  const result = await run();
  assert.equal(tokensOf(result.events, 'mixed'), 4200);
  assert.deepEqual(result.events.filter(event => event.aggregate).map(event => [event.timestamp, total(event.tokens)]),
    [['2026-06-01T09:00:00.001Z', 525], ['2026-06-02T09:00:00.001Z', 525]]);
  assert.equal(tokensOf(result.events, 'twice'), 550);
  assert.deepEqual((await run()).events.map(event => event.id), result.events.map(event => event.id));
});

test('database calls missing from a log count, beyond what its summaries already counted', async t => {
  const { db, writeLog, writeDatabase, run } = await fixture(t);
  await writeLog('summarized', [start('summarized', at(9)),
    shutdown('s', at(10), { 'gpt-5.4': { requests: { count: 2 }, usage: plain(1000, 50) } })]);
  writeDatabase([[1, 'summarized', '2026-06-01 09:10:00', 'gpt-5.4', 400, 20], [2, 'summarized', '2026-06-01 09:20:00', 'gpt-5.4', 400, 20],
    [3, 'summarized', '2026-06-01 09:30:00', 'gpt-5.4', 400, 20]]);
  const result = await run();
  assert.equal(tokensOf(result.events, 'summarized'), 1260);
  // The earliest calls give way to the summary; the last keeps what is left, under its own id.
  assert.deepEqual(result.events.filter(event => event.timestamp.startsWith('2026-06-01T09:')).map(event => [event.timestamp, event.tokens]),
    [['2026-06-01T09:30:00.000Z', { input: 200, cacheRead: 0, cacheWrite: 0, output: 10 }]]);
  assert.ok(result.events.every(event => !event.aggregate));
  assert.equal(result.diagnostics.copilotDatabaseSessions, 1);
  await rm(db);
  // A failure partway through keeps the calls read before it.
  writeDatabase([[1, 'a-session', '2026-06-01 09:10:00', 'gpt-5.4', 400, 20], [2n ** 60n, 'z-session', '2026-06-01 09:20:00', 'gpt-5.4', 400, 20]]);
  const partial = await run();
  assert.equal(tokensOf(partial.events, 'a-session'), 420);
  assert.equal(partial.diagnostics.copilotDatabaseErrors, 1);
});

// One machine's Copilot logs, each record in the order it is written.
function growingLogs() {
  const sonnet = { model: 'claude-sonnet-4.6', inputTokens: 1000, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 0 };
  const compacted = { model: 'claude-sonnet-4.6', inputTokens: 500, outputTokens: 50, cacheReadTokens: 400, cacheWriteTokens: 0 };
  // Every gpt-5.4 request reads 1000 tokens, 900 of them cached, so that an
  // estimate's prompt side is what the summary later says.
  const gpt = (requests, output) => ({ requests: { count: requests }, usage: plain(1000 * requests, output, 900 * requests) });
  const billedGpt = (requests, output) => ({ ...gpt(requests, output), tokenDetails: details(100 * requests + 3, 900 * requests + 400, 97, output + 50) });
  const compaction = (id, time, used) => ({ type: 'session.compaction_complete', id, timestamp: time, data: { success: true, compactionTokensUsed: used } });
  return {
    // Per-call records, with summaries that are running totals.
    calls: [start('calls', at(8)),
      { type: 'permission.requested', timestamp: at(8, 30), data: { permissionMode: 'manual' } },
      { type: 'user.message', id: 'u1', timestamp: at(8, 59), data: { content: 'thanks!' } },
      receipt('c1', at(9), sonnet), receipt('c2', at(9), sonnet),
      { type: 'tool.execution_start', timestamp: at(9, 1), data: { toolCallId: 'tool-1', toolName: 'grep_search' } },
      receipt('c3', at(9, 2), compacted), compaction('cc', at(9, 2), compacted),
      shutdown('t1', at(18), { 'claude-sonnet-4.6': { requests: { count: 5 }, usage: plain(4000, 200, 3000) } }),
      { ...shutdown('t1', at(18), { 'claude-sonnet-4.6': { requests: { count: 5 }, usage: plain(4000, 200, 3000) } }), checkpoint: true },
      resume(at(8, 0, '2026-06-02')), receipt('c4', at(9, 0, '2026-06-02'), sonnet),
      shutdown('t2', at(18, 0, '2026-06-02'), { 'claude-sonnet-4.6': { requests: { count: 6 }, usage: plain(5250, 250, 3800) } })],
    // Summaries only: replies are estimated until their summary arrives.
    summaries: [start('summaries', at(10)),
      reply('r1', at(10, 1), 10, 'gpt-5.4'), reply('r2', at(10, 2), 20, 'gpt-5.4'),
      compaction('k1', at(10, 3), { ...compacted, model: 'gpt-5.4', copilotUsage: { tokenDetails: [{ tokenType: 'input', tokenCount: 3 },
        { tokenType: 'cache_read', tokenCount: 400 }, { tokenType: 'cache_write', tokenCount: 97 }, { tokenType: 'output', tokenCount: 50 }] } }),
      shutdown('s1', at(10, 4), { 'gpt-5.4': billedGpt(2, 30) }),
      resume(at(11)), reply('r3', at(11, 1), 7, 'gpt-5.4'),
      shutdown('s2', at(11, 2), { 'gpt-5.4': billedGpt(1, 7) })],
    done: [start('done', at(12)), reply('d1', at(12, 1), 5, 'gpt-5.4'), shutdown('d', at(12, 2), { 'gpt-5.4': gpt(1, 5) })],
  };
}

async function scanLogs(t, roots, database = []) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-copilot-growth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const copilotDirs = [];
  for (const [index, logs] of roots.entries()) {
    const dir = join(root, `root-${index}`);
    copilotDirs.push(dir);
    for (const [session, records] of Object.entries(logs)) {
      await mkdir(join(dir, session), { recursive: true });
      await writeFile(join(dir, session, 'events.jsonl'), records.map(record => JSON.stringify(record)).join('\n'));
    }
  }
  const db = join(root, 'session-store.db');
  const store = new DatabaseSync(db);
  store.exec(`CREATE TABLE assistant_usage_events (session_id TEXT, turn_index INTEGER, model TEXT, input_tokens INTEGER,
    output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, created_at TEXT)`);
  const insert = store.prepare('INSERT INTO assistant_usage_events VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)');
  for (const [session, turn, time, input, output, cacheRead] of database) insert.run(session, turn, 'gpt-5.4', input, output, cacheRead, time);
  store.close();
  return scan({ copilotDirs, copilotDbs: [db], machineId });
}

const sumTokens = events => events.reduce((sum, event) => sum + total(event.tokens), 0);
// Two calls written at the same second with the same counts, and one more later.
const DATABASE = [['database-only', 0, '2026-06-01 13:00:00', 400, 20, 0], ['database-only', 1, '2026-06-01 13:00:00', 400, 20, 0],
  ['database-only', 2, '2026-06-01 13:05:00', 300, 10, 0]];

test('a Copilot session part-way through merges exactly with the same session later', async t => {
  const logs = growingLogs();
  const full = await scanLogs(t, [logs, { summaries: logs.summaries.slice(0, 4) }], DATABASE);
  // calls: four calls and what t1 and t2 hold beyond them; summaries: two
  // stretches and a compaction; done; and the database-only session.
  assert.equal(sumTokens(full.events), (1050 * 3 + 550 + 1000 + 250) + (2030 + 1007 + 550) + 1005 + (840 + 310));
  const grows = (short, label) => {
    for (const kind of ['events', 'toolEvents', 'activityEvents']) {
      const ids = new Set(full[kind].map(row => row.id));
      assert.ok(short[kind].every(row => ids.has(row.id)), `${label}: ${kind}`);
    }
    assert.equal(sumTokens(mergeEvents(short.events, full.events)), sumTokens(full.events), label);
  };
  for (const session of Object.keys(logs)) {
    for (let length = 0; length < logs[session].length; length++) {
      grows(await scanLogs(t, [{ ...logs, [session]: logs[session].slice(0, length) }], DATABASE), `${session} cut at ${length}`);
    }
  }
  // A copy of a log in another data root, and more database calls.
  grows(await scanLogs(t, [logs], DATABASE.slice(0, 1)), 'before the copy and the later calls');
  assert.ok(full.toolEvents.length && full.activityEvents.length);
});

// These ids are a promise: exports made from this version on merge by them.
test('Copilot usage ids are kept from this version on', async t => {
  const result = await scanLogs(t, [growingLogs()], DATABASE);
  assert.deepEqual(result.events.map(event => event.id).sort(), [
    '039b72914f6af52be13d84cfb6ead616cdd2c3067f0cd52434ca266f2849cd84',
    '06d257b8f08638ddfe77f97028d570d8c8e3d828d6a30d66864fae942c3c8ce4',
    '0d72aaa43d7507dd774b91c695d8583587b5c9e2eb65834606e259b0a26a99d9',
    '1bb70de67875380e62c6dcc84a844dcd2b0149e7a1edfe0e027ff81658036c8a',
    '46c46124f3da6b854d605e195274e1271f5247197368e25d97fa21a4c225ad6d',
    '59201dc2c1d4a588a0d098e1a73a39d2848916fd06b3c80fde03fa357be3e0ca',
    '76df44fa2dd38a17477d13e7e28540ca01e963dbce67a0e8f260145d35aa7e94',
    '935615949406c733fea4137caf9bf902e603036a4e07dd96f35ed21ab5ec5736',
    'a4d64c39b203f1c599cab20fddcf2fd5bc0e2b0a3b9debbdc82729bed485e5f8',
    'c31ec6c9b1e611c70c8c443fdbac8f58ca2d9a1e4e8b1a2f0a7a575e7e053245',
    'c51a014f479780d477c28813322610046ad9c546d5a488d3a5cf0e870149e8d4',
    'd7f328286f853856e432f58e5e35720b1643101a5eb185f0255d4244c97896c4',
    'dfb947d842b842e6c4dc9fa6b5a7516802f86efa8f20737dde4e1780c57295d6',
    'e7acc3d54ac8cf2df5886e8bae6dd12db57c7e2031e8b7ddb49d2cc9cd13d20b',
  ]);
});
