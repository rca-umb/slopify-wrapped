import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scan } from '../src/scan.js';
import { buildRecap, combine } from '../src/recap.js';
import { estimateUsd, listPriceUsd } from '../src/pricing.js';
import { decodeCollection, encodeExport } from '../src/storage.js';
import { render } from '../src/terminal.js';
import { claude, machineId } from './helpers.js';

const LIST = 0.0009075; // one default helper request at Claude Sonnet 4.5 list prices
const start = Date.parse('2026-03-14T11:59:00Z');
const tally = (session, models, startTime = start) => ({ type: 'cost-state', sessionId: session, startTime,
  totalCostUSD: Object.values(models).reduce((sum, usd) => sum + usd, 0),
  modelUsage: Object.fromEntries(Object.entries(models).map(([model, costUSD]) => [model, { costUSD, outputTokens: 1 }])) });
async function logs(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-costs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, rows] of Object.entries(files)) await writeFile(join(dir, `${name}.jsonl`), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  return scan({ claudeDirs: [dir], machineId });
}
const sum = (events, value) => events.reduce((total, event) => total + (value(event) ?? 0), 0);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);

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
  assert.match(render(recap), /<\$0\.01 of it from your agents’ own cost records/);
});

test('a tally covers only usage since it began, and one that does not fit the transcript is ignored', async t => {
  const later = Date.parse('2026-03-14T11:00:00Z');
  const collection = await logs(t, {
    c: [claude({ id: 'c1', session: 'c', time: '2026-03-14T10:00:00Z' }), claude({ id: 'c2', session: 'c', time: '2026-03-14T12:00:00Z' }),
      tally('c', { 'claude-sonnet-4-5': 0.001 }, later)],
    d: [claude({ id: 'd1', session: 'd' }), tally('d', { 'claude-sonnet-4-5': LIST / 2 }, start + 1)],
    e: [claude({ id: 'e1', session: 'e' }), tally('e', { 'claude-sonnet-4-5': LIST * 3 }, start + 2)],
    f: [tally('f', { 'claude-sonnet-4-5': 5 }, start + 3), { type: 'cost-state', sessionId: 'f', startTime: 'PRIVATE', modelUsage: null }],
  });
  assert.equal(collection.diagnostics.invalidRecords, 0);
  assert.deepEqual(collection.events.filter(event => event.recordedUsd !== undefined).map(event => event.timestamp.slice(11, 16)), ['12:00']);
  near(sum(collection.events, estimateUsd), 0.001 + 3 * LIST);
  near(sum(collection.events, listPriceUsd), 4 * LIST);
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
