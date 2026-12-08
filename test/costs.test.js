import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scan } from '../src/scan.js';
import { hash } from '../src/core.js';
import { buildRecap, combine } from '../src/recap.js';
import { estimateUsd, listPriceUsd } from '../src/pricing.js';
import { decodeCollection, encodeExport } from '../src/storage.js';
import { reveal } from '../src/terminal.js';
import { claude, machineId } from './helpers.js';

const LIST = 0.0009075; // one default helper request at Claude Sonnet 4.5 list prices
const start = Date.parse('2026-03-14T11:59:00Z');
// A model maps to its cost, or to [cost, token counts] where the tally also counted tokens.
const tally = (session, models, startTime = start) => ({ type: 'cost-state', sessionId: session, startTime,
  totalCostUSD: Object.values(models).reduce((sum, value) => sum + [value].flat()[0], 0),
  modelUsage: Object.fromEntries(Object.entries(models).map(([model, value]) => {
    const [costUSD, tokens] = [value].flat();
    return [model, tokens ? { costUSD, inputTokens: tokens.input, outputTokens: tokens.output,
      cacheReadInputTokens: tokens.cacheRead, cacheCreationInputTokens: tokens.cacheWrite } : { costUSD, outputTokens: 1 }];
  })) });
async function logs(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-costs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, rows] of Object.entries(files)) await writeFile(join(dir, `${name}.jsonl`), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  return scan({ claudeDirs: [dir], machineId });
}
const sum = (events, value) => events.reduce((total, event) => total + (value(event) ?? 0), 0);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);

// The recap as it is printed to a pipe.
async function printed(summary) {
  let text = '';
  await reveal(summary, { output: { isTTY: false, write(value) { text += value; } } });
  return text;
}

test('a cost tally carried into a continued session is counted once, and later usage keeps list prices', async t => {
  const first = claude({ id: 'one', session: 'a', time: '2026-03-14T12:00:00Z' });
  const collection = await logs(t, {
    a: [first, tally('a', { 'claude-sonnet-4-5': 0.001 })],
    // The continuation copies the history, then carries the same tally on.
    b: [{ ...first, sessionId: 'b' }, claude({ id: 'two', session: 'b', time: '2026-03-14T12:05:00Z' }),
      tally('b', { 'claude-sonnet-4-5': 0.002, 'claude-haiku-4-5': 0.0001 }),
      claude({ id: 'three', session: 'b', time: '2026-03-14T12:10:00Z' }), tally('b', { 'claude-sonnet-4-5': 0.002, 'claude-haiku-4-5': 0.0001 })],
  });
  assert.equal(collection.events.length, 3);
  const recorded = collection.events.filter(event => event.recordedUsd !== undefined);
  assert.deepEqual(recorded.map(event => event.timestamp.slice(11, 16)), ['12:00', '12:05']);
  // The classifier model appears only in the tally; its cost rides on the usage it served.
  near(sum(recorded, event => event.recordedUsd), 0.0021);
  near(sum(collection.events, estimateUsd), 0.0021 + LIST);
  const recap = buildRecap(collection, { year: 2026, timezone: 'UTC', privacy: {} });
  near(recap.pricing.recordedUsd, 0.0021);
  assert.match(await printed(recap), /<\$0\.01 of it from your agents’ own cost records/);
});

test('a tally covers only usage since it began; one below its transcript is ignored, one far above it is not', async t => {
  const later = Date.parse('2026-03-14T11:00:00Z');
  const collection = await logs(t, {
    c: [claude({ id: 'c1', session: 'c', time: '2026-03-14T10:00:00Z' }), claude({ id: 'c2', session: 'c', time: '2026-03-14T12:00:00Z' }),
      tally('c', { 'claude-sonnet-4-5': 0.001 }, later)],
    d: [claude({ id: 'd1', session: 'd' }), tally('d', { 'claude-sonnet-4-5': LIST / 2 }, start + 1)],
    // Most of what this tally paid for never reached the transcript.
    e: [claude({ id: 'e1', session: 'e' }), tally('e', { 'claude-sonnet-4-5': LIST * 30 }, start + 2)],
    f: [tally('f', { 'claude-sonnet-4-5': 5 }, start + 3), { type: 'cost-state', sessionId: 'f', startTime: 'PRIVATE', modelUsage: null }],
  });
  assert.equal(collection.diagnostics.invalidRecords, 0);
  assert.deepEqual(collection.events.filter(event => event.recordedUsd !== undefined).map(event => event.id).sort(),
    ['c2', 'e1'].map(id => hash('claude-code', [id, `req-${id}`])).sort());
  near(sum(collection.events, estimateUsd), 0.001 + 2 * LIST + 30 * LIST);
  near(sum(collection.events, listPriceUsd), 4 * LIST);
});

const counts = event => [event.tokens.input, event.tokens.output, event.tokens.cacheRead, event.tokens.cacheWrite];

test('tokens a tally counted beyond its transcript become rows of their own, and recorded rows are never changed', async t => {
  const collection = await logs(t, {
    // The transcript holds 400 input, 40 output, 800 cache read and 100 cache write.
    g: [claude({ id: 'g1', session: 'g' }), claude({ id: 'g2', session: 'g', time: '2026-03-14T12:05:00Z', input_tokens: 300 }),
      tally('g', { 'claude-sonnet-4-5': [0.01, { input: 600, output: 40, cacheRead: 1000, cacheWrite: 100 }] })],
    // One kind of token below the transcript adds nothing; the others still count.
    h: [claude({ id: 'h1', session: 'h' }), tally('h', { 'claude-sonnet-4-5': [0.01, { input: 1000, output: 5, cacheRead: 400, cacheWrite: 50 }] }, start + 1)],
    // A tally below its transcript overall did not see all of it.
    i: [claude({ id: 'i1', session: 'i' }), tally('i', { 'claude-sonnet-4-5': [0.01, { input: 500, output: 0, cacheRead: 0, cacheWrite: 0 }] }, start + 2)],
  });
  const row = id => collection.events.find(event => event.id === hash('claude-code', [id, `req-${id}`]));
  assert.deepEqual(counts(row('g1')), [100, 20, 400, 50]);
  assert.deepEqual(counts(row('g2')), [300, 20, 400, 50]);
  assert.deepEqual(counts(row('h1')), [100, 20, 400, 50]);
  assert.deepEqual(counts(row('i1')), [100, 20, 400, 50]);
  const session = name => hash('claude-code', name);
  const added = collection.events.filter(event => event.timestamp.endsWith('.001Z'));
  assert.equal(collection.events.length, 4 + added.length);
  assert.deepEqual(added.map(event => [event.sessionId, event.model, event.timestamp, ...counts(event)]).sort(), [
    [session('g'), 'claude-sonnet-4-5', '2026-03-14T12:00:00.001Z', 200, 0, 200, 0],
    [session('h'), 'claude-sonnet-4-5', '2026-03-14T12:00:00.001Z', 900, 0, 0, 0],
  ].sort());
  // The tally's dollars cover its recorded and unrecorded rows together.
  near(sum(collection.events.filter(event => event.sessionId === session('g')), event => event.recordedUsd), 0.01);
  assert.equal(buildRecap(collection, { year: 2026, timezone: 'UTC', privacy: {} }).totalTokens, 1740 + 1470 + 570);
});

test('a model only a tally saw gets rows of its own, split evenly over each session and day', async t => {
  const haiku = [0.0006, { input: 1001, output: 10, cacheRead: 0, cacheWrite: 0 }];
  const collection = await logs(t, {
    j: [claude({ id: 'j1', session: 'j' }), tally('j', { 'claude-sonnet-4-5': 0.001 })],
    // The same tally, carried into a second session and a second day.
    k: [claude({ id: 'k1', session: 'k', time: '2026-03-14T13:00:00Z' }), claude({ id: 'k2', session: 'k', time: '2026-03-14T14:00:00Z' }),
      claude({ id: 'k3', session: 'k', time: '2026-03-15T09:00:00Z' }), tally('k', { 'claude-sonnet-4-5': 0.004, 'claude-haiku-4-5': haiku })],
    // Nothing in this session reached the transcript at all.
    m: [{ type: 'user', sessionId: 'm', timestamp: '2026-03-14T12:30:00Z' },
      tally('m', { 'claude-haiku-4-5': [0.0001, { input: 7, output: 0, cacheRead: 0, cacheWrite: 0 }] }, start + 1)],
  });
  const session = name => hash('claude-code', name);
  const added = collection.events.filter(event => event.model === 'claude-haiku-4-5');
  assert.deepEqual(added.map(event => [event.sessionId, event.timestamp, ...counts(event)]), [
    [session('j'), '2026-03-14T12:00:00.001Z', 334, 4, 0, 0],
    [session('m'), '2026-03-14T12:30:00.000Z', 7, 0, 0, 0],
    [session('k'), '2026-03-14T13:00:00.001Z', 334, 3, 0, 0],
    [session('k'), '2026-03-15T09:00:00.001Z', 333, 3, 0, 0],
  ]);
  assert.ok(added.every(event => event.agent === 'claude-code' && event.machineId === machineId));
  // Each model's dollars stay on its own rows.
  near(sum(added, event => event.recordedUsd), 0.0007);
  near(sum(collection.events.filter(event => event.model === 'claude-sonnet-4-5'), event => event.recordedUsd), 0.004);
  // The rows are ordinary usage: they export, and a second scan names them the same.
  const exported = decodeCollection(JSON.parse(encodeExport(collection.events, {})));
  assert.equal(exported.events.length, 8);
  assert.deepEqual(combine(exported, collection).events.map(event => [event.id, event.tokens]), collection.events.map(event => [event.id, event.tokens]));
  assert.equal(buildRecap(collection, { year: 2026, timezone: 'UTC', privacy: {} }).sessions, 3);
});

test('recorded costs survive export, hidden model names and merging, and reject invalid amounts', async t => {
  const collection = await logs(t, { a: [claude({ session: 'a' }), tally('a', { 'claude-sonnet-4-5': 0.001 })] });
  const [event] = collection.events;
  for (const privacy of [{}, { models: false }]) {
    const exported = decodeCollection(JSON.parse(encodeExport(collection.events, privacy)));
    near(exported.events[0].recordedUsd, 0.001);
    near(estimateUsd(exported.events[0]), 0.001);
    near(estimateUsd(combine(exported, collection).events[0]), 0.001);
  }
  const doc = JSON.parse(encodeExport(collection.events, {}));
  for (const recordedUsd of [-1, '1', null, Infinity]) assert.throws(() => decodeCollection({ ...doc, events: [{ ...doc.events[0], recordedUsd }] }));
  // A later, fuller snapshot of the same request is not what the amount paid for.
  const grown = { ...event, recordedUsd: undefined, tokens: { ...event.tokens, output: event.tokens.output + 10 } };
  delete grown.recordedUsd;
  assert.equal(combine({ events: [event], toolEvents: [] }, { events: [grown], toolEvents: [] }).events[0].recordedUsd, undefined);
});
