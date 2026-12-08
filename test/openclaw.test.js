import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import * as zlib from 'node:zlib';
import { openClawRoots, scanOpenClaw } from '../src/extra-agents/openclaw.js';
import { hash, mergeEvents, mergeToolEvents, TOKEN_KEYS } from '../src/core.js';

const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const start = Date.parse('2026-09-20T10:01:02.000Z');
const iso = offset => new Date(start + offset * 1000).toISOString();

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-openclaw-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const fresh = () => ({ machineId: 'local-machine', events: [], toolEvents: [], activityEvents: [],
  diagnostics: { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0, unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 } });
async function scan(roots, { out = fresh(), clean = true } = {}) {
  for (const root of [roots].flat()) await scanOpenClaw(root, out);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(privateText));
  if (clean) assert.equal(out.diagnostics.unreadableFiles, 0);
  return out;
}

// An assistant message as OpenClaw writes it: the reply sits beside the usage.
const assistant = (usage, { id, time = start, model, envelope = {}, extra = {} } = {}) => ({ ...(id ? { id } : {}), type: 'message', ...envelope,
  message: { role: 'assistant', content: [{ type: 'text', text: privateText }, { type: 'toolCall', name: 'bash', arguments: { command: privateText } }],
    ...(model ? { model } : {}), usage, ...(time === null ? {} : { timestamp: time }), ...extra } });
const lines = rows => `${rows.map(row => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n')}\n`;
async function sessionFile(root, path, rows) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, lines(rows));
}
// Rows are [session, event, created_at]; a row's seq is its place in its session.
async function agentDb(root, rows, { agent = 'main', schema } = {}) {
  const file = join(root, 'agents', agent, 'agent', 'openclaw-agent.sqlite');
  await mkdir(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(schema ?? 'CREATE TABLE transcript_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (session_id, seq))');
  const insert = schema ? null : db.prepare('INSERT INTO transcript_events VALUES (?, (SELECT COALESCE(MAX(seq), -1) + 1 FROM transcript_events WHERE session_id = ?), ?, ?)');
  for (const [session, event, created = start] of rows) insert.run(session, session, typeof event === 'string' ? event : JSON.stringify(event), created);
  db.close();
  return file;
}
const seen = out => out.events.map(event => [event.model, event.timestamp, event.tokens, event.recordedUsd]);
const costs = out => out.events.map(event => event.recordedUsd);

test('OpenClaw reads token buckets, the model in force, times and the recorded cost from session files', async t => {
  const root = await tree(t);
  await sessionFile(root, `agents/${privateText}/sessions/abc.jsonl`, [
    { type: 'session', id: 'abc', cwd: `/Users/${privateText}/project`, title: privateText },
    { type: 'model_change', provider: 'openai-codex', modelId: 'gpt-5.2', message: 'not-an-object' },
    { type: 'message', message: { role: 'user', content: `thanks ${privateText}`, timestamp: start } },
    assistant({ input: 1660, output: 55, cacheRead: 108_928, cacheWrite: 12, totalTokens: 110_655, cost: { input: 0.01, output: 0.01, total: 0.02 } }),
    { type: 'message', message: { role: 'toolResult', content: privateText, timestamp: start } },
    // A snapshot keeps the model under `data`, and nothing beside it counts.
    { type: 'custom', customType: 'model-snapshot', modelId: 'ignored', data: { provider: 'anthropic', modelId: ' anthropic/claude-sonnet-4-5 ' } },
    { type: 'custom', customType: 'note', data: { modelId: 'not-a-switch', text: privateText } },
    assistant({ input: 10, output: 5 }, { time: iso(60) }),
    // A message that names its own model does not change the session's; an unusable time falls back to the record's.
    assistant({ input: 7, output: 3, cost: { total: 0 } }, { model: 'deepseek-v4-flash', time: 'invalid', envelope: { timestamp: iso(120).replace('.000Z', '+00:00') } }),
    assistant({ input: 2, output: 1, cost: { total: -1 } }, { time: start + 180_000.7, extra: { modelId: 'gpt-5', model: 'other' } }),
    assistant({ input: 4, output: 4, cost: 'free' }, { time: start + 240_000 }),
  ]);
  const out = await scan(root);
  assert.deepEqual(seen(out), [
    ['gpt-5.2', iso(0), { input: 1660, cacheRead: 108_928, cacheWrite: 12, output: 55 }, 0.02],
    ['claude-sonnet-4-5', iso(60), { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 }, undefined],
    // A zero means OpenClaw had no price for the model; neither it nor a negative amount is a cost.
    ['deepseek-v4-flash', iso(120), { input: 7, cacheRead: 0, cacheWrite: 0, output: 3 }, undefined],
    ['gpt-5', iso(180), { input: 2, cacheRead: 0, cacheWrite: 0, output: 1 }, undefined],
    ['claude-sonnet-4-5', iso(240), { input: 4, cacheRead: 0, cacheWrite: 0, output: 4 }, undefined],
  ]);
  assert.ok(out.events.every(event => event.agent === 'openclaw' && event.sessionId === hash('openclaw', 'abc') && event.machineId === 'local-machine'));
  assert.equal(new Set(out.events.map(event => event.id)).size, 5);
  assert.deepEqual([out.toolEvents, out.activityEvents], [[], []]);
  assert.deepEqual(out.diagnostics, { ...fresh().diagnostics, files: 1 });
});

test('OpenClaw reads odd counters as zero, dates a message by its neighbours, and skips what it cannot count', async t => {
  const root = await tree(t);
  await sessionFile(root, 'agents/main/sessions/odd.jsonl', [
    assistant({ input: -4, output: 2.5, cacheRead: '7', cacheWrite: 3 }),
    // A total larger than the buckets holds output they leave out.
    assistant({ input: 10, output: 20, totalTokens: 50 }, { time: start + 1000 }),
    // A total alone is split by the mix of the session's earlier messages.
    assistant({ totalTokens: 222 }),
    // Nothing to count: all zeros, no usage, or not the assistant.
    assistant({ input: 0, output: 0 }, { time: null }),
    assistant(null),
    { type: 'message', message: { role: 'user', usage: { input: 5, output: 5 }, timestamp: start } },
    { type: 'other', message: { role: 'assistant', usage: { input: 5, output: 5 }, timestamp: start } },
    'null',
    // Usable in kind, but not in content.
    assistant(privateText),
    '{"type":"message","message":{"role":"assistant","usage":{"input":18446744073709551615,"output":1},"timestamp":"2026-08-17T01:00:00Z"}}',
    // No time, or none that is one, takes the time of the record before.
    assistant({ input: 1, output: 1 }, { time: null }),
    assistant({ input: 1, output: 1 }, { time: 1e300 }),
    assistant({ input: 1, output: 1 }, { time: -5, envelope: { timestamp: '2026-09-20 10:01:02' } }),
    `{"type":"message","message":{"role":"assistant","usage":"${privateText}`,
  ]);
  // A first message with no time takes the next record's.
  await sessionFile(root, 'agents/main/sessions/late.jsonl', [assistant({ input: 4, output: 4 }, { time: null }),
    { type: 'message', message: { role: 'user', content: privateText, timestamp: start + 9000 } }]);
  // Nothing in the file says when it happened.
  await sessionFile(root, 'agents/main/sessions/never.jsonl', [assistant({ input: 5, output: 5 }, { time: null })]);
  const out = await scan(root);
  const one = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 };
  assert.deepEqual(seen(out), [
    ['unknown', '2026-08-17T01:00:00.000Z', one, undefined], ['unknown', '2026-08-17T01:00:00.000Z', one, undefined], ['unknown', '2026-08-17T01:00:00.000Z', one, undefined],
    ['unknown', iso(0), { input: 0, cacheRead: 0, cacheWrite: 3, output: 0 }, undefined],
    // The messages before it are 3 input, 3 cache writes and 3 output.
    ['unknown', iso(0), { input: 74, cacheRead: 0, cacheWrite: 74, output: 74 }, undefined],
    ['unknown', iso(1), { input: 10, cacheRead: 0, cacheWrite: 0, output: 40 }, undefined],
    ['unknown', iso(9), { input: 4, cacheRead: 0, cacheWrite: 0, output: 4 }, undefined],
  ]);
  assert.equal(new Set(out.events.map(event => event.id)).size, 7);
  assert.equal(out.diagnostics.invalidRecords, 3);
  assert.equal(out.diagnostics.malformedLines, 1);
});

test('OpenClaw takes session files anywhere under the home, archived ones too, and counts a repeated line once', async t => {
  const root = await tree(t);
  const first = assistant({ input: 1, output: 1, cost: { total: 0.5 } }, { model: 'gpt-5.2' });
  const second = assistant({ input: 2, output: 2 }, { model: 'gpt-5.2', time: start + 1000 });
  // The same message again, but with another cost: nothing says which is the copy, so both stay.
  const repriced = assistant({ input: 1, output: 1, cost: { total: 0.25 } }, { model: 'gpt-5.2' });
  await sessionFile(root, 'agents/main/sessions/s1.jsonl', [first, first, repriced]);
  // A reset archives the file under the same session name; its lines are the same messages.
  await sessionFile(root, 'agents/main/sessions/s1.jsonl.reset.2026-03-20T06-34-44.520Z', [first, second]);
  await sessionFile(root, 'agents/worker/sessions/s2.jsonl.deleted.1700000000000', [first]);
  await sessionFile(root, 'sessions/old-layout.jsonl', [assistant({ input: 3, output: 3 }, { time: start + 2000 })]);
  await sessionFile(root, 'agents/main/sessions/s3.jsonl.bak', [assistant({ input: 99, output: 99 })]);
  await sessionFile(root, 'agents/main/sessions/sessions.json', [{ title: privateText, usage: { input: 99, output: 99 } }]);
  await sessionFile(root, 'agents/main/sessions/notes.json.jsonlx', [assistant({ input: 99, output: 99 })]);
  const out = await scan(root);
  assert.deepEqual(out.events.map(event => [event.sessionId, event.timestamp, event.tokens.input, event.recordedUsd]), [
    [hash('openclaw', 's1'), iso(0), 1, 0.25],
    [hash('openclaw', 's1'), iso(0), 1, 0.5],
    [hash('openclaw', 's2'), iso(0), 1, 0.5],
    [hash('openclaw', 's1'), iso(1), 2, undefined],
    [hash('openclaw', 'old-layout'), iso(2), 3, undefined],
  ]);
  assert.equal(new Set(out.events.map(event => event.id)).size, 5);
  assert.equal(out.diagnostics.files, 4);
});

test('OpenClaw reads the per-agent database: usage, the model of each session, event times and row times', async t => {
  const root = await tree(t);
  const undated = assistant({ input: 10, output: 5 }, { model: 'gpt-5.2', time: null });
  await agentDb(root, [
    ['session-a', { id: 'evt-1', type: 'model_change', modelId: 'gpt-5.2', provider: 'openai-codex', cwd: privateText }],
    ['session-a', assistant({ input: 1660, output: 55, cacheRead: 108_928, cost: { total: 0.02 } }, { id: 'evt-2' })],
    // A row with neither usage nor a model switch is never parsed, sound or not.
    ['session-a', { type: 'message', message: { role: 'user', content: privateText } }],
    ['session-a', `{"type":"message","message":{"role":"toolResult","content":"${privateText}`],
    // Broken, but it might have held usage.
    ['session-a', `{"usage":"${privateText}",}`],
    ['session-a', assistant(privateText)],
    ['session-a', assistant({ input: 30, output: 40 }, { id: 'evt-3', time: start + 60_000 })],
    // Another session starts with no model, and its undated message takes the row's time.
    ['session-b', undated, start + 120_000],
    ['session-b', undated, 1e300],
    ['session-b', { type: 'custom', customType: 'model-snapshot', data: { model: 'claude-fable-5-2' } }],
    ['session-b', assistant({ input: 3, output: 4 }, { time: null }), start + 180_000],
  ]);
  // A second agent keeps its own database.
  await agentDb(root, [['session-c', assistant({ input: 5, output: 6 }, { id: 'evt-9', model: 'gpt-5.2', time: start + 240_000 })]], { agent: 'worker' });
  const out = await scan(root);
  assert.deepEqual(seen(out), [
    ['gpt-5.2', iso(0), { input: 1660, cacheRead: 108_928, cacheWrite: 0, output: 55 }, 0.02],
    ['gpt-5.2', iso(60), { input: 30, cacheRead: 0, cacheWrite: 0, output: 40 }, undefined],
    ['gpt-5.2', iso(120), { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 }, undefined],
    // A row with no time of its own takes the time of the row before.
    ['gpt-5.2', iso(120), { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 }, undefined],
    ['claude-fable-5-2', iso(180), { input: 3, cacheRead: 0, cacheWrite: 0, output: 4 }, undefined],
    ['gpt-5.2', iso(240), { input: 5, cacheRead: 0, cacheWrite: 0, output: 6 }, undefined],
  ]);
  assert.deepEqual(out.events.map(event => event.sessionId), ['session-a', 'session-a', 'session-b', 'session-b', 'session-b', 'session-c'].map(name => hash('openclaw', name)));
  assert.equal(new Set(out.events.map(event => event.id)).size, 6);
  // One unusable usage value; one row that is not JSON.
  assert.equal(out.diagnostics.invalidRecords, 1);
  assert.equal(out.diagnostics.malformedLines, 1);
  assert.equal(out.diagnostics.files, 2);
});

test('OpenClaw skips databases it cannot read or does not recognise, and ones reached through a link', async t => {
  const root = await tree(t);
  const event = assistant({ input: 1, output: 1 }, { id: 'evt-1', model: 'gpt-5.2' });
  await agentDb(root, [], { agent: 'other-tables', schema: 'CREATE TABLE other (id TEXT)' });
  await agentDb(root, [], { agent: 'other-columns', schema: 'CREATE TABLE transcript_events (session_id TEXT, body TEXT)' });
  await mkdir(join(root, 'agents', 'empty', 'agent'), { recursive: true });
  await writeFile(join(root, 'agents', 'empty', 'agent', 'not-a-database.sqlite'), privateText);
  const outside = await agentDb(join(root, 'outside'), [['linked', event]]);
  await mkdir(join(root, 'agents', 'file-link', 'agent'), { recursive: true });
  await symlink(outside, join(root, 'agents', 'file-link', 'agent', 'openclaw-agent.sqlite'));
  await mkdir(join(root, 'agents', 'directory-link'), { recursive: true });
  await symlink(dirname(outside), join(root, 'agents', 'directory-link', 'agent'));
  const out = await scan(root);
  assert.deepEqual(out.events, []);
  assert.deepEqual(out.diagnostics, { ...fresh().diagnostics, files: 2, unsupportedLogFiles: 2 });

  await mkdir(join(root, 'agents', 'broken', 'agent'), { recursive: true });
  await writeFile(join(root, 'agents', 'broken', 'agent', 'openclaw-agent.sqlite'), 'this is not a database');
  await agentDb(root, [['kept', event]], { agent: 'sound' });
  const broken = await scan(root, { clean: false });
  assert.equal(broken.diagnostics.unreadableFiles, 1);
  assert.equal(broken.events.length, 1);
});

test('OpenClaw prefers a database event over every session-file copy of it', async t => {
  const root = await tree(t);
  const copy = cost => assistant({ input: 10, output: 20, cost: { total: cost } }, { model: 'gpt-5.2' });
  // Migration left the file behind; the database carries the corrected cost.
  await sessionFile(root, 'agents/main/sessions/session.jsonl', [copy(0.5), copy(0.49),
    assistant({ input: 1, output: 1, cost: { total: 0.1 } }, { model: 'gpt-5.2', time: start + 1000 })]);
  await agentDb(root, [['session', { id: 'evt-sqlite', ...copy(0.51) }]]);
  const out = await scan(root);
  // The message that never reached the database still counts.
  assert.deepEqual(out.events.map(event => [event.timestamp, event.tokens.input, event.recordedUsd]), [[iso(0), 10, 0.51], [iso(1), 1, 0.1]]);
});

test('OpenClaw keeps database events apart by their IDs and drops an unnamed twin', async t => {
  const event = (id, cost = 0.51) => ({ ...(id ? { id } : {}), ...assistant({ input: 10, output: 20, cost: { total: cost } }, { model: 'gpt-5.2' }) });
  const distinct = await tree(t);
  await agentDb(distinct, [['session', event('evt-1')], ['session', event('evt-2')]]);
  const two = await scan(distinct);
  assert.deepEqual(costs(two), [0.51, 0.51]);
  assert.equal(new Set(two.events.map(item => item.id)).size, 2);

  for (const rows of [[event('evt-x'), event(null)], [event(null), event('evt-x')]]) {
    const root = await tree(t);
    await agentDb(root, rows.map(row => ['session', row]));
    assert.deepEqual(costs(await scan(root)), [0.51]);
  }
  // Without an ID, the same content is one event and another cost is another event.
  const unnamed = await tree(t);
  await agentDb(unnamed, [['session', event(null)], ['session', event(null)], ['session', event(null, 0.4)]]);
  assert.deepEqual(costs(await scan(unnamed)), [0.4, 0.51]);
  // The same event ID in two agents' databases is one event.
  const twice = await tree(t);
  await agentDb(twice, [['session', event('evt-1')]]);
  await agentDb(twice, [['session', event('evt-1')]], { agent: 'worker' });
  assert.deepEqual(costs(await scan(twice)), [0.51]);
});

test('OpenClaw gives a message one identity in every home and store, whatever order the homes come in', async t => {
  const root = await tree(t);
  const message = cost => assistant({ input: 10, output: 20, cost: { total: cost } }, { model: 'gpt-5.2' });
  const later = assistant({ input: 7, output: 7 }, { model: 'gpt-5.2', time: start + 1000 });
  // The home under its old name holds the files; the renamed one holds a copy of them and, later, the database.
  const [old, renamed, migrated] = ['.clawdbot', '.openclaw', 'migrated'].map(name => join(root, name));
  await sessionFile(old, 'agents/main/sessions/session.jsonl', [message(0.5), later]);
  await sessionFile(renamed, 'agents/main/sessions/session.jsonl', [message(0.5), later]);
  await sessionFile(migrated, 'agents/main/sessions/session.jsonl', [message(0.5), message(0.49), later]);
  await agentDb(migrated, [['session', { id: 'evt-1', ...message(0.51) }]]);

  const before = await scan(old);
  const both = await scan([old, renamed]);
  assert.deepEqual(both.events, before.events);
  assert.equal(both.events.length, 2);

  // After migration the database copy is the same record, and its cost is the one kept.
  for (const order of [[migrated, old, renamed], [old, renamed, migrated]]) {
    const out = fresh();
    const other = { id: 'someone-else', agent: 'grok' };
    out.events.push(other);
    await scan(order, { out });
    assert.equal(out.events[0], other);
    assert.deepEqual(out.events.slice(1).map(event => [event.id, event.recordedUsd]), [[before.events[0].id, 0.51], [before.events[1].id, undefined]]);
  }
  // A stats file written before the migration merges with a scan made after it.
  const after = await scan(migrated);
  assert.equal(mergeEvents(before.events, after.events).length, 2);

  // An old name that is only a link to the new home is the same directory, read once.
  await symlink(renamed, join(root, '.moltbot'));
  const linked = await scan([renamed, join(root, '.moltbot')]);
  assert.deepEqual(linked.events, before.events);
  assert.equal(linked.diagnostics.files, 1);
});

test('OpenClaw treats a missing home as nothing to read', async t => {
  const root = await tree(t);
  await writeFile(join(root, 'a-file'), privateText);
  const out = await scan([join(root, 'missing'), join(root, 'a-file'), root]);
  assert.deepEqual([out.events, out.toolEvents, out.activityEvents], [[], [], []]);
  assert.deepEqual(out.diagnostics, fresh().diagnostics);
});

test('OpenClaw homes default to its current and earlier names, and OPENCLAW_DIR replaces them', () => {
  const home = join('/home', 'someone');
  const defaults = ['.openclaw', '.clawdbot', '.moltbot', '.moldbot'].map(name => join(home, name));
  assert.deepEqual(openClawRoots(home, {}), defaults);
  for (const blank of ['', ' ', ' , , ']) assert.deepEqual(openClawRoots(home, { OPENCLAW_DIR: blank }), defaults);
  assert.deepEqual(openClawRoots(home, { OPENCLAW_DIR: ' /data/openclaw , ~/archive/.clawdbot,~,/data/openclaw' }),
    ['/data/openclaw', join(home, 'archive', '.clawdbot'), home]);
});

// A transcript entry as the session writer appends it, and the messages it wraps.
let entries = 0;
const entry = (message, extra = {}) => ({ type: 'message', id: `e${++entries}`, parentId: entries > 1 ? `e${entries - 1}` : null,
  timestamp: new Date(message.timestamp ?? start).toISOString(), ...extra, message });
const call = (id, name, type = 'toolCall') => ({ type, ...(id === null ? {} : { id }), name, arguments: { command: privateText, server: privateText } });
const asks = (offset, ...blocks) => entry({ role: 'assistant', content: [{ type: 'text', text: privateText }, { type: 'thinking', thinking: privateText }, ...blocks],
  api: 'openai-responses', provider: 'openai', model: 'gpt-5.2', stopReason: 'toolUse', timestamp: start + offset * 1000 });
const answers = (offset, id, name, details) => entry({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text: privateText }],
  ...(details ? { details } : {}), isError: false, timestamp: start + offset * 1000 });
// What a script or `dispatch_action` ran for the model, written once when the tool finished.
const nested = (offset, id, name, parent, details) => entry({ role: 'custom', customType: 'openclaw.nested-tool.v1', display: true, excludeFromContext: true, content: '',
  details: { runId: 'run-1', scopeId: 'scope-1', afterEntryId: null, startOrder: 0, parentToolCallId: parent, toolCallId: id, toolName: name, input: { query: privateText },
    result: { content: [{ type: 'text', text: privateText }], ...(details ? { details } : {}) }, isError: false, startedAt: start + offset * 1000, timestamp: start + offset * 1000 + 500 },
  timestamp: start + offset * 1000 });
const says = (offset, content, fields = {}) => entry({ role: 'user', content, timestamp: start + offset * 1000, ...fields });
const person = { provenance: { kind: 'external_user' } };
const tools = out => out.toolEvents.map(event => [event.name, event.mcpServer, event.timestamp]);
const session = name => hash('openclaw', name);

// One conversation: seven calls the model made, and everything around them that is not a call.
const conversation = () => [
  { type: 'session', version: 3, id: 'chat', timestamp: iso(0), cwd: `/Users/${privateText}` },
  asks(1, call('call_1', 'exec'), call('call_2', 'granola__list_meetings')),
  answers(2, 'call_1', 'exec', { status: 'completed', exitCode: 0, aggregated: privateText }),
  // Only the result of an MCP tool says which server it belongs to.
  answers(2, 'call_2', 'granola__list_meetings', { mcpServer: 'Granola Notes', mcpTool: 'list_meetings', text: privateText }),
  // Older block names, a failed call, and a block with no ID, which OpenClaw itself does not take for a call.
  asks(3, call('toolu_3', 'read', 'toolUse'), call('fc_4', 'web_search', 'functionCall'), call(null, 'ignored'), call('', 'ignored'), 'not-a-block', null),
  entry({ role: 'toolResult', toolCallId: 'toolu_3', toolName: 'read', content: [{ type: 'text', text: privateText }], isError: true, timestamp: start + 3500 }),
  // A wrapper counts as the call it is, and so does what it ran. A nested record of a call already asked for adds nothing.
  asks(5, call('call_5', 'dispatch_action')),
  nested(6, 'nested_6', 'granola__get_notes', 'call_5', { mcpServer: 'Granola Notes', mcpTool: 'get_notes' }),
  nested(6, 'call_5', 'dispatch_action', undefined),
  answers(7, 'call_5', 'dispatch_action', { result: { details: { mcpServer: privateText } } }),
  // Some models number their calls from one in every message: the same ID later is another call.
  asks(8, call('call_1', 'exec')),
  // Neither a call nor a result.
  entry({ role: 'custom', customType: 'openclaw.note', display: true, content: privateText, details: { toolCallId: 'x', toolName: privateText }, timestamp: start + 9000 }),
  entry({ role: 'bashExecution', command: privateText, output: privateText, exitCode: 0, timestamp: start + 9000 }),
  { type: 'custom', id: 'c1', parentId: null, timestamp: iso(9), customType: 'openclaw.cache-ttl', data: { toolCallId: 'call_9', name: privateText } },
  { type: 'compaction', id: 'c2', parentId: 'c1', timestamp: iso(9), summary: `thanks ${privateText}`, firstKeptEntryId: 'e1', tokensBefore: 5 },
];
const counted = [
  ['exec', null, iso(1)], ['granola__list_meetings', 'Granola Notes', iso(1)], ['web_search', null, iso(3)], ['read', null, iso(3)],
  ['dispatch_action', null, iso(5)], ['granola__get_notes', 'Granola Notes', iso(6)], ['exec', null, iso(8)],
];

test('OpenClaw counts each tool call the model made once, and names the MCP server from the result', async t => {
  const root = await tree(t);
  await sessionFile(root, 'agents/main/sessions/chat.jsonl', conversation());
  const out = await scan(root);
  assert.deepEqual(tools(out).sort(), [...counted].sort());
  assert.ok(out.toolEvents.every(event => event.agent === 'openclaw' && event.sessionId === session('chat') && event.machineId === 'local-machine'));
  assert.equal(new Set(out.toolEvents.map(event => event.id)).size, 7);
  assert.deepEqual([out.events, out.activityEvents], [[], []]);
  assert.deepEqual(out.diagnostics, { ...fresh().diagnostics, files: 1 });

  // A call that cannot be dated is reported, not counted.
  const undated = await tree(t);
  await sessionFile(undated, 'agents/main/sessions/undated.jsonl', [
    { type: 'message', message: { role: 'assistant', content: [call('call_1', 'exec')] } }]);
  const none = await scan(undated);
  assert.deepEqual(none.toolEvents, []);
  assert.equal(none.diagnostics.invalidToolRecords, 1);
});

test('OpenClaw reads the same tool calls from the database, and counts a call found in both stores or in two homes once', async t => {
  const root = await tree(t);
  const [files, database, both, renamed] = ['files', 'database', 'both', 'renamed'].map(name => join(root, name));
  const rows = conversation();
  await sessionFile(files, 'agents/main/sessions/chat.jsonl', rows);
  await agentDb(database, rows.map(row => ['chat', row]));
  // A row that only looks like a call is still not one, and a broken one is not opened.
  await agentDb(database, [['other', { type: 'message', message: { role: 'user', content: `"toolCall" ${privateText}` } }],
    ['other', `{"type":"message","message":{"role":"toolResult","content":"${privateText}`]], { agent: 'worker' });
  await sessionFile(both, 'agents/main/sessions/chat.jsonl', rows);
  await agentDb(both, rows.map(row => ['chat', row]));
  await sessionFile(renamed, 'agents/main/sessions/chat.jsonl.reset.2026-09-21T06-34-44.520Z', rows);

  const fromFiles = await scan(files);
  const fromDatabase = await scan(database);
  assert.deepEqual(fromDatabase.toolEvents, fromFiles.toolEvents);
  assert.deepEqual(tools(fromDatabase).sort(), [...counted].sort());
  for (const homes of [[both], [files, database, renamed], [renamed, both, files]]) {
    const out = fresh();
    const other = { id: 'someone-else', agent: 'grok' };
    out.toolEvents.push(other);
    await scan(homes, { out });
    assert.equal(out.toolEvents[0], other);
    assert.deepEqual(out.toolEvents.slice(1), fromFiles.toolEvents);
  }
  // A stats file written before the migration merges with a scan made after it.
  assert.equal(mergeToolEvents(fromFiles.toolEvents, fromDatabase.toolEvents).length, 7);
});

// What people and programs put into a session as user messages.
const inputs = () => [
  // Typed in the web chat, the apps or the terminal, and a direct Telegram message: OpenClaw marks these as a person's.
  says(1, 'thanks, that fixed it', { idempotencyKey: 'run-1:user', ...person }),
  says(2, [{ type: 'text', text: 'Thank you!' }, { type: 'image', data: privateText, mimeType: 'image/png' }],
    { provenance: { kind: 'external_user', sourceChannel: 'telegram' }, __openclaw: { senderId: privateText, senderName: privateText, senderIsOwner: true,
      senderIdentity: { type: 'observation', id: privateText, pluginId: 'telegram', accountId: null, senderKind: 'human' }, transport: { channel: 'telegram', messageId: '77' } } }),
  says(3, `no gratitude here ${privateText}`, person),
  // No mark: a WhatsApp or Slack message, a group's chatter, or anything written before the mark existed, envelope and all.
  says(4, 'thanks'),
  says(5, `[WhatsApp +15550001111 Mon 2026-09-20 10:01 UTC] thanks ${privateText}\n[message_id: ${privateText}]`),
  says(6, 'Read HEARTBEAT.md if it exists. thanks'),
  // Marked as coming from the host or from another session.
  says(7, 'thanks', { provenance: { kind: 'internal_system', sourceTool: 'heartbeat' } }),
  says(8, 'thanks', { display: false, provenance: { kind: 'internal_system', sourceTool: 'cron_execution', jobId: privateText } }),
  says(9, `[Inter-session message] sourceSession=${privateText} isUser=false\nthanks`, { provenance: { kind: 'inter_session', sourceTool: 'subagent_announce', sourceSessionKey: privateText } }),
  says(10, 'thanks', { provenance: { kind: 'inter_session', sourceTool: 'sessions_send', sourceRole: 'subagent' } }),
  says(11, 'thanks', { provenance: 'external_user' }),
  // A person's, but not typed to the agent: spoken, forwarded, a bot's, addressed to other people, hidden, or filed late with a picture.
  says(12, 'thanks', { provenance: { kind: 'external_user', sourceChannel: 'voice', sourceTool: 'gateway.voice.transcript' } }),
  says(13, 'thanks', { ...person, __openclaw: { forwarded: true } }),
  says(14, 'thanks', { ...person, __openclaw: { senderIdentity: { type: 'observation', id: 'b', pluginId: 'telegram', accountId: null, senderKind: 'bot' } } }),
  says(15, 'thanks', { ...person, __openclaw: { humanAddressed: true } }),
  says(16, 'thanks', { ...person, display: false }),
  says(17, 'thanks', { ...person, __openclaw: { lateMedia: true } }),
  says(18, 'thanks', { ...person, synthetic: true }),
  // Other records that hold words.
  entry({ role: 'assistant', content: [{ type: 'text', text: 'thanks' }], timestamp: start + 19_000, ...person }),
  entry({ role: 'custom', customType: 'openclaw.runtime-context', content: 'thanks', display: false, timestamp: start + 19_000, ...person }),
  { type: 'custom_message', id: 'm1', parentId: null, timestamp: iso(19), customType: 'note', content: 'thanks', display: true, ...person },
  { type: 'branch_summary', id: 'm2', parentId: 'm1', timestamp: iso(19), fromId: 'e1', summary: 'thanks' },
];
const thanked = out => out.activityEvents.map(event => [event.kind, event.sessionId, event.timestamp]);

test('OpenClaw counts a thank-you only in a message it marks as written by a person, from files and from the database alike', async t => {
  const root = await tree(t);
  const [files, database, both] = ['files', 'database', 'both'].map(name => join(root, name));
  const rows = inputs();
  await sessionFile(files, 'agents/main/sessions/chat.jsonl', rows);
  await agentDb(database, rows.map(row => ['chat', row]));
  await sessionFile(both, 'agents/main/sessions/chat.jsonl.deleted.2026-09-21T06-34-44.520Z', rows);
  await agentDb(both, rows.map(row => ['chat', row]));

  const fromFiles = await scan(files);
  assert.deepEqual(thanked(fromFiles), [['gratitude', session('chat'), iso(1)], ['gratitude', session('chat'), iso(2)]]);
  assert.ok(fromFiles.activityEvents.every(event => event.agent === 'openclaw' && event.mode === null && event.machineId === 'local-machine'));
  assert.equal(new Set(fromFiles.activityEvents.map(event => event.id)).size, 2);
  assert.deepEqual([fromFiles.events, fromFiles.toolEvents], [[], []]);
  for (const homes of [[database], [both], [files, both, database], [database, files]]) {
    const out = fresh();
    const other = { id: 'someone-else', agent: 'grok' };
    out.activityEvents.push(other);
    await scan(homes, { out });
    assert.equal(out.activityEvents[0], other);
    assert.deepEqual(out.activityEvents.slice(1), fromFiles.activityEvents);
  }
});

test('OpenClaw reads the compressed events of a session in cold storage', { skip: !zlib.zstdCompressSync }, async t => {
  const root = await tree(t);
  const file = await agentDb(root, [], { schema: `CREATE TABLE transcript_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL,
    event_json TEXT, event_zstd BLOB, event_utf8_bytes INTEGER, created_at INTEGER NOT NULL, PRIMARY KEY (session_id, seq))` });
  const db = new DatabaseSync(file);
  const insert = db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?, ?)');
  const pack = event => { const text = Buffer.from(JSON.stringify(event)); return [null, zlib.zstdCompressSync(text), text.length]; };
  const reply = (id, time, model) => ({ id, type: 'message', message: { role: 'assistant', ...(model ? { model } : {}), timestamp: time,
    content: [{ type: 'text', text: privateText }, { type: 'toolCall', id: `call-${id}`, name: 'bash', arguments: { command: privateText } }],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } } });
  // A cold session: every row is compressed, and the model comes from an earlier row.
  insert.run('cold', 0, ...pack({ id: 'm0', type: 'model_change', modelId: 'gpt-5.2' }), start);
  insert.run('cold', 1, ...pack(reply('a1', start + 1000)), start);
  // A live session beside it keeps its text, and a blob that is not zstd is one bad row.
  insert.run('live', 0, JSON.stringify(reply('a2', start + 2000, 'gpt-5')), null, null, start);
  insert.run('live', 1, null, Buffer.from(privateText), 28, start);
  db.close();
  const out = await scan(root);
  assert.deepEqual(seen(out).map(([model, time]) => [model, time]), [['gpt-5.2', iso(1)], ['gpt-5', iso(2)]]);
  assert.deepEqual(out.toolEvents.map(event => [event.name, event.timestamp]).sort(), [['bash', iso(1)], ['bash', iso(2)]]);
  assert.equal(out.diagnostics.malformedLines, 1);
});

test('OpenClaw gives what a fork copied to the session it was copied from', async t => {
  const root = await tree(t);
  const shared = [asks(1, call('call_1', 'exec')), answers(2, 'call_1', 'granola__x', { mcpServer: 'Granola Notes' }), says(3, 'thanks', person)];
  const parent = [{ type: 'session', version: 3, id: 'parent', timestamp: iso(0), cwd: privateText }, ...shared, asks(4, call('call_2', 'read'))];
  // A fork names its source in its header, a newer one also the copied entries its source already counts.
  const header = marks => ({ type: 'session', version: 3, id: 'fork', timestamp: iso(5), cwd: privateText, ...marks });
  const own = [asks(6, call('call_1', 'write')), says(7, 'thank you, again please', person)];
  const expected = {
    tools: [['exec', 'Granola Notes', iso(1), session('parent')], ['read', null, iso(4), session('parent')], ['write', null, iso(6), session('a-fork')]],
    thanks: [['gratitude', session('parent'), iso(3)], ['gratitude', session('a-fork'), iso(7)], ['please', session('a-fork'), iso(7)]],
  };
  const seen = out => ({ tools: out.toolEvents.map(event => [event.name, event.mcpServer, event.timestamp, event.sessionId]), thanks: thanked(out) });

  for (const marks of [{ parentSession: `/Users/${privateText}/parent.jsonl` }, { inheritedThrough: ['e3'] }]) {
    const home = await tree(t);
    // The fork sorts first, so it is read first; the copies still go to the parent.
    await sessionFile(home, 'agents/main/sessions/a-fork.jsonl', [header(marks), ...shared, ...own]);
    await sessionFile(home, 'agents/main/sessions/parent.jsonl', parent);
    assert.deepEqual(seen(await scan(home)), expected);
  }
  // The same in the database, and with the fork in one home and its parent in another, read in either order.
  await agentDb(join(root, 'db'), [...[header({ inheritedThrough: ['e3'] }), ...shared, ...own].map(row => ['a-fork', row]), ...parent.map(row => ['parent', row])]);
  const fromDatabase = await scan(join(root, 'db'));
  assert.deepEqual(seen(fromDatabase), expected);
  await sessionFile(join(root, 'one'), 'agents/main/sessions/a-fork.jsonl', [header({ parentSession: 'parent' }), ...shared, ...own]);
  await sessionFile(join(root, 'two'), 'agents/main/sessions/parent.jsonl', parent);
  for (const homes of [['one', 'two'], ['two', 'one']]) {
    const out = await scan(homes.map(name => join(root, name)));
    assert.deepEqual([out.toolEvents, out.activityEvents], [fromDatabase.toolEvents, fromDatabase.activityEvents]);
  }
  // With its parent gone, a fork keeps what it copied. The calls keep their identities.
  const alone = await scan(join(root, 'one'));
  assert.deepEqual(seen(alone).tools, [['exec', 'Granola Notes', iso(1), session('a-fork')], ['write', null, iso(6), session('a-fork')]]);
  assert.equal(mergeToolEvents(alone.toolEvents, fromDatabase.toolEvents).length, 3);
});

test('OpenClaw reads past a database row SQLite cannot read, keeping the rest of its session and the database', async t => {
  const root = await tree(t);
  // A row too large for its page continues on overflow pages filled with this.
  const filler = 'z'.repeat(20_000);
  const file = await agentDb(root, [
    ['a', assistant({ input: 1, output: 1 }, { model: 'gpt-5.2' })],
    ['b', assistant({ input: 2, output: 2 }, { model: 'gpt-5.2', time: start + 1000 })],
    ['b', assistant({ input: 9, output: 9 }, { model: 'gpt-5.2', time: start + 1500, extra: { filler } })],
    ['b', assistant({ input: 3, output: 3 }, { model: 'gpt-5.2', time: start + 2000 })],
    ['c', assistant({ input: 4, output: 4 }, { model: 'gpt-5.2', time: start + 3000 })],
  ]);
  // Damage that row: each of its overflow pages now names a next page past the end of the file.
  const bytes = await readFile(file);
  const size = bytes.readUInt16BE(16) === 1 ? 65_536 : bytes.readUInt16BE(16);
  let damaged = 0;
  for (let page = size; page < bytes.length; page += size) {
    if (bytes.subarray(page + 4, page + 104).every(byte => byte === 0x7a)) { bytes.writeUInt32BE(0x7fff_fff0, page); damaged++; }
  }
  assert.ok(damaged > 0);
  await writeFile(file, bytes);
  const out = await scan(root);
  assert.deepEqual(out.events.map(event => [event.sessionId, event.tokens.input]),
    [['a', 1], ['b', 2], ['b', 3], ['c', 4]].map(([name, input]) => [hash('openclaw', name), input]));
  assert.equal(out.diagnostics.malformedLines, 1);
  assert.equal(out.diagnostics.unreadableFiles, 0);
});

test('OpenClaw counts from a compaction checkpoint only the messages its session no longer holds', async t => {
  const root = await tree(t);
  const rows = [assistant({ input: 10, output: 20 }, { model: 'gpt-5.2' }), asks(1, call('call_1', 'exec')), says(2, 'thanks', person)];
  const compacted = assistant({ input: 7, output: 3 }, { model: 'gpt-5.2', time: start - 60000 });
  await sessionFile(root, 'agents/main/sessions/chat.jsonl', rows);
  await sessionFile(root, 'agents/main/sessions/chat.checkpoint.0b5e8a52-7c0f-4d53-9a52-3c1f2a6d9e10.jsonl', [compacted, ...rows]);
  await sessionFile(root, 'agents/main/sessions/chat.checkpoint.0B5E8A52-7C0F-4D53-9A52-3C1F2A6D9E10.jsonl.deleted.2026-09-21T06-34-44.520Z', [compacted, ...rows]);
  // Not a checkpoint's name, so a session of its own.
  await sessionFile(root, 'agents/main/sessions/chat.checkpoint.notes.jsonl', [assistant({ input: 1, output: 1 }, { model: 'gpt-5.2', time: start + 5000 })]);
  const out = await scan(root);
  assert.deepEqual(out.events.map(event => [event.sessionId, event.tokens.input]),
    [[session('chat'), 7], [session('chat'), 10], [session('chat.checkpoint.notes'), 1]]);
  assert.deepEqual([out.toolEvents.length, out.activityEvents.length, out.diagnostics.files], [1, 1, 4]);
});

test('OpenClaw adds what a trajectory log holds beyond the counted messages of its session', async t => {
  const root = await tree(t);
  await sessionFile(root, 'agents/main/sessions/chat.jsonl', [
    assistant({ input: 10, output: 20 }, { model: 'gpt-5.2' }),
    assistant({ input: 5, output: 5, cacheRead: 100 }, { model: 'gpt-5.2', time: start + 1000 }),
  ]);
  const attempt = (seq, ts, usage, extra = {}) => ({ traceSchema: 'openclaw-trajectory', schemaVersion: 1, traceId: 't1', source: 'runtime',
    type: 'model.completed', ts: new Date(ts).toISOString(), seq, sessionId: 'chat', runId: `r${seq}`, provider: 'openai', modelId: 'gpt-5.2',
    data: { usage, assistantTexts: [privateText], finalPromptText: privateText }, ...extra });
  const log = [
    { traceSchema: 'openclaw-trajectory', schemaVersion: 1, traceId: 't1', source: 'runtime', type: 'context.compiled', ts: iso(0), seq: 1, sessionId: 'chat', data: { usage: { input: 999 } } },
    // The first attempt also compacted the session: 40 input and 9 output that no message records.
    attempt(2, start + 2000, { input: 55, output: 34, cacheRead: 100, total: 189 }),
    // The next day, a retry whose message was never written.
    attempt(3, start + 86400000, { input: 21, output: 2 }),
    // Not a model call of the run.
    attempt(4, start + 86400000, { input: 500, output: 500 }, { source: 'transcript' }),
  ];
  await sessionFile(root, 'agents/main/sessions/chat.trajectory.jsonl', log);
  // A copy of the log in another home is the same attempts.
  const other = join(root, 'other');
  await sessionFile(other, 'agents/main/sessions/chat.trajectory.jsonl', log);
  const out = await scan(root);
  const rows = out.events.filter(event => event.aggregate);
  // 61 input and 11 output beyond the messages, spread over the two days the attempts ran.
  assert.deepEqual(rows.map(event => [event.model, event.timestamp, event.tokens]), [
    ['gpt-5.2', iso(2), { input: 31, cacheRead: 0, cacheWrite: 0, output: 6 }],
    ['gpt-5.2', iso(86400), { input: 30, cacheRead: 0, cacheWrite: 0, output: 5 }],
  ]);
  assert.equal(out.events.length, 4);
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

const PINNED_OPENCLAW = {
  events: [
    '3d35e883916ce718ae7543aee1503df64c5efb541fee5a29d2b0d23ba0f6aaec',
    '58dc3f2e5e7301aefa5785e210ca5ce312972af579e4c520f0a5c17028d307e2',
    '5fb2592e71aae9e2a25cc8faca53f779d419dc3e0ba9215edb95321088761a9f',
    '6170543f22dbb3b549394ea00d4383f518507d2a22d2890f39e07e16d9ed96f2',
    '71a20e728e69599f46256868b644d8c4b745755d61d367a396510c7990f101fd',
    '97a9a659fe3c28c18ac09450cd6aa44692a78b5774270bf8cb3d3be828b741f4',
    'c5a8ec28907d632b2690da26ef7cc4403af1e24bd9b2c90faa7c2b81f7cc66a2',
    'c5fb1283ed62a4bb0b4f993c4dbe8c5aae2d5ac4ecfc13ab573b654fed42b421',
    'f688a631f3f32df10e5266ad47ce157b51266400876b5162fc609d017631703b'],
  tools: [
    '64d03585c1473aeb7f1fbb743a63fd61b7adcb6d340190f3e43c46be1b7ea9df',
    'a2a8af9ab963bb0f2e8cf52fe79f19a10c940cda04425d2da2cbc78bfd496dbf'],
  activities: [
    '3556e64999f5cc39c40d86d292b0266a2e7d050f13d01e8a2f76649831022447',
    '66a7cf87fcd09e8d1d1af214d1fc8ca6f49328ae0e422c13e5953cafaa7cb9c8'],
};

test('OpenClaw gives its rows, tool calls and thank-yous the ids exports from this version on rely on', async t => {
  const root = await tree(t);
  const typed = (time, extra = {}) => ({ type: 'message', message: { role: 'user', content: 'thanks', timestamp: time, provenance: { kind: 'external_user' }, ...extra } });
  const called = (usage, time) => assistant(usage, { time, extra: { content: [{ type: 'toolCall', id: `call-${time}`, name: 'bash', arguments: { command: privateText } }] } });
  const session = [{ type: 'session', id: 'abc' }, typed(start),
    // A total above the buckets, the same counts without one, and a repeat of the second.
    called({ input: 10, output: 20, totalTokens: 50 }, start + 1000), assistant({ input: 10, output: 20 }, { time: start + 1000 }),
    assistant({ input: 10, output: 20 }, { time: start + 1000 }),
    assistant({ input: 3, output: 3 }, { time: null }), assistant({ totalTokens: 70 }, { time: start + 2000 }),
    called({ input: 5, output: 5, cacheRead: 9 }, start + 3000)];
  await sessionFile(root, 'agents/main/sessions/abc.jsonl', session);
  // A checkpoint copies the session before a compaction, with a message the session no longer holds.
  await sessionFile(root, 'agents/main/sessions/abc.checkpoint.12345678-1234-4234-8234-123456789abc.jsonl', [...session.slice(0, 4), assistant({ input: 44, output: 4 }, { time: start - 5000 })]);
  await sessionFile(root, 'agents/main/sessions/abc.trajectory.jsonl', [{ type: 'model.completed', ts: start + 4000, data: { usage: { input: 999, output: 99 } }, modelId: 'gpt-5' }]);
  await agentDb(root, [['s9', assistant({ input: 10, output: 20, totalTokens: 50 }, { id: 'e1', time: start + 1000 })], ['s9', assistant({ input: 4, output: 4 }, { id: 'e2', time: null })],
    ['s9', typed(start + 7000)]], { agent: 'second' });
  const result = await scan(root);
  pinned(result, PINNED_OPENCLAW);
});

test('OpenClaw rows keep their ids as a session grows, is checkpointed, moves into the database and its trajectory log grows', async t => {
  const day = 86_400_000;
  const typed = time => ({ type: 'message', message: { role: 'user', content: 'thanks', timestamp: time, provenance: { kind: 'external_user' } } });
  const called = (usage, time) => assistant(usage, { time, model: 'gpt-5.2', extra: { content: [{ type: 'toolCall', id: `call-${time}`, name: 'bash', arguments: { command: privateText } }] } });
  // An undated message: the file dates it by its neighbour, the database by its row.
  const messages = [typed(start), called({ input: 10, output: 20, totalTokens: 50 }, start + 1000), assistant({ input: 3, output: 3 }, { time: null, model: 'gpt-5.2' }),
    assistant({ input: 5, output: 5, cacheRead: 100 }, { time: start + 2000, model: 'gpt-5.2' }), typed(start + day),
    called({ input: 7, output: 1 }, start + day + 1000), assistant({ input: 8, output: 1 }, { time: start + day + 1000, model: 'gpt-5.2' })];
  // Each message's attempt, the first of them compacting too: 40 input and 19 output no message records.
  const attempt = (seq, ts, usage) => ({ traceSchema: 'openclaw-trajectory', schemaVersion: 1, traceId: 't1', source: 'runtime', type: 'model.completed',
    ts: new Date(ts).toISOString(), seq, sessionId: 'chat', runId: `r${seq}`, provider: 'openai', modelId: 'gpt-5.2', data: { usage, assistantTexts: [privateText] } });
  const attempts = [attempt(1, start + 1000, { input: 50, output: 59 }), attempt(2, start + 1000, { input: 3, output: 3 }),
    attempt(3, start + 2000, { input: 5, output: 5, cacheRead: 100 }), attempt(4, start + day + 1000, { input: 7, output: 1 }),
    attempt(5, start + day + 1000, { input: 8, output: 1 })];
  const scanOf = async (cut, tried, moved) => {
    const root = await tree(t);
    const session = [{ type: 'session', id: 'chat' }, ...messages.slice(0, cut)];
    if (moved) {
      // The file's messages have moved into the database; a checkpoint copies the session before a compaction.
      await agentDb(root, session.slice(1).map(row => ['chat', row]));
      await sessionFile(root, 'agents/main/sessions/chat.checkpoint.12345678-1234-4234-8234-123456789abc.jsonl', session.slice(0, 4));
    } else await sessionFile(root, 'agents/main/sessions/chat.jsonl', session);
    await sessionFile(root, 'agents/main/sessions/chat.trajectory.jsonl', attempts.slice(0, tried));
    return scan(root);
  };
  // The first day, read from the database and the checkpoint: the undated message counts once.
  const firstDay = await scanOf(4, 3, true);
  assert.equal(firstDay.events.filter(event => event.tokens.input === 3).length, 1);
  for (const [cut, tried] of [[2, 1], [3, 2], [4, 3]]) grows(await scanOf(cut, tried, false), firstDay);
  const full = await scanOf(messages.length, attempts.length, true);
  for (const kind of ['events', 'toolEvents', 'activityEvents']) {
    const later = new Set(full[kind].map(event => event.id));
    assert.ok(firstDay[kind].every(event => later.has(event.id)), kind);
  }
  // The trajectory surplus is spread over the days the session has attempts on.
  // Reaching a second day moves half of it there, and the earlier export's
  // larger first-day row may keep the half that moved: at most 20 input and 9
  // output twice, and never less than the later scan alone.
  const sum = rows => TOKEN_KEYS.map(key => rows.reduce((whole, event) => whole + event.tokens[key], 0));
  const [merged, alone] = [sum(mergeEvents(firstDay.events, full.events)), sum(mergeEvents(full.events))];
  const over = merged.map((value, index) => value - alone[index]);
  assert.ok(over.every((value, index) => value >= 0 && value <= [20, 0, 0, 9][index]), `${over}`);
});
