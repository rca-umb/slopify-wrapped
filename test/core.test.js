import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPrivacy, claudeTokens, codexTokens, dateParts, hash, mergeEvents, summarize, total } from '../src/core.js';
import { createClaudeParser } from '../src/adapters/claude.js';
import { createCodexParser } from '../src/adapters/codex.js';
import { decodeExport, encodeExport } from '../src/storage.js';
import { claude, codexUsage, codexCount, diagnostics, machineId } from './helpers.js';

const event = options => ({ ...createClaudeParser('fallback')(claude(options)), machineId });

test('Claude cache buckets are additive; Codex caches and reasoning are subsets', () => {
  assert.equal(total(claudeTokens(claude().message.usage)), 570);
  assert.deepEqual(codexTokens(codexUsage(1000, 750, 100)), { input: 250, cacheRead: 750, cacheWrite: 0, output: 100 });
  assert.equal(total(codexTokens(codexUsage(1000, 750, 100))), 1100);
});

test('Claude repeated response blocks keep most complete usage once', () => {
  const first = event({ output_tokens: 10 });
  const last = event({ output_tokens: 30 });
  const merged = mergeEvents([first, last, last]);
  assert.equal(merged.length, 1);
  assert.equal(total(merged[0].tokens), 580);
  assert.equal(merged[0].id, first.id);
});

test('separate responses with identical counts remain distinct; copies dedupe across machines', () => {
  const one = event({ id: 'first' });
  const two = event({ id: 'second' });
  assert.equal(mergeEvents([one, two, { ...one, machineId: hash('another-machine') }]).length, 2);
});

test('Codex repeated cumulative events do not inflate tokens', () => {
  const parse = createCodexParser('session', diagnostics());
  parse({ type: 'turn_context', payload: { model: 'gpt-5-codex' } });
  const a = parse(codexCount(codexUsage(1000, 400, 100)));
  assert.equal(parse(codexCount(codexUsage(1000, 400, 100), '2026-03-14T12:01:00Z')), null);
  const b = parse(codexCount(codexUsage(1600, 700, 150), '2026-03-14T12:02:00Z'));
  assert.equal(total(a.tokens) + total(b.tokens), 1750);
  assert.equal(b.model, 'gpt-5-codex');
});

test('modern Codex record and paired legacy token_count count once', () => {
  const parse = createCodexParser('session', diagnostics());
  const usage = codexUsage(1000, 400, 100);
  const modern = { type: 'token_usage_record', timestamp: '2026-03-14T12:00:00Z', payload: {
    session_id: 'session', response_id: 'resp-1', usage, thread_token_usage: usage,
  } };
  const one = parse(modern);
  assert.equal(total(one.tokens), 1100);
  assert.equal(parse(codexCount(usage)), null);
  assert.equal(parse(modern), null);
});

test('modern Codex records without cumulative counters dedupe by response ID', () => {
  const parse = createCodexParser('session', diagnostics());
  const usage = codexUsage(1000, 400, 100);
  const modern = { type: 'token_usage_record', timestamp: '2026-03-14T12:00:00Z', payload: {
    session_id: 'session', response_id: 'resp-1', usage,
  } };
  assert.equal(total(parse(modern).tokens), 1100);
  assert.equal(parse(modern), null);
  assert.equal(parse(codexCount(usage)), null);
});

test('modern Codex replay from a parent session is ignored', () => {
  const parse = createCodexParser('child', diagnostics());
  const usage = codexUsage(1000, 400, 100);
  assert.equal(parse({ type: 'token_usage_record', payload: { session_id: 'parent', usage } }), null);
});

test('counter resets count the last turn, report uncertainty, and continue', () => {
  const counts = diagnostics();
  const parse = createCodexParser('session', counts);
  const first = parse(codexCount(codexUsage(1000, 400, 100)));
  const second = parse(codexCount(codexUsage(100, 0, 10), '2026-03-14T12:01:00Z'));
  assert.equal(total(first.tokens) + total(second.tokens), 1210);
  assert.equal(counts.counterResets, 1);
});

test('year, busiest day, and weekend respect the selected timezone', () => {
  const events = [event({ time: '2027-01-01T00:30:00Z' }), event({ id: 'weekend', time: '2026-03-14T12:00:00Z' })];
  assert.equal(summarize(events, { year: 2026, timezone: 'UTC' }).totalTokens, 570);
  const local = summarize(events, { year: 2026, timezone: 'America/Los_Angeles' });
  assert.equal(local.totalTokens, 1140);
  assert.equal(local.weekendTokens, 570);
  assert.deepEqual(dateParts('2027-01-01T00:30:00Z', 'America/Los_Angeles'), { year: 2026, date: '2026-12-31', weekend: false });
});

test('privacy masks names on export and survives reimports without losing tokens', () => {
  const source = event({ model: 'acme-internal' });
  const masked = decodeExport(JSON.parse(encodeExport([source], { excludeModels: ['acme-*'] })));
  assert.equal(masked[0].model, 'a secret model');
  assert.equal(summarize(masked).totalTokens, 570);
  assert.equal(mergeEvents([source], masked)[0].model, 'a secret model');
  assert.equal(mergeEvents(masked, [source])[0].model, 'a secret model');
  assert.equal(applyPrivacy([source], { models: false })[0].model, 'a secret model');
  // Glob metacharacters other than * must be interpreted literally.
  assert.equal(applyPrivacy([source], { excludeModels: ['acme-[internal]'] })[0].model, 'acme-internal');
});

test('exports have no prompt, raw session ID, request ID, or project path', () => {
  const exported = encodeExport([event()]);
  for (const forbidden of ['PRIVATE_ASSISTANT_CONTENT', '/private', 'session-one', 'req-msg-one', 'content', 'cwd']) {
    assert.ok(!exported.includes(forbidden), forbidden);
  }
  const decoded = decodeExport(JSON.parse(exported));
  assert.equal(decoded.length, 1);
  assert.equal(mergeEvents(decoded, decoded, decoded).length, 1);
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
  const file = { schemaVersion: 3, events: [], toolEvents: [], activityEvents: [] };
  assert.deepEqual(decodeExport({ ...file, events: [base] }).map(row => row.id), [base.id]);
  for (const entry of invalid) assert.throws(() => decodeExport({ ...file, events: [entry] }));
  assert.throws(() => decodeExport({ schemaVersion: 99, events: [] }));
});

test('trillion-token totals remain exact', () => {
  assert.equal(summarize([event({ cache_read_input_tokens: 1_000_000_000_000 })]).totalTokens, 1_000_000_000_170);
});
