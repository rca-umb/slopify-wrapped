import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCopilotParser, copilotTokens } from '../src/adapters/copilot.js';
import { scan } from '../src/scan.js';
import { hash, mergeEvents, summarize, total } from '../src/core.js';
import { encodeExport, decodeExport } from '../src/storage.js';
import { machineId } from './helpers.js';
import { estimateUsd } from '../src/pricing.js';

const sampleUsage = { model: 'private-copilot-model', inputTokens: 19675, outputTokens: 298,
  cacheReadTokens: 0, cacheWriteTokens: 19672, reasoningTokens: 67 };
function usageRecord({ id = 'call-one', time = '2026-03-14T12:00:00Z', usage = {}, ...rest } = {}) {
  return { type: 'session.usage_record', id, timestamp: time,
    data: { usage: { ...sampleUsage, ...usage }, privateMessage: 'PRIVATE_MESSAGE' }, ...rest };
}

test('Copilot sample counts inclusive cache once and reasoning as output subset', () => {
  assert.deepEqual(copilotTokens(sampleUsage), { input: 3, output: 298, cacheRead: 0, cacheWrite: 19672 });
  assert.equal(total(copilotTokens(sampleUsage)), 19973);
  assert.equal(total(copilotTokens({ ...sampleUsage, inputTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: 100 })), 1298);
});

test('Copilot counts missing or malformed counts as zero and rejects usage with no count at all', () => {
  assert.deepEqual(copilotTokens({ inputTokens: 100, outputTokens: 20 }), { input: 100, cacheRead: 0, cacheWrite: 0, output: 20 });
  // Reasoning is part of output; where output is missing, the reasoning is still output.
  assert.deepEqual(copilotTokens({ ...sampleUsage, outputTokens: null }), { input: 3, cacheRead: 0, cacheWrite: 19672, output: 67 });
  for (const usage of [undefined, {}, [], { inputTokens: -1, outputTokens: '298' }]) {
    assert.throws(() => copilotTokens(usage));
  }
});

test('Copilot usage is allowlisted; checkpoints, messages, tools and permissions do not count', () => {
  const parse = createCopilotParser('session-one');
  for (const type of ['session.usage_checkpoint', 'session.shutdown', 'assistant.message',
    'tool.execution_start', 'permission.request', 'user.message']) {
    assert.equal(parse({ type, timestamp: '2026-03-14T12:00:00Z', data: { usage: sampleUsage, content: 'PRIVATE' } }), null);
  }
  const event = { ...parse(usageRecord()), machineId };
  const encoded = encodeExport([event], { models: false });
  assert.equal(decodeExport(JSON.parse(encoded))[0].agent, 'copilot-cli');
  assert.equal(decodeExport(JSON.parse(encoded))[0].model, 'a secret model');
  for (const secret of ['PRIVATE', 'private-copilot-model', 'call-one', 'session-one', 'reasoningTokens']) {
    assert.ok(!encoded.includes(secret), secret);
  }
});

test('Copilot session identity comes from session.start or directory; repeated records deduplicate', () => {
  const parse = createCopilotParser('folder-session');
  parse({ type: 'session.start', data: { sessionId: 'actual-session' } });
  const event = parse(usageRecord());
  assert.equal(event.sessionId, hash('copilot-cli', 'actual-session'));
  assert.equal(mergeEvents([event, parse(usageRecord())]).length, 1);
  assert.notEqual(createCopilotParser('another-folder')(usageRecord()).sessionId, event.sessionId);
});

test('Copilot accounting deduplicates replayed calls across different session files', () => {
  const usage = { accounting: { sourceSessionId: 'origin', sequence: 1 } };
  const a = createCopilotParser('session-a')(usageRecord({ id: 'copy-a', usage }));
  const b = createCopilotParser('session-b')(usageRecord({ id: 'copy-b', usage }));
  assert.equal(mergeEvents([a, b]).length, 1);
  assert.equal(a.sessionId, hash('copilot-cli', 'origin'));
});

test('distinct Copilot calls with identical timestamps/usage stay distinct when IDs exist', () => {
  const parse = createCopilotParser('session');
  const one = parse(usageRecord({ id: 'one' }));
  const two = parse(usageRecord({ id: 'two' }));
  assert.equal(mergeEvents([one, two, parse(usageRecord({ id: 'one' }))]).length, 2);
  const anonymous = parse(usageRecord({ id: undefined, time: '2026-03-14T12:01:00Z' }));
  assert.equal(mergeEvents([anonymous, parse(usageRecord({ id: undefined, time: '2026-03-14T12:01:00Z' }))]).length, 1);
});

test('Copilot portable IDs do not encode an excluded model name', () => {
  const original = createCopilotParser('session')(usageRecord());
  const renamed = createCopilotParser('session')(usageRecord({ usage: { model: 'another-private-model' } }));
  assert.equal(original.id, renamed.id);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-copilot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const copilotDir = join(root, 'session-state');
  await mkdir(copilotDir);
  const db = join(root, 'session-store.db');
  const writeLog = async (session, records, filename = 'events.jsonl') => {
    await mkdir(join(copilotDir, session), { recursive: true });
    await writeFile(join(copilotDir, session, filename), records.map(record => JSON.stringify(record)).join('\n'));
  };
  const writeDatabase = (rows = [], { usageTable = true } = {}) => {
    const database = new DatabaseSync(db);
    try {
      database.exec('CREATE TABLE turns (session_id TEXT, user_message TEXT, assistant_response TEXT)');
      database.exec("INSERT INTO turns VALUES ('session', 'PRIVATE_USER_TEXT', 'PRIVATE_ASSISTANT_TEXT')");
      if (usageTable) {
        database.exec(`CREATE TABLE assistant_usage_events (
          session_id TEXT, turn_index INTEGER, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
          cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, created_at TEXT)`);
        const insert = database.prepare('INSERT INTO assistant_usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
        for (const [session, time = '2026-03-14 12:00:00', turn = 0, extra = {}] of rows) {
          const usage = { ...sampleUsage, ...extra };
          insert.run(session, turn, usage.model, usage.inputTokens, usage.outputTokens,
            usage.cacheReadTokens, usage.cacheWriteTokens, usage.reasoningTokens, time);
        }
      }
    } finally { database.close(); }
  };
  const run = extra => scan({ copilotDirs: [copilotDir], copilotDbs: [db], machineId, ...extra });
  return { root, copilotDir, db, writeLog, writeDatabase, run };
}

test('Copilot logs and SQLite count a shared call once; SQLite adds the calls a log lacks, read-only', async t => {
  const { db, writeLog, writeDatabase, run } = await fixture(t);
  await writeLog('session-a', [usageRecord(), usageRecord(),
    { type: 'session.usage_checkpoint', data: { usage: sampleUsage } }]);
  writeDatabase([['session-a'], ['session-a', '2026-03-14 12:05:00'], ['session-b']]);
  const before = await readFile(db);
  const result = await run();
  assert.equal(result.events.length, 3);
  assert.equal(summarize(result.events).totalTokens, 3 * 19973);
  assert.equal(result.diagnostics.copilotDatabaseSessions, 2);
  assert.deepEqual(await readFile(db), before, 'source database must not be modified');
  const encoded = encodeExport(result.events, { models: false });
  assert.ok(!encoded.includes('PRIVATE'));
});

test('Copilot SQLite fallback and later JSONL exports share identities for matching calls', async t => {
  const { copilotDir, writeLog, writeDatabase, run } = await fixture(t);
  writeDatabase([['session-a'], ['session-a']]);
  const fromDb = await run({ copilotDirs: [] });
  await writeLog('session-a', [usageRecord({ id: 'one' }), usageRecord({ id: 'two' })]);
  const fromLog = await run({ copilotDirs: [copilotDir], copilotDbs: [] });
  assert.equal(fromDb.events.length, 2);
  assert.equal(fromLog.events.length, 2);
  assert.equal(mergeEvents(fromDb.events, fromLog.events).length, 2);
  assert.equal(summarize(mergeEvents(fromDb.events, fromLog.events)).totalTokens, 39946);
});

test('Copilot database fallback works with checkpoint-only or invalid event logs', async t => {
  const { writeLog, writeDatabase, run } = await fixture(t);
  writeDatabase([['session-a']]);
  await writeLog('session-a', [{ type: 'session.usage_checkpoint' }, usageRecord({ usage: { inputTokens: -1, outputTokens: -1, cacheReadTokens: -1, cacheWriteTokens: -1 } })]);
  const result = await run();
  assert.equal(result.events.length, 1);
  assert.equal(result.diagnostics.invalidRecords, 1);
  assert.equal(result.diagnostics.copilotDatabaseSessions, 1);
});

test('missing/incompatible Copilot indexes do not crash or scan text-only transcript files', async t => {
  const { copilotDir, db, writeLog, writeDatabase, run } = await fixture(t);
  await writeLog('session-a', [usageRecord()], 'transcript.jsonl');
  assert.equal((await run()).events.length, 0);
  // An older index with no usage table has nothing to offer, and is not a failure.
  writeDatabase([], { usageTable: false });
  const result = await run();
  assert.equal(result.events.length, 0);
  assert.equal(result.diagnostics.copilotDatabaseErrors, 0);
  await writeLog('session-a', [usageRecord()]);
  const overlapping = await run({ copilotDirs: [copilotDir, copilotDir], copilotDbs: [db, db] });
  assert.equal(overlapping.events.length, 1);
  assert.equal(overlapping.diagnostics.copilotDatabaseErrors, 0);
  await writeFile(db, 'not a database');
  assert.equal((await run()).diagnostics.copilotDatabaseErrors, 1);
});

test('logs without per-call usage fall back to each shutdown summary, one record per request', async t => {
  const { writeLog, run } = await fixture(t);
  const shutdown = (id, time, modelMetrics, extra = {}) => ({ type: 'session.shutdown', id, timestamp: time, data: { modelMetrics }, ...extra });
  const usage = (inputTokens, outputTokens, cacheReadTokens = 0) => ({ requests: { count: 2, cost: 2 },
    usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0, reasoningTokens: 0 } });
  await writeLog('old-session', [
    { type: 'session.start', timestamp: '2026-05-31T10:00:00Z', data: { sessionId: 'old-session' } },
    { type: 'assistant.message', timestamp: '2026-05-31T10:01:00Z', data: { outputTokens: 40, content: 'PRIVATE_ASSISTANT_TEXT' } },
    shutdown('first', '2026-05-31T11:00:00Z', { 'gpt-5.4': usage(1000, 40, 900), 'claude-sonnet-4.6': usage(0, 0) }),
    { type: 'session.resume', timestamp: '2026-06-01T09:00:00Z', data: {} },
    shutdown('second', '2026-06-01T10:00:00Z', { 'gpt-5.4': usage(500, 10, 400), 'claude-sonnet-4.6': usage(300, 5) }),
    shutdown('second', '2026-06-01T10:00:00Z', { 'gpt-5.4': usage(500, 10, 400) }, { checkpoint: true }),
  ]);
  // Once a log has per-call records its summaries are running totals: 'third'
  // repeats the recorded call, 'fourth' adds 77 tokens no call recorded.
  const repeated = { requests: { count: 1 }, usage: sampleUsage };
  await writeLog('new-session', [usageRecord({ time: '2026-06-02T09:00:00Z' }),
    shutdown('third', '2026-06-02T10:00:00Z', { 'private-copilot-model': repeated }),
    shutdown('fourth', '2026-06-03T10:00:00Z', { 'private-copilot-model': repeated, 'gpt-5.4': usage(70, 7) })]);
  const result = await run({ copilotDbs: [] });
  const old = result.events.filter(event => event.timestamp < '2026-06-02');
  const sums = new Map();
  for (const event of old) {
    const key = `${event.timestamp.slice(0, 10)} ${event.model}`;
    const sum = sums.get(key) ?? [0, 0, 0, 0];
    sums.set(key, [sum[0] + 1, sum[1] + event.tokens.input, sum[2] + event.tokens.cacheRead, sum[3] + event.tokens.output]);
  }
  assert.deepEqual([...sums].sort(), [['2026-05-31 gpt-5.4', [2, 100, 900, 40]],
    ['2026-06-01 claude-sonnet-4.6', [2, 300, 0, 5]], ['2026-06-01 gpt-5.4', [2, 100, 400, 10]]]);
  assert.equal(new Set(old.map(event => event.sessionId)).size, 1);
  assert.equal(result.events.length, 8);
  assert.deepEqual(result.events.filter(event => event.aggregate).map(event => [event.timestamp, total(event.tokens)]),
    [['2026-06-03T10:00:00.000Z', 77]]);
  assert.equal(summarize(result.events).totalTokens, 1040 + 510 + 305 + 19973 + 77);
  assert.equal(result.diagnostics.invalidRecords, 0);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('bad Copilot database rows are skipped without losing good rows', async t => {
  const { writeDatabase, run } = await fixture(t);
  writeDatabase([['good'], ['bad-time', 'yesterday'], ['bad-usage', undefined, 0, { inputTokens: -1, outputTokens: -1, cacheReadTokens: -1, cacheWriteTokens: -1 }]]);
  const result = await run();
  assert.equal(result.events.length, 1);
  assert.equal(result.diagnostics.invalidRecords, 2);
});

test('Copilot tool events do not suppress SQLite token fallback', async t => {
  const { writeLog, writeDatabase, run } = await fixture(t);
  writeDatabase([['session-a']]);
  await writeLog('session-a', [{ type: 'tool.execution_start', timestamp: '2026-03-14T12:00:00Z',
    data: { toolCallId: 'one', toolName: 'grep_search', arguments: { pattern: 'PRIVATE_PATTERN' } } }]);
  const result = await run();
  assert.equal(result.events.length, 1);
  assert.equal(result.toolEvents.length, 1);
  assert.equal(result.diagnostics.copilotDatabaseSessions, 1);
  assert.equal(summarize(result.events, { toolEvents: result.toolEvents }).toolCalls, 1);
});

test('a shutdown summary is priced per request, and uses the billed tokens and credits it itemizes', () => {
  const shutdown = modelMetrics => ({ type: 'session.shutdown', id: 'end', timestamp: '2026-06-01T10:00:00Z', data: { modelMetrics } });
  const usage = { inputTokens: 600_000, outputTokens: 3000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  // Three 200K-token requests are not one request past the 272K long-context boundary.
  const split = createCopilotParser('s')(shutdown({ 'gpt-5.4': { requests: { count: 3, cost: 1 }, usage } }));
  assert.equal(split.length, 3);
  assert.equal(split.reduce((sum, event) => sum + estimateUsd(event), 0).toFixed(4), (0.6 * 2.5 + 0.003 * 15).toFixed(4));
  assert.ok(split.every(event => event.recordedUsd === undefined));
  // 60.714075 AI credits at one cent each; the itemized counts replace the plain totals.
  const billed = createCopilotParser('s')(shutdown({ 'claude-sonnet-4.6': { requests: { count: 3, cost: 1 },
    usage: { ...usage, inputTokens: 358_139, outputTokens: 369, cacheReadTokens: 238_000, cacheWriteTokens: 120_132 },
    totalNanoAiu: 60_714_075_000, tokenDetails: { input: { tokenCount: 10 }, cache_read: { tokenCount: 357_365 },
      cache_write: { tokenCount: 122_103 }, output: { tokenCount: 2801 } } } }));
  assert.equal(summarize(billed).totalTokens, 10 + 357_365 + 122_103 + 2801);
  assert.equal(billed.reduce((sum, event) => sum + event.recordedUsd, 0).toFixed(6), '0.607141');
  assert.equal(billed.reduce((sum, event) => sum + estimateUsd(event), 0).toFixed(6), '0.607141');
});
