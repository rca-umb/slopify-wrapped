import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { kimiRoots, scanKimi } from '../src/extra-agents/kimi.js';
import { hash, mergeEvents, mergeToolEvents } from '../src/core.js';
import { mergeActivityEvents } from '../src/activity.js';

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
// Any other message of the old layout, and one repeated to the session by a subagent.
const wire = (type, payload = {}, at = second) => ({ timestamp: at, message: { type, payload } });
const relayed = (inner, { agent, at = inner.timestamp } = {}) => wire('SubagentEvent',
  { ...(agent ? { parent_tool_call_id: 'Agent:0', agent_id: agent, subagent_type: 'coder' } : { task_tool_call_id: 'Task:0' }), event: inner.message }, at);
const call = (id, name, at) => wire('ToolCall',
  { type: 'function', ...(id ? { id } : {}), function: { name, arguments: JSON.stringify({ command: privateText }) }, extras: null }, at);
// One step of Kimi Code's loop, and a prompt as it opens a turn.
const loop = (event, at) => ({ type: 'context.append_loop_event', agentId: 'main', event, time: at });
const prompt = (words, at, { id, origin = { kind: 'user' }, ...rest } = {}) => ({ type: 'turn.prompt', agentId: 'main',
  input: typeof words === 'string' ? [{ type: 'text', text: words }] : words, origin, ...(id ? { promptId: id, turnId: 0, trigger: 'normal' } : {}), ...rest, time: at });
const tool = event => [event.name, event.mcpServer, event.timestamp];

test('Kimi CLI reads the four buckets and the fractional clock from old wire logs, and never opens the configuration', async t => {
  const root = await tree(t);
  await put(root, 'config.json', JSON.stringify({ model: 'kimi-k2', api_key: privateText, providers: { moonshot: { base_url: `https://${privateText}` } } }));
  await put(root, `sessions/${privateText}/session-a/wire.jsonl`, [
    { type: 'metadata', protocol_version: '1.3', title: privateText },
    { timestamp: second + 0.420942, message: { type: 'TurnBegin', payload: { user_input: `please, and thanks ${privateText}` } } },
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
    ['kimi-for-coding', iso(1.123), { input: 100, cacheRead: 10, cacheWrite: 20, output: 50 }],
    ['kimi-for-coding', iso(2), { input: 7, cacheRead: 0, cacheWrite: 0, output: 3 }],
  ]);
  assert.ok(events.every(event => event.agent === 'kimi-cli' && event.sessionId === hash('kimi-cli', 'session-a')
    && event.machineId === 'local-machine' && !('recordedUsd' in event)));
  assert.equal(new Set(events.map(event => event.id)).size, 2);
  assert.deepEqual(toolEvents.map(tool), [['Shell', null, iso(0.5)]]);
  assert.deepEqual(activityEvents.map(event => [event.kind, event.timestamp]), [['gratitude', iso(0.42)], ['please', iso(0.42)]]);
  assert.ok([...toolEvents, ...activityEvents].every(event => event.agent === 'kimi-cli' && event.sessionId === hash('kimi-cli', 'session-a')));
  // The wire log alone: config.json holds keys and is left shut.
  assert.deepEqual(diagnostics, { files: 1, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 1, unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 });
});

test('Kimi Code counts every usage record and files every agent under its session', async t => {
  const root = await tree(t);
  await put(root, 'sessions/workspace/session-b/agents/agent-1/wire.jsonl', [
    record({ inputOther: 3064, output: 76, inputCacheRead: 14848, inputCacheCreation: 0 }, { at: 1782113184943 }),
    // A record outside a turn that holds everything before it would be a running total: only what is beyond that counts.
    record({ inputOther: 5000, output: 200, inputCacheRead: 20000, inputCacheCreation: 100 }, { at: 1782113185000, scope: 'session' }),
    // Requests outside a turn: compaction, a prediction, and a record written before scopes.
    record({ inputOther: 900, output: 40 }, { at: 1782113185001, scope: 'session' }),
    record({ inputOther: 30, output: 3 }, { at: 1782113185002, scope: 'prediction' }),
    record({ inputOther: 1, output: 1 }, { at: 1782113185003, scope: null }),
    { type: 'usage.record', model: 'kimi-k2', usageScope: 'turn', usage: null, time: 1782113185004 },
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
    ['kimi-for-coding', '2026-06-22T07:26:25.000Z', { input: 1936, cacheRead: 5152, cacheWrite: 100, output: 124 }],
    ['kimi-for-coding', '2026-06-22T07:26:25.001Z', { input: 900, cacheRead: 0, cacheWrite: 0, output: 40 }],
    ['kimi-for-coding', '2026-06-22T07:26:25.002Z', { input: 30, cacheRead: 0, cacheWrite: 0, output: 3 }],
    ['kimi-for-coding', '2026-06-22T07:26:25.003Z', { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 }],
    ['kimi-k2', '2026-06-22T07:26:26.000Z', { input: 10, cacheRead: 0, cacheWrite: 5, output: 2 }],
    ['claude-sonnet-4-5', '2026-06-22T07:26:27.000Z', { input: 11, cacheRead: 0, cacheWrite: 0, output: 2 }],
    ['kimi-for-coding', '2026-06-22T07:26:28.000Z', { input: 12, cacheRead: 0, cacheWrite: 0, output: 2 }],
    ['kimi-for-coding', '2026-06-22T07:26:29.000Z', { input: 13, cacheRead: 0, cacheWrite: 0, output: 2 }],
    ['unknown', '2026-06-22T07:26:30.000Z', { input: 14, cacheRead: 0, cacheWrite: 0, output: 2 }],
  ]);
  assert.ok(events.every(event => event.sessionId === hash('kimi-cli', 'session-b')));
  // Only the running total's surplus stands for many requests.
  assert.deepEqual(events.map(event => event.aggregate === true), [false, true, false, false, false, false, false, false, false, false]);
  assert.deepEqual([diagnostics.files, diagnostics.invalidRecords], [2, 0]);
});

test('Kimi files a log that names no model under the plan name, whatever the configuration says', async t => {
  for (const config of [null, '{"model":"kimi-k2"}', 'not json']) {
    const root = await tree(t);
    if (config !== null) await put(root, 'config.json', config);
    await put(root, 'sessions/group/s/wire.jsonl', [status({ input_other: 5 })]);
    const { events, diagnostics } = await scan(root);
    assert.deepEqual(events.map(shape), [['kimi-for-coding', iso(0), { input: 5, cacheRead: 0, cacheWrite: 0, output: 0 }]], config);
    assert.deepEqual([diagnostics.files, diagnostics.malformedLines], [1, 0]);
  }
});

test('Kimi reads an unusable count as zero, dates a record by its neighbours, and skips what it cannot add up', async t => {
  const root = await tree(t);
  const reply = { inputOther: 10, output: 2 };
  await put(root, 'sessions/group/s/wire.jsonl', [
    // The right kind of record, but nothing in it can be added up.
    '{"type":"usage.record","model":"kimi-k2","usageScope":"turn","usage":{"inputOther":18446744073709551615,"output":1},"time":1770983427000}',
    record(privateText),
    record([1, 2]),
    // No time, or none that is one, takes the time of the record before.
    record(reply, { at: null }),
    record(reply, { at: 0 }),
    record(reply, { at: 9e15 }),
    // A written time, and milliseconds with a fraction, are times.
    record(reply, { at: '2026-09-20T10:01:02.250+00:00' }),
    record(reply, { at: (second + 0.5) * 1000 + 0.75 }),
    status({ input_other: 10, output: 2 }, { at: null }),
    status({ input_other: 10, output: 2 }, { at: 'yesterday' }),
    status({ input_other: 10, output: 2 }, { at: -5 }),
    status({ input_other: 10, output: 2 }, { at: '2026-09-20T10:01:02.750Z' }),
    status(privateText),
    status({ input_other: Number.MAX_SAFE_INTEGER, output: 1 }),
    // These are fine: the counts that are not whole numbers are simply absent.
    record({ inputOther: -4, output: 2.5, inputCacheRead: '7', inputCacheCreation: null, total: 99 }, { at: (second + 1) * 1000 }),
    record({ inputOther: 9, output: -1, inputCacheRead: 8, inputCacheCreation: true }, { at: (second + 2) * 1000 }),
    status({ input_other: '3', output: 4, input_cache_read: {}, input_cache_creation: 6, total: 'many' }, { at: second + 3 }),
  ]);
  // A first report with no time takes the next record's, then the moment the log was opened.
  await put(root, 'sessions/ws/k/agents/main/wire.jsonl', [
    { type: 'metadata', protocol_version: '1.5', created_at: (second + 10) * 1000 },
    record({ inputOther: 7, output: 1 }, { at: null }),
    { type: 'turn.ended', agentId: 'main', turnId: 0, reason: 'completed', time: (second + 11) * 1000 },
  ]);
  await put(root, 'sessions/ws/opened/agents/main/wire.jsonl', [
    { type: 'metadata', protocol_version: '1.5', created_at: (second + 20) * 1000 },
    record({ inputOther: 8, output: 1 }, { at: null }),
  ]);
  const { events, diagnostics } = await scan(root);
  const ten = { input: 10, cacheRead: 0, cacheWrite: 0, output: 2 };
  assert.deepEqual(events.map(shape), [
    ['kimi-for-coding', iso(0), ten], ['kimi-for-coding', iso(0), ten], ['kimi-for-coding', iso(0), ten],
    ['kimi-for-coding', iso(0.25), ten], ['kimi-for-coding', iso(0.5), ten],
    ['kimi-for-coding', iso(0.5), ten], ['kimi-for-coding', iso(0.5), ten], ['kimi-for-coding', iso(0.5), ten],
    ['kimi-for-coding', iso(0.75), ten],
    ['kimi-for-coding', iso(2), { input: 9, cacheRead: 8, cacheWrite: 0, output: 0 }],
    ['kimi-for-coding', iso(3), { input: 0, cacheRead: 0, cacheWrite: 6, output: 4 }],
    ['kimi-for-coding', iso(11), { input: 7, cacheRead: 0, cacheWrite: 0, output: 1 }],
    ['kimi-for-coding', iso(20), { input: 8, cacheRead: 0, cacheWrite: 0, output: 1 }],
  ]);
  // Records dated by the same neighbour are still different records.
  assert.equal(mergeEvents(events).length, 13);
  assert.equal(diagnostics.invalidRecords, 5);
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
    // A total above the buckets holds output they leave out.
    status({ ...same, total: 170 }, { id: 'm1' }),
    // A total alone is split by the mix of the reports before it in its log.
    status({ total: 432 }, { id: 'm3' }),
    // A copy of a report with its buckets adds nothing.
    status({ total: 150 }, { id: 'm1' }),
    // A copy that never got its output has its surplus for it.
    status({ input_other: 30, total: 45 }, { id: 'm4', at: second + 9 }),
  ]);
  // The same report in another session is the copy a fork made of it.
  await put(root, 'sessions/group/session-b/wire.jsonl', [status(same, { id: 'm1' }), status(same, { id: 'm1', at: second + 0.002 })]);
  const { events, diagnostics } = await scan(root);
  assert.equal(events.length, 11);
  const merged = mergeEvents(events);
  assert.equal(merged.length, 9);
  assert.deepEqual(merged.map(event => event.tokens.output).sort((a, b) => a - b), [15, 50, 50, 50, 50, 50, 50, 70, 149]);
  // The reports before it read 700 input and 1 cache read and wrote 370 output.
  assert.deepEqual(merged.find(event => event.tokens.output === 149).tokens, { input: 283, cacheRead: 0, cacheWrite: 0, output: 149 });
  assert.equal(diagnostics.invalidRecords, 0);

  // Turn records carry no message id: the instant and the counts identify them.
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
  await put(cli, 'sessions/group/session-a/wire.jsonl', [status({ input_other: 100, input_cache_read: 10, total: 160 }, { id: 'msg-1' }), rows[1]]);
  // The copy sits under another group folder.
  await put(code, 'sessions/migrated/session-a/wire.jsonl', rows);
  await put(code, 'sessions/migrated/session-a/agents/main/wire.jsonl', rows);
  const out = await scan(cli);
  await scan(code, out);
  assert.equal(out.events.length, 6);
  assert.deepEqual(mergeEvents(out.events).map(shape), [
    ['kimi-for-coding', iso(0), { input: 100, cacheRead: 10, cacheWrite: 0, output: 50 }],
    ['kimi-for-coding', iso(5), { input: 30, cacheRead: 0, cacheWrite: 0, output: 4 }],
  ]);
  assert.equal(out.diagnostics.files, 3);
});

test('Kimi opens only wire logs at the known depths', async t => {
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
  await put(root, 'sessions/group/session/subagents/wire.jsonl', line);
  await put(root, 'sessions/group/session/subagents/a1b2c3d4/context.jsonl', [{ role: 'user', content: privateText }]);
  await put(root, 'sessions/group/session/subagents/a1b2c3d4/deeper/wire.jsonl', line);
  await put(root, 'wire.jsonl', line);
  assert.equal((await scan(root)).diagnostics.files, 0);

  await put(root, 'sessions/group/session/wire.jsonl', line);
  await put(root, 'sessions/ws/session/agents/agent-1/wire.jsonl', line);
  await put(root, 'sessions/group/session/subagents/a1b2c3d4/wire.jsonl', line);
  // A wire log with no usage yet is normal; one that is not a wire log at all is reported.
  await put(root, 'sessions/group/quiet/wire.jsonl', [{ type: 'metadata', protocol_version: '1.3' }]);
  await put(root, 'sessions/group/empty/wire.jsonl', '');
  await put(root, 'sessions/group/strange/wire.jsonl', [{ role: 'user', content: privateText }, [1, 2], 7, null]);
  const { events, diagnostics } = await scan(root);
  assert.equal(events.length, 3);
  assert.deepEqual(diagnostics, { files: 6, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0, unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 1 });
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

test('Kimi CLI counts each tool call once, a subagent\'s from its own log, and the thanks a person typed', async t => {
  const root = await tree(t);
  const reply = { input_other: 9, output: 1 };
  await put(root, 'sessions/group/session-a/wire.jsonl', [
    { type: 'metadata', protocol_version: '1.10' },
    wire('TurnBegin', { user_input: `thanks for the help ${privateText}` }, second),
    call('Shell:0', 'Shell', second + 1),
    // Everything else about a call repeats it: a late piece, the approval, the result, the request to a client.
    wire('ToolCallPart', { arguments_part: privateText }, second + 1.1),
    wire('ApprovalRequest', { id: 'request-1', tool_call_id: 'Shell:0', sender: 'Shell', action: 'run command', description: privateText }, second + 1.2),
    wire('ApprovalResponse', { request_id: 'request-1', response: 'reject', feedback: `thanks ${privateText}` }, second + 1.3),
    wire('ToolResult', { tool_call_id: 'Shell:0', return_value: { is_error: true, output: privateText, message: privateText } }, second + 1.4),
    wire('ToolCallRequest', { id: 'Shell:0', name: 'Shell', arguments: privateText }, second + 1.5),
    // An MCP tool goes by its bare name, with no word of its server.
    call('search_docs:1', 'search_docs', second + 2),
    wire('SteerInput', { user_input: [{ type: 'text', text: 'thx' }] }, second + 3),
    // Before wire 1.6 a subagent had no log of its own, only these copies.
    relayed(call('ReadFile:0', 'ReadFile', second + 4)),
    relayed(wire('TurnBegin', { user_input: `thank you ${privateText}` }, second + 4.1)),
    relayed(status(reply, { at: second + 4.2, id: 'task-1' })),
    // Since then the copy names the agent, whose own log is the one read.
    relayed(call('Grep:0', 'Grep', second + 5.01), { agent: 'a1b2c3d4', at: second + 5.011 }),
    relayed(status({ input_other: 20, output: 2 }, { at: second + 5.02, id: 'sub-1' }), { agent: 'a1b2c3d4', at: second + 5.021 }),
    wire('TurnEnd', {}, second + 6),
    // A flow opens turns of its own inside the one the person began.
    wire('TurnBegin', { user_input: '/flow:release' }, second + 7),
    wire('TurnBegin', { user_input: 'thanks, keep going' }, second + 7.1),
    wire('TurnEnd', {}, second + 7.2),
    wire('TurnEnd', {}, second + 7.3),
    wire('TurnBegin', { user_input: `<system>thanks ${privateText}</system>` }, second + 8),
    wire('TurnEnd', {}, second + 8.1),
    wire('TurnBegin', { user_input: [{ type: 'text', text: 'Thank you!' }, { type: 'image_url', image_url: { url: `data:${privateText}`, id: null } }] }, second + 9),
    // The model's ids count from nought again in a fresh context; the clock sets the calls apart.
    call('Shell:0', 'Shell', second + 9.5),
    call(null, 'Shell', second + 9.6),
    wire('BtwBegin', { id: 'btw-1', question: `thanks ${privateText}` }, second + 9.7),
    wire('TurnBegin', { user_input: 'no more words' }, second + 9.8),
    wire('TurnEnd', {}),
  ]);
  await put(root, 'sessions/group/session-a/subagents/a1b2c3d4/wire.jsonl', [
    { type: 'metadata', protocol_version: '1.10' },
    wire('TurnBegin', { user_input: `thank you ${privateText}` }, second + 5),
    call('Grep:0', 'Grep', second + 5.01),
    status({ input_other: 20, output: 2 }, { at: second + 5.02, id: 'sub-1' }),
    wire('SteerInput', { user_input: 'thanks' }, second + 5.03),
    wire('TurnEnd', {}, second + 5.04),
  ]);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(toolEvents.map(tool), [
    ['Shell', null, iso(1)], ['search_docs', null, iso(2)], ['ReadFile', null, iso(4)], ['Shell', null, iso(9.5)], ['Grep', null, iso(5.01)],
  ]);
  assert.equal(new Set(toolEvents.map(event => event.id)).size, 5);
  assert.deepEqual(activityEvents.map(event => [event.kind, event.mode, event.timestamp]),
    [['gratitude', null, iso(0)], ['gratitude', null, iso(3)], ['gratitude', null, iso(9)]]);
  assert.equal(new Set(activityEvents.map(event => event.id)).size, 3);
  // A subagent's usage is read where its calls are.
  assert.deepEqual(events.map(shape), [
    ['kimi-for-coding', iso(4.2), { input: 9, cacheRead: 0, cacheWrite: 0, output: 1 }],
    ['kimi-for-coding', iso(5.02), { input: 20, cacheRead: 0, cacheWrite: 0, output: 2 }],
  ]);
  assert.ok([...events, ...toolEvents, ...activityEvents].every(event => event.sessionId === hash('kimi-cli', 'session-a')));
  assert.deepEqual([diagnostics.invalidToolRecords, diagnostics.invalidRecords, diagnostics.unsupportedLogFiles], [1, 0, 0]);
});

test('Kimi CLI reads a subagent\'s relayed events when the subagent\'s own log is gone', async t => {
  const root = await tree(t);
  await put(root, 'sessions/group/session-a/wire.jsonl', [
    relayed(call('Grep:0', 'Grep', second + 1), { agent: 'kept', at: second + 1.001 }),
    relayed(status({ input_other: 20, output: 2 }, { at: second + 2, id: 'sub-1' }), { agent: 'kept', at: second + 2.001 }),
    relayed(call('Read:0', 'Read', second + 3), { agent: 'gone', at: second + 3.001 }),
    relayed(status({ input_other: 30, output: 3 }, { at: second + 4, id: 'sub-2' }), { agent: 'gone', at: second + 4.001 }),
  ]);
  await put(root, 'sessions/group/session-a/subagents/kept/wire.jsonl', [
    call('Grep:0', 'Grep', second + 1), status({ input_other: 20, output: 2 }, { at: second + 2, id: 'sub-1' })]);
  const { events, toolEvents } = await scan(root);
  assert.deepEqual(events.map(event => [event.timestamp, event.tokens.input]), [[iso(4.001), 30], [iso(2), 20]]);
  assert.deepEqual(toolEvents.map(event => event.name), ['Read', 'Grep']);
});

test('Kimi Code counts the requests a session makes outside its turns', async t => {
  const root = await tree(t);
  const at = 1795098852000;
  await put(root, 'sessions/ws/s/agents/main/wire.jsonl', [
    record({ inputOther: 100, output: 10, inputCacheRead: 1000 }, { at }),
    record({ inputOther: 200, output: 20, inputCacheRead: 2000 }, { at: at + 1 }),
    // Compaction reads the whole context but writes a short summary, so it holds less than the turns before it.
    record({ inputOther: 2500, output: 400 }, { at: at + 2, scope: 'session' }),
    record({ inputOther: 50, output: 5 }, { at: at + 3, scope: 'prediction' }),
    // A record that holds everything before it and more is a running total; what it adds is many requests'.
    record({ inputOther: 2900, output: 450, inputCacheRead: 3500 }, { at: at + 4, scope: 'session' }),
  ]);
  const { events } = await scan(root);
  assert.deepEqual(events.map(event => [event.tokens.input, event.tokens.cacheRead, event.tokens.output, event.aggregate ?? false]), [
    [100, 1000, 10, false], [200, 2000, 20, false], [2500, 0, 400, false], [50, 0, 5, false], [50, 500, 15, true],
  ]);
});

test('Kimi Code counts tool.call steps and typed prompts, and sets injected text aside', async t => {
  const root = await tree(t);
  const at = 1795098852000;
  const text = words => [{ type: 'text', text: words }];
  await put(root, 'sessions/wd_ws/session_a/agents/main/wire.jsonl', [
    { type: 'metadata', protocol_version: '1.5', created_at: at, min_protocol_version: '1.5' },
    prompt([{ type: 'text', text: `thanks for that ${privateText}` },
      { type: 'text', text: 'thank you', meta: { contentType: 'text/xml', source: 'user prompt submit hook' } }], at + 10, { id: 'msg_01' }),
    // Words that only a hook added to the message.
    prompt([{ type: 'text', text: 'run the build' },
      { type: 'text', text: 'thank you', meta: { contentType: 'text/xml', source: 'user prompt submit hook' } }], at + 13, { id: 'msg_06' }),
    // The same message as the model is shown it, and a reminder injected beside it.
    { type: 'context.append_message', agentId: 'main', time: at + 11,
      message: { role: 'user', content: text(`thanks for that ${privateText}`), toolCalls: [], id: 'msg_01', origin: { kind: 'user' } } },
    { type: 'context.append_message', agentId: 'main', time: at + 12,
      message: { role: 'user', content: text('thank you'), toolCalls: [], origin: { kind: 'injection', variant: 'date_change' } } },
    loop({ type: 'step.begin', uuid: 'step-1', turnId: '0', step: 1 }, at + 20),
    loop({ type: 'tool.call', uuid: 'c0ffee00-0000-4000-8000-000000000001', turnId: '0', step: 1, stepUuid: 'step-1', toolCallId: 'Bash:0', callIndex: 0,
      rawId: 'Bash:0', name: 'Bash', args: { command: privateText }, argsRaw: privateText, display: { title: privateText } }, at + 30),
    { type: 'permission.record_approval_result', agentId: 'main', turnId: 0, toolCallId: 'Bash:0', toolName: 'Bash', action: privateText,
      result: { decision: 'rejected', feedback: `thanks ${privateText}` }, time: at + 31 },
    loop({ type: 'tool.result', parentUuid: 'c0ffee00-0000-4000-8000-000000000001', toolCallId: 'Bash:0', result: { output: privateText, isError: true } }, at + 32),
    { type: 'context.append_message', agentId: 'main', time: at + 33,
      message: { role: 'tool', toolCallId: 'Bash:0', content: text(privateText), toolCalls: [] } },
    loop({ type: 'tool.call', uuid: 'c0ffee00-0000-4000-8000-000000000002', stepUuid: 'step-1', toolCallId: 'mcp__github__create_issue:1',
      name: 'mcp__github__create_issue', args: { title: privateText } }, at + 40),
    // An older record without a uuid, a call id used again in a later context, and a record with neither.
    loop({ type: 'tool.call', stepUuid: 'step-1', toolCallId: 'Read:2', name: 'Read' }, at + 50),
    loop({ type: 'tool.call', stepUuid: 'step-9', toolCallId: 'Read:2', name: 'Read' }, at + 60),
    loop({ type: 'tool.call', stepUuid: 'step-9', name: 'Read' }, at + 61),
    loop({ type: 'content.part', uuid: 'part-1', stepUuid: 'step-1', part: { type: 'text', text: `thanks ${privateText}` } }, at + 62),
    record({ inputOther: 100, output: 5 }, { at: at + 70 }),
    // Not typed: a skill the person started, a shell command, a turn that only continues, a task's notice.
    prompt(`thanks ${privateText}`, at + 80, { id: 'msg_02', origin: { kind: 'skill_activation', activationId: 'a', skillName: 'review', trigger: 'user-slash' } }),
    prompt('thank you', at + 81, { id: 'msg_03', origin: { kind: 'shell_command', phase: 'input' } }),
    prompt([], at + 82, { origin: { kind: 'user' }, turnId: 3, trigger: 'continue' }),
    prompt('thanks', at + 83, { origin: { kind: 'task', taskId: 't', status: 'completed', notificationId: 'n' } }),
    // Typed while a turn ran, in the current record and in the older one; and the turn it may open later.
    { type: 'prompt.steered', agentId: 'main', activePromptId: 'msg_01', promptIds: ['msg_04'], messageId: 'msg_04', content: text('thx!'), steeredAt: '2026-11-19T14:34:12.474Z', time: at + 90 },
    prompt('thx!', at + 91, { id: 'msg_04' }),
    { type: 'turn.steer', agentId: 'main', input: text('thank you so much'), origin: { kind: 'user' }, messageId: 'msg_05', time: at + 95 },
    { type: 'turn.steer', agentId: 'main', input: text('thanks'), origin: { kind: 'injection', variant: 'reminder' }, time: at + 96 },
    // An old prompt has no id; its instant stands in.
    { type: 'turn.prompt', input: text('many thanks'), origin: { kind: 'user' }, time: at + 100 },
  ]);
  // A subagent is prompted by the system, and its calls are its own.
  await put(root, 'sessions/wd_ws/session_a/agents/agent-0/wire.jsonl', [
    { type: 'metadata', protocol_version: '1.5', created_at: at + 35 },
    prompt(`thank you ${privateText}`, at + 36, { id: 'msg_s1', origin: { kind: 'system_trigger', name: 'subagent' } }),
    { ...loop({ type: 'tool.call', uuid: 'c0ffee00-0000-4000-8000-000000000003', stepUuid: 'step-s', toolCallId: 'Grep:0', name: 'Grep', args: { pattern: privateText } }, at + 37), agentId: 'agent-0' },
  ]);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(toolEvents.map(tool), [
    ['Grep', null, new Date(at + 37).toISOString()],
    ['Bash', null, new Date(at + 30).toISOString()],
    ['mcp__github__create_issue', 'github', new Date(at + 40).toISOString()],
    ['Read', null, new Date(at + 50).toISOString()],
    ['Read', null, new Date(at + 60).toISOString()],
  ]);
  assert.equal(new Set(toolEvents.map(event => event.id)).size, 5);
  assert.deepEqual(activityEvents.map(event => event.timestamp), [10, 90, 95, 100].map(offset => new Date(at + offset).toISOString()));
  assert.ok(activityEvents.every(event => event.kind === 'gratitude'));
  assert.equal(events.length, 1);
  assert.ok([...events, ...toolEvents, ...activityEvents].every(event => event.agent === 'kimi-cli' && event.sessionId === hash('kimi-cli', 'session_a')));
  assert.deepEqual([diagnostics.invalidToolRecords, diagnostics.invalidRecords], [1, 0]);
});

test('Kimi counts a call, a thank-you and a report once across a copied data root and a fork', async t => {
  const home = await tree(t);
  const [cli, code] = kimiRoots(home, {});
  const first = [
    { type: 'metadata', protocol_version: '1.10' },
    wire('TurnBegin', { user_input: 'thank you' }, second),
    call('Shell:0', 'Shell', second + 1),
    status({ input_other: 100, output: 50 }, { at: second + 2, id: 'msg-1' }),
    wire('TurnEnd', {}, second + 3),
  ];
  // /fork and /undo copy the log, line for line, into a new session and go on from there.
  const fork = [...first,
    wire('TurnBegin', { user_input: 'thanks again' }, second + 10),
    call('Shell:0', 'Shell', second + 11),
    status({ input_other: 7, output: 3 }, { at: second + 12, id: 'msg-2' }),
    wire('TurnEnd', {}, second + 13)];
  // Whichever of the two sessions is read first.
  for (const name of ['a-fork', 'session-fork']) {
    await rm(home, { recursive: true, force: true });
    await put(cli, 'sessions/group/session-a/wire.jsonl', first);
    await put(cli, `sessions/group/${name}/wire.jsonl`, fork);
    await put(code, 'sessions/copied/session-a/wire.jsonl', first);
    const out = await scan(cli);
    await scan(code, out);
    assert.deepEqual(mergeToolEvents(out.toolEvents).map(tool), [['Shell', null, iso(1)], ['Shell', null, iso(11)]], name);
    assert.deepEqual(mergeEvents(out.events).map(event => event.tokens.input), [100, 7], name);
    // A thank-you is filed under its session, so within a data root the session read first keeps the copied one.
    const own = (await scan(cli)).activityEvents;
    assert.deepEqual(own.map(event => event.timestamp), [iso(0), iso(10)], name);
    assert.equal(new Set(own.map(event => event.sessionId)).size, name === 'a-fork' ? 1 : 2, name);
    // The copied root gives it under the source session again; only a fork read before its source hides that.
    assert.equal(mergeActivityEvents(out.activityEvents).length, name === 'a-fork' ? 3 : 2, name);
  }

  // Kimi Code copies every agent's log into the fork, then marks the end of the copy.
  const at = 1795098852000;
  const source = [
    { type: 'metadata', protocol_version: '1.5', created_at: at },
    prompt('thanks', at + 10, { id: 'msg_01' }),
    loop({ type: 'tool.call', uuid: 'c0ffee00-0000-4000-8000-000000000001', stepUuid: 's', toolCallId: 'Bash:0', name: 'Bash' }, at + 20),
    record({ inputOther: 100, output: 5 }, { at: at + 30 }),
  ];
  const root = await tree(t);
  await put(root, 'sessions/wd_ws/session_a/agents/main/wire.jsonl', source);
  await put(root, 'sessions/wd_ws/session_b/agents/main/wire.jsonl', [...source,
    { type: 'forked', agentId: 'main', time: at + 1000 },
    prompt('thank you', at + 1010, { id: 'msg_02' }),
    loop({ type: 'tool.call', uuid: 'c0ffee00-0000-4000-8000-000000000002', stepUuid: 's2', toolCallId: 'Bash:0', name: 'Bash' }, at + 1020),
    record({ inputOther: 200, output: 5 }, { at: at + 1030 }),
  ]);
  const out = await scan(root);
  assert.equal(mergeToolEvents(out.toolEvents).length, 2);
  assert.deepEqual(mergeEvents(out.events).map(event => event.tokens.input), [100, 200]);
  assert.deepEqual(out.activityEvents.map(event => event.sessionId), [hash('kimi-cli', 'session_a'), hash('kimi-cli', 'session_b')]);
});

test('Kimi leaves out what Kimi Code\'s importer rebuilt from a Kimi CLI session', async t => {
  const home = await tree(t);
  const [cli, code] = kimiRoots(home, {});
  const uuid = '6bc111a2-dccf-4142-9f0d-60edb9bce532';
  await put(cli, `sessions/hash/${uuid}/wire.jsonl`, [
    { type: 'metadata', protocol_version: '1.10' },
    wire('TurnBegin', { user_input: 'thanks' }, second),
    call('Shell:0', 'Shell', second + 1),
    status({ input_other: 100, output: 50 }, { at: second + 2, id: 'msg-1' }),
    wire('TurnEnd', {}, second + 3),
  ]);
  // The importer writes no usage, one instant for every record, and the calls only inside the messages.
  const imported = (second + 3) * 1000;
  await put(code, `sessions/wd_ws/ses_${uuid}/agents/main/wire.jsonl`, [
    { type: 'metadata', protocol_version: '1.0', created_at: imported },
    { type: 'turn.prompt', agentId: 'main', input: [{ type: 'text', text: 'thanks' }], origin: { kind: 'user' }, time: imported },
    { type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text: 'thanks' }], toolCalls: [] } },
    { type: 'context.append_message', message: { role: 'assistant', content: [],
      toolCalls: [{ type: 'function', id: 'Shell:0', function: { name: 'Shell', arguments: JSON.stringify({ command: privateText }) } }] } },
    { type: 'context.append_message', message: { role: 'tool', content: [{ type: 'text', text: privateText }], toolCalls: [], toolCallId: 'Shell:0' } },
    { type: 'turn.ended', agentId: 'main', turnId: 0, reason: 'completed', time: imported },
    // The session goes on in Kimi Code.
    prompt('thank you', imported + 5000, { id: 'msg_01' }),
    loop({ type: 'tool.call', uuid: 'c0ffee00-0000-4000-8000-000000000001', stepUuid: 's', toolCallId: 'Bash:0', name: 'Bash' }, imported + 6000),
  ]);
  const out = await scan(cli);
  await scan(code, out);
  assert.deepEqual(out.toolEvents.map(tool), [['Shell', null, iso(1)], ['Bash', null, iso(9)]]);
  assert.deepEqual(out.activityEvents.map(event => [event.timestamp, event.sessionId]),
    [[iso(0), hash('kimi-cli', uuid)], [iso(8), hash('kimi-cli', `ses_${uuid}`)]]);
  assert.equal(out.events.length, 1);
});

// A session part-way through, and the same session later.
const growing = (() => {
  const at = 1795098852000;
  const cli = [
    wire('TurnBegin', { user_input: 'thanks' }, second),
    call('Shell:0', 'Shell', second + 1),
    // Written before the output was known.
    status({ input_other: 100, input_cache_read: 400, total: 550 }, { at: second + 2, id: 'm1' }),
    // A report with no time of its own, and a subagent's report copied to the session.
    status({ input_other: 5, output: 1 }, { at: null, id: 'm2' }),
    relayed(status({ input_other: 20, output: 2 }, { at: second + 3, id: 'sub-1' }), { agent: 'helper', at: second + 3.001 }),
  ];
  const code = [
    { type: 'metadata', protocol_version: '1.5', created_at: at },
    // A first record with no time of its own is dated by the next record, or else when the log was opened.
    record({ inputOther: 7, output: 1 }, { at: null }),
  ];
  const short = { cli, code, sub: null };
  const full = {
    cli: [...cli,
      // The same report once its output was known, more requests, and a total alone.
      status({ input_other: 100, input_cache_read: 400, output: 50, total: 550 }, { at: second + 2, id: 'm1' }),
      status({ input_other: 30, output: 3, input_cache_read: 300 }, { at: second + 4, id: 'm3' }),
      status({ total: 90 }, { at: second + 5, id: 'm4' }),
      wire('TurnEnd', {}, second + 6)],
    code: [...code,
      record({ inputOther: 100, output: 10, inputCacheRead: 1000 }, { at: at + 10 }),
      // A compaction, then a running total of the session.
      record({ inputOther: 1200, output: 100 }, { at: at + 20, scope: 'session' }),
      record({ inputOther: 1400, output: 120, inputCacheRead: 1500 }, { at: at + 30, scope: 'session' })],
    // The subagent's own log, read instead of the copies.
    sub: [status({ input_other: 20, output: 2 }, { at: second + 3, id: 'sub-1' })],
  };
  return { short, full };
})();
async function grow(root, { cli, code, sub }) {
  await put(root, 'sessions/group/session-a/wire.jsonl', cli);
  if (sub) await put(root, 'sessions/group/session-a/subagents/helper/wire.jsonl', sub);
  await put(root, 'sessions/ws/session-b/agents/main/wire.jsonl', code);
}
const sums = events => ['input', 'cacheRead', 'cacheWrite', 'output'].map(key => events.reduce((sum, event) => sum + event.tokens[key], 0));

test('Kimi keeps every row\'s ID and counts as a session grows, is forked and gains a subagent\'s own log', async t => {
  const root = await tree(t);
  await grow(root, growing.short);
  const short = await scan(root);
  await grow(root, growing.full);
  // A fork made later copies the whole log and goes on.
  await put(root, 'sessions/ws/session-c/agents/main/wire.jsonl', [...growing.full.code, { type: 'forked', agentId: 'main', time: 1795098853000 },
    record({ inputOther: 9, output: 9 }, { at: 1795098853010 })]);
  const full = await scan(root);
  assert.equal(mergeEvents(full.events).length, 10);
  for (const kind of ['events', 'toolEvents', 'activityEvents']) {
    const ids = new Set(full[kind].map(event => event.id));
    assert.deepEqual(short[kind].filter(event => !ids.has(event.id)), [], kind);
  }
  assert.deepEqual(sums(mergeEvents(short.events, full.events)), sums(mergeEvents(full.events)));
});

test('Kimi row IDs are the ones exports from this version on are merged by', async t => {
  const root = await tree(t);
  await grow(root, growing.full);
  const { events, toolEvents, activityEvents } = await scan(root);
  assert.deepEqual([...events, ...toolEvents, ...activityEvents].map(event => event.id), [
    '061555e2835f692a9d918addf8b7546448af3a3b89b85ca5b5ebbda38368304f',
    '26ffcb2cc203569c5505df86af8fc836653e92cfd65c9123d6bbb496eaa70011',
    '061555e2835f692a9d918addf8b7546448af3a3b89b85ca5b5ebbda38368304f',
    '914add349ed070cb0ae9a0fb14b423599935b522a86540920ae759c71d5f7fe2',
    '5932632bb4bd0c8eacfcdf5d25eed9d104a241e57d5a193915267a4ef9280625',
    'c97104f6e06059a65a4a1a956648f8b133e28915bbed53c28097f7566e64a68e',
    '6d329fdfb53089ce7bb2a38d4c796b443804c0926c3a5493054faff12cf636ba',
    'a0ed31a77761bcaf712436f6c55f96454f5a41085eaf70dce8ce25fccf5a99e6',
    '2b0e4c255386d2f07d6395c9760814541853a1705777ad8178b04bf3d784db1c',
    '24eadbbe772db8d2be1646b3fe909b888e72b43a432f82521874b376e5caabc5',
    '6289bca56fc06cc6e46f17f66a8a97f76b5ae4b7f4e7a85601e718bd2a555d26',
    'a9a8a0dc925be282d75921e7d0c7415b637cbab56ec6712c022426bff552f968',
  ]);
});
