import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ampRoots, scanAmp } from '../src/extra-agents/amp.js';
import { hash, mergeEvents } from '../src/core.js';

const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';

async function tree(t) {
  const base = await mkdtemp(join(tmpdir(), 'slopify-amp-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  // The data folder's own path is private too.
  return join(base, privateText, 'amp');
}
async function thread(root, name, data) {
  const path = join(root, 'threads', name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof data === 'string' ? data : JSON.stringify(data));
}
async function scan(roots, { clean = true } = {}) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const out = { machineId: 'local-machine', diagnostics, events: [], toolEvents: [], activityEvents: [] };
  for (const root of [roots].flat()) await scanAmp(root, out);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(privateText));
  if (clean) assert.equal(diagnostics.unreadableFiles, 0);
  return out;
}
// What a real thread carries around its numbers.
const wrapping = { title: privateText, env: { initial: { trees: [{ uri: `file:///home/${privateText}/project` }] } } };
const said = (role, extra = {}) => ({ role, content: [{ type: 'text', text: privateText },
  { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { cmd: privateText } }], ...extra });
const shape = events => events.map(event => [event.model, event.timestamp, event.tokens]);

test('Amp reads a ledger thread: fresh tokens from the ledger, cache counts from the reply it points at', async t => {
  const root = await tree(t);
  await thread(root, 'T-ledger.json', { ...wrapping, id: 'T-ledger', usageLedger: { events: [
    { id: 'e1', timestamp: '2026-01-30T23:30:00.000Z', model: 'claude-sonnet-4-20250514', credits: 1.25, operationType: 'inference',
      tokens: { input: 1200, output: 340 }, fromMessageId: 0, toMessageId: 1 },
    // A time written with an offset. The total is larger than the fresh counts and
    // no reply gives the cache, so the rest is cache, split like the thread's records before it.
    { id: 'e2', timestamp: '2026-01-31T10:00:00+09:00', model: 'gpt-5', tokens: { input: 900, output: 120, total: 1500 } },
    // Only the reply's cache counts are known.
    { id: 'e3', timestamp: '2026-01-31T12:00:00Z', model: 'anthropic/claude-sonnet-4-5', tokens: { total: 20 }, toMessageId: 3 },
    // A grand total alone is split like the thread's entries before it.
    { id: 'e4', timestamp: '2026-02-14T08:00:00.000Z', model: 'gpt-5', tokens: { total: 345 } },
    { id: 'e5', timestamp: '2026-02-14T08:00:00.000Z', model: 'gpt-5', tokens: { input: 0, output: 0 } },
    { id: 'e6', timestamp: '2026-02-14T08:00:00.000Z', model: 'gpt-5', tokens: privateText },
    { id: 'e7', timestamp: '2026-02-14T09:00:00.000Z', tokens: { input: 7, output: 1 }, toMessageId: '1' },
    privateText, null,
  ] }, messages: [
    said('user', { messageId: 0 }),
    // The reply's own counts repeat the ledger's and are not read a second time.
    said('assistant', { messageId: 1, usage: { model: 'claude-sonnet-4-20250514', inputTokens: 1200, outputTokens: 340,
      cacheCreationInputTokens: 500, cacheReadInputTokens: 7000, timestamp: '2026-01-30T23:30:00.000Z', credits: 1.25 } }),
    // Cache counts on a message the person sent belong to no call.
    said('user', { messageId: 3, usage: { cacheReadInputTokens: 99 } }),
    said('assistant', { messageId: 3, usage: { cacheReadInputTokens: 12_000 } }),
  ] });
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(shape(events), [
    ['claude-sonnet-4-20250514', '2026-01-30T23:30:00.000Z', { input: 1200, cacheRead: 7000, cacheWrite: 500, output: 340 }],
    ['gpt-5', '2026-01-31T01:00:00.000Z', { input: 900, cacheRead: 448, cacheWrite: 32, output: 120 }],
    ['claude-sonnet-4-5', '2026-01-31T12:00:00.000Z', { input: 0, cacheRead: 12_000, cacheWrite: 0, output: 0 }],
    ['gpt-5', '2026-02-14T08:00:00.000Z', { input: 32, cacheRead: 299, cacheWrite: 7, output: 7 }],
    // No model is written. The message number written as text points at the
    // reply whose cache counts e1 already took, so it brings none.
    ['unknown', '2026-02-14T09:00:00.000Z', { input: 7, cacheRead: 0, cacheWrite: 0, output: 1 }],
  ]);
  assert.ok(events.every(event => event.agent === 'amp' && event.sessionId === hash('amp', 'T-ledger') && event.machineId === 'local-machine'));
  assert.equal(new Set(events.map(event => event.id)).size, 5);
  // Credits are Amp's own unit, not dollars.
  assert.ok(events.every(event => !('recordedUsd' in event) && !('credits' in event)));
  assert.deepEqual([toolEvents, activityEvents], [[], []]);
  assert.deepEqual([diagnostics.files, diagnostics.invalidRecords], [1, 0]);
});

test('Amp reads usage from replies when a thread has no ledger', async t => {
  const root = await tree(t);
  await thread(root, 'T-messages.json', { ...wrapping, id: ' T-messages ', messages: [
    said('user', { messageId: 0, usage: { inputTokens: 5, timestamp: '2026-01-19T11:00:00Z' } }),
    // The four counts are separate; the whole-prompt figure beside them is not read.
    said('assistant', { messageId: 1, model: 'gpt-5', timestamp: '2026-01-19T00:00:00Z', usage: { model: 'claude-haiku-4-5-20251001', inputTokens: 10, outputTokens: 178,
      cacheCreationInputTokens: 986, cacheReadInputTokens: 11_372, totalInputTokens: 12_368, timestamp: '2026-01-19T11:42:10.652Z', credits: 0.75 } }),
    // The message's own model and time stand in when the usage names none.
    said('assistant', { messageId: 'm2', model: 'gpt-5.2', timestamp: '2026-01-19T11:43:00Z', usage: { inputTokens: 5, outputTokens: 42, cacheCreationInputTokens: null, timestamp: privateText } }),
    said('assistant', { messageId: 3, usage: { inputTokens: 1, outputTokens: 2, timestamp: '2026-01-19T11:44:00.123456Z' } }),
    said('assistant', { messageId: 4, usage: { model: 'gpt-5', inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, timestamp: '2026-01-19T11:45:00Z' } }),
    said('assistant', { messageId: 5, usage: privateText }),
    said('assistant', { messageId: 6 }),
    privateText,
    // A total alone is split like the thread's replies before it.
    said('assistant', { messageId: 7, usage: { model: 'gpt-5', totalTokens: 345, timestamp: '2026-01-19T11:46:00Z' } }),
    // No time, or a time without a zone: the nearest earlier one stands in.
    said('assistant', { messageId: 8, usage: { model: 'gpt-5', inputTokens: 9 } }),
    said('assistant', { messageId: 9, usage: { model: 'gpt-5', inputTokens: 9, timestamp: '2026-01-19T11:47:00' } }),
    // Milliseconds since 1970.
    said('assistant', { messageId: 10, usage: { model: 'gpt-5', inputTokens: 9, timestamp: 1_768_823_220_000 } }),
    // A count that is not a count is none; the rest of the reply still counts, if there is any.
    said('assistant', { messageId: 11, usage: { model: 'gpt-5', inputTokens: -4, outputTokens: 1, timestamp: '2026-01-19T11:48:00Z' } }),
    said('assistant', { messageId: 12, usage: { model: 'gpt-5', inputTokens: 1.5, timestamp: '2026-01-19T11:48:00Z' } }),
    said('assistant', { messageId: 13, usage: { model: 'gpt-5', inputTokens: '12', timestamp: '2026-01-19T11:48:00Z' } }),
  ] });
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(shape(events), [
    ['claude-haiku-4-5-20251001', '2026-01-19T11:42:10.652Z', { input: 10, cacheRead: 11_372, cacheWrite: 986, output: 178 }],
    ['gpt-5.2', '2026-01-19T11:43:00.000Z', { input: 5, cacheRead: 0, cacheWrite: 0, output: 42 }],
    ['unknown', '2026-01-19T11:44:00.123Z', { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 }],
    ['gpt-5', '2026-01-19T11:46:00.000Z', { input: 0, cacheRead: 312, cacheWrite: 27, output: 6 }],
    ['gpt-5', '2026-01-19T11:46:00.000Z', { input: 9, cacheRead: 0, cacheWrite: 0, output: 0 }],
    ['gpt-5', '2026-01-19T11:46:00.000Z', { input: 9, cacheRead: 0, cacheWrite: 0, output: 0 }],
    ['gpt-5', '2026-01-19T11:47:00.000Z', { input: 9, cacheRead: 0, cacheWrite: 0, output: 0 }],
    ['gpt-5', '2026-01-19T11:48:00.000Z', { input: 0, cacheRead: 0, cacheWrite: 0, output: 1 }],
  ]);
  assert.ok(events.every(event => event.sessionId === hash('amp', 'T-messages') && !('recordedUsd' in event)));
  assert.equal(diagnostics.invalidRecords, 2);
});

test('Amp reads the replies a ledger does not cover, and the replies alone when it has no entries', async t => {
  const root = await tree(t);
  const reply = said('assistant', { usage: { model: 'claude-haiku-4-5-20251001', inputTokens: 99, outputTokens: 99, timestamp: '2026-01-19T11:42:10.652Z' } });
  await thread(root, 'T-both.json', { id: 'T-both', messages: [reply],
    usageLedger: { events: [{ id: 'event-a', timestamp: '2026-01-02T00:00:00.000Z', model: 'gpt-5', tokens: { input: 1, output: 2 } }] } });
  for (const [name, usageLedger] of [['T-bare', {}], ['T-text', 'not-an-object'], ['T-empty', { events: [] }], ['T-odd', { events: privateText }]]) {
    await thread(root, `${name}.json`, { id: name, usageLedger, messages: [reply] });
  }
  const { events, diagnostics } = await scan(root);
  const seen = name => events.filter(event => event.sessionId === hash('amp', name)).map(event => [event.model, event.tokens.input]);
  assert.equal(events.length, 6);
  assert.deepEqual(seen('T-both'), [['gpt-5', 1], ['claude-haiku-4-5-20251001', 99]]);
  for (const name of ['T-bare', 'T-text', 'T-empty', 'T-odd']) assert.deepEqual(seen(name), [['claude-haiku-4-5-20251001', 99]], name);
  assert.deepEqual([diagnostics.files, diagnostics.invalidRecords], [5, 0]);
});

test('Amp counts a call that is in both the ledger and the replies once', async t => {
  const root = await tree(t);
  const at = minute => `2026-05-01T10:0${minute}:00Z`;
  await thread(root, 'T-mixed.json', { id: 'T-mixed', usageLedger: { events: [
    // A message number written as text points at its reply all the same.
    { id: 'e1', timestamp: at(1), model: 'gpt-5', tokens: { input: 100, output: 10 }, toMessageId: 'm1' },
    { id: 'e2', timestamp: at(2), model: 'gpt-5', tokens: { input: 200, output: 20 } },
  ] }, messages: [
    said('assistant', { messageId: 'm1', usage: { model: 'gpt-5', inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 50, cacheCreationInputTokens: 5, timestamp: at(1) } }),
    // Points at no reply, but has an entry's fresh counts: the same call.
    said('assistant', { messageId: 'm2', usage: { model: 'gpt-5', inputTokens: 200, outputTokens: 20, timestamp: at(2) } }),
    // Written after the ledger stopped: a call of its own.
    said('assistant', { messageId: 'm3', usage: { model: 'gpt-5', inputTokens: 300, outputTokens: 30, cacheReadInputTokens: 70, timestamp: at(3) } }),
  ] });
  const { events } = await scan(root);
  assert.deepEqual(shape(events), [
    ['gpt-5', '2026-05-01T10:01:00.000Z', { input: 100, cacheRead: 50, cacheWrite: 5, output: 10 }],
    ['gpt-5', '2026-05-01T10:02:00.000Z', { input: 200, cacheRead: 0, cacheWrite: 0, output: 20 }],
    ['gpt-5', '2026-05-01T10:03:00.000Z', { input: 300, cacheRead: 70, cacheWrite: 0, output: 30 }],
  ]);
  assert.equal(events[2].id, hash('amp', ['T-mixed', 'message', 'm3']));
});

test('Amp counts a total above its parts as the part the record does not name', async t => {
  const root = await tree(t);
  await thread(root, 'T-over.json', { id: 'T-over', messages: [
    // Its cache counts are named, so the rest is output it does not list.
    said('assistant', { messageId: 1, usage: { model: 'gpt-5', inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 80, totalTokens: 120, timestamp: '2026-05-02T10:00:00Z' } }),
    // No cache counts beside it, and none anywhere else that says read or written: read.
    said('assistant', { messageId: 2, usage: { model: 'gpt-5', inputTokens: 10, outputTokens: 5, totalTokens: 60, timestamp: '2026-05-02T10:01:00Z' } }),
  ] });
  // A bare total whose thread has nothing before it to split it by is read as input, whatever other threads hold.
  await thread(root, 'T-bare.json', { id: 'T-bare', messages: [
    said('assistant', { messageId: 1, usage: { model: 'gpt-5', totalTokens: 100, timestamp: '2026-05-02T11:00:00Z' } }),
  ] });
  await thread(root, 'T-unknown.json', { id: 'T-unknown', messages: [
    said('assistant', { messageId: 1, usage: { model: 'brand-new', totalTokens: 100, timestamp: '2026-05-02T12:00:00Z' } }),
  ] });
  const { events, diagnostics } = await scan(root);
  const sessions = { [hash('amp', 'T-over')]: 'over', [hash('amp', 'T-bare')]: 'bare', [hash('amp', 'T-unknown')]: 'unknown' };
  assert.deepEqual(events.map(event => [sessions[event.sessionId], event.tokens]).sort((a, b) => a[0].localeCompare(b[0])), [
    ['bare', { input: 100, cacheRead: 0, cacheWrite: 0, output: 0 }],
    ['over', { input: 10, cacheRead: 80, cacheWrite: 0, output: 30 }],
    ['over', { input: 10, cacheRead: 45, cacheWrite: 0, output: 5 }],
    // Nothing to split by: all input.
    ['unknown', { input: 100, cacheRead: 0, cacheWrite: 0, output: 0 }],
  ]);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Amp gives a record without a usable time its nearest neighbour\'s, and drops it only when the thread has none', async t => {
  const root = await tree(t);
  const reply = (messageId, timestamp) => said('assistant', { messageId, usage: { model: 'gpt-5', inputTokens: messageId, outputTokens: 1, ...(timestamp ? { timestamp } : {}) } });
  await thread(root, 'T-times.json', { id: 'T-times', messages: [
    reply(1), reply(2, 'yesterday'),
    // A message without usage still has a time to lend.
    said('user', { messageId: 3, timestamp: '2026-05-03T09:00:00Z' }),
    reply(4), reply(5, '2026-05-03T10:00:00Z'), reply(6),
  ] });
  await thread(root, 'T-timeless.json', { id: 'T-timeless', messages: [reply(1), reply(2, 'yesterday')] });
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.tokens.input, event.timestamp]), [
    [1, '2026-05-03T09:00:00.000Z'], [2, '2026-05-03T09:00:00.000Z'], [4, '2026-05-03T09:00:00.000Z'],
    [5, '2026-05-03T10:00:00.000Z'], [6, '2026-05-03T10:00:00.000Z']]);
  assert.equal(diagnostics.invalidRecords, 2);
});

test('Amp counts a call once across rescans and copied folders, and keeps threads apart', async t => {
  const root = await tree(t);
  const backup = join(dirname(root), 'backup');
  const ledger = (id, undated = '2026-03-01T10:01:00.000Z') => ({ id, usageLedger: { events: [
    { id: 'e1', timestamp: '2026-03-01T10:00:00Z', model: 'gpt-5', tokens: { input: 100, output: 10 } },
    // No ID of its own: the thread and the moment identify it.
    { timestamp: undated, model: 'gpt-5', tokens: { input: 200, output: 20 } },
  ] } });
  const replies = (id, second, output) => ({ id, messages: [
    { role: 'assistant', messageId: 1, usage: { model: 'gpt-5', inputTokens: 300, outputTokens: output, timestamp: '2026-03-01T11:00:00Z' } },
    { role: 'assistant', messageId: second, usage: { model: 'gpt-5', inputTokens: 400, outputTokens: 40, timestamp: '2026-03-01T11:01:00Z' } },
    { role: 'assistant', usage: { model: 'gpt-5', inputTokens: 500, outputTokens: 50, timestamp: '2026-03-01T11:02:00Z' } },
  ] });
  await thread(root, 'T-a.json', ledger('T-a'));
  // Another thread may reuse the same ledger IDs and message numbers.
  await thread(root, 'T-b.json', ledger('T-b'));
  await thread(root, 'T-c.json', replies('T-c', 2, 30));
  await thread(root, 'T-d.json', replies('T-d', 2, 30));
  // The backup spells the same moment and the same message number differently,
  // and holds an older copy written before one reply had finished.
  await thread(backup, 'T-a.json', ledger('T-a', '2026-03-01T19:01:00+09:00'));
  await thread(backup, 'archive/2026/T-c.json', replies('T-c', '2', 12));
  const { events, diagnostics } = await scan([root, backup, root]);
  assert.equal(diagnostics.files, 4 + 2 + 4);
  assert.equal(events.length, 10 + 5 + 10);
  const sessions = Object.fromEntries(['T-a', 'T-b', 'T-c', 'T-d'].map(id => [hash('amp', id), id]));
  assert.deepEqual(mergeEvents(events).map(event => [sessions[event.sessionId], event.tokens.input, event.tokens.output].join(' ')).sort(), [
    'T-a 100 10', 'T-a 200 20', 'T-b 100 10', 'T-b 200 20',
    'T-c 300 30', 'T-c 400 40', 'T-c 500 50', 'T-d 300 30', 'T-d 400 40', 'T-d 500 50',
  ]);
});

test('Amp skips files that are not usable threads and says so', async t => {
  const root = await tree(t);
  const usage = { model: 'gpt-5', inputTokens: 10, outputTokens: 1, timestamp: '2026-04-01T00:00:00Z' };
  await thread(root, 'T-good.json', { id: 'T-good', messages: [{ role: 'assistant', messageId: 1, usage }] });
  await thread(root, 'deeper/still/T-nested.json', { id: 'T-nested', messages: [{ role: 'assistant', messageId: 1, usage }] });
  await thread(root, 'T-truncated.json', '{"id":"T-truncated","usageLedger":{"events":[{"id":"e1","timest');
  await thread(root, 'T-number.json', '7');
  await thread(root, 'T-list.json', [{ id: 'T-list', messages: [{ role: 'assistant', usage }] }]);
  // Without an ID of its own a thread is named for its file. Usage in a file
  // named for no thread is not counted; a file with none is simply not a thread.
  await thread(root, 'T-anonymous.json', { messages: [{ role: 'assistant', messageId: 1, usage }] });
  await thread(root, 'T-blank-id.json', { id: '  ', usageLedger: { events: [{ id: 'e1', timestamp: '2026-04-01T00:00:00Z', model: 'gpt-5', tokens: { total: 9 } }] } });
  await thread(root, 'unnamed.json', { messages: [{ role: 'assistant', messageId: 1, usage }] });
  await thread(root, 'T-nothing.json', { messages: [{ role: 'assistant', model: 'gpt-5', usage: privateText }, { role: 'user', usage: { inputTokens: 5 } }] });
  await thread(root, 'T-idle.json', { id: 'T-idle', messages: [] });
  await thread(root, 'notes.txt', privateText);
  await writeFile(join(root, 'secrets.json'), JSON.stringify({ apiKey: privateText, id: 'T-x', messages: [{ role: 'assistant', usage }] }));
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.sessionId, event.tokens.input]).sort(),
    [[hash('amp', 'T-good'), 10], [hash('amp', 'T-nested'), 10], [hash('amp', 'T-anonymous'), 10], [hash('amp', 'T-blank-id'), 9]].sort());
  assert.deepEqual(diagnostics, { files: 10, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 1,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 3 });
});

test('Amp treats a missing data folder as nothing to read', async t => {
  const root = await tree(t);
  const missing = await scan(root);
  assert.deepEqual([missing.events, missing.diagnostics.files, missing.diagnostics.unreadableFiles], [[], 0, 0]);
  // A folder without threads, and a "threads" that is a file.
  await mkdir(root, { recursive: true });
  assert.deepEqual((await scan(root)).events, []);
  await writeFile(join(root, 'threads'), privateText);
  const odd = await scan(root);
  assert.deepEqual([odd.events, odd.diagnostics.files], [[], 0]);
});

test('Amp data folders come from AMP_DATA_DIR, or the home directory', () => {
  const home = join('/home', 'someone');
  const standard = join(home, '.local', 'share', 'amp');
  assert.deepEqual(ampRoots(home, {}), [standard]);
  assert.deepEqual(ampRoots(home), [standard]);
  assert.deepEqual(ampRoots(home, { AMP_DATA_DIR: ' , ' }), [standard]);
  assert.deepEqual(ampRoots(home, { AMP_DATA_DIR: '/data/amp' }), ['/data/amp']);
  assert.deepEqual(ampRoots(home, { AMP_DATA_DIR: ' /data/amp , ~/old-amp,~,, /data/amp ,relative/amp' }),
    ['/data/amp', join(home, 'old-amp'), home, 'relative/amp']);
  // Amp's own folder is the same on every platform; XDG_DATA_HOME does not move it.
  assert.deepEqual(ampRoots(home, { XDG_DATA_HOME: '/xdg' }), [standard]);
  // Without a home directory there is no default, and "~" cannot be resolved.
  assert.deepEqual(ampRoots(undefined, {}), []);
  assert.deepEqual(ampRoots('', { AMP_DATA_DIR: '~/amp,~,/data/amp' }), ['/data/amp']);
});

// A thread part-way through, and the same thread later: more replies, one written
// with only a total, and a ledger written for the calls after the replies.
const growing = (() => {
  const at = minute => `2026-07-01T10:0${minute}:00.000Z`;
  const reply = (messageId, minute, usage) => ({ role: 'assistant', ...(messageId === null ? {} : { messageId }),
    usage: { model: 'gpt-5', timestamp: at(minute), ...usage } });
  const early = [
    reply(1, 1, { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 900, cacheCreationInputTokens: 50 }),
    reply(2, 2, { totalTokens: 300 }),
    reply(3, 3, { inputTokens: 20, outputTokens: 2, totalTokens: 100 }),
    reply(null, 4, { inputTokens: 30, outputTokens: 3 }),
  ];
  const later = [...early,
    reply(5, 5, { inputTokens: 40, outputTokens: 4, cacheReadInputTokens: 10, cacheCreationInputTokens: 400 }),
    reply(null, 6, { inputTokens: 30, outputTokens: 3 }),
    // The same record written twice.
    reply(null, 4, { inputTokens: 30, outputTokens: 3 }),
  ];
  const entry = (id, minute, tokens, toMessageId) => ({ id, timestamp: at(minute), model: 'gpt-5', tokens, ...(toMessageId ? { toMessageId } : {}) });
  const ledger = { events: [entry('e1', 1, { input: 100, output: 10 }, 1), entry('e2', 2, { total: 300 }, 2), entry('e3', 3, { input: 20, output: 2, total: 100 }, 3),
    entry('e4', 4, { input: 30, output: 3 }), entry('e5', 5, { input: 40, output: 4 }, 5), entry('e6', 6, { input: 30, output: 3 }),
    // A call no reply was written for.
    entry('e7', 7, { input: 70, output: 7 })] };
  return { short: { id: 'T-grow', messages: early }, full: { id: 'T-grow', messages: later, usageLedger: ledger } };
})();
const sums = rows => ['input', 'cacheRead', 'cacheWrite', 'output'].map(key => rows.reduce((sum, row) => sum + row.tokens[key], 0));

test('Amp keeps every row\'s ID and counts as a thread grows and gains a ledger', async t => {
  const root = await tree(t);
  await thread(root, 'T-grow.json', growing.short);
  const short = await scan(root);
  await thread(root, 'T-grow.json', growing.full);
  // A copy of the thread from before it grew, in a second folder.
  const backup = join(dirname(root), 'backup');
  await thread(backup, 'T-grow.json', growing.short);
  const full = await scan([root, backup]);
  assert.equal(mergeEvents(full.events).length, 8);
  const ids = new Set(full.events.map(event => event.id));
  assert.deepEqual(short.events.filter(event => !ids.has(event.id)), []);
  assert.deepEqual(sums(mergeEvents(short.events, full.events)), sums(mergeEvents(full.events)));
});

test('Amp row IDs are the ones exports from this version on are merged by', async t => {
  const root = await tree(t);
  await thread(root, 'T-grow.json', growing.full);
  const { events } = await scan(root);
  assert.deepEqual(events.map(event => event.id), [
    '15da612a9e008b464d4b8aaea8bdbec10b2a68ee13fdca8a47f979bb76d970cb',
    '6ab3f2f246f5c7f80e0850e31c09b0bee4e292033e174b355a35139f0cc5ce2b',
    '3ec13c9a1c6812ecfe7302ab526bed9cda5a65db083537fbcaf6142d34e4f7f3',
    '8db08b4de360b341dfa0e24a9d5a57300061c0fdc13a2d5173c82e15532b4b31',
    'a508022c890f76baa8569d7f5a851c7165c7fd269c0510b46513df5fac9fd5e9',
    '390fe9a8bad5867d35c4765b1562c88f3e2f9e5864aa7fddd5c15b92bf29f6b5',
    '5c5ab7f2dd1e1f2239a128fa6492d052804f99a5899f92680950c1b1bf51c204',
    '224e0231629d7dcf11fa054a3b0a847db79789e8b1d4c038b6b7d2b61f89b872',
  ]);
});
