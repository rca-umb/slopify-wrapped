import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCopilotParser, canonicalizeCopilot, copilotTokens } from '../src/adapters/copilot.js';
import { scan } from '../src/scan.js';
import { hash, mergeEvents, summarize, total } from '../src/core.js';
import { encodeExport, decodeExport } from '../src/storage.js';
import { machineId } from './helpers.js';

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

test('Copilot counts missing optional cache/reasoning as zero and rejects invalid usage', () => {
  assert.deepEqual(copilotTokens({ inputTokens: 100, outputTokens: 20 }), { input: 100, cacheRead: 0, cacheWrite: 0, output: 20 });
  for (const usage of [undefined, {}, { ...sampleUsage, inputTokens: -1 },
    { ...sampleUsage, cacheReadTokens: 10 }, { ...sampleUsage, reasoningTokens: 299 },
    { ...sampleUsage, inputTokens: '19675' }, { ...sampleUsage, outputTokens: null }]) {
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
  assert.equal(canonicalizeCopilot([event, parse(usageRecord())]).length, 1);
  assert.notEqual(createCopilotParser('another-folder')(usageRecord()).sessionId, event.sessionId);
});

test('Copilot accounting deduplicates replayed calls across different session files', () => {
  const usage = { accounting: { sourceSessionId: 'origin', sequence: 1 } };
  const a = createCopilotParser('session-a')(usageRecord({ id: 'copy-a', usage }));
  const b = createCopilotParser('session-b')(usageRecord({ id: 'copy-b', usage }));
  assert.equal(canonicalizeCopilot([a, b]).length, 1);
  assert.equal(a.sessionId, hash('copilot-cli', 'origin'));
});

test('distinct Copilot calls with identical timestamps/usage stay distinct when IDs exist', () => {
  const parse = createCopilotParser('session');
  const one = parse(usageRecord({ id: 'one' }));
  const two = parse(usageRecord({ id: 'two' }));
  assert.equal(canonicalizeCopilot([one, two, one]).length, 2);
  const anonymous = parse(usageRecord({ id: undefined }));
  assert.equal(canonicalizeCopilot([anonymous, anonymous]).length, 1);
});

test('Copilot portable IDs do not encode an excluded model name', () => {
  const parse = createCopilotParser('session');
  const original = parse(usageRecord());
  const renamed = { ...original, model: 'another-private-model' };
  assert.equal(canonicalizeCopilot([original])[0].id, canonicalizeCopilot([renamed])[0].id);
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

test('Copilot logs take precedence per session; SQLite fills other sessions read-only', async t => {
  const { db, writeLog, writeDatabase, run } = await fixture(t);
  await writeLog('session-a', [usageRecord(), usageRecord(),
    { type: 'session.usage_checkpoint', data: { usage: sampleUsage } }]);
  writeDatabase([['session-a'], ['session-a', '2026-03-14 12:05:00'], ['session-b']]);
  const before = await readFile(db);
  const result = await run();
  assert.equal(result.events.length, 2);
  assert.equal(summarize(result.events).totalTokens, 39946);
  assert.equal(result.diagnostics.copilotDatabaseSessions, 1);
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
  await writeLog('session-a', [{ type: 'session.usage_checkpoint' }, usageRecord({ usage: { inputTokens: -1 } })]);
  const result = await run();
  assert.equal(result.events.length, 1);
  assert.equal(result.diagnostics.invalidRecords, 1);
  assert.equal(result.diagnostics.copilotDatabaseSessions, 1);
});

test('missing/incompatible Copilot indexes do not crash or scan text-only transcript files', async t => {
  const { copilotDir, db, writeLog, writeDatabase, run } = await fixture(t);
  await writeLog('session-a', [usageRecord()], 'transcript.jsonl');
  assert.equal((await run()).events.length, 0);
  writeDatabase([], { usageTable: false });
  const result = await run();
  assert.equal(result.events.length, 0);
  assert.equal(result.diagnostics.copilotDatabaseErrors, 1);
  await writeLog('session-a', [usageRecord()]);
  const overlapping = await run({ copilotDirs: [copilotDir, copilotDir], copilotDbs: [db, db] });
  assert.equal(overlapping.events.length, 1);
  assert.equal(overlapping.diagnostics.copilotDatabaseErrors, 1);
});

test('bad Copilot database rows are skipped without losing good rows', async t => {
  const { writeDatabase, run } = await fixture(t);
  writeDatabase([['good'], ['bad-time', 'yesterday'], ['bad-usage', undefined, 0, { inputTokens: -1 }]]);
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
