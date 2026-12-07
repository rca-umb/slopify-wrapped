import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hash, summarize } from '../src/core.js';
import { listPriceUsd } from '../src/pricing.js';
import { buildRecap } from '../src/recap.js';
import { scan } from '../src/scan.js';
import { decodeCollection, encodeExport } from '../src/storage.js';
import { claude, machineId } from './helpers.js';

// A Claude config folder: transcripts in one folder, the stats cache beside it.
async function config(t, files, cache, { folder = 'projects' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-stats-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, folder), { recursive: true });
  for (const [name, rows] of Object.entries(files)) {
    await mkdir(dirname(join(dir, folder, name)), { recursive: true });
    await writeFile(join(dir, folder, name), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  if (cache !== undefined) await writeFile(join(dir, 'stats-cache.json'), typeof cache === 'string' ? cache : JSON.stringify(cache));
  return scan({ claudeDirs: [join(dir, folder)], machineId });
}
const usage = (input, output, cacheRead, cacheWrite) => ({ inputTokens: input, outputTokens: output,
  cacheReadInputTokens: cacheRead, cacheCreationInputTokens: cacheWrite });
const daily = days => Object.entries(days).map(([date, tokensByModel]) => ({ date, tokensByModel }));
const seen = events => events.filter(event => event.aggregate).map(event => [event.model, event.timestamp,
  event.tokens.input, event.tokens.output, event.tokens.cacheRead, event.tokens.cacheWrite]).sort();

test('usage the stats cache counted and the transcripts no longer hold is added back, at the measured inflation', async t => {
  // Three responses of 570 tokens. One was written as eight lines, and the
  // cache does not count a sub-agent line kept in the main file, so it holds
  // 5,130 tokens for what was 1,710: three times over.
  const reply = claude({ id: 'main', session: 's', cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 50 } });
  const collection = await config(t, {
    'p/s.jsonl': [...Array(8).fill(reply), { ...claude({ id: 'inline', session: 's' }), isSidechain: true }],
    'p/s/subagents/agent-a.jsonl': [{ ...claude({ id: 'sub', session: 's' }), isSidechain: true }],
  }, {
    dailyModelTokens: daily({
      '2026-03-14': { 'claude-sonnet-4-5': 5130 }, // every line still on disk: nothing is missing
      '2026-02-01': { 'claude-sonnet-4-5': 3420, 'claude-haiku-4-5': 900 },
    }),
    modelUsage: { 'claude-sonnet-4-5': usage(1500, 300, 6000, 750), 'claude-haiku-4-5': usage(600, 0, 300, 0) },
  });
  assert.deepEqual(seen(collection.events), [
    // No Haiku transcript survives: it takes the inflation of all models, and its kinds from the cache.
    ['claude-haiku-4-5', '2026-02-01T12:00:00.000Z', 200, 0, 100, 0],
    ['claude-sonnet-4-5', '2026-02-01T12:00:00.000Z', 200, 40, 800, 100],
  ]);
  const added = collection.events.filter(event => event.aggregate);
  assert.ok(added.every(event => event.sessionId === hash('claude-code', 'stats-cache', '2026-02-01')
    && event.agent === 'claude-code' && event.machineId === machineId));
  // A third of the surviving cache writes were one-hour writes.
  assert.equal(added.find(event => event.model === 'claude-sonnet-4-5').cacheWrite1h, 33);
  const recap = buildRecap(collection, { year: 2026, timezone: 'UTC', privacy: {} });
  assert.equal(recap.totalTokens, 3 * 570 + 1140 + 300);
  assert.equal(recap.sessions, 2);
  // The rows are ordinary usage in an export, and the flag admits only `true`.
  const doc = JSON.parse(encodeExport(collection.events, {}));
  assert.deepEqual(seen(decodeCollection(doc).events), seen(collection.events));
  const flagged = doc.events.findIndex(event => event.aggregate);
  for (const aggregate of [false, 'yes', 1, null]) {
    assert.throws(() => decodeCollection({ ...doc, events: doc.events.with(flagged, { ...doc.events[flagged], aggregate }) }));
  }
});

test('with no transcript left to measure from, the cache is still counted, including usage it has no date for', async t => {
  const collection = await config(t, {}, {
    dailyModelTokens: daily({ '2026-02-01': { 'claude-sonnet-4-5': 1000 } }),
    // Opus was used before the cache kept daily figures.
    modelUsage: { 'claude-sonnet-4-5': usage(100, 100, 800, 0), 'claude-opus-4-1': usage(600, 0, 0, 1) },
    dailyActivity: [{ date: '2026-01-10' }, { date: '2026-01-11' }, { date: '2026-02-01' }, { date: '2026-03-01' }, { date: 'PRIVATE' }],
    firstSessionDate: '2026-01-10T09:00:00.000Z',
  });
  assert.deepEqual(seen(collection.events), [
    ['claude-opus-4-1', '2026-01-10T12:00:00.000Z', 151, 0, 0, 0],
    ['claude-opus-4-1', '2026-01-11T12:00:00.000Z', 150, 0, 0, 0],
    ['claude-sonnet-4-5', '2026-02-01T12:00:00.000Z', 50, 50, 400, 0],
  ]);
  // With no day of activity to place it on, undated usage goes to the first session's day.
  const first = await config(t, {}, { modelUsage: { 'claude-opus-4-1': usage(0, 0, 800, 0) }, firstSessionDate: '2025-12-30T23:00:00.000Z' });
  assert.deepEqual(seen(first.events), [['claude-opus-4-1', '2025-12-30T12:00:00.000Z', 0, 0, 400, 0]]);
});

test('a stats cache is read from beside the transcripts, whatever their folder is called, and an unusable one adds nothing', async t => {
  const cache = { dailyModelTokens: daily({ '2026-02-01': { 'claude-sonnet-4-5': 1000 } }), modelUsage: { 'claude-sonnet-4-5': usage(1000, 0, 0, 0) } };
  assert.equal((await config(t, { 'a.jsonl': [claude()] }, cache, { folder: 'logs' })).events.length, 2);
  assert.equal((await config(t, { 'a.jsonl': [claude()] }, cache)).events.length, 2);
  assert.equal((await config(t, { 'a.jsonl': [claude()] })).events.length, 1);
  for (const broken of ['{not json', 'null', '[]', { dailyModelTokens: 'PRIVATE', modelUsage: 7, dailyActivity: {} },
    { dailyModelTokens: [null, { date: '2026-02-31x' }, { date: '2026-02-01', tokensByModel: { 'claude-sonnet-4-5': -5, x: 'PRIVATE' } }],
      modelUsage: { 'claude-sonnet-4-5': { inputTokens: 'PRIVATE' } } }]) {
    const collection = await config(t, { 'a.jsonl': [claude()] }, broken);
    assert.equal(collection.events.length, 1);
    assert.equal(collection.diagnostics.invalidRecords, 0);
  }
});

test('transcripts moved to another folder still count as on disk, so the cache does not add them again', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-stats-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const write = async (path, value) => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), typeof value === 'string' ? value : JSON.stringify(value));
  };
  // The cache counted two days. The older day's transcript now sits in an archive folder.
  await write('claude/stats-cache.json', { dailyModelTokens: daily({ '2026-02-01': { 'claude-sonnet-4-5': 570 }, '2026-03-14': { 'claude-sonnet-4-5': 570 } }),
    modelUsage: { 'claude-sonnet-4-5': usage(200, 40, 800, 100) } });
  await write('claude/projects/p/new.jsonl', JSON.stringify(claude({ id: 'new', session: 'new' })) + '\n');
  await write('archive/old/p/old.jsonl', JSON.stringify(claude({ id: 'old', session: 'old', time: '2026-02-01T09:00:00Z' })) + '\n');
  const alone = await scan({ claudeDirs: [join(dir, 'claude', 'projects')], machineId });
  assert.deepEqual(seen(alone.events), [['claude-sonnet-4-5', '2026-02-01T12:00:00.000Z', 100, 20, 400, 50]]);
  const both = await scan({ claudeDirs: [join(dir, 'claude', 'projects'), join(dir, 'archive', 'old')], machineId });
  assert.deepEqual(seen(both.events), []);
  assert.equal(both.events.length, 2);
});

test('a row that sums many requests is priced without a prompt length and has no time of day', () => {
  const row = { id: hash('row'), sessionId: hash('session'), agent: 'claude-code', model: 'claude-sonnet-4-5',
    timestamp: '2026-02-01T03:00:00.000Z', tokens: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, machineId };
  assert.equal(listPriceUsd({ ...row, aggregate: true }), 3);
  assert.ok(listPriceUsd(row) > 3);
  assert.equal(summarize([row], { year: 2026, timezone: 'UTC' }).lateNights, 1);
  assert.equal(summarize([{ ...row, aggregate: true }], { year: 2026, timezone: 'UTC' }).lateNights, 0);
});
