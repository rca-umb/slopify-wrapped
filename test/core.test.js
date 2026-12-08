import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPrivacy, dateParts, hash, mergeEvents, summarize, total } from '../src/core.js';
import { createClaudeParser } from '../src/adapters/claude.js';
import { scan } from '../src/scan.js';
import { decodeCollection, encodeExport } from '../src/storage.js';
import { claude, codexUsage, codexCount, machineId } from './helpers.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const writeRollout = (dir, name, records) => writeFile(join(dir, `${name}.jsonl`), records.map(record => JSON.stringify(record)).join('\n'));
const event = options => ({ ...createClaudeParser('fallback')(claude(options)), machineId });

test('separate responses with identical counts remain distinct; copies dedupe across machines', () => {
  const one = event({ id: 'first' });
  const two = event({ id: 'second' });
  assert.equal(mergeEvents([one, two, { ...one, machineId: hash('another-machine') }]).length, 2);
});

test('Codex usage is counted under the model its turn names', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-codex-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeRollout(dir, 'session', [{ type: 'turn_context', payload: { model: 'gpt-5-codex' } }, codexCount(codexUsage(1000, 400, 100))]);
  assert.deepEqual((await scan({ codexDirs: [dir], machineId })).events.map(row => row.model), ['gpt-5-codex']);
});

test('modern Codex records without cumulative counters dedupe by response ID', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-codex-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const usage = codexUsage(1000, 400, 100);
  const modern = { type: 'token_usage_record', timestamp: '2026-03-14T12:00:00Z', payload: {
    session_id: 'session', response_id: 'resp-1', usage,
  } };
  await writeRollout(dir, 'session', [modern, modern, codexCount(usage)]);
  const { events } = await scan({ codexDirs: [dir], machineId });
  assert.deepEqual(events.map(row => total(row.tokens)), [1100]);
});

test('year, busiest day, and weekend respect the selected timezone', () => {
  const events = [event({ time: '2027-01-01T00:30:00Z' }), event({ id: 'weekend', time: '2026-03-14T12:00:00Z' })];
  assert.equal(summarize(events, { year: 2026, timezone: 'UTC' }).totalTokens, 570);
  const local = summarize(events, { year: 2026, timezone: 'America/Los_Angeles' });
  assert.equal(local.totalTokens, 1140);
  assert.equal(local.weekendTokens, 570);
  assert.deepEqual(dateParts('2027-01-01T00:30:00Z', 'America/Los_Angeles'), { year: 2026, date: '2026-12-31', weekend: false });
});

test('in a model exclusion only * is a wildcard', () => {
  const source = event({ model: 'acme-internal' });
  // Other pattern characters mean themselves: a dot is a dot.
  assert.equal(applyPrivacy([source], { excludeModels: ['acme.internal'] })[0].model, 'acme-internal');
});

test('exports have no prompt, raw session ID, request ID, or project path', () => {
  const exported = encodeExport([event()]);
  for (const forbidden of ['PRIVATE_ASSISTANT_CONTENT', '/private', 'session-one', 'req-msg-one', 'content', 'cwd']) {
    assert.ok(!exported.includes(forbidden), forbidden);
  }
  assert.equal(decodeCollection(JSON.parse(exported)).events.length, 1);
});

test('untrusted imports reject extra content, invalid counts, IDs and terminal controls', () => {
  const base = event();
  const invalid = [
    { ...base, content: 'PRIVATE' }, { ...base, id: 'a raw ID' },
    { ...base, tokens: { ...base.tokens, input: -1 } },
    { ...base, tokens: { ...base.tokens, input: 1.5 } },
    { ...base, tokens: { ...base.tokens, input: null } },
    { ...base, tokens: { ...base.tokens, output: Number.MAX_SAFE_INTEGER } },
    { ...base, model: '\u001b[2Jsecret' }, { ...base, timestamp: 'yesterday' },
  ];
  const file = { schemaVersion: 4, events: [], toolEvents: [], activityEvents: [] };
  assert.deepEqual(decodeCollection({ ...file, events: [base] }).events.map(row => row.id), [base.id]);
  for (const entry of invalid) assert.throws(() => decodeCollection({ ...file, events: [entry] }));
});

test('trillion-token totals remain exact', () => {
  assert.equal(summarize([event({ cache_read_input_tokens: 1_000_000_000_000 })]).totalTokens, 1_000_000_000_170);
});
