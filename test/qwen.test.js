import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { qwenRoots, qwenUsage, scanQwen } from '../src/extra-agents/qwen.js';
import { hash, mergeEvents } from '../src/core.js';

const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const project = `-Users-${privateText}-project`;

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-qwen-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function scan(...roots) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const out = { machineId: 'local-machine', diagnostics, events: [], toolEvents: [], activityEvents: [] };
  for (const root of roots) await scanQwen(root, out);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(privateText));
  assert.equal(diagnostics.unreadableFiles, 0);
  return out;
}
// One chat file under projects/<project>/. Strings are written as they are, to plant broken lines.
async function chat(root, name, lines, folder = project) {
  const path = join(root, 'projects', folder, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n'));
}
// An assistant record as Qwen Code writes it, with the conversation it must never leak.
const assistant = (usageMetadata, { time = '2026-02-23T14:24:56.857Z', session = 'session-one', model = 'qwen3-coder-plus', ...rest } = {}) => ({
  uuid: `uuid-${time}`, parentUuid: null, type: 'assistant', cwd: `/Users/${privateText}/project`, gitBranch: privateText,
  ...(session === null ? {} : { sessionId: session }), ...(time === null ? {} : { timestamp: time }),
  ...(model === null ? {} : { model }), message: { role: 'model', parts: [{ text: privateText }] }, usageMetadata, ...rest });
const user = said => ({ uuid: 'uuid-user', type: 'user', sessionId: 'session-one', timestamp: '2026-02-23T14:24:00.000Z',
  cwd: `/Users/${privateText}/project`, title: privateText, message: { role: 'user', parts: [{ text: said }] } });
const buckets = events => events.map(event => event.tokens);

test('Qwen token counts are split into four exclusive buckets', () => {
  const cases = [
    // Cache reads are part of the prompt count.
    [{ promptTokenCount: 1000, candidatesTokenCount: 200, cachedContentTokenCount: 400, totalTokenCount: 1200 }, [600, 400, 200, 0, 0]],
    // Thinking inside the candidates (the total has no room for it) is not added again.
    [{ promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50, cachedContentTokenCount: 400, totalTokenCount: 1200 }, [600, 400, 200, 0, 0]],
    // Thinking beside the candidates is added once.
    [{ promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50, cachedContentTokenCount: 400, totalTokenCount: 1250 }, [600, 400, 200, 50, 50]],
    [{ promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 10, cachedContentTokenCount: 5, totalTokenCount: 160 }, [95, 5, 50, 10, 10]],
    [{ promptTokenCount: 1000, candidatesTokenCount: 0, thoughtsTokenCount: 50, totalTokenCount: 1050 }, [1000, 0, 0, 50, 50]],
    // Only as much thinking as the total leaves room for; the rest of the gap stays unexplained.
    [{ promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 80, totalTokenCount: 1230 }, [1000, 0, 200, 30, 30]],
    [{ promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50, totalTokenCount: 1300 }, [1000, 0, 200, 50, 100]],
    // Without a total, thinking is taken to be inside the candidates.
    [{ promptTokenCount: 500, candidatesTokenCount: 120, thoughtsTokenCount: 30, cachedContentTokenCount: 80 }, [420, 80, 120, 0, 0]],
    // Without candidates, total minus prompt is the output, thinking included.
    [{ promptTokenCount: 1000, totalTokenCount: 1500 }, [1000, 0, 500, 0, 0]],
    [{ promptTokenCount: 1000, totalTokenCount: 1500, thoughtsTokenCount: 60 }, [1000, 0, 500, 0, 0]],
    [{ promptTokenCount: 1000, totalTokenCount: 900 }, [1000, 0, 0, 0, 0]],
    // Without candidates or a total, recorded thinking is all the output there is.
    [{ promptTokenCount: 100, thoughtsTokenCount: 20 }, [100, 0, 0, 20, 20]],
    // A total alone cannot say what was prompt and what was output.
    [{ totalTokenCount: 321 }, [0, 0, 0, 0, 321]],
    // A total too small for the candidates bounds them; one no larger than the prompt is ignored.
    [{ promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 120 }, [100, 0, 20, 0, 0]],
    [{ promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 90 }, [100, 0, 50, 0, 0]],
    // A cache count larger than its prompt is capped by it.
    [{ promptTokenCount: 100, candidatesTokenCount: 1, cachedContentTokenCount: 900 }, [0, 100, 1, 0, 0]],
    // Counts that are not whole numbers read as not recorded; a null candidate count is still a recorded zero.
    [{ promptTokenCount: '100', candidatesTokenCount: 7, cachedContentTokenCount: -5, thoughtsTokenCount: 1.5 }, [0, 0, 7, 0, 0]],
    [{ promptTokenCount: 100, candidatesTokenCount: null, totalTokenCount: 150 }, [100, 0, 0, 0, 50]],
    [{}, [0, 0, 0, 0, 0]],
  ];
  for (const [usage, [input, cacheRead, output, thinking, rest]] of cases) {
    assert.deepEqual(qwenUsage(usage), { input, cacheRead, output, thinking, rest }, JSON.stringify(usage));
  }
});

test('Qwen reads assistant usage from live and archived chats only', async t => {
  const root = await tree(t);
  await chat(root, 'chats/live.jsonl', [
    user(`thank you ${privateText}`),
    assistant({ promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 10, cachedContentTokenCount: 5, totalTokenCount: 160 }),
    // A local time is kept as the same moment in UTC.
    assistant({ promptTokenCount: 1000, totalTokenCount: 1500 }, { time: ' 2026-02-24T08:30:00+09:00 ', model: ' google/gemini-2.5-pro ' }),
    assistant({ promptTokenCount: 7, candidatesTokenCount: 3 }, { time: '1970-01-01T00:00:00Z', model: null }),
    assistant({ promptTokenCount: 1, candidatesTokenCount: 1 }, { time: '2026-02-24T00:00:01Z', model: 'vendor/some-future-model' }),
    { type: 'tool_result', sessionId: 'session-one', timestamp: '2026-02-23T14:25:00.000Z', toolCallResult: { callId: 'call-1', resultDisplay: privateText } },
    { type: 'system', subtype: 'chat_compression', usageMetadata: { promptTokenCount: 999, candidatesTokenCount: 999 }, timestamp: '2026-02-23T14:26:00.000Z' },
  ]);
  await chat(root, 'chats/archive/archived.jsonl', [
    assistant({ promptTokenCount: 10, candidatesTokenCount: 5 }, { time: '2026-02-24T03:00:00.000Z', session: 'archived-one' }),
    // No session ID: the record belongs to its project and file.
    assistant({ promptTokenCount: 20, candidatesTokenCount: 6 }, { time: '2026-02-24T04:00:00.000Z', session: null }),
    assistant({ promptTokenCount: 30, candidatesTokenCount: 7 }, { time: '2026-02-24T05:00:00.000Z', session: '  ' }),
  ]);
  const ignored = [assistant({ promptTokenCount: 9999, candidatesTokenCount: 9999 }, { session: 'ignored' })];
  await chat(root, 'chats/other/ignored.jsonl', ignored);
  await chat(root, 'chats/archive/nested/deep.jsonl', ignored);
  await chat(root, 'chats/notes.json', ignored);
  await chat(root, 'checkpoints/stray.jsonl', ignored);
  await chat(root, 'stray.jsonl', ignored);
  await writeFile(join(root, 'projects', 'stray.jsonl'), JSON.stringify(ignored[0]));

  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.model, event.timestamp, event.tokens]), [
    ['qwen3-coder-plus', '2026-02-23T14:24:56.857Z', { input: 95, cacheRead: 5, cacheWrite: 0, output: 60 }],
    ['gemini-2.5-pro', '2026-02-23T23:30:00.000Z', { input: 1000, cacheRead: 0, cacheWrite: 0, output: 500 }],
    ['unknown', '1970-01-01T00:00:00.000Z', { input: 7, cacheRead: 0, cacheWrite: 0, output: 3 }],
    ['vendor/some-future-model', '2026-02-24T00:00:01.000Z', { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 }],
    ['qwen3-coder-plus', '2026-02-24T03:00:00.000Z', { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 }],
    ['qwen3-coder-plus', '2026-02-24T04:00:00.000Z', { input: 20, cacheRead: 0, cacheWrite: 0, output: 6 }],
    ['qwen3-coder-plus', '2026-02-24T05:00:00.000Z', { input: 30, cacheRead: 0, cacheWrite: 0, output: 7 }],
  ]);
  assert.ok(events.every(event => event.agent === 'qwen-code' && event.machineId === 'local-machine' && event.recordedUsd === undefined));
  assert.deepEqual(events.map(event => event.sessionId), [
    ...Array(4).fill(hash('qwen-code', 'session-one')), hash('qwen-code', 'archived-one'),
    ...Array(2).fill(hash('qwen-code', `${project}-archived`)),
  ]);
  assert.equal(new Set(events.map(event => event.id)).size, 7);
  // The reference shows no tool-call or typed-message records with stable IDs, so none are read.
  assert.deepEqual([toolEvents, activityEvents], [[], []]);
  assert.deepEqual(diagnostics, { files: 2, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 });
});

test('Qwen counts a record kept in both chats and the archive once', async t => {
  const root = await tree(t);
  const backup = await tree(t);
  const transcript = [
    assistant({ promptTokenCount: 100, candidatesTokenCount: 50 }, { time: '2026-02-24T02:00:00.000Z', session: 'session-a' }),
    assistant({ promptTokenCount: 10, candidatesTokenCount: 5 }, { time: '2026-02-24T02:01:00.000Z', session: null }),
  ];
  await chat(root, 'chats/session-a.jsonl', transcript);
  await chat(root, 'chats/archive/session-a.jsonl', [...transcript,
    // Same moment, different counts: a different request.
    assistant({ promptTokenCount: 100, candidatesTokenCount: 51 }, { time: '2026-02-24T02:00:00.000Z', session: 'session-a' }),
    // Same counts split differently between candidates and thinking are different records too.
    assistant({ promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 10, totalTokenCount: 150 }, { time: '2026-02-24T02:00:00.000Z', session: 'session-a' }),
    // Same counts at another moment, and in another session.
    assistant({ promptTokenCount: 100, candidatesTokenCount: 50 }, { time: '2026-02-24T02:00:00.001Z', session: 'session-a' }),
    assistant({ promptTokenCount: 100, candidatesTokenCount: 50 }, { time: '2026-02-24T02:00:00.000Z', session: 'session-b' }),
  ]);
  // A second data root holding a copy of the same session.
  await chat(backup, 'chats/session-a.jsonl', transcript);

  const { events } = await scan(root, backup);
  assert.equal(events.length, 10);
  const merged = mergeEvents(events);
  assert.deepEqual(merged.map(event => [event.timestamp.slice(11, 23), event.sessionId === hash('qwen-code', 'session-a') ? 'a'
    : event.sessionId === hash('qwen-code', `${project}-session-a`) ? 'file' : 'b', event.tokens.input, event.tokens.output]).sort(), [
    ['02:00:00.000', 'a', 100, 50], ['02:00:00.000', 'a', 100, 50], ['02:00:00.000', 'a', 100, 51], ['02:00:00.000', 'b', 100, 50],
    ['02:00:00.001', 'a', 100, 50], ['02:01:00.000', 'file', 10, 5],
  ]);
  // A re-scan gives every record the ID it had before.
  const again = await scan(root, backup);
  assert.deepEqual(again.events.map(event => event.id), events.map(event => event.id));
});

test('Qwen skips unusable records and reports them', async t => {
  const root = await tree(t);
  await chat(root, 'chats/chat.jsonl', [
    assistant({ promptTokenCount: 20, candidatesTokenCount: 3 }, { time: '2026-02-01T00:30:00.000Z' }),
    // No time, a time that is not one, a time without a zone, and a number: never the file's own date.
    assistant({ promptTokenCount: 1 }, { time: null }),
    assistant({ promptTokenCount: 1 }, { time: 'invalid' }),
    assistant({ promptTokenCount: 1 }, { time: '2026-02-01T00:30:00.000' }),
    assistant({ promptTokenCount: 1 }, { time: 1769905800000 }),
    // Usage that is not a set of counts.
    assistant(privateText),
    assistant([1, 2, 3]),
    // A count too large to be one.
    assistant({ promptTokenCount: Number.MAX_SAFE_INTEGER, thoughtsTokenCount: 5 }),
    // Nothing to count, so nothing to report: empty usage, none at all, a total alone, and other record types.
    assistant({}, { time: null }),
    assistant(null, { time: null }),
    assistant(undefined, { time: null }),
    assistant({ totalTokenCount: 321 }, { time: null }),
    { type: 'user', usageMetadata: privateText },
    { ...assistant({ promptTokenCount: 5, candidatesTokenCount: 5 }), type: 'Assistant' },
    `{"type":"assistant","usageMetadata":{"promptTokenCount":5,"text":"${privateText}`,
    '',
    '[1,2,3]',
    assistant({ promptTokenCount: 40, candidatesTokenCount: 4 }, { time: '2026-02-01T00:31:00.000Z' }),
  ]);
  // Not a chat log at all.
  await chat(root, 'chats/other-tool.jsonl', [{ kind: 'message', text: privateText }, [privateText]]);
  await chat(root, 'chats/empty.jsonl', []);
  await chat(root, 'chats/archive/chat.jsonl', [assistant({ promptTokenCount: 1, candidatesTokenCount: 1 }, { time: 'yesterday' })], 'second-project');

  const { events, diagnostics } = await scan(root);
  assert.deepEqual(buckets(events), [{ input: 20, cacheRead: 0, cacheWrite: 0, output: 3 }, { input: 40, cacheRead: 0, cacheWrite: 0, output: 4 }]);
  assert.deepEqual(diagnostics, { files: 4, invalidRecords: 8, invalidToolRecords: 0, malformedLines: 1,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 1 });
});

test('Qwen treats a missing or misplaced data folder as no data', async t => {
  const root = await tree(t);
  await writeFile(join(root, 'a-file'), privateText);
  await mkdir(join(root, 'empty', 'projects', project), { recursive: true });
  await mkdir(join(root, 'flat'), { recursive: true });
  await writeFile(join(root, 'flat', 'projects'), privateText);
  const { events, diagnostics } = await scan(join(root, 'missing'), join(root, 'empty'), join(root, 'flat'));
  assert.deepEqual(events, []);
  assert.deepEqual(diagnostics, { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 });
  // A data folder that is really a file cannot be listed. That is reported, not thrown.
  const out = { machineId: 'local-machine', diagnostics: { ...diagnostics }, events: [], toolEvents: [], activityEvents: [] };
  await scanQwen(join(root, 'a-file'), out);
  assert.deepEqual([out.events, out.diagnostics.unreadableFiles, out.diagnostics.files], [[], 1, 0]);
});

test('Qwen data folders default to ~/.qwen and follow QWEN_DATA_DIR', () => {
  const home = join('/home', 'someone');
  assert.deepEqual(qwenRoots(home, {}), [join(home, '.qwen')]);
  assert.deepEqual(qwenRoots(home), [join(home, '.qwen')]);
  assert.deepEqual(qwenRoots(home, { QWEN_DATA_DIR: ' , ' }), [join(home, '.qwen')]);
  assert.deepEqual(qwenRoots(home, { QWEN_DATA_DIR: '/data/qwen' }), ['/data/qwen']);
  assert.deepEqual(qwenRoots(home, { QWEN_DATA_DIR: ' ~/first, /backup/qwen, ~/first/., , ~ ,~other' }),
    [join(home, 'first'), '/backup/qwen', home, '~other']);
});
