import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { kimiRoots, scanKimi } from '../src/extra-agents/kimi.js';
import { hash, mergeEvents } from '../src/core.js';

const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const second = Date.parse('2026-09-20T10:01:02.000Z') / 1000;
const iso = offset => new Date((second + offset) * 1000).toISOString();

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-kimi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
// One `out` can be passed on to a second scan, the way two data roots are scanned in turn.
async function scan(root, out = { machineId: 'local-machine', events: [], toolEvents: [], activityEvents: [],
  diagnostics: { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0, unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 } }) {
  await scanKimi(root, out);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(privateText));
  return out;
}
async function put(root, path, lines) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof lines === 'string' ? lines : lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n'));
}
// Kimi CLI's old layout: a StatusUpdate message with a clock in seconds.
const status = (usage, { at = second, id, ...payload } = {}) => ({ ...(at === null ? {} : { timestamp: at }),
  message: { type: 'StatusUpdate', payload: { context_usage: 0.25, token_usage: usage, ...(id ? { message_id: id } : {}), ...payload } } });
// Kimi Code's layout: a usage.record line with a clock in milliseconds.
const record = (usage, { at = second * 1000, scope = 'turn', model = 'kimi-code/kimi-for-coding' } = {}) => ({ type: 'usage.record',
  ...(model === null ? {} : { model }), usage, usageScope: scope, ...(at === null ? {} : { time: at }) });
const shape = event => [event.model, event.timestamp, event.tokens];

test('Kimi CLI reads the four buckets, the fractional clock and the configured model from old wire logs', async t => {
  const root = await tree(t);
  await put(root, 'config.json', JSON.stringify({ model: 'kimi-k2', api_key: privateText, providers: { moonshot: { base_url: `https://${privateText}` } } }));
  await put(root, `sessions/${privateText}/session-a/wire.jsonl`, [
    { type: 'metadata', protocol_version: '1.3', title: privateText },
    { timestamp: second + 0.420942, message: { type: 'TurnBegin', payload: { user_input: `thanks ${privateText}` } } },
    { timestamp: second + 0.5, message: { type: 'ToolCall', payload: { id: 'call-1', function: { name: 'Shell', arguments: privateText } } } },
    status({ input_other: 100, output: 50, input_cache_read: 10, input_cache_creation: 20 }, { at: second + 1.123, id: 'msg-1' }),
    status({ input_other: 7, output: 3 }, { at: second + 2 }),
    // Nothing was used, so nothing is kept, with or without a clock.
    status({ input_other: 0, output: 0, input_cache_read: 0, input_cache_creation: 0 }, { at: null }),
    { timestamp: second + 3, message: { type: 'StatusUpdate', payload: { context_usage: 0.5 } } },
    'not json',
  ]);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(events.map(shape), [
    ['kimi-k2', iso(1.123), { input: 100, cacheRead: 10, cacheWrite: 20, output: 50 }],
    ['kimi-k2', iso(2), { input: 7, cacheRead: 0, cacheWrite: 0, output: 3 }],
  ]);
  assert.ok(events.every(event => event.agent === 'kimi-cli' && event.sessionId === hash('kimi-cli', 'session-a')
    && event.machineId === 'local-machine' && !('recordedUsd' in event)));
  assert.equal(new Set(events.map(event => event.id)).size, 2);
  assert.deepEqual([toolEvents, activityEvents], [[], []]);
  // The wire log and config.json.
  assert.deepEqual(diagnostics, { files: 2, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 1, unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 });
});

test('Kimi Code counts turn records only and files every agent under its session', async t => {
  const root = await tree(t);
  await put(root, 'config.json', JSON.stringify({ model: 'not-used-by-new-logs' }));
  await put(root, 'sessions/workspace/session-b/agents/agent-1/wire.jsonl', [
    record({ inputOther: 3064, output: 76, inputCacheRead: 14848, inputCacheCreation: 0 }, { at: 1782113184943 }),
    // The running total of the session repeats the turns before it.
    record({ inputOther: 5000, output: 200, inputCacheRead: 20000, inputCacheCreation: 100 }, { at: 1782113185000, scope: 'session' }),
    record({ inputOther: 1, output: 1 }, { at: 1782113185001, scope: null }),
    { type: 'usage.record', model: 'kimi-k2', usageScope: 'turn', usage: null, time: 1782113185002 },
  ]);
  await put(root, 'sessions/workspace/session-b/agents/agent-2/wire.jsonl', [
    record({ inputOther: 10, output: 2, inputCacheCreation: 5 }, { at: 1782113186000, model: 'kimi-code/kimi-k2' }),
    record({ inputOther: 11, output: 2 }, { at: 1782113187000, model: 'anthropic/claude-sonnet-4-5' }),
    record({ inputOther: 12, output: 2 }, { at: 1782113188000, model: null }),
    record({ inputOther: 13, output: 2 }, { at: 1782113189000, model: '  ' }),
    record({ inputOther: 14, output: 2 }, { at: 1782113190000, model: `/Users/${privateText}/model` }),
  ]);
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(events.map(shape), [
    ['kimi-for-coding', '2026-06-22T07:26:24.943Z', { input: 3064, cacheRead: 14848, cacheWrite: 0, output: 76 }],
    ['kimi-k2', '2026-06-22T07:26:26.000Z', { input: 10, cacheRead: 0, cacheWrite: 5, output: 2 }],
    ['claude-sonnet-4-5', '2026-06-22T07:26:27.000Z', { input: 11, cacheRead: 0, cacheWrite: 0, output: 2 }],
    ['kimi-for-coding', '2026-06-22T07:26:28.000Z', { input: 12, cacheRead: 0, cacheWrite: 0, output: 2 }],
    ['kimi-for-coding', '2026-06-22T07:26:29.000Z', { input: 13, cacheRead: 0, cacheWrite: 0, output: 2 }],
    ['unknown', '2026-06-22T07:26:30.000Z', { input: 14, cacheRead: 0, cacheWrite: 0, output: 2 }],
  ]);
  assert.ok(events.every(event => event.sessionId === hash('kimi-cli', 'session-b')));
  // config.json is opened only for logs that name no model.
  assert.deepEqual([diagnostics.files, diagnostics.invalidRecords], [2, 0]);
});

test('Kimi falls back to the plan name when no model is configured', async t => {
  for (const config of [null, '{}', '{"model":"  "}', '{"model":42}', 'not json']) {
    const root = await tree(t);
    if (config !== null) await put(root, 'config.json', config);
    await put(root, 'sessions/group/s/wire.jsonl', [status({ input_other: 5 })]);
    const { events, diagnostics } = await scan(root);
    assert.deepEqual(events.map(shape), [['kimi-for-coding', iso(0), { input: 5, cacheRead: 0, cacheWrite: 0, output: 0 }]], config);
    assert.equal(diagnostics.malformedLines, config === 'not json' ? 1 : 0);
  }
});

test('Kimi reads an unusable count as zero and skips records it cannot add up or date', async t => {
  const root = await tree(t);
  await put(root, 'sessions/group/s/wire.jsonl', [
    // Each of these is the right kind of record but cannot be used.
    '{"type":"usage.record","model":"kimi-k2","usageScope":"turn","usage":{"inputOther":18446744073709551615,"output":1},"time":1770983427000}',
    record(privateText),
    record([1, 2]),
    record({ inputOther: 10, output: 2 }, { at: null }),
    record({ inputOther: 10, output: 2 }, { at: '2026-09-20T10:01:02.000Z' }),
    record({ inputOther: 10, output: 2 }, { at: 0 }),
    record({ inputOther: 10, output: 2 }, { at: second + 0.5 }),
    record({ inputOther: 10, output: 2 }, { at: 9e15 }),
    status({ input_other: 10, output: 2 }, { at: null }),
    status({ input_other: 10, output: 2 }, { at: 'yesterday' }),
    status({ input_other: 10, output: 2 }, { at: -5 }),
    status(privateText),
    status({ input_other: Number.MAX_SAFE_INTEGER, output: 1 }),
    // These are fine: the counts that are not whole numbers are simply absent.
    record({ inputOther: -4, output: 2.5, inputCacheRead: '7', inputCacheCreation: null, total: 99 }, { at: (second + 1) * 1000 }),
    record({ inputOther: 9, output: -1, inputCacheRead: 8, inputCacheCreation: true }, { at: (second + 2) * 1000 }),
    status({ input_other: '3', output: 4, input_cache_read: {}, input_cache_creation: 6, total: 'many' }, { at: second + 3 }),
  ]);
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(events.map(shape), [
    ['kimi-for-coding', iso(2), { input: 9, cacheRead: 8, cacheWrite: 0, output: 0 }],
    ['kimi-for-coding', iso(3), { input: 0, cacheRead: 0, cacheWrite: 6, output: 4 }],
  ]);
  assert.equal(diagnostics.invalidRecords, 13);
  assert.equal(diagnostics.malformedLines, 0);
});

test('Kimi keeps one copy of a repeated report, the one with the most output', async t => {
  const partial = status({ input_other: 100, total: 150 }, { id: 'duplicate' });
  const complete = status({ input_other: 100, output: 50, total: 150 }, { id: 'duplicate' });
  for (const rows of [[partial, complete], [complete, partial], [complete, complete]]) {
    const root = await tree(t);
    await put(root, 'sessions/group/session-a/wire.jsonl', rows);
    const out = await scan(root);
    assert.equal(new Set(out.events.map(event => event.id)).size, 1);
    assert.deepEqual(mergeEvents(out.events).map(event => event.tokens), [{ input: 100, cacheRead: 0, cacheWrite: 0, output: 50 }]);
  }

  const root = await tree(t);
  const same = { input_other: 100, output: 50 };
  await put(root, 'sessions/group/session-a/wire.jsonl', [
    status(same, { id: 'm1' }), status(same, { id: 'm1' }),
    // Another message, another instant, other counts or an unexplained surplus make it another report.
    status(same, { id: 'm2' }),
    status(same),
    status(same, { id: 'm1', at: second + 0.001 }),
    status({ ...same, input_cache_read: 1 }, { id: 'm1' }),
    status({ ...same, total: 170 }, { id: 'm1' }),
    // A surplus alone is not usage.
    status({ total: 432 }, { id: 'm3' }),
    // A copy that never got its output keeps what it has.
    status({ input_other: 30, total: 45 }, { id: 'm4', at: second + 9 }),
  ]);
  // The same report in another session is that session's own.
  await put(root, 'sessions/group/session-b/wire.jsonl', [status(same, { id: 'm1' })]);
  const { events, diagnostics } = await scan(root);
  assert.equal(events.length, 9);
  const merged = mergeEvents(events);
  assert.equal(merged.length, 8);
  assert.deepEqual(merged.at(-1).tokens, { input: 30, cacheRead: 0, cacheWrite: 0, output: 0 });
  assert.equal(diagnostics.invalidRecords, 0);

  // Turn records carry no message id: the session, the instant and the counts identify them.
  const code = await tree(t);
  const turn = { inputOther: 10, output: 2 };
  await put(code, 'sessions/ws/s/agents/main/wire.jsonl', [record(turn), record(turn), record(turn, { at: second * 1000 + 1 }), record({ ...turn, output: 3 })]);
  await put(code, 'sessions/ws/s/agents/sub/wire.jsonl', [record(turn)]);
  assert.equal(mergeEvents((await scan(code)).events).length, 3);
});

test('Kimi gives a record the same identity in ~/.kimi and in ~/.kimi-code', async t => {
  const home = await tree(t);
  const [cli, code] = kimiRoots(home, {});
  const rows = [status({ input_other: 100, output: 50, input_cache_read: 10 }, { id: 'msg-1' }),
    record({ inputOther: 30, output: 4 }, { at: (second + 5) * 1000 })];
  await put(cli, 'config.json', JSON.stringify({ model: 'kimi-k2' }));
  await put(cli, 'sessions/group/session-a/wire.jsonl', [status({ input_other: 100, input_cache_read: 10, total: 160 }, { id: 'msg-1' }), rows[1]]);
  // The copy sits under another group folder and another configured model.
  await put(code, 'config.json', JSON.stringify({ model: 'kimi-k2.6' }));
  await put(code, 'sessions/migrated/session-a/wire.jsonl', rows);
  await put(code, 'sessions/migrated/session-a/agents/main/wire.jsonl', rows);
  const out = await scan(cli);
  await scan(code, out);
  assert.equal(out.events.length, 6);
  assert.deepEqual(mergeEvents(out.events).map(shape), [
    ['kimi-k2', iso(0), { input: 100, cacheRead: 10, cacheWrite: 0, output: 50 }],
    ['kimi-for-coding', iso(5), { input: 30, cacheRead: 0, cacheWrite: 0, output: 4 }],
  ]);
  // Three wire logs and, for the old records in them, each root's config.json.
  assert.equal(out.diagnostics.files, 5);
});

test('Kimi opens only wire logs at the two known depths', async t => {
  const root = await tree(t);
  const line = [record({ inputOther: 1, output: 1 })];
  await put(root, 'sessions/wire.jsonl', line);
  await put(root, 'sessions/group/wire.jsonl', line);
  await put(root, 'sessions/group/session/other.jsonl', line);
  await put(root, 'sessions/group/session/context.jsonl', [{ role: 'user', content: privateText }]);
  await put(root, 'sessions/nested/path/session/wire.jsonl', line);
  await put(root, 'sessions/ws/session/agents/wire.jsonl', line);
  await put(root, 'sessions/ws/session/agents/agent-1/other.jsonl', line);
  await put(root, 'sessions/ws/session/agents/agent-1/deeper/wire.jsonl', line);
  await put(root, 'sessions/ws/session/notes/agent-1/wire.jsonl', line);
  await put(root, 'wire.jsonl', line);
  assert.equal((await scan(root)).diagnostics.files, 0);

  await put(root, 'sessions/group/session/wire.jsonl', line);
  await put(root, 'sessions/ws/session/agents/agent-1/wire.jsonl', line);
  // A wire log with no usage yet is normal; one that is not a wire log at all is reported.
  await put(root, 'sessions/group/quiet/wire.jsonl', [{ type: 'metadata', protocol_version: '1.3' }]);
  await put(root, 'sessions/group/empty/wire.jsonl', '');
  await put(root, 'sessions/group/strange/wire.jsonl', [{ role: 'user', content: privateText }, [1, 2], 7, null]);
  const { events, diagnostics } = await scan(root);
  assert.equal(events.length, 2);
  assert.deepEqual(diagnostics, { files: 5, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0, unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 1 });
});

test('Kimi treats a missing or empty data root as nothing to read', async t => {
  const root = await tree(t);
  await mkdir(join(root, 'no-sessions'));
  await put(root, 'sessions-is-a-file/sessions', privateText);
  for (const path of [join(root, 'missing'), join(root, 'no-sessions'), join(root, 'sessions-is-a-file')]) {
    const { events, diagnostics } = await scan(path);
    assert.deepEqual(events, []);
    assert.ok(Object.values(diagnostics).every(value => value === 0), path.slice(root.length));
  }
});

test('Kimi data roots default to both products and honour KIMI_DATA_DIR', () => {
  const home = join('/home', 'someone');
  assert.deepEqual(kimiRoots(home, {}), [join(home, '.kimi'), join(home, '.kimi-code')]);
  assert.deepEqual(kimiRoots(home), [join(home, '.kimi'), join(home, '.kimi-code')]);
  for (const blank of ['', ' ', ' , , ']) assert.deepEqual(kimiRoots(home, { KIMI_DATA_DIR: blank }), [join(home, '.kimi'), join(home, '.kimi-code')]);
  assert.deepEqual(kimiRoots(home, { KIMI_DATA_DIR: '/data/kimi' }), ['/data/kimi']);
  assert.deepEqual(kimiRoots(home, { KIMI_DATA_DIR: ' ~/first, /backup/kimi ,~/first, ,~, ~other/x ' }),
    [join(home, 'first'), '/backup/kimi', home, '~other/x']);
});
