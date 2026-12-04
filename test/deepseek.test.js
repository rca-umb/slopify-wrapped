import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import * as zlib from 'node:zlib';
import { deepSeekRoots, scanDeepSeek } from '../src/extra-agents/deepseek.js';
import { hash, mergeEvents } from '../src/core.js';

const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const start = Date.parse('2026-09-20T10:01:02.000Z');
const iso = offset => new Date(start + offset * 1000).toISOString();
const project = `--home-${privateText}-project--`;

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-deepseek-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function scan(roots, { clean = true } = {}) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0, unreadableFiles: 0,
    oversizedLines: 0, unsupportedLogFiles: 0, unsupportedCompressedFiles: 0 };
  const out = { machineId: 'local-machine', diagnostics, events: [], toolEvents: [], activityEvents: [] };
  // Roots are scanned one at a time into the same collection, as the CLI does.
  for (const root of [roots].flat()) await scanDeepSeek(root, out);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(privateText));
  if (clean) assert.equal(diagnostics.unreadableFiles, 0);
  return { ...out, merged: mergeEvents(out.events) };
}

const header = (id, extra = {}) => ({ type: 'session', version: 4, id, createdAt: start, cwd: `/home/${privateText}/project`,
  title: privateText, isSeeded: false, delegationDepth: 0, ...extra });
const request = (seq, model, provider = 'deepseek-official') => ({ type: 'request/header', seq, time: start,
  data: { header: { config: { provider, model, maxTokens: 256000 }, system: privateText, tools: [{ name: privateText }] }, reason: 'initial' } });
const context = (seq, model, provider = 'deepseek-official') => ({ type: 'request/context', seq, time: start, data: { provider, model, contextWindow: 1048576 } });
const reply = (seq, offset, usage, extra = {}) => ({ type: 'assistant/message', seq, ...(offset === null ? {} : { time: start + offset * 1000 }),
  data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: privateText }] }, stream: [], ...(usage ? { usage } : {}), ...extra },
  surfaceOp: 'append' });
const chunk = usage => ({ type: 'chunk', chunk: { type: 'usage', usage } });
const words = { type: 'chunk', chunk: { type: 'text', text: privateText } };
const endSeed = (seq, inherited) => ({ type: 'session/end-seed', seq, time: start, data: inherited ? { inherited: true } : {} });
const jsonl = lines => lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n') + '\n';

async function session(root, id, lines, file = 'session.v4.jsonl') {
  const path = join(root, 'sessions', project, id, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Buffer.isBuffer(lines) ? lines : jsonl(lines));
  return path;
}
const shape = events => events.map(event => [event.model, event.timestamp, event.tokens]);
const bucket = (input, output, cacheRead = 0, cacheWrite = 0) => ({ input, cacheRead, cacheWrite, output });

test('DeepSeek Harness maps its disjoint counters and bills each reply to the latest request', async t => {
  const root = await tree(t);
  await session(root, 'sid', [
    header('sid'),
    reply(1, 0, { inputTokens: 3, outputTokens: 1 }),
    request(2, 'deepseek-v4-pro'),
    // Settled usage wins over whatever the stream reported along the way.
    reply(3, 1, { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 8000, totalTokens: 9500 }, { stream: [chunk({ inputTokens: 999 })] }),
    { type: 'user/message', seq: 4, time: start, data: { message: { role: 'user', content: `thanks ${privateText}` } } },
    context(5, 'anthropic/claude-sonnet-4.5', 'openrouter'),
    reply(6, 2, { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 20 }),
    // A request that names no model leaves the route alone.
    { type: 'request/header', seq: 7, time: start, data: { header: { config: { provider: 'other' } } } },
    { type: 'request/context', seq: 8, time: start, data: { provider: 'other', model: '  ' } },
    reply(9, 3, { inputTokens: 7, outputTokens: 0 }),
    // A summary names its own model and does not change the route.
    { type: 'compaction/summary', seq: 10, time: start + 4000, data: { compactionId: 'c1', summary: [privateText], provider: 'deepseek-account',
      model: 'deepseek-flash', usage: { inputTokens: 19000, outputTokens: 800, totalTokens: 19800 }, stream: [chunk({ inputTokens: 1 })] } },
    { type: 'compaction/summary', seq: 11, time: start + 5000, data: { usage: { inputTokens: 4, outputTokens: 2 } } },
    { type: 'compaction/summary', seq: 12, time: start + 5000, data: { model: 'deepseek-flash', stream: [chunk({ inputTokens: 1 })] } },
    '{"type":"request\\/context","seq":13,"time":1,"data":{"model":"deepseek-flash"}}',
    `{"type":"assistant\\/message","seq":14,"time":${start + 6000},"data":{"usage":{"inputTokens":2,"outputTokens":1}}}`,
  ]);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(shape(events), [
    ['unknown', iso(0), bucket(3, 1)],
    ['deepseek-v4-pro', iso(1), bucket(1200, 300, 8000)],
    ['claude-sonnet-4.5', iso(2), bucket(10, 5, 0, 20)],
    ['claude-sonnet-4.5', iso(3), bucket(7, 0)],
    ['deepseek-flash', iso(4), bucket(19000, 800)],
    ['unknown', iso(5), bucket(4, 2)],
    ['deepseek-flash', iso(6), bucket(2, 1)],
  ]);
  assert.ok(events.every(event => event.agent === 'deepseek-harness' && event.sessionId === hash('deepseek-harness', 'sid')
    && event.machineId === 'local-machine' && !('recordedUsd' in event) && !('serviceTier' in event)));
  assert.equal(new Set(events.map(event => event.id)).size, events.length);
  assert.deepEqual([toolEvents, activityEvents], [[], []]);
  assert.deepEqual([diagnostics.files, diagnostics.invalidRecords, diagnostics.malformedLines], [1, 0, 0]);
});

test('DeepSeek Harness falls back to the last streamed usage and recovers output from the total', async t => {
  const root = await tree(t);
  await session(root, 'sid', [
    header('sid'),
    context(1, 'deepseek-v4-pro'),
    { type: 'assistant/attempt', seq: 2, time: start + 1000, data: { stream: [chunk({ inputTokens: 5, outputTokens: 0 }), words, chunk({ inputTokens: 50, outputTokens: 3 })] } },
    reply(3, 2, null, { interrupted: true, stream: [chunk({ inputTokens: 40, outputTokens: 2 }), 'noise', { type: 'done', chunk: { type: 'usage', usage: { inputTokens: 1 } } }] }),
    { type: 'assistant/attempt', seq: 4, time: start, data: { stream: [] } },
    // The last usage chunk is the one that counts, even when it carries nothing.
    { type: 'assistant/attempt', seq: 5, time: start, data: { stream: [chunk({ inputTokens: 9 }), { type: 'chunk', chunk: { type: 'usage' } }] } },
    // Output is what the prompt leaves of the total, when input was recorded.
    reply(6, 3, { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 10, totalTokens: 180 }),
    // A recorded output stands; tokens the total adds beyond the counters fit no bucket.
    reply(7, 4, { inputTokens: 100, outputTokens: 0, totalTokens: 150 }),
    reply(8, 5, { inputTokens: 100, totalTokens: 90 }),
    // Counters that are not whole numbers read as absent.
    reply(9, 6, { inputTokens: 8, outputTokens: '4', cacheReadTokens: -3, cacheWriteTokens: 1.5, totalTokens: null }),
    reply(10, 7, { inputTokens: 0, outputTokens: 0 }),
    reply(11, 7, {}, { stream: [chunk({ inputTokens: 77 })] }),
    // A total with no counters cannot be placed, and a count too large to add is not a count.
    reply(12, 7, { totalTokens: 7 }),
    reply(13, 7, { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: Number.MAX_SAFE_INTEGER }),
  ]);
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(shape(events), [
    ['deepseek-v4-pro', iso(1), bucket(50, 3)],
    ['deepseek-v4-pro', iso(2), bucket(40, 2)],
    ['deepseek-v4-pro', iso(3), bucket(100, 50, 20, 10)],
    ['deepseek-v4-pro', iso(4), bucket(100, 0)],
    ['deepseek-v4-pro', iso(5), bucket(100, 0)],
    ['deepseek-v4-pro', iso(6), bucket(8, 0)],
  ]);
  assert.equal(diagnostics.invalidRecords, 2);
});

test('DeepSeek Harness dates a request by its own time, then by the session header', async t => {
  const root = await tree(t);
  await session(root, 'dated', [header('dated', { createdAt: start + 9000 }), reply(1, null, { inputTokens: 5 }),
    { ...reply(2, null, { inputTokens: 6 }), time: -1 }, { ...reply(3, null, { inputTokens: 7 }), time: '2026-09-20T10:01:02Z' }, reply(4, 1, { inputTokens: 8 })]);
  await session(root, 'undated', [header('undated', { createdAt: 0 }), reply(1, null, { inputTokens: 5 }),
    { ...reply(2, null, { inputTokens: 5 }), time: -1 }, { ...reply(3, null, { inputTokens: 5 }), time: 8.7e15 }, reply(4, 2, { inputTokens: 9 }),
    reply(5, null, { inputTokens: 0 })]);
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.timestamp, event.tokens.input]), [[iso(9), 5], [iso(9), 6], [iso(9), 7], [iso(1), 8], [iso(2), 9]]);
  // Two requests with no time anywhere, and one beyond the calendar.
  assert.equal(diagnostics.invalidRecords, 3);
});

test('DeepSeek Harness counts a fork only after the history it copied from its parent', async t => {
  const root = await tree(t);
  const inherited = [request(1, 'deepseek-v4-pro'), reply(3, 1, { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 8000 })];
  await session(root, 'parent', [header('parent'), ...inherited, reply(5, 2, { inputTokens: 400, outputTokens: 120 })]);
  await session(root, 'fork', [header('fork', { isSeeded: true, parentSession: 'parent' }), ...inherited,
    // A marker that is not inherited ends nothing; a fork of a fork carries two that are.
    endSeed(4, false), reply(5, null, { totalTokens: 3 }), endSeed(6, true), reply(7, 3, { inputTokens: 50, outputTokens: 5 }), endSeed(8, true),
    request(9, 'deepseek-flash'), reply(10, 4, { inputTokens: 3000, outputTokens: 500, cacheWriteTokens: 2000 })]);
  // A seeded log cut off before its marker holds only the parent's requests: nothing to count or report.
  await session(root, 'torn-fork', [header('torn-fork', { isSeeded: true, createdAt: 0 }), ...inherited, reply(4, null, { inputTokens: 1 })]);
  // The same history in a log that is not seeded is that session's own.
  await session(root, 'plain', [header('plain'), ...inherited]);
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.sessionId, event.model, event.tokens.input]).sort(), [
    [hash('deepseek-harness', 'fork'), 'deepseek-flash', 3000],
    [hash('deepseek-harness', 'parent'), 'deepseek-v4-pro', 1200],
    [hash('deepseek-harness', 'parent'), 'deepseek-v4-pro', 400],
    [hash('deepseek-harness', 'plain'), 'deepseek-v4-pro', 1200],
  ].sort());
  assert.equal(diagnostics.invalidRecords, 0);
  assert.equal(diagnostics.files, 4);
});

test('DeepSeek Harness reads only the newest generation of a session', async t => {
  const root = await tree(t);
  const log = input => [header('s1'), context(1, 'deepseek-v4-pro'), reply(2, 1, { inputTokens: input, outputTokens: 1 })];
  await session(root, 's1', log(1), 'session.jsonl');
  await session(root, 's1', log(3), 'session.v3.jsonl');
  await session(root, 's1', log(12), 'session.v12.jsonl');
  for (const name of ['session.v.jsonl', 'session.vx.jsonl', 'session.v99999999999.jsonl', 'session.v20.json', 'session.lock', 'notes.jsonl', 'session.v30.jsonl.gz']) {
    await session(root, 's1', log(1000), name);
  }
  await session(root, 's2', [{ ...header('s2'), id: undefined }, reply(1, 2, { inputTokens: 5 })], 'session.jsonl');
  // A log outside sessions/ is not a session.
  await mkdir(join(root, 'archive', 'p', 's9'), { recursive: true });
  await writeFile(join(root, 'archive', 'p', 's9', 'session.v4.jsonl'), jsonl(log(77)));
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.sessionId, event.tokens.input]), [
    [hash('deepseek-harness', 's1'), 12],
    // Without an id in the header the session is named by its folder.
    [hash('deepseek-harness', 's2'), 5],
  ]);
  assert.equal(diagnostics.files, 2);
});

test('DeepSeek Harness counts a request once when it is found in more than one root', async t => {
  const [first, second] = [join(await tree(t), 'a'), join(await tree(t), 'b')];
  const numbered = [header('sid'), context(1, 'deepseek-v4-pro'), reply(2, 1, { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 8000 }),
    reply(3, 2, { inputTokens: 100, outputTokens: 5 })];
  await session(first, 'sid', numbered, 'session.v3.jsonl');
  await session(first, 'sid', numbered);
  // The second root holds a later, fuller copy, and the same sequence numbers under another session.
  await session(second, 'sid', [...numbered.slice(0, 3), reply(3, 2, { inputTokens: 100, outputTokens: 9 }), reply(4, 3, { inputTokens: 1, outputTokens: 1 })]);
  await session(second, 'other', [header('other'), ...numbered.slice(1)]);
  // Without sequence numbers a request is known by its session, time and counts, whatever model it names.
  const loose = (usage, model = 'deepseek-flash') => [{ type: 'session', createdAt: start }, context(undefined, model), { ...reply(0, 5, usage), seq: undefined }];
  await session(first, 'loose', [...loose({ inputTokens: 10, outputTokens: 0, totalTokens: 15 }), { ...reply(0, 5, { inputTokens: 11, outputTokens: 5 }), seq: undefined }]);
  await session(second, 'loose', loose({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }, 'deepseek-v4-pro'));
  for (const roots of [[first, second], [second, first]]) {
    const { events, merged, diagnostics } = await scan(roots);
    assert.equal(events.length, 10);
    assert.deepEqual(merged.map(event => [event.sessionId, event.timestamp, event.tokens.input, event.tokens.output]).sort(), [
      [hash('deepseek-harness', 'sid'), iso(1), 1200, 300], [hash('deepseek-harness', 'sid'), iso(2), 100, 9], [hash('deepseek-harness', 'sid'), iso(3), 1, 1],
      [hash('deepseek-harness', 'other'), iso(1), 1200, 300], [hash('deepseek-harness', 'other'), iso(2), 100, 5],
      [hash('deepseek-harness', 'loose'), iso(5), 10, 5], [hash('deepseek-harness', 'loose'), iso(5), 11, 5],
    ].sort());
    assert.equal(diagnostics.files, 5);
  }
  // Scanning the same root twice changes nothing.
  assert.equal((await scan([first, first])).merged.length, 4);
});

test('DeepSeek Harness reads zstd logs frame by frame and keeps what precedes a torn or corrupt tail', { skip: !zlib.zstdCompressSync }, async t => {
  const root = await tree(t);
  const frame = lines => zlib.zstdCompressSync(Buffer.from(jsonl(lines)));
  const frames = [frame([header('sid')]), frame([context(1, 'deepseek-v4-pro'), reply(2, 1, { inputTokens: 1200, outputTokens: 300 })])];
  const last = frame([reply(9, 2, { inputTokens: 9999 })]);
  await session(root, 'whole', Buffer.concat([...frames, last]), 'session.v4.jsonl.zstd');
  // The compressed log is the newer generation here; the plain one is left unread.
  await session(root, 'whole', [header('sid'), reply(1, 0, { inputTokens: 1 })], 'session.v3.jsonl');
  const whole = await scan(root);
  assert.deepEqual(whole.events.map(event => event.tokens.input), [1200, 9999]);
  assert.equal(whole.diagnostics.files, 1);

  await session(root, 'torn', Buffer.concat([...frames, last.subarray(0, last.length >> 1)]), 'session.jsonl.zstd');
  await session(root, 'corrupt', Buffer.concat([...frames, Buffer.from('not a zstd frame')]), 'session.v4.jsonl.zstd');
  // A writer that died inside a frame and carried on later: what follows the damage cannot be found.
  await session(root, 'resumed', Buffer.concat([...frames, last.subarray(0, last.length - 3), last]), 'session.v4.jsonl.zstd');
  await session(root, 'not-zstd', Buffer.from(`not a zstd frame ${privateText}`), 'session.v4.jsonl.zstd');
  await session(root, 'torn-first', frames[0].subarray(0, 6), 'session.v4.jsonl.zstd');
  const { events, merged, diagnostics } = await scan(root, { clean: false });
  assert.deepEqual(events.map(event => event.tokens.input).sort(), [1200, 1200, 1200, 1200, 9999]);
  assert.equal(merged.length, 2);
  assert.equal(diagnostics.unreadableFiles, 5);
  assert.equal(diagnostics.files, 6);

  // Wherever the last frame is cut, the records before it survive and nothing is thrown.
  for (let cut = 0; cut <= last.length; cut++) {
    const cutRoot = await tree(t);
    await session(cutRoot, 'cut', Buffer.concat([...frames, last.subarray(0, cut)]), 'session.v4.jsonl.zstd');
    const seen = await scan(cutRoot, { clean: false });
    assert.deepEqual(seen.events.map(event => event.tokens.input), cut === last.length ? [1200, 9999] : [1200], `cut at ${cut}`);
    assert.equal(seen.diagnostics.unreadableFiles, cut === 0 || cut === last.length ? 0 : 1, `cut at ${cut}`);
  }
});

test('DeepSeek Harness joins lines across zstd frames of every kind', { skip: !zlib.zstdCompressSync }, async t => {
  const root = await tree(t);
  const text = jsonl([header('sid'), context(1, 'deepseek-v4-pro'), reply(2, 1, { inputTokens: 11, outputTokens: 1 }),
    reply(3, 2, { inputTokens: 22, outputTokens: 2 }, { note: `é漢字 ${privateText}` })]).trimEnd();
  const bytes = Buffer.from(text);
  // Frames that end mid-line and mid-character, with a checksum, and with no trailing newline.
  const middle = bytes.indexOf('漢') + 1;
  const pieces = [bytes.subarray(0, 40), bytes.subarray(40, middle), bytes.subarray(middle)];
  const checksum = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
  // A skippable frame carries no log data.
  const skippable = Buffer.concat([Buffer.from([0x50, 0x2a, 0x4d, 0x18, 4, 0, 0, 0]), Buffer.from('skip')]);
  await session(root, 'split', Buffer.concat([zlib.zstdCompressSync(pieces[0]), skippable, zlib.zstdCompressSync(pieces[1], checksum),
    zlib.zstdCompressSync(Buffer.alloc(0)), zlib.zstdCompressSync(pieces[2], checksum)]), 'session.v4.jsonl.zstd');
  // A large frame has several blocks: noise is stored raw, a run of one byte as a run length. The noise is one unreadable line.
  let seed = 1;
  const noise = Buffer.from(Array.from({ length: 300_000 }, () => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) >>> 24 || 1).map(byte => byte === 10 ? 11 : byte));
  const filler = JSON.stringify({ type: 'tool/result', data: { output: ' '.repeat(300_000) } });
  await session(root, 'large', zlib.zstdCompressSync(Buffer.concat([Buffer.from(jsonl([header('large')])), noise,
    Buffer.from(`\n${jsonl([filler, reply(1, 3, { inputTokens: 33, outputTokens: 3 })])}`)])), 'session.v4.jsonl.zstd');
  await session(root, 'empty', Buffer.alloc(0), 'session.v4.jsonl.zstd');
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.tokens.input, event.tokens.output]).sort(), [[11, 1], [22, 2], [33, 3]]);
  assert.deepEqual([diagnostics.files, diagnostics.malformedLines, diagnostics.unreadableFiles], [3, 1, 0]);
});

test('DeepSeek Harness skips logs and lines it cannot read and stays quiet about a missing root', async t => {
  const root = await tree(t);
  await session(root, 'headless', [reply(1, 1, { inputTokens: 1 }), header('headless'), reply(2, 1, { inputTokens: 1 })]);
  // The reference refuses a header whose seeded flag is not a yes or a no.
  await session(root, 'odd', [header('odd', { isSeeded: 'yes' }), reply(1, 1, { inputTokens: 1 })]);
  await session(root, 'list', ['[1,2,3]', reply(1, 1, { inputTokens: 1 })]);
  await session(root, 'empty', Buffer.alloc(0));
  await session(root, 'damaged', ['', header('damaged'), `not json ${privateText}`, '{"type":"assistant/message","seq":2,"time":3,"data":{"usage":{"inputTok',
    'null', '7', { type: 'assistant/message', seq: 3, time: start, data: privateText }, { type: 'assistant/message', seq: 4, time: start, data: { usage: privateText, stream: privateText } },
    { type: 'request/header', seq: 5, data: { header: privateText } }, { type: 'session/end-seed', seq: 6, data: { inherited: 'yes' } },
    reply(7, 1, { inputTokens: 7 })]);
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(shape(events), [['unknown', iso(1), bucket(7, 0)]]);
  assert.deepEqual([diagnostics.unsupportedLogFiles, diagnostics.malformedLines, diagnostics.invalidRecords, diagnostics.files], [3, 2, 0, 5]);

  // A home that does not exist, one with no sessions folder, and one where "sessions" is a file.
  await mkdir(join(root, 'flat'));
  await writeFile(join(root, 'flat', 'sessions'), privateText);
  for (const missing of [join(root, 'nowhere'), join(root, 'sessions'), join(root, 'flat')]) {
    const nothing = await scan(missing);
    assert.deepEqual([nothing.events, nothing.diagnostics.files, nothing.diagnostics.unsupportedLogFiles], [[], 0, 0]);
  }
});

test('DeepSeek Harness roots default to ~/.dsh and DSH_HOME replaces them', () => {
  const home = join('/home', 'someone');
  assert.deepEqual(deepSeekRoots(home, {}), [join(home, '.dsh')]);
  assert.deepEqual(deepSeekRoots(home), [join(home, '.dsh')]);
  assert.deepEqual(deepSeekRoots(home, { DSH_HOME: ' , ' }), [join(home, '.dsh')]);
  assert.deepEqual(deepSeekRoots(home, { DSH_HOME: '/data/dsh' }), ['/data/dsh']);
  assert.deepEqual(deepSeekRoots(home, { DSH_HOME: ' /data/dsh, ,~/archive/dsh,~,/data/dsh,/missing/dsh-home ' }),
    ['/data/dsh', join(home, 'archive', 'dsh'), home, '/missing/dsh-home']);
});
