import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { clineRoots, scanCline } from '../src/extra-agents/cline.js';
import { hash, mergeEvents, mergeToolEvents, TOKEN_KEYS } from '../src/core.js';
import { mergeActivityEvents } from '../src/activity.js';
import { estimateUsd } from '../src/pricing.js';

const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const start = Date.parse('2026-09-20T10:01:02.000Z');
const iso = seconds => new Date(start + seconds * 1000).toISOString();

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-cline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
}
async function scan(...roots) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const out = { machineId: 'local-machine', diagnostics, events: [], toolEvents: [], activityEvents: [] };
  for (const root of roots) await scanCline(root, out);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(privateText));
  assert.equal(diagnostics.unreadableFiles, 0);
  return out;
}

// An extension row: the counters travel as a JSON string beside the prompt.
const request = (seconds, counters, { model = 'claude-sonnet-4-20250514', ...rest } = {}) => ({
  ts: start + seconds * 1000, type: 'say', say: 'api_req_started',
  ...(model === null ? {} : { modelInfo: { modelId: model, providerId: 'anthropic', mode: 'act' } }),
  text: JSON.stringify({ request: privateText, ...counters }), ...rest });
const used = (tokensIn, tokensOut, cacheReads = 0, cacheWrites = 0, extra = {}) => ({ tokensIn, tokensOut, cacheReads, cacheWrites, ...extra });
// A CLI transcript message.
const reply = (seconds, metrics, { model = 'claude-sonnet-4-20250514', ...rest } = {}) => ({
  role: 'assistant', ts: start + seconds * 1000, content: privateText,
  ...(model === null ? {} : { modelInfo: { id: model, provider: 'anthropic' } }), metrics, ...rest });
const spent = (inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, extra = {}) =>
  ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, ...extra });
const transcript = (session, messages) => ({ version: 1, sessionId: session, title: privateText,
  messages: [{ role: 'user', timestamp: iso(0), content: `thanks ${privateText}` }, ...messages] });
const seen = events => events.map(event => [event.model, event.timestamp, event.tokens, event.recordedUsd]);

test('Cline extension tasks give one event per finished request, with its own cache buckets and recorded cost', async t => {
  const root = await tree(t);
  await put(root, 'tasks/1790000000000/ui_messages.json', [
    { ts: start, type: 'say', say: 'text', text: privateText },
    { ts: start, type: 'ask', ask: 'tool', text: JSON.stringify({ tool: 'readFile', path: privateText }) },
    request(1, used(100, 25, 10, 20, { cost: 0.002 })),
    // A router's vendor prefix comes off a model the catalog knows; an unknown name is kept whole.
    request(2, used(7, 3, 0, 0, { cost: '0.5' }), { model: 'anthropic/claude-sonnet-4-5' }),
    request(3, used(1, 0), { model: ' vendor/custom-model ' }),
    // A zero means Cline had no price for the model; anything that is not a plain amount is no cost either.
    request(4, used(5, 5, 0, 0, { cost: 0 })),
    request(5, used(5, 5, 0, 0, { cost: -1 })),
    request(6, used(5, 5, 0, 0, { cost: 'free' })),
    request(7, used(5, 5, 0, 0, { cost: '' })),
    // Older versions named no model, and some rows say only "unknown".
    request(8, used(200, 40, 20, 30, { cost: 0.004 }), { model: null }),
    request(9, used(9, 9), { model: 'UNKNOWN' }),
    request(10, used(9, 9), { model: '   ' }),
    // Not requests: one still running, damaged text, and rows with no tokens, even at a cost.
    request(11, {}),
    { ...request(13, {}), text: '{malformed' },
    { ...request(13, {}), text: '[1,2]' },
    { ...request(13, {}), text: 5 },
    request(14, used(0, 0, 0, 0, { cost: 0.5 })),
    request(16, { cost: 0.5 }),
    { ...request(19, used(8, 2, 1, 1)), type: 'ask' },
    // A row caught while being streamed counts, unless its whole version is there too.
    request(12, used(500, 50, 10, 10, { cost: 0.004 }), { partial: true }),
    request(20, used(3, 1), { partial: true }),
    request(20, used(4, 1)),
    // A missing cache counter is none.
    request(15, { tokensIn: 1, tokensOut: 1, cacheReads: 0 }),
    // The totals of deleted requests and of a batch of subagents: each stands for many requests.
    { ...request(17, used(8, 2, 1, 1, { cost: 0.5 })), say: 'deleted_api_reqs' },
    { ...request(18, used(6, 3, 0, 0, { source: 'subagents' })), say: 'subagent_usage' },
    { ...request(18, used(5, 0, 0, 0, { source: 'subagents' }), { model: null }), say: 'subagent_usage' },
    null, 'text', 7,
  ]);
  // Neither of these may stand in for a missing model.
  await put(root, 'tasks/1790000000000/task_metadata.json', { model_usage: [{ ts: start, model_id: 'claude-opus-4-20250514', mode: 'act' }], files: [privateText] });
  await put(root, 'tasks/1790000000000/api_conversation_history.json', [{ role: 'assistant', content: `<model>gpt-4o</model> ${privateText}` }]);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(seen(events), [
    ['claude-sonnet-4-20250514', iso(1), { input: 100, cacheRead: 10, cacheWrite: 20, output: 25 }, 0.002],
    ['claude-sonnet-4-5', iso(2), { input: 7, cacheRead: 0, cacheWrite: 0, output: 3 }, 0.5],
    ['vendor/custom-model', iso(3), { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 }, undefined],
    ['claude-sonnet-4-20250514', iso(4), { input: 5, cacheRead: 0, cacheWrite: 0, output: 5 }, undefined],
    ['claude-sonnet-4-20250514', iso(5), { input: 5, cacheRead: 0, cacheWrite: 0, output: 5 }, undefined],
    ['claude-sonnet-4-20250514', iso(6), { input: 5, cacheRead: 0, cacheWrite: 0, output: 5 }, undefined],
    ['claude-sonnet-4-20250514', iso(7), { input: 5, cacheRead: 0, cacheWrite: 0, output: 5 }, undefined],
    ['unknown', iso(8), { input: 200, cacheRead: 20, cacheWrite: 30, output: 40 }, 0.004],
    ['unknown', iso(9), { input: 9, cacheRead: 0, cacheWrite: 0, output: 9 }, undefined],
    ['unknown', iso(10), { input: 9, cacheRead: 0, cacheWrite: 0, output: 9 }, undefined],
    ['claude-sonnet-4-20250514', iso(12), { input: 500, cacheRead: 10, cacheWrite: 10, output: 50 }, 0.004],
    ['claude-sonnet-4-20250514', iso(20), { input: 4, cacheRead: 0, cacheWrite: 0, output: 1 }, undefined],
    ['claude-sonnet-4-20250514', iso(15), { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 }, undefined],
    ['claude-sonnet-4-20250514', iso(17), { input: 8, cacheRead: 1, cacheWrite: 1, output: 2 }, 0.5],
    ['claude-sonnet-4-20250514', iso(18), { input: 6, cacheRead: 0, cacheWrite: 0, output: 3 }, undefined],
    ['unknown', iso(18), { input: 5, cacheRead: 0, cacheWrite: 0, output: 0 }, undefined],
  ]);
  assert.deepEqual(events.map(event => event.aggregate ?? false), [...Array(13).fill(false), true, true, true]);
  assert.equal(events[14].id, hash('cline', ['task:1790000000000', 'subagent_usage', start + 18_000, 0]));
  assert.equal(events[15].id, hash('cline', ['task:1790000000000', 'subagent_usage', start + 18_000, 1]));
  assert.ok(events.every(event => event.agent === 'cline' && event.machineId === 'local-machine'
    && event.sessionId === hash('cline', 'task:1790000000000')));
  assert.equal(new Set(events.map(event => event.id)).size, events.length);
  assert.equal(estimateUsd(events[0]), 0.002);
  assert.ok(estimateUsd(events[3]) > 0);
  // The one row that asks to read a file is a tool call; the model's own text is not typed by anyone.
  assert.deepEqual([toolEvents.map(event => [event.name, event.timestamp]), activityEvents], [[['readFile', iso(0)]], []]);
  assert.deepEqual(diagnostics, { files: 1, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 });
});

test('Cline extension rows count the counters that are counts, and borrow a time when theirs is unusable', async t => {
  const root = await tree(t);
  const whole = used(1, 1, 0, 0, { cost: 0.5 });
  const one = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 };
  const output = { input: 0, cacheRead: 0, cacheWrite: 0, output: 1 };
  await put(root, 'tasks/task-a/ui_messages.json', [
    // No time of its own, and none earlier: the nearest later row's.
    { ...request(0, whole), ts: undefined },
    request(1, used('1', 1)),
    request(2, used(-1, 1)),
    request(3, used(1.5, 1)),
    // Too large to add up: nothing of it can be trusted.
    request(4, used(Number.MAX_SAFE_INTEGER, 1)),
    request(5, used(2 ** 60, 1)),
    // The nearest earlier row's time stands in for one that is missing or unusable.
    { ...request(6, whole), ts: undefined },
    { ...request(6, whole), ts: String(start) },
    { ...request(6, whole), ts: start + 0.5 },
    { ...request(6, whole), ts: -1 },
    { ...request(6, whole), ts: 0 },
    { ...request(6, whole), ts: 1e19 },
    { ...request(6, whole), ts: 8e15 },
    { ...request(6, whole), ts: null, timestamp: iso(6) },
    request(7, whole),
  ]);
  // A task with no time anywhere is named for the moment it began.
  await put(root, 'tasks/1790000000000/ui_messages.json', [{ ...request(0, whole), ts: undefined }]);
  await put(root, 'tasks/unnamed/ui_messages.json', [{ ...request(0, whole), ts: undefined }]);
  const { events, diagnostics } = await scan(root);
  const sonnet = 'claude-sonnet-4-20250514';
  assert.deepEqual(seen(events), [
    [sonnet, new Date(1_790_000_000_000).toISOString(), one, 0.5],
    [sonnet, iso(1), one, 0.5], [sonnet, iso(1), output, undefined], [sonnet, iso(2), output, undefined], [sonnet, iso(3), output, undefined],
    [sonnet, iso(5), output, undefined], ...Array(8).fill([sonnet, iso(5), one, 0.5]), [sonnet, iso(7), one, 0.5],
  ]);
  assert.equal(new Set(events.map(event => event.id)).size, events.length);
  assert.equal(diagnostics.invalidRecords, 2);
});

test('Cline CLI transcripts take the cache out of the input count, unless it is larger, and count what is valid', async t => {
  const root = await tree(t);
  await put(root, 'data/sessions/session-a/session-a.messages.json', transcript('session-a', [
    reply(60, spent(100, 15, 25, 10, { cost: 0 }), { id: 'assistant-1' }),
    // The same millisecond under another ID is another request.
    reply(60, spent(120, 16, 20, 10, { cost: 0.0002 }), { id: 'assistant-2' }),
    reply(61, spent(110, 30, 80, 30), { model: 'openai/gpt-5.2' }),
    // No `ts`: the written time is used, with a timezone and whole seconds or three decimals.
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: '2026-09-20T12:01:05+02:00' },
    { ...reply(0, spent(15, 2, 3, 4), { model: null }), ts: undefined, timestamp: ` ${iso(6.5)} ` },
    // Not usage: other roles, no counters, and an all-zero row.
    { role: 'user', ts: start, metrics: spent(10, 1) },
    { role: 'assistant', ts: start, content: privateText },
    { role: 'assistant', ts: start, metrics: [] },
    reply(72, spent(0, 0, 0, 0, { cost: 0.5 })),
    // A missing counter is none.
    reply(70, { inputTokens: 10, outputTokens: 2, cacheWriteTokens: 1 }),
    reply(71, { inputTokens: 20 }),
    // More cache than input: this input left the cache out. A count that is
    // not a whole number is none, and the rest still counts.
    reply(80, spent(5, 2, 4, 2, { cost: 0.5 })),
    reply(81, spent('15', 2, 3, 4, { cost: 0.5 })),
    reply(82, spent(2 ** 60, 2, 2 ** 60, 1)),
    // No usable `ts`: the written ISO time, else the nearest earlier message's.
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined },
    { ...reply(0, spent(15, 2, 3, 4)), ts: String(start) },
    { ...reply(0, spent(15, 2, 3, 4)), ts: 'invalid', timestamp: iso(90) },
    { ...reply(0, spent(15, 2, 3, 4)), ts: null, timestamp: iso(91) },
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: '2026-09-20T10:01:02' },
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: '2026-09-20T10:01:02.5Z' },
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: '2026-09-20 10:01:02Z' },
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: '2026-13-20T10:01:02Z' },
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: start },
  ]));
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  const sonnet = 'claude-sonnet-4-20250514';
  const usual = { input: 8, cacheRead: 3, cacheWrite: 4, output: 2 };
  assert.deepEqual(seen(events), [
    [sonnet, iso(60), { input: 65, cacheRead: 25, cacheWrite: 10, output: 15 }, undefined],
    [sonnet, iso(60), { input: 90, cacheRead: 20, cacheWrite: 10, output: 16 }, 0.0002],
    ['gpt-5.2', iso(61), { input: 0, cacheRead: 80, cacheWrite: 30, output: 30 }, undefined],
    [sonnet, iso(3), usual, undefined],
    ['unknown', iso(6.5), usual, undefined],
    [sonnet, iso(70), { input: 9, cacheRead: 0, cacheWrite: 1, output: 2 }, undefined],
    [sonnet, iso(71), { input: 20, cacheRead: 0, cacheWrite: 0, output: 0 }, undefined],
    [sonnet, iso(80), { input: 5, cacheRead: 4, cacheWrite: 2, output: 2 }, 0.5],
    [sonnet, iso(81), { input: 0, cacheRead: 3, cacheWrite: 4, output: 2 }, 0.5],
    [sonnet, iso(82), { input: 0, cacheRead: 0, cacheWrite: 1, output: 2 }, undefined],
    [sonnet, iso(82), usual, undefined], [sonnet, iso(82), usual, undefined],
    [sonnet, iso(90), usual, undefined], ...Array(6).fill([sonnet, iso(91), usual, undefined]),
  ]);
  assert.ok(events.every(event => event.agent === 'cline' && event.sessionId === hash('cline', 'cli:session-a') && !event.aggregate));
  assert.equal(new Set(events.map(event => event.id)).size, events.length);
  // The transcript's typed text has no ID of its own to count a thank-you by.
  assert.deepEqual([toolEvents, activityEvents], [[], []]);
  assert.equal(diagnostics.invalidRecords, 0);
  assert.equal(diagnostics.files, 1);
});

test('Cline counts a task once however many roots and layouts reach it', async t => {
  const root = await tree(t);
  const home = join(root, '.cline');
  const task = [request(1, used(8, 4)), request(2, used(3, 2, 1, 0, { cost: 0.25 }))];
  const session = transcript('same-id', [reply(3, spent(50, 5, 10, 0), { id: 'm1' }), reply(4, spent(60, 6), { messageId: 'm2' }),
    reply(5, spent(70, 7), { requestId: 'r3', id: 'm3' })]);
  await put(home, 'data/tasks/same-id/ui_messages.json', task);
  await put(home, 'data/sessions/same-id/same-id.messages.json', session);
  // An editor's copy of the task that has since gone one request further.
  const editor = join(root, 'Cursor', 'User', 'globalStorage', 'saoudrizwan.claude-dev');
  await put(editor, 'tasks/same-id/ui_messages.json', [...task, request(6, used(11, 1))]);

  const once = await scan(home);
  assert.deepEqual(once.events.map(event => event.tokens.input), [8, 3, 40, 60, 70]);
  // A task and a CLI session that share an ID stay two sessions.
  assert.deepEqual([...new Set(once.events.map(event => event.sessionId))], [hash('cline', 'task:same-id'), hash('cline', 'cli:same-id')]);

  // ~/.cline and ~/.cline/data see the same files as data/tasks and tasks, data/sessions and sessions.
  const twice = await scan(home, join(home, 'data'), home);
  assert.equal(twice.events.length, 15);
  assert.deepEqual(mergeEvents(twice.events).map(event => event.id).sort(), once.events.map(event => event.id).sort());

  const all = mergeEvents((await scan(home, join(home, 'data'), editor)).events);
  assert.deepEqual(all.map(event => [event.timestamp, event.tokens.input, event.recordedUsd]), [
    [iso(1), 8, undefined], [iso(2), 3, 0.25], [iso(3), 40, undefined], [iso(4), 60, undefined], [iso(5), 70, undefined], [iso(6), 11, undefined]]);
  // Scanning again gives the same identities.
  assert.deepEqual((await scan(home)).events.map(event => event.id), once.events.map(event => event.id));
});

test('Cline keeps apart rows of one file that share a time or an ID, and tells tasks apart', async t => {
  const root = await tree(t);
  await put(root, 'tasks/task-a/ui_messages.json', [
    request(1, used(10, 1)), request(1, used(10, 1)),
    request(2, used(20, 2, 0, 0, { requestId: 'req-1' })), request(3, used(20, 2, 0, 0, { requestId: 'req-1' })),
    // The counters' own ID wins over the row's.
    request(4, used(30, 3, 0, 0, { id: 'inner' }), { id: 'outer' }), request(5, used(30, 3), { requestId: 'inner' }),
  ]);
  await put(root, 'tasks/task-b/ui_messages.json', [request(1, used(10, 1)), request(2, used(20, 2, 0, 0, { requestId: 'req-1' }))]);
  const { events } = await scan(root);
  assert.equal(events.length, 8);
  assert.equal(new Set(events.map(event => event.id)).size, 8);
  assert.equal(mergeEvents(events).length, 8);
  assert.equal(events[4].id, hash('cline', ['task:task-a', 'id', 'inner', 0]));
  assert.equal(events[5].id, hash('cline', ['task:task-a', 'id', 'inner', 1]));
  assert.equal(events[1].id, hash('cline', ['task:task-a', 'at', start + 1000, 1]));
});

test('Cline reads only the four layouts, and reports damaged files without stopping', async t => {
  const root = await tree(t);
  const row = [request(1, used(1, 1))];
  await put(root, 'tasks/healthy/ui_messages.json', row);
  await put(root, `tasks/${privateText}/ui_messages.json`, row);
  await put(root, 'sessions/cli-c/cli-c.messages.json', transcript('cli-c', [reply(2, spent(2, 2))]));
  // Not where a task or a session lives.
  await put(root, 'tasks/nested/task-b/ui_messages.json', row);
  await put(root, 'tasks/task-c/other.json', row);
  await put(root, 'tasks/ui_messages.json', row);
  await put(root, 'data/sessions/cli-b/another.messages.json', transcript('cli-b', [reply(2, spent(2, 2))]));
  await put(root, 'sessions/cli-d/cli-d.messages.json/note.txt', privateText);
  await put(root, 'settings/ui_messages.json', row);
  // Caught between truncating and writing: not an error.
  await put(root, 'tasks/unwritten/ui_messages.json', '');
  await put(root, 'tasks/damaged/ui_messages.json', '{"type":}');
  await put(root, 'tasks/object/ui_messages.json', { other: [] });
  await put(root, 'data/sessions/empty/empty.messages.json', {});
  await put(root, 'data/tasks/legacy/ui_messages.json', [request(3, used(8, 4), { model: 'vendor/legacy-model' })]);
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.sessionId, event.tokens.input]).sort(), [
    [hash('cline', 'task:healthy'), 1], [hash('cline', `task:${privateText}`), 1],
    [hash('cline', 'cli:cli-c'), 2], [hash('cline', 'task:legacy'), 8]].sort());
  assert.deepEqual(diagnostics, { files: 7, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 1,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 2 });
});

test('Cline is silent about a root that is not there', async t => {
  const root = await tree(t);
  await put(root, 'tasks', privateText);
  const { events, diagnostics } = await scan(join(root, 'missing'), join(root, 'missing', 'deeper'), root);
  assert.deepEqual(events, []);
  assert.deepEqual(Object.values(diagnostics), [0, 0, 0, 0, 0, 0, 0]);
});

test('Cline default roots cover the CLI home and every editor on every system', () => {
  const editors = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium'];
  const tail = editor => `${editor}/User/globalStorage/saoudrizwan.claude-dev`;
  const roots = clineRoots('/home/someone', { XDG_CONFIG_HOME: '/config', APPDATA: '/appdata', USERPROFILE: '/profile' }, 'linux');
  assert.equal(roots[0], '/home/someone/.cline');
  for (const editor of editors) {
    for (const base of ['/home/someone/Library/Application Support', '/config', '/appdata']) assert.ok(roots.includes(`${base}/${tail(editor)}`), `${base} ${editor}`);
  }
  assert.equal(roots.length, 16);

  // Unset or empty variables fall back to the usual folders.
  const plain = clineRoots('/Users/someone', { XDG_CONFIG_HOME: '', APPDATA: '', CLINE_DATA_DIR: ' , ' }, 'darwin');
  assert.ok(plain.includes(`/Users/someone/.config/${tail('Cursor')}`));
  assert.ok(plain.includes(`/Users/someone/AppData/Roaming/${tail('Code')}`));
  assert.ok(clineRoots('/home/someone', { USERPROFILE: '/profile' }, 'linux').includes(`/profile/AppData/Roaming/${tail('Code')}`));
  assert.equal(new Set(clineRoots('/h', { XDG_CONFIG_HOME: '/h/Library/Application Support' }, 'darwin')).size, 11);

  const windows = clineRoots('C:\\Users\\someone', { APPDATA: 'C:\\Users\\someone\\AppData\\Roaming' }, 'win32');
  assert.equal(windows[0], 'C:\\Users\\someone\\.cline');
  assert.ok(windows.includes('C:\\Users\\someone\\AppData\\Roaming\\Code - Insiders\\User\\globalStorage\\saoudrizwan.claude-dev'));

  // Without a home only the Windows variables can name a folder.
  assert.deepEqual(clineRoots(undefined, {}, 'linux'), []);
  assert.equal(clineRoots(undefined, { APPDATA: '/appdata' }, 'linux').length, 5);
  assert.equal(clineRoots('/home/someone', undefined, 'linux').length, 16);
});

test('CLINE_DATA_DIR replaces the default roots with a comma-separated list', () => {
  assert.deepEqual(clineRoots('/home/someone', { CLINE_DATA_DIR: ' ~/.cline , /mnt/storage/saoudrizwan.claude-dev,, ~ ,~/.cline, ~other' }, 'linux'),
    ['/home/someone/.cline', '/mnt/storage/saoudrizwan.claude-dev', '/home/someone', '~other']);
  assert.deepEqual(clineRoots(undefined, { CLINE_DATA_DIR: '~/.cline,/data' }, 'linux'), ['/data']);
});

// Extension rows, as Task.ask and Task.say write them.
const row = (seconds, type, kind, text, rest = {}) => ({ ts: start + seconds * 1000, type, [type]: kind, text,
  conversationHistoryIndex: 3, ...(type === 'say' ? { modelInfo: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5', mode: 'act' } } : {}), ...rest });
const shown = (seconds, type, tool, rest) => row(seconds, type, 'tool',
  JSON.stringify({ tool, path: privateText, content: privateText, diff: privateText, operationIsLocatedInWorkspace: true }), rest);
const mcp = (seconds, type, detail) => row(seconds, type, 'use_mcp_server', JSON.stringify({ arguments: privateText, uri: privateText, ...detail }));
const calls = events => events.map(event => [event.name, event.mcpServer, event.timestamp]);

test('Cline extension tasks count the row that shows a tool call, once, whether it was asked or auto-approved', async t => {
  const root = await tree(t);
  await put(root, 'tasks/task-a/ui_messages.json', [
    row(0, 'say', 'task', privateText),
    request(1, used(10, 1)),
    // Approved by hand: the ask is the call. Since 3.78 the finished read is logged again.
    shown(2, 'ask', 'readFile'),
    row(3, 'say', 'user_feedback', privateText),
    row(4, 'say', 'hook_status', JSON.stringify({ hookName: 'PreToolUse', toolName: 'read_file', status: 'completed' })),
    shown(5, 'say', 'readFile', { text: JSON.stringify({ tool: 'readFile', path: privateText, readLineStart: 1, readLineEnd: 9 }) }),
    // Auto-approved in the same request: a call of its own, as is a second ask.
    shown(6, 'say', 'readFile'),
    shown(7, 'ask', 'readFile'),
    request(8, used(10, 1)),
    // Before 3.78 nothing repeated an ask, so a read in the next request is another call.
    shown(9, 'say', 'readFile'),
    shown(10, 'say', 'listFilesRecursive'),
    shown(11, 'ask', 'editedExistingFile'),
    shown(11, 'ask', 'newFileCreated'),
    shown(12, 'say', 'searchFiles'),
    // Still streaming, damaged, nameless or not a call at all.
    shown(13, 'ask', 'fileDeleted', { partial: true }),
    row(13, 'ask', 'tool', '{damaged'),
    row(13, 'say', 'tool', JSON.stringify({ path: privateText })),
    row(13, 'say', 'tool', JSON.stringify([{ tool: 'readFile' }])),
    row(13, 'say', 'tool', undefined),
    row(13, 'say', 'user_feedback_diff', JSON.stringify({ tool: 'editedExistingFile', path: privateText, diff: privateText })),
    row(13, 'say', 'constructor', privateText),
    row(13, 'ask', 'toString', privateText),
    // A shell command, and what it printed.
    row(14, 'ask', 'command', privateText),
    row(15, 'ask', 'command_output', privateText),
    row(16, 'say', 'command_output', privateText),
    row(17, 'say', 'command', privateText),
    row(17, 'ask', 'command', privateText, { partial: true }),
    // The browser: one launch, two actions, and their screenshots.
    row(18, 'say', 'browser_action_launch', privateText),
    row(19, 'say', 'browser_action_result', JSON.stringify({ screenshot: privateText })),
    row(20, 'say', 'browser_action', JSON.stringify({ action: 'click', coordinate: privateText })),
    row(21, 'say', 'browser_action', JSON.stringify({ action: 'close' })),
    row(22, 'ask', 'browser_action_launch', privateText),
    // MCP goes through two wrapper tools; the server is named beside the arguments.
    mcp(23, 'ask', { serverName: 'github', type: 'use_mcp_tool', toolName: privateText }),
    row(24, 'say', 'mcp_server_request_started', ''),
    row(25, 'say', 'mcp_server_response', privateText),
    row(25, 'say', 'mcp_notification', privateText),
    mcp(26, 'say', { serverName: ' linear ', type: 'access_mcp_resource' }),
    mcp(27, 'say', { type: 'use_mcp_tool', toolName: privateText }),
    mcp(27, 'say', { serverName: 'github', type: privateText }),
    { ...mcp(27, 'ask', { serverName: 'github', type: 'use_mcp_tool' }), partial: true },
    // The tools that only talk: each writes one row of its own kind.
    row(28, 'ask', 'followup', JSON.stringify({ question: privateText, options: [privateText] })),
    row(29, 'ask', 'plan_mode_respond', JSON.stringify({ response: privateText })),
    row(30, 'say', 'completion_result', privateText),
    row(31, 'ask', 'completion_result', ''),
    row(32, 'ask', 'new_task', privateText),
    row(33, 'ask', 'condense', privateText),
    row(34, 'ask', 'report_bug', privateText),
    row(35, 'say', 'use_subagents', JSON.stringify({ prompts: [privateText] })),
    row(36, 'say', 'subagent', JSON.stringify({ status: 'completed', toolCalls: 9, items: [{ prompt: privateText, latestToolCall: privateText }] })),
    row(37, 'say', 'load_mcp_documentation', ''),
    row(38, 'say', 'generate_explanation', JSON.stringify({ title: privateText, status: 'complete' })),
    // Neither asks nor says of these kinds are calls.
    row(39, 'say', 'followup', privateText),
    row(39, 'say', 'new_task', privateText),
    row(39, 'ask', 'browser_action', privateText),
    row(39, 'ask', 'resume_task', ''),
    row(39, 'say', 'text', privateText),
    row(39, 'say', 'reasoning', privateText),
    // A call needs a time of its own.
    { ...shown(40, 'say', 'webFetch'), ts: undefined },
    { ...row(40, 'ask', 'command', privateText), ts: String(start) },
  ]);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.equal(events.length, 2);
  assert.deepEqual(calls(toolEvents), [
    ['readFile', null, iso(2)], ['readFile', null, iso(6)], ['readFile', null, iso(7)], ['readFile', null, iso(9)],
    ['listFilesRecursive', null, iso(10)], ['editedExistingFile', null, iso(11)], ['newFileCreated', null, iso(11)], ['searchFiles', null, iso(12)],
    ['execute_command', null, iso(14)], ['execute_command', null, iso(17)],
    ['browser_action', null, iso(18)], ['browser_action', null, iso(20)], ['browser_action', null, iso(21)], ['browser_action', null, iso(22)],
    ['use_mcp_tool', 'github', iso(23)], ['access_mcp_resource', 'linear', iso(26)], ['use_mcp_tool', null, iso(27)],
    ['ask_followup_question', null, iso(28)], ['plan_mode_respond', null, iso(29)], ['attempt_completion', null, iso(30)],
    ['new_task', null, iso(32)], ['condense', null, iso(33)], ['report_bug', null, iso(34)], ['use_subagents', null, iso(35)],
    ['load_mcp_documentation', null, iso(37)], ['generate_explanation', null, iso(38)],
  ]);
  assert.ok(toolEvents.every(event => event.agent === 'cline' && event.machineId === 'local-machine' && event.sessionId === events[0].sessionId));
  assert.equal(new Set(toolEvents.map(event => event.id)).size, toolEvents.length);
  // A row is named by its time and its place among the calls of that millisecond: no tool name, no argument.
  assert.equal(toolEvents[0].id, hash('cline', 'tool-call', ['task:task-a', 'tool', start + 2000, 0]));
  assert.equal(toolEvents[6].id, hash('cline', 'tool-call', ['task:task-a', 'tool', start + 11000, 1]));
  assert.deepEqual(activityEvents, []);
  assert.equal(diagnostics.invalidToolRecords, 2);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Cline extension tasks count a thank-you in the task and in typed feedback only', async t => {
  const root = await tree(t);
  await put(root, 'tasks/task-a/ui_messages.json', [
    row(0, 'say', 'task', `thanks for last time. ${privateText}`),
    { ...request(1, used(10, 1)), text: JSON.stringify({ request: `<task>\nthank you ${privateText}\n</task>`, ...used(10, 1) }) },
    row(2, 'say', 'text', 'thanks, that helps'),
    row(3, 'ask', 'followup', JSON.stringify({ question: 'thank you?', options: ['thanks'], selected: 'thanks' })),
    // Feedback typed while rejecting a tool, twice within one millisecond.
    shown(4, 'ask', 'editedExistingFile'),
    row(5, 'say', 'user_feedback', `no, thank you. ${privateText}`),
    row(5, 'say', 'user_feedback', 'thx'),
    row(6, 'say', 'user_feedback', `${privateText} without the word`),
    row(7, 'say', 'user_feedback', 'thanks', { partial: true }),
    row(8, 'say', 'user_feedback', '<environment_details>thanks</environment_details>'),
    row(9, 'say', 'user_feedback', undefined, { images: [privateText] }),
    row(10, 'say', 'user_feedback_diff', JSON.stringify({ tool: 'editedExistingFile', diff: 'thanks' })),
    row(11, 'say', 'command_output', 'thanks'),
    row(12, 'say', 'completion_result', 'thank you'),
    row(13, 'ask', 'user_feedback', 'thanks'),
    row(14, 'say', 'hook_output_stream', 'thanks'),
    { ...row(15, 'say', 'user_feedback', 'thanks'), ts: undefined },
  ]);
  const { activityEvents, toolEvents, diagnostics } = await scan(root);
  assert.deepEqual(activityEvents.map(event => [event.kind, event.timestamp, event.mode]),
    [['gratitude', iso(0), null], ['gratitude', iso(5), null], ['gratitude', iso(5), null]]);
  assert.ok(activityEvents.every(event => event.agent === 'cline' && event.sessionId === hash('cline', 'task:task-a')));
  assert.equal(activityEvents[1].id, hash('cline', 'gratitude', 'task:task-a', `${start + 5000} 0`));
  assert.equal(activityEvents[2].id, hash('cline', 'gratitude', 'task:task-a', `${start + 5000} 1`));
  assert.deepEqual(toolEvents.map(event => event.name), ['ask_followup_question', 'editedExistingFile', 'attempt_completion']);
  assert.equal(diagnostics.invalidRecords, 0);
});

// CLI transcript messages, as the session store writes them.
const said = (seconds, id, content, rest = {}) => ({ id, role: 'user', content, ts: start + seconds * 1000, ...rest });
const typedIn = (text, mode = 'act') => [{ type: 'text', text: `<user_input mode="${mode}">${text}</user_input>` }];
const use = (id, name) => ({ type: 'tool_use', id, name, input: { path: privateText, command: privateText } });
const result = (seconds, id, call, name) => said(seconds, id, [{ type: 'tool_result', tool_use_id: call, name, content: `thanks ${privateText}` }]);
const answer = (seconds, id, content, rest = {}) => ({ id, role: 'assistant', content, ts: start + seconds * 1000,
  modelInfo: { id: 'claude-sonnet-4-5', provider: 'anthropic' }, ...rest });
const stored = (session, messages, rest = {}) => ({ version: 1, updated_at: iso(0), agent: 'lead', sessionId: session,
  origin: { source: 'cli', mode: 'user', sessionId: session }, messages, system_prompt: privateText, ...rest });

test('Cline CLI transcripts count each tool_use block once, and the calls a provider ran by itself', async t => {
  const root = await tree(t);
  await put(root, 'data/sessions/session-a/session-a.messages.json', stored('session-a', [
    said(0, 'msg_u1', typedIn(privateText)),
    // A call needs no usage of its own.
    answer(1, 'msg_a1', [{ type: 'thinking', thinking: privateText }, { type: 'text', text: privateText },
      use('toolu_1', 'read_files'), use('toolu_2', 'run_commands')]),
    result(2, 'msg_a1_tool_toolu_1', 'toolu_1', 'read_files'),
    result(2, 'msg_a1_tool_toolu_2', 'toolu_2', 'run_commands'),
    // An MCP tool is offered as <server>__<tool>; a name that already says mcp__ is passed as it is.
    answer(3, 'msg_a2', [use('toolu_3', 'github__create_issue'), use('toolu_4', 'mcp__linear__list_issues'), use('toolu_5', 'editor')],
      { metrics: spent(100, 10, 20, 0) }),
    // Run by the provider, so kept beside the content with their results.
    answer(4, 'msg_a3', [{ type: 'text', text: privateText }], { metadata: { modelToolActivities: [
      { toolCallId: 'srvtoolu_1', toolName: 'web_search', execution: 'provider', input: { query: privateText }, output: privateText },
      { toolCallId: 'srvtoolu_2', toolName: 'Bash', execution: 'client', input: { command: privateText }, isError: true },
      { toolName: privateText.repeat(20) }, null, 'text'] } }),
    // Some providers number their calls from zero in every reply.
    answer(5, 'msg_a4', [use('call_0', 'read_files')]),
    answer(6, 'msg_a5', [use('call_0', 'search_codebase')]),
    // No ID: the message and the block's place stand in. No name: not a call.
    answer(7, 'msg_a6', [{ type: 'tool_use', name: 'skills', input: {} }, { type: 'tool_use', id: 'toolu_9', input: { name: privateText } },
      { type: 'tool_use', id: 'toolu_10', name: '  ' }]),
    // Not calls: a call without a time, a display-only copy, and blocks in a user message.
    { ...answer(8, 'msg_a7', [use('toolu_11', 'editor')]), ts: undefined },
    answer(9, 'msg_a8', [use('toolu_12', 'editor')], { metadata: { displayOnly: true } }),
    said(10, 'msg_u2', [use('toolu_13', 'editor')]),
    { id: 'msg_x', role: 'tool', ts: start + 11000, content: [use('toolu_14', 'editor')] },
  ]));
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(calls(toolEvents), [
    ['read_files', null, iso(1)], ['run_commands', null, iso(1)],
    ['github__create_issue', 'github', iso(3)], ['mcp__linear__list_issues', 'linear', iso(3)], ['editor', null, iso(3)],
    ['web_search', null, iso(4)], ['Bash', null, iso(4)],
    ['read_files', null, iso(5)], ['search_codebase', null, iso(6)], ['skills', null, iso(7)],
  ]);
  assert.ok(toolEvents.every(event => event.agent === 'cline' && event.sessionId === hash('cline', 'cli:session-a')));
  assert.equal(toolEvents[0].id, hash('cline', 'tool-call', ['cli:session-a', 'tool', 'toolu_1', 0]));
  assert.equal(toolEvents[8].id, hash('cline', 'tool-call', ['cli:session-a', 'tool', 'call_0', 1]));
  assert.equal(toolEvents[9].id, hash('cline', 'tool-call', ['cli:session-a', 'tool in', 'msg_a6', 0]));
  assert.equal(new Set(toolEvents.map(event => event.id)).size, 10);
  assert.deepEqual(events.map(event => [event.tokens.input, event.sessionId]), [[80, toolEvents[0].sessionId]]);
  assert.deepEqual(activityEvents, []);
  assert.equal(diagnostics.invalidToolRecords, 1);
});

test('Cline CLI transcripts count a thank-you inside the user_input wrapper, not in what the runtime writes around it', async t => {
  const root = await tree(t);
  const notice = '<mode_notice>The user switched from plan mode to act mode before sending this message.</mode_notice>';
  await put(root, 'sessions/session-a/session-a.messages.json', stored('session-a', [
    said(0, 'msg_u1', typedIn(`thanks! now ${privateText}`)),
    said(1, 'msg_u2', [{ type: 'text', text: `${notice}\n<user_input mode="act">thank you</user_input>` }]),
    // Older transcripts, and a prompt sent while the agent was running, are not wrapped.
    said(2, 'msg_u3', 'thx'),
    said(3, 'msg_u4', [{ type: 'text', text: 'ok, thanks' }, { type: 'image', data: privateText, mediaType: 'image/png' }], { metadata: { userRunSpan: 0 } }),
    // An attached file and a command's instructions are not typed.
    said(4, 'msg_u5', [{ type: 'text', text: `<user_input mode="plan">${privateText}</user_input>\n<file_content path="${privateText}">\nthanks\n</file_content>` },
      { type: 'file', path: privateText, content: 'thanks' }]),
    said(5, 'msg_u6', typedIn(`<user_command slash="review">thanks for ${privateText}</user_command> ${privateText}`)),
    said(6, 'msg_u7', [{ type: 'text', text: `<user_command slash="team">thank you ${privateText}</user_command>` }]),
    // Written by the runtime in the user's name.
    result(7, 'msg_a1_tool_toolu_1', 'toolu_1', 'read_files'),
    said(8, 'msg_u8', [{ type: 'tool_result', tool_use_id: 'toolu_2', name: 'editor', content: privateText }, { type: 'text', text: 'thanks' }]),
    said(9, 'msg_u9', [{ type: 'text', text: 'thanks' }], { metadata: { kind: 'compaction_summary', userRunSpan: 4 } }),
    said(10, 'msg_u10', [{ type: 'text', text: 'thanks' }], { metadata: { kind: 'completion_reminder', userRunSpan: 0 } }),
    said(11, 'msg_u11', [{ type: 'text', text: 'thanks' }], { metadata: { userRunSpan: 0, displayRole: 'system' } }),
    said(12, 'msg_u12', [{ type: 'text', text: 'thanks' }], { metadata: { displayOnly: true } }),
    said(13, 'msg_u13', typedIn(`[TASK RESUMPTION] thanks ${privateText}`)),
    said(14, 'msg_u14', typedIn(`System-delivered teammate async run updates:\nthanks ${privateText}`)),
    said(15, 'msg_u15', typedIn('The user approved switching to act mode. Continue with the approved plan now. thanks')),
    // Not the user, no ID of its own, or no time.
    answer(16, 'msg_a2', [{ type: 'text', text: 'thanks' }]),
    said(17, undefined, typedIn('thanks')),
    said(17, '  ', typedIn('thanks')),
    { ...said(18, 'msg_u16', typedIn('thanks')), ts: undefined },
    said(19, 'msg_u17', typedIn(privateText)),
    said(20, 'msg_u18', undefined),
    // An unclosed wrapper is read as it stands, and so opens with a tag.
    said(21, 'msg_u19', '<user_input mode="act">thanks'),
  ]));
  const { activityEvents, toolEvents, diagnostics } = await scan(root);
  assert.deepEqual(activityEvents.map(event => [event.kind, event.timestamp]),
    [['gratitude', iso(0)], ['gratitude', iso(1)], ['gratitude', iso(2)], ['gratitude', iso(3)]]);
  assert.ok(activityEvents.every(event => event.agent === 'cline' && event.sessionId === hash('cline', 'cli:session-a')));
  assert.equal(activityEvents[0].id, hash('cline', 'gratitude', 'cli:session-a', 'msg_u1'));
  assert.deepEqual(toolEvents, []);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Cline counts tool calls and thank-yous once however many roots and layouts reach a task', async t => {
  const root = await tree(t);
  const home = join(root, '.cline');
  const task = [row(0, 'say', 'task', 'thanks'), request(1, used(8, 4)), shown(2, 'ask', 'readFile'), shown(3, 'say', 'readFile'),
    row(4, 'say', 'command', privateText), row(5, 'say', 'user_feedback', 'thank you')];
  const session = stored('same-id', [said(0, 'msg_u1', typedIn('thanks')), answer(1, 'msg_a1', [use('toolu_1', 'editor')], { metrics: spent(50, 5) })]);
  await put(home, 'data/tasks/same-id/ui_messages.json', task);
  await put(home, 'data/sessions/same-id/same-id.messages.json', session);
  // An editor's copy of the task that has since gone further.
  const editor = join(root, 'Cursor', 'User', 'globalStorage', 'saoudrizwan.claude-dev');
  await put(editor, 'tasks/same-id/ui_messages.json', [...task, shown(6, 'say', 'searchFiles'), row(7, 'say', 'user_feedback', 'thx')]);

  const once = await scan(home);
  assert.deepEqual(once.toolEvents.map(event => event.name), ['readFile', 'execute_command', 'editor']);
  assert.equal(once.activityEvents.length, 3);
  // ~/.cline and ~/.cline/data reach the same files through two layouts each.
  const twice = await scan(home, join(home, 'data'), home);
  assert.equal(twice.toolEvents.length, 9);
  assert.equal(twice.activityEvents.length, 9);
  assert.equal(twice.events.length, 6);
  assert.deepEqual(mergeToolEvents(twice.toolEvents).map(event => event.id).sort(), once.toolEvents.map(event => event.id).sort());
  assert.deepEqual(mergeActivityEvents(twice.activityEvents).map(event => event.id).sort(), once.activityEvents.map(event => event.id).sort());

  const all = await scan(home, join(home, 'data'), editor);
  assert.deepEqual(mergeToolEvents(all.toolEvents).map(event => event.name), ['editor', 'readFile', 'execute_command', 'searchFiles']);
  assert.deepEqual(mergeActivityEvents(all.activityEvents).map(event => event.timestamp), [iso(0), iso(0), iso(5), iso(7)]);
  assert.equal(mergeEvents(all.events).length, 2);
});

test('Cline leaves the history a forked or restarted CLI session inherited to the session it came from', async t => {
  const root = await tree(t);
  const history = [
    said(0, 'msg_u1', typedIn('thanks')),
    answer(1, 'msg_a1', [use('toolu_1', 'read_files')], { metrics: spent(100, 10, 20, 0, { cost: 0.01 }) }),
    result(2, 'msg_a1_tool_toolu_1', 'toolu_1', 'read_files'),
    answer(3, 'msg_a2', [{ type: 'text', text: privateText }], { metrics: spent(200, 20) }),
  ];
  await put(root, 'data/sessions/1790000000000_aaaaa/1790000000000_aaaaa.messages.json', stored('1790000000000_aaaaa', history));
  // The fork starts as a copy, message for message, and then goes its own way.
  await put(root, 'data/sessions/1790000000500_bbbbb/1790000000500_bbbbb.messages.json', stored('1790000000500_bbbbb', [...history,
    said(10, 'msg_u2', typedIn('thank you')),
    answer(11, 'msg_a3', [use('toolu_2', 'editor'), use('toolu_1', 'read_files')], { metrics: spent(300, 30) }),
  ]));
  // The fork's running total starts from the history it copied: that is no usage beyond its transcript.
  await put(root, 'data/sessions/1790000000500_bbbbb/1790000000500_bbbbb.json', {
    version: 1, session_id: '1790000000500_bbbbb', started_at: iso(5), model: 'claude-sonnet-4-5',
    metadata: { aggregateUsage: { inputTokens: 600, outputTokens: 60, cacheReadTokens: 20, cacheWriteTokens: 0, totalCost: 0.01 } } });
  // Not a copy: an ID that another session happens to use at another time.
  await put(root, 'data/sessions/1790000000900_ccccc/1790000000900_ccccc.messages.json', stored('1790000000900_ccccc', [
    said(20, 'msg_u1', typedIn('thanks')),
    answer(21, 'msg_a1', [use('toolu_1', 'read_files')], { metrics: spent(400, 40) }),
  ]));
  const source = hash('cline', 'cli:1790000000000_aaaaa');
  const fork = hash('cline', 'cli:1790000000500_bbbbb');
  const other = hash('cline', 'cli:1790000000900_ccccc');
  const { events, toolEvents, activityEvents } = await scan(root, join(root, 'data'));
  assert.deepEqual(mergeEvents(events).map(event => [event.tokens.input, event.sessionId, event.recordedUsd]),
    [[80, source, 0.01], [200, source, undefined], [300, fork, undefined], [400, other, undefined]]);
  assert.deepEqual(mergeToolEvents(toolEvents).map(event => [event.timestamp, event.name, event.sessionId]).sort(),
    [[iso(1), 'read_files', source], [iso(11), 'editor', fork], [iso(11), 'read_files', fork], [iso(21), 'read_files', other]]);
  assert.deepEqual(mergeActivityEvents(activityEvents).map(event => [event.sessionId, event.timestamp]), [[source, iso(0)], [fork, iso(10)], [other, iso(20)]]);
});

test('Cline leaves a classic task that the SDK extension resumed to the task files it was converted from', async t => {
  const root = await tree(t);
  const warning = 'Warning: this is a legacy conversation, which means tool names may have changed. Please use the most up-to-date tools you are aware of.';
  await put(root, 'tasks/1790000000000/ui_messages.json', [row(0, 'say', 'task', 'thanks'), request(1, used(100, 10, 5, 5, { cost: 0.02 })),
    shown(2, 'say', 'readFile'), request(3, used(200, 20))]);
  // Resumed at 100s: the converted history is stamped with that time, and the task's totals sit on its last reply.
  await put(root, 'data/sessions/1790000000000/1790000000000.messages.json', stored('1790000000000', [
    said(100, 'msg_mr1_1', [{ type: 'text', text: `<task>\nthanks\n</task>\n${privateText}` }]),
    answer(100, 'msg_mr1_2', [use('toolu_old', 'read_file')], { modelInfo: undefined }),
    result(100, 'msg_mr1_3', 'toolu_old', 'read_file'),
    answer(100, 'msg_mr1_4', [{ type: 'text', text: privateText }], { metrics: spent(310, 30, 5, 5, { cost: 0.02 }), modelInfo: { id: 'claude-sonnet-4-20250514', provider: 'unknown' } }),
    said(100, 'msg_mr1_5', [{ type: 'text', text: warning }]),
    said(101, 'msg_u1', typedIn('thank you')),
    answer(102, 'msg_a1', [use('toolu_new', 'read_files')], { metrics: spent(50, 5) }),
  ], { origin: { source: 'vscode', mode: 'user', sessionId: '1790000000000' } }));
  const { events, toolEvents, activityEvents } = await scan(root);
  assert.deepEqual(events.map(event => [event.tokens.input, event.timestamp, event.recordedUsd]),
    [[100, iso(1), 0.02], [200, iso(3), undefined], [50, iso(102), undefined]]);
  assert.deepEqual(calls(toolEvents), [['readFile', null, iso(2)], ['read_files', null, iso(102)]]);
  assert.deepEqual(activityEvents.map(event => event.timestamp), [iso(0), iso(101)]);
});

test('Cline leaves a transcript imported from another agent to that agent, up to the import', async t => {
  const root = await tree(t);
  const origin = { source: 'desktop', mode: 'import', sessionId: 'x', trigger: 'claude-code' };
  const imported = [
    said(0, 'a1b2c3d4e5f6g7h8i9j0k', [{ type: 'text', text: 'thanks' }]),
    answer(1, 'b1b2c3d4e5f6g7h8i9j0k', [use('toolu_cc', 'Read')], { metrics: spent(10, 5, 1000, 500, { cost: 0 }) }),
    answer(2, 'c1b2c3d4e5f6g7h8i9j0k', [use('toolu_cd', 'Bash')], { metrics: spent(900, 5) }),
  ];
  const manifest = at => ({ version: 1, session_id: 'x', source: 'desktop', cwd: privateText, prompt: privateText,
    metadata: { title: privateText, sessionHistoryOrigin: { mode: 'import', trigger: 'claude-code' },
      importedFrom: { tool: 'claude-code', sourceSessionId: privateText, sourcePath: privateText, importedAt: at } } });
  // Carried on in Cline after the import.
  await put(root, 'sessions/resumed/resumed.messages.json', stored('resumed', [...imported,
    said(200, 'msg_u1', typedIn('thank you')), answer(201, 'msg_a1', [use('toolu_1', 'editor')], { metrics: spent(70, 7) })], { origin }));
  await put(root, 'sessions/resumed/resumed.json', manifest(iso(100)));
  // Never touched again, and one whose manifest does not say when it was imported.
  await put(root, 'sessions/untouched/untouched.messages.json', stored('untouched', imported, { origin }));
  await put(root, 'sessions/untouched/untouched.json', manifest(iso(100)));
  await put(root, 'sessions/undated/undated.messages.json', stored('undated', [...imported, answer(201, 'msg_a9', [use('toolu_9', 'editor')], { metrics: spent(70, 7) })], { origin }));
  await put(root, 'sessions/undated/undated.json', manifest('yesterday'));
  await put(root, 'sessions/bare/bare.messages.json', stored('bare', imported, { origin }));
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.tokens.input, event.timestamp]), [[70, iso(201)]]);
  assert.deepEqual(calls(toolEvents), [['editor', null, iso(201)]]);
  assert.deepEqual(activityEvents.map(event => event.timestamp), [iso(200)]);
  assert.deepEqual([diagnostics.invalidRecords, diagnostics.invalidToolRecords, diagnostics.files], [0, 0, 7]);
});

const running = (inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalCost = 0) =>
  ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalCost });
const manifestOf = (session, metadata) => ({ version: 1, session_id: session, source: 'cli', started_at: iso(0), status: 'completed',
  provider: 'anthropic', model: 'claude-sonnet-4-5', cwd: privateText, prompt: privateText, metadata: { title: privateText, ...metadata } });
const day = 86_400;

test('Cline CLI sessions count their sub-agents\' transcripts, and what the running total holds beyond every transcript', async t => {
  const root = await tree(t);
  const id = '1790000000000_aaaaa';
  const folder = `data/sessions/${id}`;
  await put(root, `${folder}/${id}.messages.json`, stored(id, [
    said(0, 'msg_u1', typedIn(privateText)),
    answer(10, 'msg_a1', [use('toolu_1', 'spawn_agent')], { metrics: spent(100, 10, 60, 0) }),
    answer(day + 5, 'msg_a2', [{ type: 'text', text: privateText }], { metrics: spent(200, 20, 100, 0) }),
  ]));
  // A sub-agent's transcript, whose IDs may repeat the session's, and a teammate's, written as a bare list.
  await put(root, `${folder}/agent_1.messages.json`, stored(id, [answer(20, 'msg_a1', [use('toolu_9', 'read_files')], { metrics: spent(50, 5) })]));
  await put(root, `${folder}/reviewer__task_1.messages.json`, [answer(30, 'msg_b1', privateText, { metrics: spent(40, 4) })]);
  await put(root, `${folder}/empty.messages.json`, '');
  // Its total for the session and every agent in it; the session's own figure beside it is smaller.
  await put(root, `${folder}/${id}.json`, manifestOf(id, { usage: running(300, 30, 160, 0), aggregateUsage: running(390 + 1001, 39 + 11, 160 + 600, 3, 1) }));
  // Totals that hold nothing more, a cost alone, and a total that is not whole.
  for (const [other, metadata] of [['b', { aggregateUsage: running(100, 10, 0, 0) }], ['c', { aggregatedAgentsCost: 5 }],
    ['d', { aggregateUsage: { inputTokens: 9999, outputTokens: 9999, cacheReadTokens: 0, cacheWriteTokens: 0 } }]]) {
    await put(root, `sessions/${other}/${other}.messages.json`, stored(other, [answer(40, `msg_${other}`, privateText, { metrics: spent(100, 10) })]));
    await put(root, `sessions/${other}/${other}.json`, manifestOf(other, metadata));
  }
  const { events, toolEvents, diagnostics } = await scan(root);
  const scope = hash('cline', `cli:${id}`);
  const mine = events.filter(event => event.sessionId === scope);
  assert.deepEqual(mine.map(event => [event.timestamp, event.tokens, event.aggregate ?? false]), [
    [iso(10), { input: 40, cacheRead: 60, cacheWrite: 0, output: 10 }, false],
    [iso(day + 5), { input: 100, cacheRead: 100, cacheWrite: 0, output: 20 }, false],
    [iso(20), { input: 50, cacheRead: 0, cacheWrite: 0, output: 5 }, false],
    [iso(30), { input: 40, cacheRead: 0, cacheWrite: 0, output: 4 }, false],
    // 1001 more input, of which 603 was cache, spread over the session's two days.
    ['2026-09-20T12:00:00.000Z', { input: 199, cacheRead: 300, cacheWrite: 2, output: 6 }, true],
    ['2026-09-21T12:00:00.000Z', { input: 199, cacheRead: 300, cacheWrite: 1, output: 5 }, true],
  ]);
  assert.ok(mine.slice(4).every(event => event.model === 'claude-sonnet-4-5'));
  assert.equal(mine[2].id, hash('cline', [`cli:${id}`, 'agent', 'agent_1', 'id', 'msg_a1', 0]));
  assert.equal(mine[4].id, hash('cline', [`cli:${id}`, 'beyond', '2026-09-20']));
  assert.equal(new Set(mine.map(event => event.id)).size, 6);
  // Only the session's own transcript is read for tool calls.
  assert.deepEqual(toolEvents.map(event => event.name), ['spawn_agent']);
  assert.equal(events.length, 6 + 3);
  assert.deepEqual([diagnostics.files, diagnostics.invalidRecords, diagnostics.unsupportedLogFiles], [4 + 6, 0, 0]);

  // Read again, and through the other layout, the same rows come back.
  const again = await scan(root, join(root, 'data'));
  assert.deepEqual(mergeEvents(again.events).map(event => event.id).sort(), mergeEvents(events).map(event => event.id).sort());
});

test('Cline counts the running total of a session with no usage of its own on the day it began', async t => {
  const root = await tree(t);
  await put(root, 'sessions/1790000000000_bbbbb/1790000000000_bbbbb.messages.json', stored('1790000000000_bbbbb', [said(0, 'msg_u1', 'hi')]));
  await put(root, 'sessions/1790000000000_bbbbb/1790000000000_bbbbb.json', { ...manifestOf('1790000000000_bbbbb', { aggregateUsage: running(50, 5, 0, 0) }), started_at: iso(3 * day) });
  // No manifest time: the session is named for the moment it began.
  await put(root, 'sessions/1790000000000_ccccc/1790000000000_ccccc.messages.json', stored('1790000000000_ccccc', []));
  await put(root, 'sessions/1790000000000_ccccc/1790000000000_ccccc.json', { ...manifestOf('1790000000000_ccccc', { aggregateUsage: running(50, 5, 0, 0) }), started_at: 'soon' });
  const { events } = await scan(root);
  assert.deepEqual(events.map(event => [event.timestamp, event.tokens.input, event.aggregate]),
    [['2026-09-23T12:00:00.000Z', 50, true], ['2026-09-21T12:00:00.000Z', 50, true]]);
});

test('Cline counts a resumed classic task\'s converted history when the task\'s own files are not in the scan', async t => {
  const root = await tree(t);
  const sessions = join(root, '.cline');
  const editor = join(root, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev');
  const warning = 'Warning: this is a legacy conversation, which means tool names may have changed. Please use the most up-to-date tools you are aware of.';
  await put(editor, 'tasks/1790000000000/ui_messages.json', [request(1, used(100, 10, 5, 5, { cost: 0.02 })), request(3, used(200, 20))]);
  await put(sessions, 'data/sessions/1790000000000/1790000000000.messages.json', stored('1790000000000', [
    said(100, 'msg_mr1_1', [{ type: 'text', text: privateText }]),
    answer(100, 'msg_mr1_2', [{ type: 'text', text: privateText }], { metrics: spent(310, 30, 5, 5, { cost: 0.02 }), modelInfo: { id: 'claude-sonnet-4-20250514', provider: 'unknown' } }),
    said(100, 'msg_mr1_3', [{ type: 'text', text: warning }]),
    answer(102, 'msg_a1', [use('toolu_new', 'read_files')], { metrics: spent(50, 5) }),
  ], { origin: { source: 'vscode', mode: 'user', sessionId: '1790000000000' } }));
  const alone = (await scan(sessions)).events;
  // The task's whole usage, written on one reply.
  assert.deepEqual(alone.map(event => [event.tokens, event.timestamp, event.recordedUsd, event.aggregate ?? false]), [
    [{ input: 300, cacheRead: 5, cacheWrite: 5, output: 30 }, iso(100), 0.02, true],
    [{ input: 50, cacheRead: 0, cacheWrite: 0, output: 5 }, iso(102), undefined, false]]);
  // Whichever root is read first, the task's own rows replace the copy.
  for (const roots of [[sessions, editor], [editor, sessions]]) {
    const { events } = await scan(...roots);
    assert.deepEqual(events.map(event => event.tokens.input).sort((a, b) => a - b), [50, 100, 200]);
  }
});

// Ids are a promise to every export made from this version on: a later scan
// of the same records gives every row, tool call and message the id pinned here.
function pinned(result, { events, tools = [], activities = [] }) {
  for (const [kind, ids] of [['events', events], ['toolEvents', tools], ['activityEvents', activities]]) {
    assert.deepEqual([...new Set(result[kind].map(event => event.id))].sort(), ids, kind);
  }
}

// A scan taken part-way through a session merges exactly with one taken later:
// every row, tool call and message it had keeps its id, and nothing is counted twice.
function grows(short, full) {
  for (const kind of ['events', 'toolEvents', 'activityEvents']) {
    const later = new Set(full[kind].map(event => event.id));
    for (const event of short[kind]) assert.ok(later.has(event.id), `${kind} ${event.id}`);
  }
  const sum = rows => Object.fromEntries(TOKEN_KEYS.map(key => [key, rows.reduce((whole, event) => whole + event.tokens[key], 0)]));
  assert.deepEqual(sum(mergeEvents(short.events, full.events)), sum(mergeEvents(full.events)));
}

const PINNED_CLINE = {
  events: [
    '08e69b03b32f432bda11e19b7de9f6b976c78ab17610d90cff5a16f59fe64c1c',
    '10e3ebddd09e97976042da376a5c16234bf56bc701e06da5e744eb5d69beae2e',
    '1b853cd2d55bee083f34d8297db40edd407bd5de2f422baf1d8c64841d9f0bcc',
    '3626ea85d52f70fabc094b3bfe2bc10e0d2d35a07ed589953521928211f2f88c',
    '3d52448d7e68d445f51bd8c1acbe717ca8485a7f77f79a7b310109eeebc5d6ca',
    '4ecde6b6719b37355aa5a9cc25f3aa7db0f4c98cefb8bed94d1f8d70e8b97fc2',
    '5e0a4bf8c38492c67cfefb57ccb1ad3aa5aa5ff04ffa0b23297eef9531a4e548',
    '6d07927757c0a38337b121b314771673fb4653dd1a710ec989d5c270ae896298',
    '8421b16921225d5263f630c28e61930d6c0006ba7bcfa866c152268ffb52fe9b',
    '87b07390ddb163e10b19ec0f9bb301ad9cce60923e56bad4df4d399bbc2d938d',
    'a192fbe48e7ca6ce50dc9eee2cb82478b486b993500a5abbb7005f5a333a533f',
    'b078e061910644ba88b5bd0e8b9b907013e2eab90a2787df9acc9da106caa54b',
    'b1473bf6d2d6261f158311e4e7ddc7f49938bba00f48225dbf87b4e3e4b2043b',
    'bd7bf95b50988bc875d069d01763f3fa4010b22aed0f410102d42b1018afb05e',
    'c2b66d63461d6f2e863300570510f35c2348618c93ff2051898726d017dd95cf',
    'c67b695d7451b987fd41287b1041517a90ff5c27f7ee74e0ee2c7908a33ec905',
    'e9d97604621eaf6a60bbf0fa82619bbd8427ba7d3c24e7b684dfe606dc968deb',
    'f797353e8da14dc6d44e8179437c129b5092a7986c32a2010c94b8fbdf8ccec9'],
  tools: [
    '384ba811a6d5ae323d9ce0ffdf9fa1af15051b00ce8f90c18cd8de2471d9ee3c',
    'cb4b493d730ac66c425f7e88b9ac0f723919fbec4783189572dbb158149c89b8'],
  activities: [
    '7f04b0f0783a680647ff28b14cac6e670f6debc5113cb097b8f8b5ec98ee71d5',
    'fbba1fa90a26779b12d8a925fc662cb0b61b5f7f1a9369b8408a20e851151cc0'],
};

test('Cline gives its rows the ids exports from this version on rely on, numbering requests it may not count among those that share their time or ID', async t => {
  const root = await tree(t);
  await put(root, 'tasks/1790000000000/ui_messages.json', [
    { ts: start, type: 'say', say: 'task', text: `thanks ${privateText}` },
    { ts: start, type: 'ask', ask: 'tool', text: JSON.stringify({ tool: 'readFile', path: privateText }) },
    // A row with no time of its own stands in with the one before it, and a later row shares that millisecond.
    request(1, used(100, 10)), request(1, used(50, 5), { ts: undefined }), request(1, used(70, 7)),
    // A missing counter, a broken one and an unfinished request, each before a row at the same millisecond.
    request(2, { tokensIn: 30, tokensOut: 3 }), request(2, used(20, 2)),
    request(3, used(40, 4, 0, 0, { cacheReads: 'x' })), request(3, used(41, 4)),
    request(4, used(60, 6), { partial: true }), request(4, used(61, 6)),
    // Rows that share a request ID.
    request(6, used(9, 1, 0, 0, { requestId: 'r1' })), request(7, used(8, 1, 0, 0, { requestId: 'r1', cacheWrites: -1 })), request(8, used(7, 1, 0, 0, { requestId: 'r1' })),
    { ts: start + 9000, type: 'say', say: 'deleted_api_reqs', text: JSON.stringify(used(500, 50)) },
  ]);
  await put(root, 'sessions/1790000000001_abc/1790000000001_abc.messages.json', stored('1790000000001_abc', [
    said(0, 'u1', `thanks ${privateText}`),
    answer(1, 'm1', [use('toolu_1', 'read_file')], { metrics: spent(100, 10, 20) }),
    // A broken \`ts\` beside an ISO time, and caches above the input.
    answer(2, 'm2', 'x', { metrics: spent(50, 5), ts: 'broken', timestamp: iso(2) }),
    answer(3, 'm3', 'x', { metrics: spent(10, 5, 30) }), answer(4, 'm3', 'x', { metrics: spent(10, 5) }),
  ]));
  await put(root, 'sessions/1790000000001_abc/helper.messages.json', { messages: [answer(5, 's1', 'x', { metrics: spent(40, 4) })] });
  await put(root, 'sessions/1790000000001_abc/1790000000001_abc.json', manifestOf('1790000000001_abc', { aggregateUsage: running(1250, 29, 50, 0) }));
  const result = await scan(root);
  pinned(result, PINNED_CLINE);
});

test('Cline rows keep their ids as a task or session grows, a request finishes, a sub-agent joins and the running total moves on', async t => {
  const rows = [{ ts: start, type: 'say', say: 'task', text: `thanks ${privateText}` },
    request(1, used(100, 10)), request(1, used(50, 5), { ts: undefined }), request(2, used(30, 3)), request(2, used(20, 2)),
    request(3, used(41, 4)), request(4, used(61, 6)), request(day + 5, used(9, 1, 0, 0, { requestId: 'r1' }))];
  const id = '1790000000001_abc';
  const messages = [said(0, 'u1', `thanks ${privateText}`), answer(1, 'm1', [use('toolu_1', 'read_file')], { metrics: spent(100, 10, 20) }),
    answer(2, 'm2', 'x', { metrics: spent(50, 5) }), answer(day + 3, 'm3', 'x', { metrics: spent(10, 5) })];
  const scanOf = async (task, session, { helper = false, total }) => {
    const root = await tree(t);
    await put(root, 'tasks/1790000000000/ui_messages.json', task);
    await put(root, `sessions/${id}/${id}.messages.json`, stored(id, session));
    if (helper) await put(root, `sessions/${id}/helper.messages.json`, { messages: [answer(5, 's1', 'x', { metrics: spent(40, 4) })] });
    // The running total holds 1000 input beyond every transcript, all along.
    await put(root, `sessions/${id}/${id}.json`, manifestOf(id, { aggregateUsage: running(...total) }));
    return scan(root);
  };
  // Everything up to the end of the first day.
  const firstDay = await scanOf(rows, messages.slice(0, 3), { helper: true, total: [1190, 19, 20, 0] });
  for (const short of [
    await scanOf(rows.slice(0, 3), messages.slice(0, 2), { total: [1100, 10, 20, 0] }),
    // A request still streaming, and one with a counter not yet written.
    await scanOf([...rows.slice(0, 3), request(2, { tokensIn: 30 }), request(2, used(20, 2)), request(3, used(40, 4), { partial: true })],
      messages.slice(0, 3), { total: [1150, 15, 20, 0] }),
    await scanOf(rows.slice(0, 7), messages.slice(0, 3), { helper: true, total: [1190, 19, 20, 0] }),
  ]) grows(short, firstDay);
  const full = await scanOf(rows, messages, { helper: true, total: [1200, 24, 20, 0] });
  for (const kind of ['events', 'toolEvents', 'activityEvents']) {
    const later = new Set(full[kind].map(event => event.id));
    assert.ok(firstDay[kind].every(event => later.has(event.id)), kind);
  }
  // The running total's surplus is spread over the days the session has usage
  // on. Reaching a second day moves half of it there, and the earlier export's
  // larger first-day row keeps the half that moved: 500 input twice.
  const sum = list => TOKEN_KEYS.map(key => list.reduce((whole, event) => whole + event.tokens[key], 0));
  const [merged, alone] = [sum(mergeEvents(firstDay.events, full.events)), sum(mergeEvents(full.events))];
  assert.deepEqual(merged.map((value, index) => value - alone[index]), [500, 0, 0, 0]);
});
