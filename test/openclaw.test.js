import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openClawRoots, scanOpenClaw } from '../src/extra-agents/openclaw.js';
import { hash, mergeEvents } from '../src/core.js';
import { estimateUsd } from '../src/pricing.js';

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
  assert.equal(estimateUsd(out.events[0]), 0.02);
  assert.deepEqual([out.toolEvents, out.activityEvents], [[], []]);
  assert.deepEqual(out.diagnostics, { ...fresh().diagnostics, files: 1 });
});

test('OpenClaw reads odd counters as zero and skips records it cannot count or date', async t => {
  const root = await tree(t);
  await sessionFile(root, 'agents/main/sessions/odd.jsonl', [
    assistant({ input: -4, output: 2.5, cacheRead: '7', cacheWrite: 3 }),
    // A total larger than the buckets leaves the buckets as they are.
    assistant({ input: 10, output: 20, totalTokens: 50 }, { time: start + 1000 }),
    // Nothing to count: only a total, all zeros, no usage, or not the assistant.
    assistant({ totalTokens: 222 }),
    assistant({ input: 0, output: 0 }, { time: null }),
    assistant(null),
    { type: 'message', message: { role: 'user', usage: { input: 5, output: 5 }, timestamp: start } },
    { type: 'other', message: { role: 'assistant', usage: { input: 5, output: 5 }, timestamp: start } },
    'null',
    // Usable in kind, but not in content.
    assistant(privateText),
    '{"type":"message","message":{"role":"assistant","usage":{"input":18446744073709551615,"output":1},"timestamp":"2026-08-17T01:00:00Z"}}',
    assistant({ input: 1, output: 1 }, { time: null }),
    assistant({ input: 1, output: 1 }, { time: 1e300 }),
    assistant({ input: 1, output: 1 }, { time: -5, envelope: { timestamp: '2026-09-20 10:01:02' } }),
    `{"type":"message","message":{"role":"assistant","usage":"${privateText}`,
  ]);
  const out = await scan(root);
  assert.deepEqual(seen(out), [
    ['unknown', iso(0), { input: 0, cacheRead: 0, cacheWrite: 3, output: 0 }, undefined],
    ['unknown', iso(1), { input: 10, cacheRead: 0, cacheWrite: 0, output: 20 }, undefined],
  ]);
  assert.equal(out.diagnostics.invalidRecords, 5);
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
    ['claude-fable-5-2', iso(180), { input: 3, cacheRead: 0, cacheWrite: 0, output: 4 }, undefined],
    ['gpt-5.2', iso(240), { input: 5, cacheRead: 0, cacheWrite: 0, output: 6 }, undefined],
  ]);
  assert.deepEqual(out.events.map(event => event.sessionId), ['session-a', 'session-a', 'session-b', 'session-b', 'session-c'].map(name => hash('openclaw', name)));
  // One unusable usage value and one message with no time anywhere; one row that is not JSON.
  assert.equal(out.diagnostics.invalidRecords, 2);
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
  assert.deepEqual(openClawRoots(home), defaults);
  for (const blank of ['', ' ', ' , , ']) assert.deepEqual(openClawRoots(home, { OPENCLAW_DIR: blank }), defaults);
  assert.deepEqual(openClawRoots(home, { OPENCLAW_DIR: ' /data/openclaw , ~/archive/.clawdbot,~,/data/openclaw' }),
    ['/data/openclaw', join(home, 'archive', '.clawdbot'), home]);
});
