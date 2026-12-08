import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { qwenRoots, scanQwen } from '../src/extra-agents/qwen.js';
import { hash, mergeEvents, mergeToolEvents } from '../src/core.js';
import { mergeActivityEvents } from '../src/activity.js';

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
// The fields Qwen Code writes on every record, with the details it must never leak.
let serial = 0;
const record = (type, { uuid = `uuid-${++serial}`, time = '2026-02-23T14:24:56.857Z', session = 'session-one', ...rest } = {}) => ({
  ...(uuid === null ? {} : { uuid }), parentUuid: null, ...(session === null ? {} : { sessionId: session }),
  ...(time === null ? {} : { timestamp: time }), type, cwd: `/Users/${privateText}/project`, version: '0.14.0', gitBranch: privateText, ...rest });
// One model response, with the conversation it must never leak.
const assistant = (usageMetadata, { model = 'qwen3-coder-plus', parts = [{ text: privateText }], ...rest } = {}) => record('assistant', {
  provenance: 'assistant_output', ...(model === null ? {} : { model }), message: { role: 'model', parts }, usageMetadata, ...rest });
// A prompt the person typed.
const user = (said, { parts = [{ text: said }], ...rest } = {}) => record('user', { provenance: 'real_user', title: privateText,
  executionContext: { modelId: 'coder-model', authType: 'qwen-oauth', approvalMode: 'default' }, message: { role: 'user', parts }, ...rest });
// A call inside a model response, and the record of its result.
const call = (id, name) => ({ functionCall: { ...(id === null ? {} : { id }), ...(name === null ? {} : { name }), args: { path: privateText } } });
const result = (id, name, { status = 'success', ...rest } = {}) => record('tool_result', { provenance: 'tool_result',
  message: { role: 'user', parts: [{ functionResponse: { id, name, response: { output: privateText } } }] },
  toolCallResult: { callId: id, status, resultDisplay: privateText }, ...rest });
// /branch copies records into a new session, keeping each record's UUID.
const forked = (records, session) => records.map(row => ({ ...row, sessionId: session, forkedFrom: { sessionId: row.sessionId, messageUuid: row.uuid } }));

test('Qwen token counts are split into exclusive buckets', async t => {
  const cases = [
    // Cache reads are part of the prompt count.
    [{ promptTokenCount: 1000, candidatesTokenCount: 200, cachedContentTokenCount: 400, totalTokenCount: 1200 }, [600, 400, 200]],
    // Thinking inside the candidates (the total has no room for it) is not added again.
    [{ promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50, cachedContentTokenCount: 400, totalTokenCount: 1200 }, [600, 400, 200]],
    // Whatever the total holds beyond the prompt is output, thinking beside the candidates included.
    [{ promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50, cachedContentTokenCount: 400, totalTokenCount: 1250 }, [600, 400, 250]],
    [{ promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 10, cachedContentTokenCount: 5, totalTokenCount: 160 }, [95, 5, 60]],
    [{ promptTokenCount: 1000, candidatesTokenCount: 0, thoughtsTokenCount: 50, totalTokenCount: 1050 }, [1000, 0, 50]],
    [{ promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 80, totalTokenCount: 1230 }, [1000, 0, 230]],
    [{ promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50, totalTokenCount: 1300 }, [1000, 0, 300]],
    // Without a total, thinking is taken to be inside the candidates.
    [{ promptTokenCount: 500, candidatesTokenCount: 120, thoughtsTokenCount: 30, cachedContentTokenCount: 80 }, [420, 80, 120]],
    // Without candidates, total minus prompt is the output, thinking included.
    [{ promptTokenCount: 1000, totalTokenCount: 1500 }, [1000, 0, 500]],
    [{ promptTokenCount: 1000, totalTokenCount: 1500, thoughtsTokenCount: 60 }, [1000, 0, 500]],
    [{ promptTokenCount: 1000, totalTokenCount: 900 }, [1000, 0, 0]],
    // Without candidates or a total, recorded thinking is all the output there is.
    [{ promptTokenCount: 100, thoughtsTokenCount: 20 }, [100, 0, 20]],
    // A total alone cannot say what was prompt and what was output: with no request before it in its session, it is read as input.
    [{ totalTokenCount: 321 }, [321, 0, 0]],
    // A total too small for the counts beside it is the wrong figure, not the counts.
    [{ promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 120 }, [100, 0, 50]],
    [{ promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 90 }, [100, 0, 50]],
    // A cache count larger than its prompt was counted beside it, and so is it in the total.
    [{ promptTokenCount: 100, candidatesTokenCount: 1, cachedContentTokenCount: 900 }, [100, 900, 1]],
    [{ promptTokenCount: 100, candidatesTokenCount: 10, cachedContentTokenCount: 900, totalTokenCount: 1030 }, [100, 900, 30]],
    // Counts that are not whole numbers read as not recorded; a null candidate count is still a recorded zero.
    [{ promptTokenCount: '100', candidatesTokenCount: 7, cachedContentTokenCount: -5, thoughtsTokenCount: 1.5 }, [0, 0, 7]],
    [{ promptTokenCount: 100, candidatesTokenCount: null, totalTokenCount: 150 }, [100, 0, 50]],
    [{}, [0, 0, 0]],
  ];
  // Each response in a session of its own, so that none is split by another's mix.
  const root = await tree(t);
  await chat(root, 'chats/counts.jsonl', cases.map(([usage], index) => assistant(usage, { session: `case-${index}` })));
  const { events } = await scan(root);
  for (const [index, [usage, [input, cacheRead, output]]] of cases.entries()) {
    assert.deepEqual(events.filter(event => event.sessionId === hash('qwen-code', `case-${index}`)).map(event => event.tokens),
      input + cacheRead + output ? [{ input, cacheRead, cacheWrite: 0, output }] : [], JSON.stringify(usage));
  }
});

test('Qwen reads assistant usage from live and archived chats only', async t => {
  const root = await tree(t);
  await chat(root, 'chats/live.jsonl', [
    user(`thank you ${privateText}`, { time: '2026-02-23T14:24:00.000Z' }),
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
  assert.ok(events.every(event => event.agent === 'qwen-code' && event.machineId === 'local-machine'));
  assert.deepEqual(events.map(event => event.sessionId), [
    ...Array(4).fill(hash('qwen-code', 'session-one')), hash('qwen-code', 'archived-one'),
    ...Array(2).fill(hash('qwen-code', `${project}-archived`)),
  ]);
  assert.equal(new Set(events.map(event => event.id)).size, 7);
  // The typed thank-you lands in the session its tokens are in. No response called a tool.
  assert.deepEqual(toolEvents, []);
  assert.deepEqual(activityEvents.map(event => [event.kind, event.sessionId, event.timestamp]),
    [['gratitude', hash('qwen-code', 'session-one'), '2026-02-23T14:24:00.000Z']]);
  assert.deepEqual(diagnostics, { files: 2, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 });
});

// An old record has no UUID of its own: its moment and counts tell it apart.
test('Qwen counts a record kept in both chats and the archive once, without UUIDs', async t => {
  const root = await tree(t);
  const backup = await tree(t);
  const reply = (usage, options) => assistant(usage, { uuid: null, ...options });
  const transcript = [
    reply({ promptTokenCount: 100, candidatesTokenCount: 50 }, { time: '2026-02-24T02:00:00.000Z', session: 'session-a' }),
    reply({ promptTokenCount: 10, candidatesTokenCount: 5 }, { time: '2026-02-24T02:01:00.000Z', session: null }),
  ];
  await chat(root, 'chats/session-a.jsonl', transcript);
  await chat(root, 'chats/archive/session-a.jsonl', [...transcript,
    // Same moment, different counts: a different request.
    reply({ promptTokenCount: 100, candidatesTokenCount: 51 }, { time: '2026-02-24T02:00:00.000Z', session: 'session-a' }),
    // Same counts split differently between candidates and thinking are different records too.
    reply({ promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 10, totalTokenCount: 150 }, { time: '2026-02-24T02:00:00.000Z', session: 'session-a' }),
    // Same counts at another moment, and in another session.
    reply({ promptTokenCount: 100, candidatesTokenCount: 50 }, { time: '2026-02-24T02:00:00.001Z', session: 'session-a' }),
    reply({ promptTokenCount: 100, candidatesTokenCount: 50 }, { time: '2026-02-24T02:00:00.000Z', session: 'session-b' }),
  ]);
  // A second data root holding a copy of the same session.
  await chat(backup, 'chats/session-a.jsonl', transcript);

  const { events } = await scan(root, backup);
  assert.equal(events.length, 6);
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

test('Qwen identifies a response by its record UUID', async t => {
  const root = await tree(t);
  const usage = { promptTokenCount: 100, candidatesTokenCount: 50 };
  const twins = [
    // Two requests that ended in the same millisecond with the same counts.
    assistant(usage, { uuid: 'twin-1', time: '2026-03-01T10:00:00.000Z' }),
    assistant(usage, { uuid: 'twin-2', time: '2026-03-01T10:00:00.000Z' }),
  ];
  await chat(root, 'chats/session-one.jsonl', [...twins,
    // A record written in pieces keeps its UUID; the fuller counts are the response.
    assistant({ promptTokenCount: 30 }, { uuid: 'pieces', time: '2026-03-01T10:01:00.000Z' }),
    assistant({ promptTokenCount: 30, candidatesTokenCount: 9 }, { uuid: 'pieces', time: '2026-03-01T10:01:01.000Z' }),
    // Whichever piece is read last.
    assistant({ promptTokenCount: 40, candidatesTokenCount: 12 }, { uuid: 'fuller-first', time: '2026-03-01T10:02:00.000Z' }),
    assistant({ promptTokenCount: 40 }, { uuid: 'fuller-first', time: '2026-03-01T10:02:01.000Z' }),
  ]);
  await chat(root, 'chats/archive/session-one.jsonl', twins);

  const { events } = await scan(root);
  assert.equal(events.length, 4);
  assert.deepEqual(mergeEvents(events).map(event => [event.tokens.input, event.tokens.output].join(' ')).sort(), ['100 50', '100 50', '30 9', '40 12']);
});

test('Qwen counts each call a model response made, once', async t => {
  const root = await tree(t);
  const backup = await tree(t);
  const usage = { promptTokenCount: 100, candidatesTokenCount: 50 };
  const transcript = [
    user('read it', { time: '2026-03-02T09:00:00.000Z' }),
    assistant(usage, { uuid: 'turn-1', time: '2026-03-02T09:00:01.000Z', parts: [{ text: privateText, thought: true }, { text: privateText },
      call('call_1', 'read_file'), call('call_2', 'mcp__github__create_issue'), call(null, 'run_shell_command')] }),
    // Results answer the calls, whether they worked or not.
    result('call_1', 'read_file'),
    result('call_2', 'mcp__github__create_issue', { status: 'error' }),
    result('call_qwen_1', 'run_shell_command', { status: 'cancelled' }),
    // A provider that numbers its calls from the start of each response; this one recorded no usage.
    assistant(undefined, { uuid: 'turn-2', time: '2026-03-02T09:00:02.000Z', parts: [call('call_1', 'edit')] }),
    // A call with no name is still dispatched, and fails.
    assistant(usage, { uuid: 'turn-3', time: '2026-03-02T09:00:03.000Z', parts: [call('call_3', null)] }),
    // A compression checkpoint repeats the history it kept.
    record('system', { subtype: 'chat_compression', provenance: 'system', time: '2026-03-02T09:00:04.000Z',
      systemPayload: { info: {}, compressedHistory: [{ role: 'model', parts: [call('call_1', 'read_file')] }] } }),
    // A skill the person invoked is not a call the model made.
    assistant(undefined, { time: '2026-03-02T09:00:05.000Z', clientInitiatedSkills: true, parts: [call('skill_1', 'skill')] }),
    // Not a call, and a call with no time to place it at.
    assistant(undefined, { time: '2026-03-02T09:00:06.000Z', parts: [{ functionCall: privateText }, { functionResponse: { id: 'call_9', name: 'glob' } }, null] }),
    assistant(undefined, { time: null, parts: [call('call_9', 'glob')] }),
  ];
  await chat(root, 'chats/session-one.jsonl', transcript);
  await chat(root, 'chats/archive/session-one.jsonl', transcript);
  await chat(backup, 'chats/session-one.jsonl', transcript);
  // A branch inherits the history and then makes a call of its own.
  await chat(root, 'chats/session-fork.jsonl', [...forked(transcript, 'session-fork'),
    assistant(usage, { time: '2026-03-02T10:00:00.000Z', session: 'session-fork', parts: [call('call_1', 'write_file')] })]);
  // A subagent writes its calls, one to a record, beside the session that started it.
  const side = (type, fields) => record(type, { agentId: 'explore-7f3c', agentName: 'Explore', isSidechain: true, ...fields });
  await chat(root, 'subagents/session-one/agent-explore-7f3c.jsonl', [
    side('user', { time: '2026-03-02T09:30:00.000Z', message: { role: 'user', parts: [{ text: `thanks ${privateText}` }] } }),
    side('assistant', { time: '2026-03-02T09:30:01.000Z', agentRunId: 'run-1', agentRound: 1, message: { role: 'model', parts: [{ text: privateText }] },
      usageMetadata: { promptTokenCount: 7000, candidatesTokenCount: 70 } }),
    side('assistant', { time: '2026-03-02T09:30:02.000Z', message: { role: 'model', parts: [call('call_s1', 'grep_search')] } }),
    side('tool_result', { time: '2026-03-02T09:30:03.000Z', message: { role: 'user', parts: [{ functionResponse: { id: 'call_s1', name: 'grep_search', response: { output: privateText } } }] },
      toolCallResult: { callId: 'call_s1', durationMs: 12 } }),
  ]);
  await chat(root, 'subagents/session-one/agent-explore-7f3c.meta.json', [{ agentId: 'explore-7f3c', description: privateText, model: 'qwen3-coder-plus' }]);
  await chat(root, 'subagents/session-one/agent-explore-7f3c.jsonl.stream', [{ v: 1, text: privateText }]);
  await chat(root, 'subagents/agent-stray.jsonl', [side('assistant', { message: { role: 'model', parts: [call('call_x', 'stray')] } })]);
  await chat(root, 'subagents/session-one/deeper/agent-stray.jsonl', [side('assistant', { message: { role: 'model', parts: [call('call_x', 'stray')] } })]);

  const { events, toolEvents, activityEvents, diagnostics } = await scan(root, backup);
  // Three copies of the session's five calls, the branch's own and the subagent's.
  assert.equal(toolEvents.length, 17);
  const one = hash('qwen-code', 'session-one');
  assert.deepEqual(mergeToolEvents(toolEvents).map(event => [event.timestamp.slice(11, 19), event.name, event.mcpServer, event.sessionId === one ? 'one' : 'fork']).sort(), [
    ['09:00:01', 'mcp__github__create_issue', 'github', 'one'], ['09:00:01', 'read_file', null, 'one'], ['09:00:01', 'run_shell_command', null, 'one'],
    ['09:00:02', 'edit', null, 'one'], ['09:00:03', 'unknown', null, 'one'], ['09:30:02', 'grep_search', null, 'one'], ['10:00:00', 'write_file', null, 'fork'],
  ]);
  assert.equal(new Set(toolEvents.map(event => event.id)).size, 7);
  assert.ok(toolEvents.every(event => event.agent === 'qwen-code' && event.machineId === 'local-machine'));
  // The branch's inherited responses are its source's; the subagent's round is counted with the model its sidecar names.
  assert.deepEqual(mergeEvents(events).map(event => [event.sessionId === one ? 'one' : 'fork', event.model, event.tokens.input, event.tokens.output]),
    [['one', 'qwen3-coder-plus', 100, 50], ['one', 'qwen3-coder-plus', 100, 50], ['one', 'qwen3-coder-plus', 7000, 70], ['fork', 'qwen3-coder-plus', 100, 50]]);
  assert.deepEqual(activityEvents, []);
  assert.deepEqual([diagnostics.invalidToolRecords, diagnostics.invalidRecords, diagnostics.unsupportedLogFiles], [3, 0, 0]);
});

test('Qwen counts a thank-you only where a person typed it', async t => {
  const root = await tree(t);
  const at = minute => `2026-03-03T08:${String(minute).padStart(2, '0')}:00.000Z`;
  const hook = `<qwen:user-prompt-submit-context>\nthanks ${privateText}\n</qwen:user-prompt-submit-context>`;
  const command = (phase, fields) => record('system', { subtype: 'slash_command', provenance: 'system',
    systemPayload: { phase, rawCommand: `/review thanks ${privateText}`, ...fields } });
  const transcript = [
    // Typed, as current and as early versions record it.
    user(`thanks! ${privateText}`, { uuid: 'typed-1', time: at(1) }),
    { uuid: 'typed-2', parentUuid: 'typed-1', sessionId: 'session-one', timestamp: at(2), type: 'user', cwd: privateText, version: '0.5.0',
      message: { role: 'user', parts: [{ text: `thank you ${privateText}` }] } },
    // Typed, with a file pulled in by @ and a hook's context after it.
    user('', { uuid: 'typed-3', time: at(3), parts: [{ text: `thx, now fix @${privateText}` }, { text: '\n--- Content from referenced files ---' }, { text: privateText }, { text: hook }],
      systemPayload: { displayText: privateText, hookContext: privateText } }),
    // Typed while the model was working: the model sees it wrapped.
    user('', { uuid: 'typed-4', time: at(4), subtype: 'mid_turn_user_message', parts: [{ text: `The user sent this while you were working: ${privateText}` }],
      systemPayload: { displayText: 'ty' } }),
    // Pulled-in files and hook context that say thanks are not the person's words.
    user('', { time: at(5), parts: [{ text: `fix @${privateText}` }, { text: `thanks ${privateText}` }, { text: hook }] }),
    user('', { time: at(6), parts: [{ inlineData: { mimeType: 'image/png', data: privateText } }, { text: hook }] }),
    // Prompts nobody typed: a schedule, a background notification, a goal turn, a Mod, another agent, a voice turn.
    user(`thanks ${privateText}`, { time: at(7), subtype: 'cron', provenance: 'system' }),
    user(`thanks ${privateText}`, { time: at(8), subtype: 'notification', provenance: 'system', systemPayload: { displayText: 'thanks' } }),
    user(`thanks ${privateText}`, { time: at(9), subtype: 'goal_runtime', provenance: 'goal_runtime' }),
    user(`thanks ${privateText}`, { time: at(10), provenance: 'mod_prompt', systemPayload: { displayText: 'thanks', hookContext: '', mod: privateText } }),
    user(`thanks ${privateText}`, { time: at(11), subtype: 'agent_message', provenance: 'external_agent', agentId: 'reviewer' }),
    user(`thanks ${privateText}`, { time: at(12), subtype: 'realtime_message' }),
    user(`thanks ${privateText}`, { time: at(13), agentId: 'explore-7f3c', isSidechain: true }),
    // What the model and its tools said.
    assistant({ promptTokenCount: 10, candidatesTokenCount: 5 }, { time: at(14), parts: [{ text: `thanks ${privateText}` }] }),
    record('tool_result', { time: at(15), provenance: 'tool_result', message: { role: 'user', parts: [{ text: `thanks ${privateText}` }] } }),
    // A custom command: its prompt is recorded as the next user message. What is typed after that counts.
    command('invocation', { time: at(16), sentToModel: true }),
    command('result', { time: at(16), outputHistoryItems: [{ type: 'info', text: `thanks ${privateText}` }] }),
    user(`Review this change. Thanks for being thorough. ${privateText}`, { time: at(17) }),
    user(`thank you ${privateText}`, { uuid: 'typed-5', time: at(18) }),
    // A command that stayed in the interface leaves the next message alone.
    command('invocation', { time: at(19), sentToModel: false }),
    command('result', { time: at(19), outputHistoryItems: [] }),
    user(`thanks ${privateText}`, { uuid: 'typed-6', time: at(20) }),
    // Typed, but not thanks; and thanks with no time to place it at.
    user(`no thanks to ${privateText}`, { time: at(21) }),
    user('thanks', { time: null }),
  ];
  await chat(root, 'chats/session-one.jsonl', transcript);
  await chat(root, 'chats/archive/session-one.jsonl', transcript);
  // A branch inherits the thank-yous, then adds one.
  await chat(root, 'chats/session-fork.jsonl', [...forked(transcript, 'session-fork'), user('thanks', { uuid: 'typed-7', time: at(30), session: 'session-fork' })]);

  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.equal(activityEvents.length, 13);
  const one = hash('qwen-code', 'session-one');
  assert.deepEqual(mergeActivityEvents(activityEvents).map(event => [event.kind, event.mode, event.timestamp.slice(14, 16), event.sessionId === one ? 'one' : 'fork']), [
    ['gratitude', null, '01', 'one'], ['gratitude', null, '02', 'one'], ['gratitude', null, '03', 'one'], ['gratitude', null, '04', 'one'],
    ['gratitude', null, '18', 'one'], ['gratitude', null, '20', 'one'], ['gratitude', null, '30', 'fork'],
  ]);
  assert.ok(activityEvents.every(event => event.agent === 'qwen-code' && event.machineId === 'local-machine'));
  assert.equal(mergeEvents(events).length, 1);
  assert.deepEqual([toolEvents, diagnostics.invalidRecords, diagnostics.unsupportedLogFiles], [[], 2, 0]);
});

test('Qwen counts what it can of odd records, and reports what it cannot', async t => {
  const root = await tree(t);
  await chat(root, 'chats/chat.jsonl', [
    assistant({ promptTokenCount: 20, candidatesTokenCount: 3 }, { time: '2026-02-01T00:30:00.000Z' }),
    // No time, a time that is not one and a time without a zone take the time of the record before: never the file's own date.
    assistant({ promptTokenCount: 1 }, { time: null }),
    assistant({ promptTokenCount: 2 }, { time: 'invalid' }),
    assistant({ promptTokenCount: 3 }, { time: '2026-02-01T00:30:00.000' }),
    // Milliseconds since 1970 are a time.
    assistant({ promptTokenCount: 4 }, { time: 1769905860000 }),
    // Usage that is not a set of counts.
    assistant(privateText),
    assistant([1, 2, 3]),
    // A count too large to be one.
    assistant({ promptTokenCount: Number.MAX_SAFE_INTEGER, thoughtsTokenCount: 5 }),
    // Nothing to count, so nothing to report: empty usage, none at all, and other record types.
    assistant({}, { time: null }),
    assistant(null, { time: null }),
    assistant(undefined, { time: null }),
    { type: 'user', usageMetadata: privateText },
    { ...assistant({ promptTokenCount: 5, candidatesTokenCount: 5 }), type: 'Assistant' },
    `{"type":"assistant","usageMetadata":{"promptTokenCount":5,"text":"${privateText}`,
    '',
    '[1,2,3]',
    // A total alone is split by the mix of the session's other requests.
    assistant({ totalTokenCount: 321 }, { time: null }),
    assistant({ promptTokenCount: 40, candidatesTokenCount: 4 }, { time: '2026-02-01T00:31:00.000Z' }),
  ]);
  // A first record with no time takes the next one's.
  await chat(root, 'chats/late.jsonl', [
    assistant({ promptTokenCount: 6, candidatesTokenCount: 1 }, { time: null, session: 'late' }),
    user('go on', { time: '2026-02-02T00:00:00.000Z', session: 'late' }),
  ]);
  // Not a chat log at all.
  await chat(root, 'chats/other-tool.jsonl', [{ kind: 'message', text: privateText }, [privateText]]);
  await chat(root, 'chats/empty.jsonl', []);
  // Nothing in the file says when it happened.
  await chat(root, 'chats/archive/chat.jsonl', [assistant({ promptTokenCount: 1, candidatesTokenCount: 1 }, { time: 'yesterday' })], 'second-project');

  const { events, diagnostics } = await scan(root);
  const at = minute => `2026-02-01T00:${minute}:00.000Z`;
  assert.deepEqual(events.map(event => [event.timestamp, event.tokens]), [
    [at(30), { input: 20, cacheRead: 0, cacheWrite: 0, output: 3 }],
    [at(30), { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 }],
    [at(30), { input: 2, cacheRead: 0, cacheWrite: 0, output: 0 }],
    [at(30), { input: 3, cacheRead: 0, cacheWrite: 0, output: 0 }],
    [at(31), { input: 4, cacheRead: 0, cacheWrite: 0, output: 0 }],
    // The rest of the session is 70 input to 7 output. The record before it is the one with too large a count.
    ['2026-02-23T14:24:56.857Z', { input: 292, cacheRead: 0, cacheWrite: 0, output: 29 }],
    [at(31), { input: 40, cacheRead: 0, cacheWrite: 0, output: 4 }],
    ['2026-02-02T00:00:00.000Z', { input: 6, cacheRead: 0, cacheWrite: 0, output: 1 }],
  ]);
  assert.deepEqual(diagnostics, { files: 5, invalidRecords: 4, invalidToolRecords: 0, malformedLines: 1,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 1 });
});

test('Qwen counts what a branch copied under its source, once whether or not the source is on disk', async t => {
  const at = second => `2026-04-02T09:00:0${second}.000Z`;
  const source = [assistant({ promptTokenCount: 10, candidatesTokenCount: 1 }, { uuid: 's1', time: at(1), session: 'src' })];
  const branch = [...forked(source, 'br'), assistant({ promptTokenCount: 20, candidatesTokenCount: 2 }, { uuid: 'b1', time: at(2), session: 'br' })];
  // A branch of a branch names only the branch it copied.
  const again = [...forked(branch, 'br2'), assistant({ promptTokenCount: 30, candidatesTokenCount: 3 }, { uuid: 'c1', time: at(3), session: 'br2' })];
  const seen = events => mergeEvents(events).map(event => [Object.entries({ src: 'src', br: 'br', br2: 'br2' })
    .find(([, name]) => event.sessionId === hash('qwen-code', name))[0], event.tokens.input]);

  const all = await tree(t);
  await chat(all, 'chats/a-br2.jsonl', again);
  await chat(all, 'chats/b-br.jsonl', branch);
  await chat(all, 'chats/src.jsonl', source);
  const both = await scan(all);
  assert.deepEqual(seen(both.events), [['src', 10], ['br', 20], ['br2', 30]]);

  // With the sources gone, the copies are the only record of their usage.
  const alone = await tree(t);
  await chat(alone, 'chats/br2.jsonl', again);
  const only = await scan(alone);
  assert.deepEqual(seen(only.events), [['br', 10], ['br', 20], ['br2', 30]]);
  // An export made then merges with a later scan of everything.
  assert.equal(mergeEvents(only.events, both.events).length, 3);
});

// A telemetry event Qwen Code writes into the session for every model request it records.
const telemetry = (counts, { at, execution, subagent, session = 'main', ...rest } = {}) => record('system', { subtype: 'ui_telemetry', provenance: 'system', time: at, session,
  systemPayload: { uiEvent: { 'event.name': 'qwen-code.api_response', 'event.timestamp': at, response_id: 'chatcmpl-1', ...(execution ? { execution_id: execution } : {}),
    model: 'qwen3-coder-plus', duration_ms: 900, input_token_count: counts[0], output_token_count: counts[1], cached_content_token_count: counts[2] ?? 0,
    thoughts_token_count: 0, total_token_count: counts[0] + counts[1], prompt_id: `${privateText}########1`, response_text: privateText, auth_type: 'qwen-oauth',
    ...(subagent ? { subagent_id: subagent, subagent_type: 'Explore', subagent_name: 'Explore' } : {}) } }, ...rest });
// A line of the token ledger in usage/token-usage-<month>.jsonl.
const ledger = (session, counts, { at, execution, model = 'qwen3-coder-plus' } = {}) => ({ schemaVersion: 1, id: `ledger-${++serial}`,
  ...(execution ? { executionId: execution } : {}), timestamp: at, localDate: at.slice(0, 10), localMonth: at.slice(0, 7), sessionId: session, model,
  authType: 'qwen-oauth', source: 'main', inputTokens: counts[0], outputTokens: counts[1], cachedTokens: counts[2] ?? 0, thoughtsTokens: 0,
  totalTokens: counts[0] + counts[1], apiDurationMs: 900 });

test('Qwen counts the requests that only its telemetry and its token ledger record', async t => {
  const root = await tree(t);
  const other = await tree(t);
  const at = second => `2026-04-01T09:00:${String(second).padStart(2, '0')}.000Z`;
  const reply = (counts, second) => assistant({ promptTokenCount: counts[0], candidatesTokenCount: counts[1], cachedContentTokenCount: counts[2] }, { time: at(second), session: 'main' });
  const transcript = [
    reply([100, 50, 40], 1), telemetry([100, 50, 40], { at: at(1), execution: 'e1' }),
    // A request in the middle of a turn that left no response record of its own.
    telemetry([150, 30], { at: at(2), execution: 'e2' }),
    reply([200, 20], 3), telemetry([200, 20], { at: at(3), execution: 'e3' }),
    // A subagent's requests: one its own log holds, one from a log that is gone.
    telemetry([7000, 70], { at: at(4), execution: 'e4', subagent: 'explore-7f3c' }),
    telemetry([800, 8], { at: at(5), execution: 'e5', subagent: 'explore-0000' }),
    // An older event with no execution ID.
    telemetry([60, 6], { at: at(6) }),
  ];
  await chat(root, 'chats/main.jsonl', transcript);
  await chat(root, 'chats/archive/main.jsonl', transcript);
  await chat(root, 'subagents/main/agent-explore-7f3c.jsonl', [record('assistant', { agentId: 'explore-7f3c', isSidechain: true, time: at(4), session: 'main',
    message: { role: 'model', parts: [{ text: privateText }] }, usageMetadata: { promptTokenCount: 7000, candidatesTokenCount: 70 } })]);
  // The ledger has every request again, a compression summary that no session file records, and a session whose file is gone.
  await mkdir(join(other, 'usage'));
  await writeFile(join(other, 'usage', 'token-usage-2026-04.jsonl'), [
    ...[[100, 50, 40], [150, 30], [200, 20], [7000, 70], [800, 8]].map((counts, index) => ledger('main', counts, { at: at(index + 1), execution: `e${index + 1}` })),
    ledger('main', [60, 6], { at: at(6) }),
    ledger('main', [5000, 500], { at: at(7), execution: 'e7', model: 'qwen3-coder-flash' }),
    ledger('gone', [300, 30], { at: at(8), execution: 'g1' }),
    { sessionId: 'main', timestamp: 'yesterday', inputTokens: 1 },
  ].map(line => JSON.stringify(line)).join('\n'));

  const expected = [
    ['main', 'qwen3-coder-plus', at(1), 60, 40, 50], ['main', 'qwen3-coder-plus', at(2), 150, 0, 30], ['main', 'qwen3-coder-plus', at(3), 200, 0, 20],
    // A subagent's round names no model, but its telemetry does.
    ['main', 'qwen3-coder-plus', at(4), 7000, 0, 70], ['main', 'qwen3-coder-plus', at(5), 800, 0, 8], ['main', 'qwen3-coder-plus', at(6), 60, 0, 6],
    ['main', 'qwen3-coder-flash', at(7), 5000, 0, 500], ['gone', 'qwen3-coder-plus', at(8), 300, 0, 30],
  ];
  const seen = events => mergeEvents(events).map(event => [event.sessionId === hash('qwen-code', 'main') ? 'main' : event.sessionId === hash('qwen-code', 'gone') ? 'gone' : '?',
    event.model, event.timestamp, event.tokens.input, event.tokens.cacheRead, event.tokens.output]);
  const first = await scan(root, other);
  assert.deepEqual(seen(first.events), expected);
  assert.equal(first.diagnostics.invalidRecords, 1);
  // The data folders can come in either order, and a re-scan gives every request the ID it had.
  const reversed = await scan(other, root);
  assert.deepEqual(seen(reversed.events), expected);
  assert.deepEqual(mergeEvents(reversed.events).map(event => event.id), mergeEvents(first.events).map(event => event.id));
  // Without the ledger, telemetry alone holds the requests that never became a response record.
  assert.deepEqual(seen((await scan(root)).events).map(row => row[3]), [60, 150, 200, 7000, 800, 60]);
});

test('Qwen names no model for a subagent whose sidecar is missing', async t => {
  const root = await tree(t);
  await chat(root, 'subagents/session-one/agent-a1.jsonl', [record('assistant', { agentId: 'a1', isSidechain: true,
    message: { role: 'model', parts: [] }, usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 1 } })]);
  await chat(root, 'subagents/session-one/agent-a2.jsonl', [record('assistant', { agentId: 'a2', isSidechain: true,
    message: { role: 'model', parts: [] }, usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 1 } })]);
  await chat(root, 'subagents/session-one/agent-a2.meta.json', [{ agentId: 'a2', description: privateText, model: ' qwen3-coder-plus ' }]);
  const { events } = await scan(root);
  assert.deepEqual(events.map(event => [event.model, event.tokens.input, event.sessionId === hash('qwen-code', 'session-one')]),
    [['unknown', 9, true], ['qwen3-coder-plus', 8, true]]);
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
  // Windows reports a path through a file as missing, which is nothing to read and nothing to report.
  assert.deepEqual([out.events, out.diagnostics.unreadableFiles, out.diagnostics.files], [[], process.platform === 'win32' ? 0 : 1, 0]);
});

test('Qwen data folders default to ~/.qwen and follow QWEN_DATA_DIR', () => {
  const home = join('/home', 'someone');
  assert.deepEqual(qwenRoots(home, {}), [join(home, '.qwen')]);
  assert.deepEqual(qwenRoots(home, { QWEN_DATA_DIR: ' , ' }), [join(home, '.qwen')]);
  assert.deepEqual(qwenRoots(home, { QWEN_DATA_DIR: '/data/qwen' }), ['/data/qwen']);
  assert.deepEqual(qwenRoots(home, { QWEN_DATA_DIR: ' ~/first, /backup/qwen, ~/first/., , ~ ,~other' }),
    [join(home, 'first'), '/backup/qwen', home, '~other']);
});

// A session part-way through, and the same session later: more requests, a total
// alone, telemetry and ledger lines written after the response, a ledger-only
// request, and a branch made from it.
const growing = (() => {
  const at = second => `2026-05-01T09:00:${String(second).padStart(2, '0')}.000Z`;
  const reply = (uuid, usage, second, rest = {}) => assistant(usage, { uuid, time: at(second), session: 'src', ...rest });
  const early = [
    user('thanks', { uuid: 'u1', time: at(0), session: 'src' }),
    reply('a1', { promptTokenCount: 1000, candidatesTokenCount: 100, cachedContentTokenCount: 600 }, 1, { message: { role: 'model', parts: [call('c1', 'read_file')] } }),
    reply('t1', { totalTokenCount: 500 }, 2),
  ];
  const later = [...early,
    telemetry([1000, 100, 600], { at: at(1), execution: 'e1', session: 'src', uuid: 'x1' }),
    reply('a2', { promptTokenCount: 2000, candidatesTokenCount: 50 }, 3),
    reply('t2', { totalTokenCount: 300 }, 4),
    // An old record with no UUID of its own.
    reply(null, { promptTokenCount: 70, candidatesTokenCount: 7 }, 7),
  ];
  const lines = [ledger('src', [1000, 100, 600], { at: at(1), execution: 'e1' }), ledger('src', [2000, 50], { at: at(3), execution: 'e2' }),
    // A summary no session file records.
    ledger('src', [4000, 400], { at: at(5), execution: 'e3' })];
  const branch = [...forked(later, 'br'), assistant({ promptTokenCount: 30, candidatesTokenCount: 3 }, { uuid: 'b1', time: at(6), session: 'br' })];
  return { early, later, lines, branch };
})();
const sums = events => ['input', 'cacheRead', 'cacheWrite', 'output'].map(key => events.reduce((sum, event) => sum + event.tokens[key], 0));

test('Qwen keeps every row\'s ID and counts as a session grows, is branched and its source is deleted', async t => {
  const root = await tree(t);
  await chat(root, 'chats/src.jsonl', growing.early);
  const short = await scan(root);
  await chat(root, 'chats/src.jsonl', growing.later);
  await chat(root, 'chats/br.jsonl', growing.branch);
  await mkdir(join(root, 'usage'));
  await writeFile(join(root, 'usage', 'token-usage-2026-05.jsonl'), growing.lines.map(line => JSON.stringify(line)).join('\n'));
  const full = await scan(root);
  assert.equal(mergeEvents(full.events).length, 7);
  for (const kind of ['events', 'toolEvents', 'activityEvents']) {
    const ids = new Set(full[kind].map(event => event.id));
    assert.deepEqual(short[kind].filter(event => !ids.has(event.id)), [], kind);
  }
  assert.deepEqual(sums(mergeEvents(short.events, full.events)), sums(mergeEvents(full.events)));
  // With the source deleted, the branch holds its usage under the same IDs.
  await rm(join(root, 'projects', project, 'chats', 'src.jsonl'));
  const gone = await scan(root);
  assert.deepEqual(mergeEvents(gone.events).map(event => event.id).sort(), mergeEvents(full.events).map(event => event.id).sort());
  assert.deepEqual(sums(mergeEvents(full.events, gone.events)), sums(mergeEvents(full.events)));
});

test('Qwen row IDs are the ones exports from this version on are merged by', async t => {
  const root = await tree(t);
  await chat(root, 'chats/src.jsonl', growing.later);
  await chat(root, 'chats/br.jsonl', growing.branch);
  await mkdir(join(root, 'usage'));
  await writeFile(join(root, 'usage', 'token-usage-2026-05.jsonl'), growing.lines.map(line => JSON.stringify(line)).join('\n'));
  const { events, toolEvents, activityEvents } = await scan(root);
  assert.deepEqual([...events, ...toolEvents, ...activityEvents].map(event => event.id), [
    '2a8ad4bc91c03d9ead83ed42a250f87d1f02d5a3c8aa69504c116266aa65103a',
    'd6631a58ac5ce2032096340cb24ee9dec923940b6d3909a6a08639d0707d5444',
    '77e67542de28db9f58aac93eb27126058693aa44085dcabfd2e1ec0e961ccbde',
    'd98b7a2e87f7b0f9483752cfb0ed3641f472914e51b337b2ba43353ae6d23be9',
    '4698f47751bd167bee4f31bafd6a6ed4c29bc35558dbee0c2ea88784cb3841e9',
    '997c163b649380175a93c824756024d75e172cad69afe05a426adb1d879ae3b3',
    'a2da1fe3f34760710e7852d6866f1d2ca6709c5477e358b73381a3d2728e43ed',
    '846f908854f153c9e0779c8794ff75e45f0d1cc73e9bec3e3c8d6f29b55c8b4b',
    '2fa8a49a55f5f5448e4b6ee682c97ce11465babea8f2e2af17b2ba8cb5577a8b',
  ]);
});
