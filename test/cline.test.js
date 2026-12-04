import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { clineRoots, scanCline } from '../src/extra-agents/cline.js';
import { hash, mergeEvents } from '../src/core.js';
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
    // Not requests: one still running, one being streamed, damaged text, an all-zero row, and the two totals.
    request(11, {}),
    request(12, used(500, 50, 10, 10, { cost: 0.004 }), { partial: true }),
    { ...request(13, {}), text: '{malformed' },
    { ...request(13, {}), text: '[1,2]' },
    { ...request(13, {}), text: 5 },
    request(14, used(0, 0, 0, 0, { cost: 0.5 })),
    request(15, { tokensIn: 1, tokensOut: 1, cacheReads: 0 }),
    request(16, { cost: 0.5 }),
    { ...request(17, used(8, 2, 1, 1, { cost: 0.5 })), say: 'deleted_api_reqs' },
    { ...request(18, used(8, 2, 1, 1, { source: 'subagents' })), say: 'subagent_usage' },
    { ...request(19, used(8, 2, 1, 1)), type: 'ask' },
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
  ]);
  assert.ok(events.every(event => event.agent === 'cline' && event.machineId === 'local-machine'
    && event.sessionId === hash('cline', 'task:1790000000000')));
  assert.equal(new Set(events.map(event => event.id)).size, events.length);
  assert.equal(estimateUsd(events[0]), 0.002);
  assert.ok(estimateUsd(events[3]) > 0);
  assert.deepEqual([toolEvents, activityEvents], [[], []]);
  assert.deepEqual(diagnostics, { files: 1, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 });
});

test('Cline extension rows with broken counters or no time of their own are counted as invalid', async t => {
  const root = await tree(t);
  const whole = used(1, 1, 0, 0, { cost: 0.5 });
  await put(root, 'tasks/task-a/ui_messages.json', [
    request(1, used('1', 1)),
    request(2, used(-1, 1)),
    request(3, used(1.5, 1)),
    request(4, used(Number.MAX_SAFE_INTEGER, 1)),
    request(5, used(2 ** 60, 1)),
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
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(seen(events), [['claude-sonnet-4-20250514', iso(7), { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 }, 0.5]]);
  assert.equal(diagnostics.invalidRecords, 13);
});

test('Cline CLI transcripts take the cache out of the input count and skip totals that do not add up', async t => {
  const root = await tree(t);
  await put(root, 'data/sessions/session-a/session-a.messages.json', transcript('session-a', [
    reply(60, spent(100, 15, 25, 10, { cost: 0 }), { id: 'assistant-1' }),
    // The same millisecond under another ID is another request.
    reply(60, spent(120, 16, 20, 10, { cost: 0.0002 }), { id: 'assistant-2' }),
    reply(61, spent(110, 30, 80, 30), { model: 'openai/gpt-5.2' }),
    // No `ts`: the written time is used, with a timezone and whole seconds or three decimals.
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: '2026-09-20T12:01:05+02:00' },
    { ...reply(0, spent(15, 2, 3, 4), { model: null }), ts: undefined, timestamp: ` ${iso(6.5)} ` },
    // Not usage: other roles, no counters, a missing counter, and an all-zero row.
    { role: 'user', ts: start, metrics: spent(10, 1) },
    { role: 'assistant', ts: start, content: privateText },
    { role: 'assistant', ts: start, metrics: [] },
    reply(70, { inputTokens: 10, outputTokens: 2, cacheWriteTokens: 1 }),
    reply(71, { inputTokens: 20 }),
    reply(72, spent(0, 0, 0, 0, { cost: 0.5 })),
    // Invalid: more cache than input, a count that is not a whole number, and unusable times.
    reply(80, spent(5, 2, 4, 2, { cost: 0.5 })),
    reply(81, spent('15', 2, 3, 4, { cost: 0.5 })),
    reply(82, spent(2 ** 60, 2, 2 ** 60, 1)),
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined },
    { ...reply(0, spent(15, 2, 3, 4)), ts: String(start) },
    { ...reply(0, spent(15, 2, 3, 4)), ts: 'invalid', timestamp: iso(90) },
    { ...reply(0, spent(15, 2, 3, 4)), ts: null, timestamp: iso(90) },
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: '2026-09-20T10:01:02' },
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: '2026-09-20T10:01:02.5Z' },
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: '2026-09-20 10:01:02Z' },
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: '2026-13-20T10:01:02Z' },
    { ...reply(0, spent(15, 2, 3, 4)), ts: undefined, timestamp: start },
  ]));
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(seen(events), [
    ['claude-sonnet-4-20250514', iso(60), { input: 65, cacheRead: 25, cacheWrite: 10, output: 15 }, undefined],
    ['claude-sonnet-4-20250514', iso(60), { input: 90, cacheRead: 20, cacheWrite: 10, output: 16 }, 0.0002],
    ['gpt-5.2', iso(61), { input: 0, cacheRead: 80, cacheWrite: 30, output: 30 }, undefined],
    ['claude-sonnet-4-20250514', iso(3), { input: 8, cacheRead: 3, cacheWrite: 4, output: 2 }, undefined],
    ['unknown', iso(6.5), { input: 8, cacheRead: 3, cacheWrite: 4, output: 2 }, undefined],
  ]);
  assert.ok(events.every(event => event.agent === 'cline' && event.sessionId === hash('cline', 'cli:session-a')));
  assert.equal(new Set(events.map(event => event.id)).size, 5);
  // The transcript's typed text has no ID of its own to count a thank-you by.
  assert.deepEqual([toolEvents, activityEvents], [[], []]);
  assert.equal(diagnostics.invalidRecords, 12);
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
