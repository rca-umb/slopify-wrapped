import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import * as zlib from 'node:zlib';
import { deepSeekRoots, scanDeepSeek } from '../src/extra-agents/deepseek.js';
import { hash, mergeEvents, mergeToolEvents, total } from '../src/core.js';
import { mergeActivityEvents } from '../src/activity.js';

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

// Records shaped as the harness writes them: a call, its result, a call made by a program, and a user-role message.
const call = (seq, offset, callId, name, extra = {}) => ({ type: 'tool/call', seq, time: start + offset * 1000,
  data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify({ path: `/home/${privateText}` }), ...extra } });
const result = (seq, callId, isError = false) => ({ type: 'tool/result', seq, time: start, surfaceOp: 'append', sourceEventSeqs: [seq - 1],
  data: { turn: 1, step: 1, message: { id: `result-${seq}`, role: 'tool', toolCallId: callId, ...(isError ? { isError } : {}),
    content: [{ type: 'text', text: `thanks ${privateText}` }], source: { kind: 'tool', callId } }, meta: { diff: privateText } } });
const inner = (seq, offset, parent, number, name) => ({ type: 'tool/ptc-dispatch-start', seq, time: start + offset * 1000,
  data: { rootCallId: parent, parentCallId: parent, subCallId: `${parent}:ptc:${number}`, name, arguments: { pattern: privateText } } });
const settled = (seq, parent, number, name) => ({ ...inner(seq, 0, parent, number, name), type: 'tool/ptc-dispatch',
  data: { ...inner(seq, 0, parent, number, name).data, isError: false, content: [{ type: 'text', text: privateText }] } });
const typed = { kind: 'user', rpcId: 'request-1', clientTimeZone: 'Europe/Paris' };
const said = (seq, offset, words, source = typed, id = `message-${seq}`) => ({ type: 'user/message', seq, time: start + offset * 1000, surfaceOp: 'append',
  data: { ...(id ? { id } : {}), role: 'user', content: [{ type: 'text', text: words }], source } });
const tools = events => events.map(event => [event.name, event.mcpServer, event.timestamp]);
const thanks = (session, ...requests) => requests.map(request => hash('deepseek-harness', 'gratitude', session, request));
const bucket = (input, output, cacheRead = 0, cacheWrite = 0) => ({ input, cacheRead, cacheWrite, output });

test('DeepSeek Harness maps its disjoint counters and bills each reply to the latest request', async t => {
  const root = await tree(t);
  await session(root, 'sid', [
    header('sid'),
    reply(1, 0, { inputTokens: 3, outputTokens: 1 }),
    request(2, 'deepseek-v4-pro'),
    // Settled usage wins over whatever the stream reported along the way.
    reply(3, 1, { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 8000, totalTokens: 9500 }, { stream: [chunk({ inputTokens: 999 })] }),
    // Context the harness injected is a user-role message with its producer as the source.
    said(4, 0, `thanks ${privateText}`, { kind: 'agent-instructions', form: 'instructions' }),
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
    // A usage chunk that carries nothing says nothing: the last one with counts stands.
    { type: 'assistant/attempt', seq: 5, time: start, data: { stream: [chunk({ inputTokens: 9 }), { type: 'chunk', chunk: { type: 'usage' } }] } },
    // Output is what the prompt leaves of the total, when input was recorded.
    reply(6, 3, { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 10, totalTokens: 180 }),
    // A recorded output stands; the harness reads the rest of a total beyond the counters as prompt.
    reply(7, 4, { inputTokens: 100, outputTokens: 0, totalTokens: 150 }),
    reply(8, 5, { inputTokens: 100, totalTokens: 90 }),
    // Counters that are not whole numbers read as absent.
    reply(9, 6, { inputTokens: 8, outputTokens: '4', cacheReadTokens: -3, cacheWriteTokens: 1.5, totalTokens: null }),
    reply(10, 7, { inputTokens: 0, outputTokens: 0 }),
    // Settled usage with no counts in it gives way to the stream.
    reply(11, 7, {}, { stream: [chunk({ inputTokens: 77 })] }),
    // A total with no counters takes the session's mix, and a count too large to add is not a count.
    reply(12, 7, { totalTokens: 70 }),
    reply(13, 7, { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: Number.MAX_SAFE_INTEGER }),
  ]);
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(shape(events), [
    ['deepseek-v4-pro', iso(1), bucket(50, 3)],
    ['deepseek-v4-pro', iso(2), bucket(40, 2)],
    ['deepseek-v4-pro', iso(0), bucket(9, 0)],
    ['deepseek-v4-pro', iso(3), bucket(100, 50, 20, 10)],
    ['deepseek-v4-pro', iso(4), bucket(150, 0)],
    ['deepseek-v4-pro', iso(5), bucket(100, 0)],
    ['deepseek-v4-pro', iso(6), bucket(8, 0)],
    ['deepseek-v4-pro', iso(7), bucket(77, 0)],
    // 70 split as the session's 534 input, 55 output, 20 cache reads and 10 cache writes.
    ['deepseek-v4-pro', iso(7), bucket(61, 6, 2, 1)],
  ]);
  assert.equal(diagnostics.invalidRecords, 1);
});

test('DeepSeek Harness dates a request by its own time, then the nearest earlier and later times in its log, then the session header', async t => {
  const root = await tree(t);
  // No time, a negative one, one in the wrong form, one beyond the calendar: none is the request's own.
  await session(root, 'later', [header('later', { createdAt: start + 9000 }), reply(1, null, { inputTokens: 5 }),
    { ...reply(2, null, { inputTokens: 6 }), time: -1 }, { ...reply(3, null, { inputTokens: 7 }), time: '2026-09-20T10:01:02Z' },
    { ...reply(4, null, { inputTokens: 8 }), time: 8.7e15 }, reply(5, 1, { inputTokens: 9 })]);
  await session(root, 'earlier', [header('earlier', { createdAt: 0 }), context(1, 'deepseek-v4-pro'), { ...context(2, 'deepseek-v4-pro'), time: start + 2000 },
    reply(3, null, { inputTokens: 5 }), reply(4, null, { inputTokens: 0 })]);
  await session(root, 'header', [header('header', { createdAt: start + 3000 }), reply(1, null, { inputTokens: 6 })]);
  // With no time anywhere a request cannot be placed.
  await session(root, 'timeless', [header('timeless', { createdAt: 0 }), reply(1, null, { inputTokens: 7 })]);
  const { events, diagnostics } = await scan(root);
  const at = name => events.filter(event => event.sessionId === hash('deepseek-harness', name)).map(event => [event.timestamp, event.tokens.input]);
  assert.deepEqual(at('later'), [[iso(1), 5], [iso(1), 6], [iso(1), 7], [iso(1), 8], [iso(1), 9]]);
  assert.deepEqual([...at('earlier'), ...at('header'), ...at('timeless')], [[iso(2), 5], [iso(3), 6]]);
  // Requests that share a borrowed time are still told apart.
  assert.equal(new Set(events.map(event => event.id)).size, events.length);
  assert.equal(diagnostics.invalidRecords, 1);
});

test('DeepSeek Harness leaves what a fork copied to the session that holds it, and keeps it when that session is gone', async t => {
  const root = await tree(t);
  const inherited = [request(1, 'deepseek-v4-pro'), reply(3, 1, { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 8000 })];
  await session(root, 'parent', [header('parent'), ...inherited, reply(5, 2, { inputTokens: 400, outputTokens: 120 })]);
  // A fork of a fork carries two inherited markers; a marker that is not inherited ends nothing. The fork in between
  // is not here, so what it added before this fork was made is only recorded here.
  await session(root, 'fork', [header('fork', { isSeeded: true }), ...inherited,
    endSeed(4, false), reply(5, 2, { totalTokens: 30 }), endSeed(6, true), reply(7, 3, { inputTokens: 50, outputTokens: 5 }), endSeed(8, true),
    request(9, 'deepseek-flash'), reply(10, 4, { inputTokens: 3000, outputTokens: 500, cacheWriteTokens: 2000 })]);
  // A seeded log cut off before its marker: what the parent holds is the parent's, and the rest is only here.
  await session(root, 'torn-fork', [header('torn-fork', { isSeeded: true, createdAt: 0 }), ...inherited, reply(4, null, { inputTokens: 1 })]);
  // The same history in a log that is not seeded is that log's own, and the same requests: counted once when merged.
  await session(root, 'plain', [header('plain'), ...inherited]);
  const { events, merged, diagnostics } = await scan(root);
  const fork = hash('deepseek-harness', 'fork');
  assert.deepEqual(events.map(event => [event.sessionId, event.model, total(event.tokens)]).sort(), [
    [fork, 'deepseek-flash', 5500], [fork, 'deepseek-v4-pro', 30], [fork, 'deepseek-v4-pro', 55],
    [hash('deepseek-harness', 'parent'), 'deepseek-v4-pro', 9500], [hash('deepseek-harness', 'parent'), 'deepseek-v4-pro', 520],
    [hash('deepseek-harness', 'torn-fork'), 'deepseek-v4-pro', 1], [hash('deepseek-harness', 'plain'), 'deepseek-v4-pro', 9500],
  ].sort());
  assert.equal(merged.length, 6);
  // The parent's request is known by its time and counts wherever it turns up.
  assert.equal(merged.filter(event => total(event.tokens) === 9500).length, 1);
  assert.equal(diagnostics.invalidRecords, 0);
  assert.equal(diagnostics.files, 4);

  // Without the parent, every request the forks copied from it is counted, once.
  const alone = await tree(t);
  await session(alone, 'fork', [header('fork', { isSeeded: true }), ...inherited, endSeed(2, true), reply(3, 5, { inputTokens: 7, outputTokens: 1 })]);
  await session(alone, 'sibling', [header('sibling', { isSeeded: true }), ...inherited, endSeed(2, true)]);
  await session(alone, 'torn', [header('torn', { isSeeded: true }), ...inherited]);
  const orphaned = await scan(alone);
  assert.deepEqual(orphaned.merged.map(event => total(event.tokens)).sort((a, b) => a - b), [8, 9500]);
});

test('DeepSeek Harness counts each tool call once, denied and failed ones included, and nothing that mirrors it', async t => {
  const root = await tree(t);
  const block = (id, name) => ({ type: 'tool-call', id, name, arguments: JSON.stringify({ path: privateText }) });
  await session(root, 'sid', [
    header('sid'),
    context(1, 'deepseek-v4-pro'),
    // The reply's own tool-call blocks and streamed arguments repeat the calls that follow.
    reply(2, 0, { inputTokens: 10, outputTokens: 5 }, {
      message: { id: 'assistant-2', role: 'assistant', source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-pro' },
        content: [block('call_1', 'read'), block('call_2', 'shell'), block('call_3', 'mcp__github__create_issue'), block('call_4', 'run_code')] },
      stream: [{ type: 'tool-call-chunks', time0: start, index: 0, dt: [], id: 'call_1', name: 'read', args: [privateText] },
        { type: 'chunk', time: start, chunk: { type: 'block-end', index: 0, block: block('call_1', 'read') } }] }),
    call(3, 1, 'call_1', 'read'),
    result(4, 'call_1'),
    // A call is logged before the user is asked, so a refused one is a call like any other.
    call(5, 2, 'call_2', 'shell'),
    { type: 'approval/asked', seq: 6, time: start, data: { id: 'approval-1', toolName: 'shell', callId: 'call_2', reason: privateText } },
    { type: 'approval/decided', seq: 7, time: start, data: { id: 'approval-1', outcome: { kind: 'denied' } } },
    { type: 'hook/invoked', seq: 8, time: start, data: { turn: 1, point: 'PreToolUse', dialect: 'claude-code', matcher: 'shell', handlerId: 'h1' } },
    { ...result(9, 'call_2', true), data: { ...result(9, 'call_2', true).data, error: { name: 'ToolDenied', code: 'DENIED', reason: privateText } } },
    call(10, 3, 'call_3', 'mcp__github__create_issue'),
    result(11, 'call_3'),
    // A program the model wrote calls tools itself: each call starts once, then settles.
    call(12, 4, 'call_4', 'run_code'),
    inner(13, 5, 'call_4', 1, 'grep'),
    settled(14, 'call_4', 1, 'grep'),
    { ...inner(15, 6, 'call_4', 2, 'mcp__docs__search'), type: 'tool/code-dispatch-start' },
    { ...settled(16, 'call_4', 2, 'mcp__docs__search'), type: 'tool/code-dispatch' },
    { type: 'job/registered', seq: 17, time: start, data: { jobId: 'job-1', callId: 'call_4', rootCallId: 'call_4', ownerSessionId: 'sid' } },
    { type: 'deliverables/presented', seq: 18, time: start, data: { turn: 1, callId: 'call_4', files: [{ path: privateText }] } },
    result(19, 'call_4'),
    // A provider may hand out an id again once the first call is answered.
    call(20, 7, 'call_1', 'read', { step: 2 }),
    result(21, 'call_1'),
    // A name that is not a plain tool name is not kept, and a call without a time takes the nearest one before it.
    call(22, 8, 'call_5', `/home/${privateText}/tool`, { step: 2 }),
    { ...call(23, 0, 'call_6', 'write', { step: 2 }), time: undefined },
    // A call with no id cannot be told from its copies.
    call(24, 9, undefined, 'read'), call(25, 9, '', 'read'), call(26, 9, 7, 'read'), { ...inner(27, 9, 'call_4', 3, 'read'), data: { name: 'read' } },
    { type: 'tool/call', seq: 28, time: start, data: privateText },
  ]);
  // With nothing before it, a call without a time takes the nearest one after it; with no time anywhere it cannot be dated.
  await session(root, 'undated', [header('undated', { createdAt: 0 }), { ...call(1, 0, 'call_1', 'read'), time: undefined }, call(2, 1, 'call_2', 'read')]);
  await session(root, 'timeless', [header('timeless', { createdAt: 0 }), { ...call(1, 0, 'call_1', 'read'), time: undefined }]);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(tools(toolEvents.filter(event => event.sessionId === hash('deepseek-harness', 'sid'))), [
    ['read', null, iso(1)], ['shell', null, iso(2)], ['mcp__github__create_issue', 'github', iso(3)], ['run_code', null, iso(4)],
    ['grep', null, iso(5)], ['mcp__docs__search', 'docs', iso(6)], ['read', null, iso(7)], ['unknown', null, iso(8)], ['write', null, iso(8)],
  ]);
  assert.deepEqual(tools(toolEvents.filter(event => event.sessionId === hash('deepseek-harness', 'undated'))), [['read', null, iso(1)], ['read', null, iso(1)]]);
  assert.equal(new Set(toolEvents.map(event => event.id)).size, toolEvents.length);
  assert.ok(toolEvents.every(event => event.agent === 'deepseek-harness' && event.machineId === 'local-machine'));
  // The identity is the call's own time, the turn and step, and the log's own call id: no name and no argument.
  // A call that borrowed its time is known by the time before it and its place among the calls like it since.
  assert.equal(toolEvents[0].id, hash('deepseek-harness', 'tool-call', ['time', start + 1000, 'call', 1, 1, 'call_1']));
  assert.equal(toolEvents[4].id, hash('deepseek-harness', 'tool-call', ['time', start + 5000, 'inner', 'call_4:ptc:1']));
  assert.equal(toolEvents[8].id, hash('deepseek-harness', 'tool-call', ['after', start + 8000, 'call', 1, 2, 'call_6', 0]));
  assert.deepEqual([events.length, activityEvents.length, diagnostics.invalidToolRecords, diagnostics.invalidRecords], [1, 0, 5, 0]);
});

test('DeepSeek Harness counts a thank-you only where the user typed it', async t => {
  const root = await tree(t);
  const words = `thanks, that fixed ${privateText}`;
  const injected = kind => ({ kind, form: 'notice', summary: privateText });
  await session(root, 'main', [
    header('main'),
    said(1, 1, words),
    // A prompt sent through the SDK or the command line names no request; an attachment adds no words.
    { ...said(2, 2, 'Thank you!', { kind: 'user' }), data: { ...said(2, 2, 'Thank you!', { kind: 'user' }).data,
      content: [{ type: 'image', attachment: { id: privateText } }, { type: 'text', text: 'Thank you!' }] } },
    said(3, 3, `now rename ${privateText}`),
    // Everything else in the user's role names the part of the harness that wrote it.
    said(4, 3, '<system-reminder>\nthanks\n</system-reminder>', { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'time', text: privateText }] }),
    said(5, 3, words, { kind: 'agent-instructions', form: 'instructions' }),
    said(6, 3, words, { kind: 'skill-invocation', name: 'review' }),
    said(7, 3, words, { kind: 'goal', round: 2 }),
    said(8, 3, words, { kind: 'agent-message', form: 'relay', senderSessionId: 'child' }),
    said(9, 3, words, { ...injected('subagent-settled'), senderSessionId: 'child' }),
    said(10, 3, words, { kind: 'im', form: 'relay' }),
    said(11, 3, words, injected('schedule')),
    said(12, 3, words, { kind: 'plugin', plugin: 'compact' }),
    { ...said(13, 3, '', { kind: 'retry', rpcId: 'request-2' }), data: { ...said(13, 3, '', { kind: 'retry', rpcId: 'request-2' }).data, content: [] } },
    said(14, 3, words, null),
    // A summary stands in for the history it replaces, and a rewritten message is one already counted.
    { type: 'compaction/summary', seq: 15, time: start, data: { compactionId: 'c1', summary: [{ type: 'text', text: words }], model: 'deepseek-flash', provider: 'p' } },
    { ...said(16, 3, words, { kind: 'compact-checkpoint', compactionId: 'c1' }), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 14 }, sourceEventSeqs: [[1, 14]] },
    { ...said(17, 3, words, typed, 'message-1'), surfaceOp: { op: 'replace', startSeq: 16, endSeq: 16 }, sourceEventSeqs: [16] },
    // A queued message is written again when a turn takes it; a slash command and its outcome are not messages.
    { type: 'agent/inbox/spliced', seq: 18, time: start, data: { target: 'next-turn', start: 0, inserted: [said(0, 0, words).data] } },
    { type: 'command/run', seq: 19, time: start, data: { commandId: 'cmd-1', name: 'feedback', args: words, source: { kind: 'user' } } },
    { type: 'command/done', seq: 20, time: start, data: { commandId: 'cmd-1', kind: 'success', text: words } },
    { type: 'feedback/record', seq: 21, time: start, data: { text: words } },
    reply(22, 3, { inputTokens: 5, outputTokens: 1 }, { message: { id: 'assistant-22', role: 'assistant', content: [{ type: 'text', text: words }], source: { kind: 'model', provider: 'p', model: 'm' } } }),
    result(23, 'call_1'),
    { type: 'session/title', seq: 24, time: start, data: { title: words, messageSeqs: [1], source: { kind: 'user' } } },
    // The earliest logs kept a steering message under its own name, wrapped or bare, and gave a message no id.
    { type: 'steering/message', seq: 25, time: start + 4000, data: { turn: 2, message: said(0, 0, 'thx').data } },
    { type: 'steering/message', seq: 26, time: start + 5000, data: { turn: 2, content: [{ type: 'text', text: words }], source: { kind: 'user' } } },
    { type: 'steering/message', seq: 27, time: start, data: { turn: 2, content: [{ type: 'text', text: words }], source: { kind: 'plugin', plugin: 'goal' } } },
    said(28, 6, 'ty', { kind: 'user' }, null),
    { ...said(29, 6, 'ty', { kind: 'user' }, null), seq: undefined },
    { type: 'user/message', seq: 30, time: start, data: { id: 'message-30', role: 'user', content: privateText, source: privateText } },
    { type: 'user/message', seq: 31, time: start, data: { id: 'message-31', role: 'user', content: { text: words }, source: { kind: 'user' } } },
  ]);
  // A subagent is briefed by the agent that started it, and what is typed to it is not typed in a main session.
  await session(root, 'child', [header('child', { origin: 'subagent', parentSession: 'main', delegationDepth: 1 }),
    said(1, 1, words, { kind: 'agent-message', form: 'relay', senderSessionId: 'main' }), said(2, 2, words), call(3, 3, 'call_1', 'read')]);
  await session(root, 'grandchild', [header('grandchild', { delegationDepth: 2 }), said(1, 1, words)]);
  // A side conversation is the user's own, after the history it was forked with.
  await session(root, 'side', [header('side', { origin: 'side', parentSession: 'main', isSeeded: true }), said(1, 1, words), endSeed(2, true), said(3, 7, 'thanks! one more please')]);
  await session(root, 'undated', [header('undated', { createdAt: 0 }), { ...said(1, 0, words), time: undefined }]);
  const { activityEvents, toolEvents, diagnostics } = await scan(root);
  assert.deepEqual(activityEvents.map(event => [event.sessionId, event.timestamp, event.id]), [
    [hash('deepseek-harness', 'main'), iso(1), ...thanks('main', 'message-1')],
    [hash('deepseek-harness', 'main'), iso(2), ...thanks('main', 'message-2')],
    [hash('deepseek-harness', 'main'), iso(4), ...thanks('main', 'message-0')],
    // A message the log gave no id is known by the one the harness gives it when it migrates the log.
    [hash('deepseek-harness', 'main'), iso(5), ...thanks('main', 'legacy-message:main:26')],
    [hash('deepseek-harness', 'main'), iso(6), ...thanks('main', 'legacy-message:main:28')],
    [hash('deepseek-harness', 'side'), iso(7), ...thanks('side', 'message-3')],
    // The same message also said please.
    [hash('deepseek-harness', 'side'), iso(7), hash('deepseek-harness', 'please', 'side', 'message-3')],
  ]);
  assert.deepEqual(activityEvents.map(event => event.kind), [...Array(6).fill('gratitude'), 'please']);
  assert.ok(activityEvents.every(event => event.agent === 'deepseek-harness' && event.mode === null && event.machineId === 'local-machine'));
  // A subagent's tool calls are its own session's.
  assert.deepEqual(toolEvents.map(event => [event.sessionId, event.name]), [[hash('deepseek-harness', 'child'), 'read']]);
  assert.equal(diagnostics.invalidRecords, 1);
});

test('DeepSeek Harness drops the tool calls and thank-yous a fork copied, and knows the rest wherever a copy turns up', async t => {
  const [first, second] = [join(await tree(t), 'a'), join(await tree(t), 'b')];
  const inherited = [context(0, 'deepseek-v4-pro'), said(1, 1, 'thanks'), call(2, 2, 'call_1', 'read'), result(3, 'call_1'), inner(4, 3, 'call_1', 1, 'grep')];
  const own = [said(6, 5, 'thank you', typed, 'message-own'), call(7, 6, 'call_2', 'edit', { turn: 2 }), result(8, 'call_2')];
  await session(first, 'parent', [header('parent'), ...inherited, call(5, 4, 'call_2', 'shell')]);
  await session(first, 'fork', [header('fork', { isSeeded: true, version: 3 }), ...inherited, endSeed(5, true), ...own], 'session.v3.jsonl');
  // A fork of the fork inherits both markers; a log cut off before its own marker holds nothing of its own.
  await session(first, 'second-fork', [header('second-fork', { isSeeded: true }), ...inherited, endSeed(5, true), ...own, endSeed(9, true), call(10, 7, 'call_3', 'glob', { turn: 3 })]);
  await session(first, 'torn-fork', [header('torn-fork', { isSeeded: true }), ...inherited, call(5, 4, undefined, 'read')]);
  // Formats 0 and 1 mark no end: the header counts the copied rows, and a streamed reply is packed into rows numbered by their first member.
  const old = (id, extra) => ({ type: 'session', version: 1, id, createdAt: start, delegationDepth: 0, ...extra });
  const packed = seq0 => ({ type: 'text-chunks', seq0, time0: start, data: { turn: 1, step: 1, index: 0, dt: [3], texts: ['thanks', privateText] } });
  const numbered = [context(0, 'deepseek-v4-pro'), said(1, 1, 'thanks'), call(2, 2, 'call_1', 'read'), packed(3), reply(5, 3, { inputTokens: 700, outputTokens: 70 }),
    said(6, 5, 'thank you', typed, 'message-own'), call(7, 6, 'call_2', 'edit', { turn: 2 }), packed(8), reply(10, 7, { inputTokens: 900, outputTokens: 90 }),
    // A row that lost its number cannot be placed on either side of the cut, and no other log holds it.
    { ...call(11, 8, 'call_3', 'glob'), seq: undefined }];
  await session(first, 'old-parent', [old('old-parent'), ...numbered.slice(0, 5)], 'session.v1.jsonl');
  await session(first, 'old-fork', [old('old-fork', { seedLength: 6, parentSession: 'old-parent' }), ...numbered], 'session.v1.jsonl');
  await session(first, 'old-empty-seed', [old('old-empty-seed', { seedLength: 0 }), ...numbered.slice(0, 3)], 'session.jsonl');

  // The same fork in a second root, migrated to a newer format: the rows were renumbered, the calls and messages kept their ids.
  const later = record => ({ ...record, seq: record.seq + 3 });
  await session(second, 'fork', [header('fork', { isSeeded: true }), ...inherited, endSeed(5, true), { type: 'system/message', seq: 6, time: start, data: { turn: 2, step: 1,
    message: { id: 'system-6', role: 'system', content: [{ type: 'text', text: `thanks ${privateText}` }], source: { kind: 'system-prompt' } } }, surfaceOp: 'append' },
    ...own.map(later), call(12, 9, 'call_9', 'write', { turn: 3 })]);

  const session_ = name => hash('deepseek-harness', name);
  const one = await scan(first);
  assert.deepEqual(one.toolEvents.map(event => [event.sessionId, event.name]).sort(), [
    [session_('parent'), 'read'], [session_('parent'), 'grep'], [session_('parent'), 'shell'],
    [session_('fork'), 'edit'], [session_('second-fork'), 'glob'],
    [session_('old-parent'), 'read'], [session_('old-fork'), 'edit'], [session_('old-fork'), 'glob'], [session_('old-empty-seed'), 'read'],
  ].sort());
  assert.deepEqual(one.activityEvents.map(event => [event.sessionId, event.timestamp]).sort(), [
    [session_('parent'), iso(1)], [session_('fork'), iso(5)], [session_('old-parent'), iso(1)], [session_('old-fork'), iso(5)], [session_('old-empty-seed'), iso(1)],
  ].sort());
  // The copied reply is the parent's usage, in the old formats as in the new.
  assert.deepEqual(one.events.map(event => [event.sessionId, event.tokens.input]).sort(), [[session_('old-parent'), 700], [session_('old-fork'), 900]].sort());
  assert.deepEqual([one.diagnostics.invalidToolRecords, one.diagnostics.invalidRecords], [0, 0]);

  // The second root holds the fork without its parent, so there what it copied is the only record of those calls.
  // They are the parent's calls all the same: whichever root is read first, each is counted once.
  for (const roots of [[first, second], [second, first], [first, second, second]]) {
    const both = await scan(roots);
    const forked = mergeToolEvents(both.toolEvents).filter(event => event.sessionId === session_('fork'));
    assert.deepEqual(forked.map(event => event.name).sort(), roots[0] === first ? ['edit', 'write'] : ['edit', 'grep', 'read', 'write']);
    // A call is known by its own time, turn, step and id in any log: the logs here share some records word for word.
    assert.equal(mergeToolEvents(both.toolEvents).length, mergeToolEvents(one.toolEvents).length + 1);
    assert.deepEqual(mergeActivityEvents(both.activityEvents), mergeActivityEvents(one.activityEvents));
  }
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

test('DeepSeek Harness counts a request once wherever a copy of it is found', async t => {
  const [first, second] = [join(await tree(t), 'a'), join(await tree(t), 'b')];
  const usage = [{ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 8000 }, { inputTokens: 100, outputTokens: 5 }];
  const numbered = [header('sid'), context(1, 'deepseek-v4-pro'), reply(2, 1, usage[0]), reply(3, 2, usage[1])];
  await session(first, 'sid', numbered, 'session.v3.jsonl');
  await session(first, 'sid', numbered);
  // The second root holds a later copy with one request more, renumbered as a migration does.
  await session(second, 'sid', [header('sid'), context(1, 'deepseek-v4-pro'), reply(5, 1, usage[0]), reply(6, 2, usage[1]), reply(7, 3, { inputTokens: 1, outputTokens: 1 })]);
  // Another session's own requests under the same numbers are other requests.
  await session(second, 'other', [header('other'), context(1, 'deepseek-v4-pro'), reply(2, 4, usage[0]), reply(3, 5, usage[1])]);
  // Without sequence numbers a request is still known by its time and counts, whatever model it names.
  const loose = (usage, model = 'deepseek-flash') => [{ type: 'session', createdAt: start }, context(undefined, model), { ...reply(0, 6, usage), seq: undefined }];
  await session(first, 'loose', [...loose({ inputTokens: 10, outputTokens: 5 }), { ...reply(0, 6, { inputTokens: 11, outputTokens: 5 }), seq: undefined }]);
  await session(second, 'loose', loose({ inputTokens: 10, outputTokens: 5 }, 'deepseek-v4-pro'));
  for (const roots of [[first, second], [second, first]]) {
    const { events, merged, diagnostics } = await scan(roots);
    assert.equal(events.length, 10);
    assert.deepEqual(merged.map(event => [event.sessionId, event.timestamp, event.tokens.input, event.tokens.output]).sort(), [
      [hash('deepseek-harness', 'sid'), iso(1), 1200, 300], [hash('deepseek-harness', 'sid'), iso(2), 100, 5], [hash('deepseek-harness', 'sid'), iso(3), 1, 1],
      [hash('deepseek-harness', 'other'), iso(4), 1200, 300], [hash('deepseek-harness', 'other'), iso(5), 100, 5],
      [hash('deepseek-harness', 'loose'), iso(6), 10, 5], [hash('deepseek-harness', 'loose'), iso(6), 11, 5],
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

test('DeepSeek Harness reads an older generation when the newest cannot be read to its end, and keeps the fuller one', { skip: !zlib.zstdCompressSync }, async t => {
  const root = await tree(t);
  const frame = lines => zlib.zstdCompressSync(Buffer.from(jsonl(lines)));
  const head = id => [header(id), context(1, 'deepseek-v4-pro')];
  // Each session's requests at their own times.
  const requests = at => [reply(2, at + 1, { inputTokens: 100, outputTokens: 10 }), reply(3, at + 2, { inputTokens: 200, outputTokens: 20 }),
    reply(4, at + 3, { inputTokens: 300, outputTokens: 30 })];
  // The migration renumbered the rows; the requests kept their times and counts.
  const migrated = at => requests(at).map(record => ({ ...record, seq: record.seq + 10 }));
  const torn = (id, lines, kept) => Buffer.concat([frame(head(id)), ...lines.slice(0, kept).map(line => frame([line])), frame([reply(99, 9, { inputTokens: 1 })]).subarray(0, 9)]);
  // Torn after one request: the older log holds more, and is kept.
  await session(root, 'short', torn('short', migrated(0), 1), 'session.v4.jsonl.zstd');
  await session(root, 'short', [...head('short'), ...requests(0).slice(0, 2)], 'session.v3.jsonl');
  await session(root, 'short', [...head('short'), ...requests(0).slice(0, 1)], 'session.jsonl');
  // Torn after three requests, more than the older log holds: the newest is kept.
  await session(root, 'long', torn('long', migrated(10), 3), 'session.v4.jsonl.zstd');
  await session(root, 'long', [...head('long'), ...requests(10).slice(0, 2)], 'session.v3.jsonl');
  // Not a log at all, and no header: the next one down is read until one is whole.
  await session(root, 'broken', Buffer.from(`not a zstd frame ${privateText}`), 'session.v4.jsonl.zstd');
  await session(root, 'broken', Buffer.alloc(0), 'session.v3.jsonl');
  await session(root, 'broken', [...head('broken'), ...requests(20)], 'session.v2.jsonl');
  const { events, merged, diagnostics } = await scan(root, { clean: false });
  const of = name => merged.filter(event => event.sessionId === hash('deepseek-harness', name)).map(event => event.tokens.input);
  assert.deepEqual([of('short'), of('long'), of('broken')], [[100, 200], [100, 200, 300], [100, 200, 300]]);
  assert.equal(events.length, merged.length);
  // short: v4 and v3; long: v4 and v3; broken: all three.
  assert.equal(diagnostics.files, 7);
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

// A session part-way through, and the same session later: more requests and
// calls, a total alone, a summary, a newer generation that renumbers every
// record, a fork made from it, and a copy in a second data root.
const growing = (() => {
  const early = (shift = 0) => [
    header('s1'),
    request(1 + shift, 'deepseek-v4-pro'),
    said(2 + shift, 1, 'thanks', typed, 'message-2'),
    reply(3 + shift, 2, { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900 }),
    call(4 + shift, 3, 'call_1', 'read'),
    // A request and a call with no time of their own.
    reply(5 + shift, null, { inputTokens: 20, outputTokens: 2 }),
    { ...call(6 + shift, 0, 'call_2', 'write'), time: undefined },
    reply(7 + shift, 4, { totalTokens: 500 }),
  ];
  const later = shift => [...early(shift),
    reply(8 + shift, 5, { inputTokens: 300, outputTokens: 30, cacheWriteTokens: 50 }),
    call(9 + shift, 6, 'call_3', 'shell'),
    reply(10 + shift, 7, { totalTokens: 200 }),
    { type: 'compaction/summary', seq: 11 + shift, time: start + 8000, data: { compactionId: 'c1', summary: [], model: 'deepseek-flash', usage: { inputTokens: 4000, outputTokens: 400 } } },
  ];
  const fork = [header('f1', { isSeeded: true }), ...early().slice(1), endSeed(8, true), reply(9, 9, { inputTokens: 7, outputTokens: 1 })];
  return { short: early(), full: later(100), fork };
})();
const sums = events => ['input', 'cacheRead', 'cacheWrite', 'output'].map(key => events.reduce((sum, event) => sum + event.tokens[key], 0));
async function grown(t) {
  const root = await tree(t);
  const backup = await tree(t);
  await session(root, 's1', growing.short);
  await session(root, 's1', growing.full, 'session.v5.jsonl');
  await session(root, 'f1', growing.fork);
  await session(backup, 's1', growing.short);
  return scan([root, backup]);
}

test('DeepSeek Harness keeps every row\'s ID and counts as a session grows, gains a generation, is forked and copied', async t => {
  const root = await tree(t);
  await session(root, 's1', growing.short);
  const short = await scan(root);
  const full = await grown(t);
  assert.equal(full.merged.length, 7);
  for (const kind of ['events', 'toolEvents', 'activityEvents']) {
    const ids = new Set(full[kind].map(event => event.id));
    assert.deepEqual(short[kind].filter(event => !ids.has(event.id)), [], kind);
  }
  assert.deepEqual(sums(mergeEvents(short.events, full.events)), sums(full.merged));
});

test('DeepSeek Harness row IDs are the ones exports from this version on are merged by', async t => {
  const { events, toolEvents, activityEvents } = await grown(t);
  assert.deepEqual([...events, ...toolEvents, ...activityEvents].map(event => event.id), [
    'd880bc88c9123dc94cb7f6c0c82bab75284863fd04ef9d65f992f5d921683527',
    'ea265d1ac645631f76798e6961b24d94744a15e69422b9ef80dda401147c5cb2',
    '122000cb8292ae59312130bc76df79840ddb62fbff00b304faa57d4e4eb4fad1',
    '824009ddd68bb0e7644c1f1b670a762cc22cacc294b0b0530346eb3e404ebead',
    '3b0e2694ae2f7fe2770cc86a0204307b1fcee91e02b9b12b682093afcb552b08',
    '38f60b38ffb80c79bcf85a9ea58228fb70b952e6c23cfa0fbbfde21ecf02dc13',
    '57a0d933f37125ac986c2db3629c3705d72b08c36e6fc27a031f26c6838d501c',
    'ea265d1ac645631f76798e6961b24d94744a15e69422b9ef80dda401147c5cb2',
    '122000cb8292ae59312130bc76df79840ddb62fbff00b304faa57d4e4eb4fad1',
    '824009ddd68bb0e7644c1f1b670a762cc22cacc294b0b0530346eb3e404ebead',
    '08e5bca82fd8c0033b1cb14a6adc56e6d39c4954a97a84da2bbccc45c00e1fef',
    '4cf70be762da4fe1e34673df9b09bf3dfc2a87682945165f11d14bab3fe4ee41',
    'a7ef4e4cdb931c1784ccaeebb4bff65ed0da6c49287750ac3ad76e2c7ff287b1',
    '08e5bca82fd8c0033b1cb14a6adc56e6d39c4954a97a84da2bbccc45c00e1fef',
    '4cf70be762da4fe1e34673df9b09bf3dfc2a87682945165f11d14bab3fe4ee41',
    '4a0d2bafaa14045179de1ab395e8a8904763f31aff17fcdd13f0ed971e6d9dae',
    '4a0d2bafaa14045179de1ab395e8a8904763f31aff17fcdd13f0ed971e6d9dae',
  ]);
});
