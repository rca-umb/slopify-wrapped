import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { hermesRoots, scanHermes } from '../src/extra-agents/hermes.js';
import { hash, mergeEvents, mergeToolEvents, TOKEN_KEYS, total } from '../src/core.js';
import { mergeActivityEvents } from '../src/activity.js';
import { estimateUsd } from '../src/pricing.js';

const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const second = 1_750_000_000;
const iso = seconds => new Date(seconds * 1000).toISOString();

// The folder that holds the Hermes home is itself named with the private marker.
async function tree(t) {
  const root = join(await mkdtemp(join(tmpdir(), 'slopify-hermes-')), privateText);
  t.after(() => rm(join(root, '..'), { recursive: true, force: true }));
  await mkdir(root, { recursive: true });
  return root;
}
async function scan(roots, { clean = true } = {}) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const out = { machineId: 'local-machine', diagnostics, events: [], toolEvents: [], activityEvents: [] };
  for (const root of [roots].flat()) await scanHermes(root, out);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(privateText));
  if (clean) assert.equal(diagnostics.unreadableFiles, 0);
  return out;
}

const SESSIONS = `CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, title TEXT, system_prompt TEXT,
  started_at REAL, message_count INTEGER DEFAULT 0, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0, reasoning_tokens INTEGER DEFAULT 0,
  billing_provider TEXT, estimated_cost_usd REAL, actual_cost_usd REAL)`;
const MESSAGES = 'CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL)';

// Each row is { column: value }; every session also gets a private title, prompt and message.
async function stateDb(home, rows, schema = `${SESSIONS}; ${MESSAGES}`) {
  await mkdir(home, { recursive: true });
  const db = new DatabaseSync(join(home, 'state.db'));
  db.exec(schema);
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('sessions')").all().map(row => row.name));
  for (const given of rows) {
    const row = { source: 'cli', title: privateText, system_prompt: privateText, model: 'gpt-5', started_at: second, ...given };
    const names = Object.keys(row).filter(name => columns.has(name));
    db.prepare(`INSERT INTO sessions (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map(name => row[name]));
  }
  if (schema.includes('messages')) {
    db.prepare('INSERT INTO messages (session_id, role, content, tool_name, timestamp) VALUES (?,?,?,?,?)')
      .run('s1', 'user', `thank you ${privateText}`, privateText, second);
  }
  db.close();
}
const shape = event => [event.model, event.timestamp, event.tokens, event.recordedUsd];

test('Hermes reads one usage record per session row from state.db', async t => {
  const home = join(await tree(t), '.hermes');
  await stateDb(home, [
    { id: 's1', model: 'claude-sonnet-4-20250514', started_at: second + 0.25, message_count: 42, input_tokens: 1200,
      output_tokens: 300, cache_read_tokens: 50, cache_write_tokens: 20, reasoning_tokens: 10,
      billing_provider: 'anthropic', estimated_cost_usd: 0.12, actual_cost_usd: 0.34 },
    // The cache counters sit beside the input, not inside it: a read can be larger than the input.
    { id: 's2', model: 'gpt-5.5', started_at: second + 60, input_tokens: 244_075, output_tokens: 10_019, cache_read_tokens: 3_339_776 },
  ]);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(home);
  assert.deepEqual(events.map(shape), [
    ['claude-sonnet-4-20250514', '2025-06-15T15:06:40.250Z', { input: 1200, cacheRead: 50, cacheWrite: 20, output: 300 }, 0.34],
    ['gpt-5.5', iso(second + 60), { input: 244_075, cacheRead: 3_339_776, cacheWrite: 0, output: 10_019 }, undefined],
  ]);
  // A session's totals stand for many calls.
  assert.ok(events.every(event => event.aggregate === true));
  assert.deepEqual(events.map(event => [event.agent, event.sessionId, event.id, event.machineId]), [
    ['hermes', hash('hermes', 's1'), hash('hermes', ['session', 's1']), 'local-machine'],
    ['hermes', hash('hermes', 's2'), hash('hermes', ['session', 's2']), 'local-machine'],
  ]);
  // The one message is a thank-you typed in a terminal session; only the fact that it was said is kept.
  assert.deepEqual([toolEvents, activityEvents], [[], [{ id: hash('hermes', 'gratitude', 's1', second), kind: 'gratitude',
    agent: 'hermes', mode: null, timestamp: iso(second), sessionId: hash('hermes', 's1'), machineId: 'local-machine' }]]);
  assert.deepEqual(diagnostics, { files: 1, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 });
});

test('Hermes reasoning tokens are already inside the output and are not added again', async t => {
  const home = await tree(t);
  await stateDb(home, [
    { id: 's1', input_tokens: 1_000_000, output_tokens: 500_000, reasoning_tokens: 300_000 },
    // Reasoning is a part of the output, so an output below it is at least the reasoning.
    { id: 's2', reasoning_tokens: 300 },
    { id: 's3', input_tokens: 10, output_tokens: 20, reasoning_tokens: 50 },
  ]);
  const { events, diagnostics } = await scan(home);
  assert.deepEqual(events.map(event => event.tokens), [{ input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 500_000 },
    { input: 0, cacheRead: 0, cacheWrite: 0, output: 300 }, { input: 10, cacheRead: 0, cacheWrite: 0, output: 50 }]);
  assert.equal(total(events[0].tokens), 1_500_000);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Hermes takes only a positive actual cost as the bill, never the estimate', async t => {
  const home = await tree(t);
  const usage = { input_tokens: 1000, output_tokens: 100 };
  await stateDb(home, [
    { id: 'actual', ...usage, estimated_cost_usd: 0.25, actual_cost_usd: 0.42 },
    { id: 'estimate-only', ...usage, estimated_cost_usd: 0.25, actual_cost_usd: null },
    // A zero is written for subscription use and for a provider that reported nothing.
    { id: 'zero', ...usage, estimated_cost_usd: 0.25, actual_cost_usd: 0 },
    { id: 'negative', ...usage, actual_cost_usd: -1 },
    { id: 'infinite', ...usage, estimated_cost_usd: Infinity, actual_cost_usd: Infinity },
    { id: 'text', ...usage, actual_cost_usd: privateText },
    // A cost with no tokens beside it says nothing about which tokens it paid for, so it is no usage record.
    { id: 'cost-only', actual_cost_usd: 3 },
  ]);
  const { events, diagnostics } = await scan(home);
  const cost = Object.fromEntries(['actual', 'estimate-only', 'zero', 'negative', 'infinite', 'text']
    .map(id => [id, events.find(event => event.id === hash('hermes', ['session', id]))]));
  assert.equal(events.length, 6);
  assert.equal(cost.actual.recordedUsd, 0.42);
  assert.equal(estimateUsd(cost.actual), 0.42);
  for (const id of ['estimate-only', 'zero', 'negative', 'infinite', 'text']) {
    assert.ok(!('recordedUsd' in cost[id]), id);
    assert.deepEqual(cost[id].tokens, { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100 });
    // Priced from the table instead, which is neither the estimate nor zero.
    assert.ok(estimateUsd(cost[id]) > 0 && estimateUsd(cost[id]) !== 0.25, id);
  }
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Hermes start times are seconds or milliseconds, and a session with no usable start takes another of its times', async t => {
  const home = await tree(t);
  const usage = { input_tokens: 100, output_tokens: 50 };
  await stateDb(home, [
    { id: 'whole', ...usage, started_at: second },
    { id: 'fraction', ...usage, started_at: second + 0.5 },
    { id: 'numeric-text', ...usage, started_at: String(second + 2) },
    // As seconds this is the year 2286, which is still a date.
    { id: 'far', ...usage, started_at: 10_000_000_000.125 },
    // As seconds these would be past the year 9999, so they were written in milliseconds.
    { id: 'milliseconds', ...usage, started_at: second * 1000 + 3 },
    { id: 'beyond', ...usage, started_at: 1_000_000_000_001 },
    // No usable start: the end, then the first message, then the last activity.
    { id: 'ended', ...usage, started_at: privateText, ended_at: second + 10 },
    { id: 's1', ...usage, started_at: null },
    { id: 'active', ...usage, started_at: 0, ended_at: -5, last_activity_at: (second + 30) * 1000 },
    // Nothing usable at all.
    { id: 'negative', ...usage, started_at: -5 },
    { id: 'infinite', ...usage, started_at: Infinity },
    { id: 'too-late', ...usage, started_at: 1e18 },
    // No usage: skipped without a diagnostic, whatever else is wrong with it.
    { id: 'empty', started_at: privateText },
  ], `${SESSIONS.replace('started_at REAL,', 'started_at REAL, ended_at REAL, last_activity_at REAL,')}; ${MESSAGES}`);
  const { events, diagnostics } = await scan(home);
  const at = Object.fromEntries(events.map(event => [event.sessionId, event.timestamp]));
  assert.deepEqual(['whole', 'fraction', 'numeric-text', 'far', 'milliseconds', 'beyond', 'ended', 's1', 'active']
    .map(id => at[hash('hermes', id)]), [iso(second), iso(second + 0.5), iso(second + 2), '2286-11-20T17:46:40.125Z',
    '2025-06-15T15:06:40.003Z', '2001-09-09T01:46:40.001Z', iso(second + 10), iso(second), iso(second + 30)]);
  assert.equal(events.length, 9);
  assert.equal(diagnostics.invalidRecords, 3);
});

test('Hermes model names lose a known vendor prefix and a missing one is unknown', async t => {
  const home = await tree(t);
  const models = [['a', 'anthropic/claude-sonnet-4.5'], ['b', '  gpt-5  '], ['c', 'acme/custom-model'], ['d', null], ['e', '   '],
    ['f', 'deepseek-v4-flash'], ['g', `/Users/${privateText}/model.gguf`], ['h', Buffer.from(privateText)]];
  await stateDb(home, models.map(([id, model], index) => ({ id, model, started_at: second + index, input_tokens: 10, output_tokens: 1 })));
  const { events, diagnostics } = await scan(home);
  assert.deepEqual(events.map(event => event.model),
    ['claude-sonnet-4.5', 'gpt-5', 'acme/custom-model', 'unknown', 'unknown', 'deepseek-v4-flash', 'unknown', 'unknown']);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Hermes skips a session with no identity and reads odd counters as the reference does', async t => {
  const home = await tree(t);
  await stateDb(home, [
    { id: 'before', input_tokens: 100, output_tokens: 50 },
    { id: '', input_tokens: 100, output_tokens: 50 },
    { id: null, input_tokens: 100, output_tokens: 50 },
    { id: null, started_at: privateText },
    // Only an empty identity is refused.
    { id: ' ', started_at: second + 1, input_tokens: 100, output_tokens: 50 },
    // Negative and missing counters are zero; a fraction is cut off; numeric text is a number.
    { id: 'odd', started_at: second + 2, input_tokens: -5, output_tokens: 12.9, cache_read_tokens: null, cache_write_tokens: '7' },
    { id: 'words', started_at: second + 3, input_tokens: privateText, output_tokens: 3 },
    { id: 'all-negative', started_at: second + 4, input_tokens: -1, output_tokens: -1 },
    // Too large for JavaScript to count exactly: this row is refused, the rest are kept.
    { id: 'huge', started_at: second + 5, input_tokens: 2n ** 60n, output_tokens: 1 },
    { id: 'after', started_at: second + 6, input_tokens: 1, output_tokens: 2, cache_read_tokens: 3, cache_write_tokens: 4 },
  ]);
  const { events, diagnostics } = await scan(home);
  assert.deepEqual(events.map(event => [event.sessionId, event.tokens]), [
    [hash('hermes', 'before'), { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 }],
    [hash('hermes', ' '), { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 }],
    [hash('hermes', 'odd'), { input: 0, cacheRead: 0, cacheWrite: 7, output: 12 }],
    [hash('hermes', 'words'), { input: 0, cacheRead: 0, cacheWrite: 0, output: 3 }],
    [hash('hermes', 'after'), { input: 1, cacheRead: 3, cacheWrite: 4, output: 2 }],
  ]);
  assert.equal(diagnostics.invalidRecords, 3);
});

test('Hermes counts a session once across copied homes and repeated scans', async t => {
  const root = await tree(t);
  const [live, backup] = [join(root, 'live'), join(root, 'backup')];
  // The backup was taken mid-session, before the counters and the bill had grown, and under another model name.
  await stateDb(backup, [{ id: 's1', model: 'gpt-5', input_tokens: 400, output_tokens: 90, cache_read_tokens: 10, actual_cost_usd: 0.1 }]);
  await stateDb(live, [
    { id: 's1', model: 'gpt-5.5', input_tokens: 1000, output_tokens: 200, cache_read_tokens: 30, actual_cost_usd: 0.42 },
    { id: 's2', started_at: second + 1, input_tokens: 5, output_tokens: 6 },
  ]);
  for (const roots of [[live, backup], [backup, live], [live, backup, live]]) {
    const { events, diagnostics } = await scan(roots);
    assert.equal(diagnostics.files, roots.length);
    const merged = mergeEvents(events);
    assert.deepEqual(merged.map(event => [event.tokens, event.recordedUsd]), [
      [{ input: 1000, cacheRead: 30, cacheWrite: 0, output: 200 }, 0.42],
      [{ input: 5, cacheRead: 0, cacheWrite: 0, output: 6 }, undefined],
    ]);
    assert.equal(merged[0].id, hash('hermes', ['session', 's1']));
  }
});

test('Hermes reads every profile and the state.db copies its snapshots keep, and counts a session in several of them once', async t => {
  const home = join(await tree(t), '.hermes');
  await stateDb(home, [{ id: 'main', input_tokens: 1000, output_tokens: 100 }]);
  // A snapshot taken earlier, when main was smaller, still holds a session pruned since.
  await stateDb(join(home, 'state-snapshots', '20261120-101500-pre-update'), [{ id: 'main', input_tokens: 400, output_tokens: 40 },
    { id: 'pruned', input_tokens: 70, output_tokens: 7 }]);
  // A snapshot still being written is hidden behind a dot.
  await stateDb(join(home, 'state-snapshots', '.20261121-101500.4242.partial'), [{ id: 'partial', input_tokens: 5, output_tokens: 5 }]);
  await stateDb(join(home, 'profiles', 'coder'), [{ id: 'coder-1', input_tokens: 300, output_tokens: 30 }]);
  await stateDb(join(home, 'profiles', 'coder', 'state-snapshots', '20261120-101500'), [{ id: 'coder-gone', input_tokens: 9, output_tokens: 1 }]);
  // A profile with no store of its own, and the folder deleted profiles are marked in.
  await mkdir(join(home, 'profiles', 'empty'), { recursive: true });
  await stateDb(join(home, 'profiles', '.deleted', 'old'), [{ id: 'hidden', input_tokens: 5, output_tokens: 5 }]);
  // The same profile named again in HERMES_HOME is read again and merged.
  const { events, diagnostics } = await scan([home, join(home, 'profiles', 'coder')]);
  const merged = mergeEvents(events);
  assert.deepEqual(merged.map(event => [event.sessionId, event.tokens.input]).sort(), [['main', 1000], ['pruned', 70], ['coder-1', 300],
    ['coder-gone', 9]].map(([id, input]) => [hash('hermes', id), input]).sort());
  assert.equal(diagnostics.files, 6);
});

test('Hermes reads an older sessions table that has no cache or cost columns', async t => {
  const home = await tree(t);
  await stateDb(home, [{ id: 's1', input_tokens: 10, output_tokens: 2, cache_read_tokens: 99, actual_cost_usd: 9 }],
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, title TEXT, started_at REAL, input_tokens INTEGER, output_tokens INTEGER)');
  const { events, diagnostics } = await scan(home);
  assert.deepEqual(events.map(shape), [['gpt-5', iso(second), { input: 10, cacheRead: 0, cacheWrite: 0, output: 2 }, undefined]]);
  assert.equal(diagnostics.unsupportedLogFiles, 0);
});

test('Hermes diagnoses a broken or unrecognised state.db and stays silent about a missing home', async t => {
  const root = await tree(t);
  const empty = await scan([join(root, 'missing'), root]);
  assert.deepEqual([empty.events, empty.diagnostics.files, empty.diagnostics.unreadableFiles], [[], 0, 0]);

  await mkdir(join(root, 'broken'));
  await writeFile(join(root, 'broken', 'state.db'), `not a SQLite database ${privateText}`);
  await stateDb(join(root, 'unrelated'), [], 'CREATE TABLE unrelated (id TEXT)');
  await stateDb(join(root, 'no-times'), [], 'CREATE TABLE sessions (id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER)');
  // A view called sessions is not the table.
  await stateDb(join(root, 'view'), [], `CREATE TABLE other (id TEXT); CREATE VIEW sessions AS SELECT 's' AS id, 'gpt-5' AS model,
    ${second} AS started_at, 5 AS input_tokens, 5 AS output_tokens`);
  // A folder named state.db is not a database, and other files in a home are not opened.
  await mkdir(join(root, 'folder', 'state.db'), { recursive: true });
  await writeFile(join(root, 'folder', 'config.yaml'), privateText);
  await stateDb(join(root, 'good'), [{ id: 's1', input_tokens: 100, output_tokens: 50 }]);

  const { events, diagnostics } = await scan(['broken', 'unrelated', 'no-times', 'view', 'folder', 'good'].map(name => join(root, name)), { clean: false });
  assert.deepEqual(events.map(event => event.sessionId), [hash('hermes', 's1')]);
  assert.deepEqual([diagnostics.files, diagnostics.unreadableFiles, diagnostics.unsupportedLogFiles, diagnostics.invalidRecords], [5, 1, 3, 0]);
});

test('Hermes roots default to ~/.hermes and honour a HERMES_HOME list', () => {
  const home = resolve('/home/someone');
  const at = (...parts) => resolve(home, ...parts);
  assert.deepEqual(hermesRoots(home, {}), [at('.hermes')]);
  assert.deepEqual(hermesRoots(home), [at('.hermes')]);
  for (const blank of ['', ' ', ' , , ']) assert.deepEqual(hermesRoots(home, { HERMES_HOME: blank }), [at('.hermes')]);
  assert.deepEqual(hermesRoots(home, { HERMES_HOME: resolve('/data/hermes') }), [resolve('/data/hermes')]);
  // The list keeps its order, drops blanks and repeats, and expands the home folder.
  assert.deepEqual(hermesRoots(home, { HERMES_HOME: ` ${at('first')}, ${at('second')}, , ${at('first', '.')} ,~/third,~` }),
    [at('first'), at('second'), at('third'), home]);
});

// The tables as Hermes creates them at schema version 34, without the columns nothing here reads or plants.
const STORE = `CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, created_source TEXT, user_id TEXT, session_key TEXT,
  chat_id TEXT, chat_type TEXT, model TEXT, model_config TEXT, system_prompt TEXT, parent_session_id TEXT, started_at REAL NOT NULL,
  ended_at REAL, end_reason TEXT, message_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0, input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0, actual_cost_usd REAL, title TEXT);
  CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT,
  tool_calls TEXT, tool_name TEXT, effect_disposition TEXT, timestamp REAL NOT NULL, token_count INTEGER, finish_reason TEXT,
  platform_message_id TEXT, observed INTEGER DEFAULT 0, _compressed_summary INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  compacted INTEGER NOT NULL DEFAULT 0, api_content TEXT, display_kind TEXT, display_metadata TEXT, message_uid TEXT,
  absorbed_message_uids TEXT, tool_call_uids TEXT, tool_call_uid TEXT)`;
// The first columns Hermes shipped: no uids, flags, display kinds or chat types.
const FIRST_STORE = `CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, model TEXT, model_config TEXT,
  system_prompt TEXT, parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, end_reason TEXT, message_count INTEGER DEFAULT 0,
  tool_call_count INTEGER DEFAULT 0, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0);
  CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT,
  tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, token_count INTEGER)`;

// Sessions and message rows are { column: value }. Every session has usage and private titles, prompts and routing keys.
async function store(home, sessions, messages, schema = STORE) {
  await mkdir(home, { recursive: true });
  const db = new DatabaseSync(join(home, 'state.db'));
  db.exec(schema);
  const insert = (table, row) => {
    const columns = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(column => column.name));
    const names = Object.keys(row).filter(name => columns.has(name));
    // Text holding a NUL is stored from its bytes, as not every Node release binds such a string whole.
    const nul = name => typeof row[name] === 'string' && row[name].includes('\0');
    db.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(name => (nul(name) ? 'CAST(? AS TEXT)' : '?')).join(',')})`)
      .run(...names.map(name => (nul(name) ? Buffer.from(row[name]) : row[name])));
  };
  for (const row of sessions) {
    insert('sessions', { source: 'cli', model: 'gpt-5', started_at: second, input_tokens: 10, output_tokens: 5, title: privateText,
      system_prompt: privateText, user_id: privateText, chat_id: privateText, ...row,
      model_config: row.model_config ? JSON.stringify({ ...row.model_config, note: privateText }) : null });
  }
  for (const row of messages) insert('messages', row);
  db.close();
}
// One tool_calls entry as build_assistant_message writes it.
const call = (id, name, extra = {}) => ({ id, call_id: id, response_item_id: null, type: 'function',
  function: { name, arguments: JSON.stringify({ command: privateText }) }, ...extra });
const assistant = (session, at, calls, uids, extra = {}) => ({ session_id: session, role: 'assistant', content: `thank you ${privateText}`,
  timestamp: second + at, finish_reason: 'tool_calls', tool_calls: typeof calls === 'string' ? calls : JSON.stringify(calls),
  tool_call_uids: uids ? JSON.stringify(uids) : null, ...extra });
const result = (session, at, id, name, uid = null) => ({ session_id: session, role: 'tool', content: `Error: thank you ${privateText}`,
  tool_call_id: id, tool_name: name, tool_call_uid: uid, timestamp: second + at });
const user = (session, at, content, extra = {}) => ({ session_id: session, role: 'user', content, timestamp: second + at, ...extra });
const thanks = `thanks ${privateText}`;
const meta = value => JSON.stringify({ ...value, note: privateText });
const toolId = (...identity) => hash('hermes', 'tool-call', identity);
const said = (session, at) => hash('hermes', 'gratitude', session, second + at);

test('Hermes counts each entry of an assistant message tool_calls list once, and nothing for results', async t => {
  const home = await tree(t);
  await store(home, [{ id: 's1' }], [
    user('s1', 1, `run it ${privateText}`),
    assistant('s1', 2.5, [call('call_a', 'terminal'), call('call_b', 'mcp__github__create_issue')], { call_a: 'u-a', call_b: 'u-b' }),
    // A failed call is still a call; its result row adds nothing, whatever name it carries.
    result('s1', 3, 'call_a', 'terminal', 'u-a'),
    result('s1', 4, 'call_b', 'mcp__github__create_issue', 'u-b'),
    result('s1', 4, 'call_orphan', 'never_requested'),
    // A bridged Responses id is "call|item"; with no call_id the first half of the id names the call.
    assistant('s1', 5, [{ ...call('call_c|fc_1', 'read_file'), call_id: 'call_c' }, { ...call('call_d|fc_2', 'read_file'), call_id: null }]),
    // An entry with no id is named by its place in the message.
    assistant('s1', 6, [{ type: 'function', function: { name: 'web_search', arguments: privateText } }]),
    // A final answer, and entries that name no tool, are not calls.
    { ...assistant('s1', 7, []), tool_calls: null },
    assistant('s1', 8, [privateText, { id: 'x1', function: { name: { [privateText]: 1 } } }, { id: 'x2', function: { name: '' } },
      { id: 'x3', function: privateText }, { id: 'x4', name: privateText }]),
    assistant('s1', 9, `not json ${privateText}`),
    assistant('s1', 9, JSON.stringify({ id: 'x5', function: { name: privateText } })),
    // A user row never holds calls.
    { ...user('s1', 10, 'ok'), tool_calls: JSON.stringify([call('call_u', 'terminal')]) },
    // A call whose row has no usable time is counted as unreadable.
    { ...assistant('s1', 0, [call('call_t', 'terminal')]), timestamp: privateText },
  ]);
  const { events, toolEvents, diagnostics } = await scan(home);
  assert.deepEqual(toolEvents.map(event => [event.name, event.mcpServer, event.timestamp, event.id]), [
    ['terminal', null, iso(second + 2.5), toolId('call', 's1', 'call_a', second + 2.5, 0)],
    ['mcp__github__create_issue', 'github', iso(second + 2.5), toolId('call', 's1', 'call_b', second + 2.5, 0)],
    ['read_file', null, iso(second + 5), toolId('call', 's1', 'call_c', second + 5, 0)],
    ['read_file', null, iso(second + 5), toolId('call', 's1', 'call_d', second + 5, 0)],
    ['web_search', null, iso(second + 6), toolId('position', 's1', second + 6, 0)],
  ]);
  // Calls, tokens and thank-yous land in the same session.
  assert.deepEqual(new Set([...toolEvents, ...events].map(event => event.sessionId)), new Set([hash('hermes', 's1')]));
  assert.ok(toolEvents.every(event => event.agent === 'hermes' && event.machineId === 'local-machine'));
  assert.deepEqual([diagnostics.invalidToolRecords, diagnostics.invalidRecords, events.length], [1, 0, 1]);
});

test('Hermes counts a call once across compaction generations, rotated and branched sessions, and copied homes', async t => {
  const root = await tree(t);
  const [live, before] = [join(root, 'live'), join(root, 'before')];
  const first = assistant('s1', 2, [call('call_a', 'terminal'), call('call_a', 'terminal')], { call_a: 'u-a' }, { message_uid: 'm-a' });
  const sessions = [
    { id: 's1', ended_at: second + 40, end_reason: 'compression' },
    { id: 's2', parent_session_id: 's1', started_at: second + 40, ended_at: second + 60, end_reason: 'branched' },
    { id: 's3', parent_session_id: 's2', started_at: second + 59, model_config: { _branched_from: 's2' } },
    // A subagent starts its own history, so the same provider id there is another call.
    { id: 'child', source: 'subagent', parent_session_id: 's1', started_at: second + 3, model_config: { _delegate_from: 's1' } },
  ];
  await store(live, sessions, [
    // In-place compaction archives the original and writes the kept tail again under the same uids and time.
    { ...first, active: 0, compacted: 1 },
    first,
    assistant('child', 4, [call('call_a', 'terminal')], { call_a: 'u-child' }),
    // The rotation handoff and the /branch copy carry the row into the new sessions.
    { ...first, session_id: 's2' },
    // A carried copy stamped at publication is still the same uid.
    { ...first, session_id: 's2', timestamp: second + 40 },
    assistant('s2', 50, [call('call_n', 'patch')], { call_n: 'u-n' }),
    { ...first, session_id: 's3' },
    assistant('s3', 50, [call('call_n', 'patch')], { call_n: 'u-n' }, { session_id: 's3' }),
    // The same provider id again, later: a model may reuse one, and each use has its own uid.
    assistant('s3', 70, [call('call_n', 'patch')], { call_n: 'u-z' }),
    // A provider id repeated inside one row has one uid for each use.
    assistant('s3', 80, [call('call_r', 'terminal'), call('call_r', 'terminal')], { call_r: ['u-r1', 'u-r2'] }),
    { ...assistant('s3', 80, [call('call_r', 'terminal'), call('call_r', 'terminal')], { call_r: ['u-r1', 'u-r2'] }), active: 0, compacted: 1 },
  ]);
  // A backup taken before any compaction holds only the original row, in a session still open.
  await store(before, [{ id: 's1' }], [first]);

  const expected = [
    ['s1', toolId('call', 's1', 'call_a', second + 2, 0)],
    ['s1', toolId('call', 's1', 'call_a', second + 2, 1)],
    ['child', toolId('call', 'child', 'call_a', second + 4, 0)],
    ['s2', toolId('call', 's1', 'call_n', second + 50, 0)],
    ['s3', toolId('call', 's1', 'call_n', second + 70, 0)],
    ['s3', toolId('call', 's1', 'call_r', second + 80, 0)],
    ['s3', toolId('call', 's1', 'call_r', second + 80, 1)],
  ].map(([session, id]) => [hash('hermes', session), id]);
  const once = await scan(live);
  assert.deepEqual(once.toolEvents.map(event => [event.sessionId, event.id]), expected);
  for (const roots of [[live, before], [before, live], [live, before, live]]) {
    const merged = mergeToolEvents((await scan(roots)).toolEvents);
    assert.deepEqual(merged.map(event => [event.sessionId, event.id]).sort(), expected.toSorted());
  }
});

test('Hermes drops carried copies of calls stored before uids existed', async t => {
  const home = await tree(t);
  const old = assistant('s1', 2, [call('call_old', 'terminal')]);
  const repeated = assistant('s1', 4, [call('call_0123456789ab', 'terminal')]);
  await store(home, [
    { id: 's1', ended_at: second + 40, end_reason: 'compression' },
    { id: 's2', parent_session_id: 's1', started_at: second + 40 },
    // An unrelated session may hold the same provider id.
    { id: 'other' },
  ], [
    { ...old, active: 0, compacted: 1 },
    // Hermes gives identical calls the same id when the provider sends none: two uses, at two times.
    { ...repeated, timestamp: second + 3 },
    repeated,
    // The compaction generation keeps the time of the original.
    old,
    // An old build stamped the copy it carried into the next session with the time of the handoff.
    { ...old, session_id: 's2', timestamp: second + 40 },
    assistant('s2', 50, [call('call_new', 'patch')]),
    // A copy made after an upgrade gets a fresh uid but keeps the time.
    { ...repeated, session_id: 's2', tool_call_uids: JSON.stringify({ call_0123456789ab: 'u-late' }) },
    assistant('other', 2, [call('call_old', 'terminal')]),
  ]);
  const { toolEvents } = await scan(home);
  assert.deepEqual(toolEvents.map(event => [event.sessionId, event.id]), [
    ['s1', toolId('call', 's1', 'call_old', second + 2, 0)],
    ['s1', toolId('call', 's1', 'call_0123456789ab', second + 3, 0)],
    ['s1', toolId('call', 's1', 'call_0123456789ab', second + 4, 0)],
    ['s2', toolId('call', 's1', 'call_new', second + 50, 0)],
    ['other', toolId('call', 'other', 'call_old', second + 2, 0)],
  ].map(([session, id]) => [hash('hermes', session), id]));
});

test('Hermes counts thanks a person typed and not what Hermes wrote into the user role', async t => {
  const home = await tree(t);
  const parts = `\0json:${JSON.stringify([{ type: 'image_url', image_url: { url: privateText } }, { type: 'text', text: `thx ${privateText}` }])}`;
  await store(home, [{ id: 's1' }], [
    user('s1', 1, thanks, { message_uid: 'm1' }),
    // A message typed while the agent was working.
    user('s1', 2, `thank you, and also ${privateText}`, { display_kind: 'steer' }),
    // Structured content, and an attached image stored as a marker.
    user('s1', 3, parts),
    user('s1', 4, `[screenshot]\n[screenshot detail=high]\nthank you ${privateText}`),
    // The typed ask is kept apart when Hermes appended context to it.
    user('s1', 5, `what is this ${privateText}\n\nthank you ${privateText}`, { display_metadata: meta({ typed_ask: `what is this ${privateText}` }) }),
    user('s1', 6, `what is this ${privateText}`, { display_metadata: meta({ typed_ask: thanks }) }),

    // Notices, hidden scaffolding and expanded commands.
    user('s1', 10, thanks, { display_kind: 'hidden' }),
    user('s1', 11, thanks, { display_kind: 'internal_notification' }),
    user('s1', 12, thanks, { display_kind: 'skill_invocation' }),
    user('s1', 13, `[System: Your previous response was truncated. ${thanks}]`),
    user('s1', 14, `[IMPORTANT: Background process 7 exited] ${thanks}`),
    user('s1', 15, `[Replying to: "${thanks}"]\n\nok`),
    user('s1', 16, `\0json:${JSON.stringify([{ type: 'text', text: `[IMPORTANT: The user has invoked the "x" skill] ${thanks}` }])}`),
    user('s1', 17, `\0json:{broken ${thanks}`),
    // Compaction summaries, with the flag and from before it, and the request restated after one.
    user('s1', 20, `the user said ${thanks}`, { _compressed_summary: 1 }),
    user('s1', 21, `[CONTEXT COMPACTION — REFERENCE ONLY] the user said ${thanks}`),
    user('s1', 22, thanks, { display_metadata: meta({ compaction_inflight_task_restatement: true }) }),
    // A merged turn only the model reads; its source rows are counted where they stand.
    user('s1', 23, thanks, { display_metadata: meta({ model_only: true }) }),
    // A group message Hermes saw but was not addressed by.
    user('s1', 24, thanks, { observed: 1 }),
    // Copies of the first message: the same uid at another time, another uid at the same time, and a merged survivor.
    user('s1', 30, thanks, { message_uid: 'm1' }),
    user('s1', 1, thanks, { message_uid: 'm-backfilled', active: 0, compacted: 1 }),
    user('s1', 31, `more ${privateText}\n\n${thanks}`, { message_uid: 'm-merged', absorbed_message_uids: JSON.stringify(['m1']) }),
    // The model and its tools are not the person.
    { ...assistant('s1', 40, []), tool_calls: null },
    result('s1', 41, 'call_a', 'terminal'),
    { session_id: 's1', role: 'system', content: thanks, timestamp: second + 42 },
    // A thank-you with no usable time is counted as unreadable.
    { ...user('s1', 0, thanks), timestamp: privateText },
  ]);
  const { activityEvents, toolEvents, diagnostics } = await scan(home);
  assert.deepEqual(activityEvents.map(event => [event.kind, event.timestamp, event.id]),
    [1, 2, 3, 4, 6].map(at => ['gratitude', iso(second + at), said('s1', at)]));
  assert.ok(activityEvents.every(event => event.sessionId === hash('hermes', 's1') && event.agent === 'hermes'));
  assert.deepEqual([toolEvents, diagnostics.invalidRecords, diagnostics.invalidToolRecords], [[], 1, 0]);
});

test('Hermes takes thanks from local surfaces and direct chats, not from groups, automation or subagents', async t => {
  const home = await tree(t);
  const key = `agent:main:telegram:dm:${privateText}`;
  const sessions = [
    // The terminal, the TUI, the desktop app and an editor, and the same surfaces hosted by the gateway.
    ['cli', {}], ['tui', { source: 'tui' }], ['desktop', { source: 'desktop' }], ['acp', { source: 'acp' }],
    ['hosted', { source: 'local', created_source: 'desktop' }], ['hosted-old', { source: 'local' }],
    // One person writing to the bot.
    ['telegram-dm', { source: 'telegram', chat_type: 'dm', session_key: key, ended_at: second + 5, end_reason: 'idle' }],
    ['discord-dm', { source: 'discord', chat_type: 'dm' }],
    // A chat that started over is a new conversation, by marker or by the way its parent ended.
    ['reset', { source: 'telegram', chat_type: 'dm', parent_session_id: 'telegram-dm', model_config: { _reset_from: 'telegram-dm' } }],
    ['reset-old', { source: 'telegram', chat_type: 'dm', parent_session_id: 'telegram-dm', session_key: key }],
    // A compressed or branched conversation goes on in a new session.
    ['ended', { ended_at: second + 5, end_reason: 'compression' }], ['rotated', { parent_session_id: 'ended' }],
    ['branched', { parent_session_id: 'cli', model_config: { _branched_from: 'cli' } }],
  ];
  const others = [
    ['hosted-tool', { source: 'local', created_source: 'tool' }], ['oneshot', { source: 'oneshot' }], ['tool', { source: 'tool' }],
    ['cron', { source: 'cron' }], ['api', { source: 'api_server', chat_type: 'dm' }], ['webhook', { source: 'webhook', chat_type: 'dm' }],
    ['plugin', { source: 'irc', chat_type: 'dm' }], ['email', { source: 'email', chat_type: 'dm' }],
    ['telegram-group', { source: 'telegram', chat_type: 'group' }], ['telegram-thread', { source: 'telegram', chat_type: 'thread' }],
    ['telegram-unknown', { source: 'telegram' }],
    // A subagent is prompted by its parent: by source, by marker under an inherited source, and before either existed.
    ['subagent', { source: 'subagent', parent_session_id: 'cli', model_config: { _delegate_from: 'cli' } }],
    ['delegate', { parent_session_id: 'cli', model_config: { _delegate_from: 'cli' }, ended_at: second + 5, end_reason: 'compression' }],
    ['delegate-old', { parent_session_id: 'cli' }],
    // The continuation of a compressed subagent inherits its marker.
    ['delegate-rotated', { parent_session_id: 'delegate', model_config: { _delegate_from: 'cli' } }],
    ['orphan', { model_config: { _delegate_from: '__orphaned__' } }],
  ];
  await store(home, [...sessions, ...others].map(([id, row]) => ({ id, ...row })), [
    ...[...sessions, ...others].map(([id], index) => user(id, 10 + index, thanks, { message_uid: `m-${id}` })),
    // The thank-you typed before the compression is carried into the next session, and counted where it was typed.
    user('ended', 1, `thank you ${privateText}`, { message_uid: 'm-carried' }),
    user('rotated', 1, `thank you ${privateText}`, { message_uid: 'm-carried' }),
    // A message in a session the store no longer lists has no surface.
    user('deleted', 2, thanks),
  ]);
  const { activityEvents, events } = await scan(home);
  assert.deepEqual(activityEvents.map(event => event.id).sort(),
    [...sessions.map(([id], index) => said(id, 10 + index)), said('ended', 1)].sort());
  assert.deepEqual(new Set(activityEvents.map(event => event.sessionId)), new Set(sessions.map(([id]) => hash('hermes', id))));
  // Every session, typed in or not, is still a usage record.
  assert.equal(events.length, sessions.length + others.length);
});

test('Hermes reads calls and thanks from the first message columns, and merges them across copied homes', async t => {
  const root = await tree(t);
  const [live, backup] = [join(root, 'live'), join(root, 'backup')];
  const rows = [
    user('s1', 1, thanks),
    assistant('s1', 2, [call('call_a', 'terminal'), call('call_b', 'mcp_github_create_issue')]),
    result('s1', 3, 'call_a', 'terminal'),
    user('cron_job', 1, thanks),
    assistant('cron_job', 2, [call('call_c', 'web_search')]),
  ];
  const sessions = [{ id: 's1' }, { id: 'cron_job', source: 'cron' }];
  await store(backup, sessions, rows.slice(0, 3), FIRST_STORE);
  await store(live, sessions, [...rows, user('s1', 9, `thank you ${privateText}`)], FIRST_STORE);
  for (const roots of [[live, backup], [backup, live]]) {
    const { toolEvents, activityEvents, diagnostics } = await scan(roots);
    // Before Hermes wrote mcp__server__tool, an MCP tool's name does not say where the server's name ends.
    assert.deepEqual(mergeToolEvents(toolEvents).map(event => [event.name, event.mcpServer, event.id]), [
      ['terminal', null, toolId('call', 's1', 'call_a', second + 2, 0)],
      ['mcp_github_create_issue', null, toolId('call', 's1', 'call_b', second + 2, 0)],
      ['web_search', null, toolId('call', 'cron_job', 'call_c', second + 2, 0)],
    ].sort((a, b) => a[2].localeCompare(b[2])));
    assert.deepEqual(mergeActivityEvents(activityEvents).map(event => event.id), [said('s1', 1), said('s1', 9)]);
    assert.deepEqual([diagnostics.invalidRecords, diagnostics.invalidToolRecords, diagnostics.unsupportedLogFiles], [0, 0, 0]);
  }
});

test('Hermes keeps reading usage from a store whose messages table it cannot use', async t => {
  const root = await tree(t);
  // No messages table, one with other columns, a view by that name, and a table with neither calls nor text.
  const stores = { none: SESSIONS, other: `${SESSIONS}; CREATE TABLE messages (id INTEGER, body TEXT)`,
    view: `${SESSIONS}; CREATE VIEW messages AS SELECT 1 AS id, 's1' AS session_id, 'user' AS role, 'thanks' AS content, ${second} AS timestamp`,
    bare: `${SESSIONS}; CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, timestamp REAL)` };
  for (const [name, schema] of Object.entries(stores)) await store(join(root, name), [{ id: 's1' }], [], schema);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(Object.keys(stores).map(name => join(root, name)));
  assert.deepEqual([events.length, toolEvents, activityEvents], [4, [], []]);
  assert.deepEqual([diagnostics.files, diagnostics.unsupportedLogFiles, diagnostics.unreadableFiles, diagnostics.invalidRecords], [4, 0, 0, 0]);
});

// session_model_usage as Hermes creates it at schema version 34, and the first layout it shipped (no task, mode or bill).
const MODEL_USAGE = `CREATE TABLE session_model_usage (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  model TEXT NOT NULL, billing_provider TEXT NOT NULL DEFAULT '', billing_base_url TEXT NOT NULL DEFAULT '',
  billing_mode TEXT NOT NULL DEFAULT '', task TEXT NOT NULL DEFAULT '', api_call_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, estimated_cost_usd REAL NOT NULL DEFAULT 0,
  actual_cost_usd REAL NOT NULL DEFAULT 0, cost_status TEXT, cost_source TEXT, first_seen REAL, last_seen REAL,
  PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task))`;
const FIRST_MODEL_USAGE = `CREATE TABLE session_model_usage (session_id TEXT NOT NULL, model TEXT NOT NULL,
  billing_provider TEXT NOT NULL DEFAULT '', billing_base_url TEXT NOT NULL DEFAULT '', api_call_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, estimated_cost_usd REAL NOT NULL DEFAULT 0,
  first_seen REAL, last_seen REAL, PRIMARY KEY (session_id, model, billing_provider, billing_base_url))`;

// Sessions as in store(), then session_model_usage rows. Every row's endpoint is private.
async function usageStore(home, sessions, usage, table = MODEL_USAGE) {
  await store(home, sessions, [], `${STORE}; ${table}`);
  const db = new DatabaseSync(join(home, 'state.db'));
  db.exec('PRAGMA foreign_keys=OFF');
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('session_model_usage')").all().map(row => row.name));
  for (const given of usage) {
    const row = { billing_provider: 'openrouter', billing_base_url: `https://${privateText}.example/v1`, api_call_count: 1,
      first_seen: second, last_seen: second + 5, ...given };
    const names = Object.keys(row).filter(name => columns.has(name));
    db.prepare(`INSERT INTO session_model_usage (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map(name => row[name]));
  }
  db.close();
}
const counted = (input, output, cacheRead = 0, cacheWrite = 0) => ({ input, cacheRead, cacheWrite, output });
const sessionId = id => hash('hermes', ['session', id]);
// `model` is the model as Hermes wrote it.
const auxId = (session, task, model, index = 0) => hash('hermes', ['model-usage', session, task, model, index]);
// The rows a scan adds beside the session rows.
const added = (events, ...sessions) => events.filter(event => !sessions.some(id => event.id === sessionId(id)));

test('Hermes counts auxiliary calls the session totals leave out, each under its own model', async t => {
  const home = await tree(t);
  const main = { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 50, reasoning_tokens: 30 };
  await usageStore(home, [{ id: 's1', ...main, actual_cost_usd: 0.4 },
    // A placeholder record_auxiliary_usage wrote for a session it had not seen yet.
    { id: 'aux-only', source: 'unknown', input_tokens: 0, output_tokens: 0, started_at: second + 100 }], [
    // The main loop's rows add up to the session's totals.
    { session_id: 's1', model: 'gpt-5', ...main, input_tokens: 600, actual_cost_usd: 0.3 },
    { session_id: 's1', model: 'gpt-5.5', input_tokens: 400, first_seen: second + 1 },
    { session_id: 's1', model: 'google/gemini-2.5-flash', task: 'vision', input_tokens: 300, output_tokens: 20, reasoning_tokens: 25,
      estimated_cost_usd: 9, first_seen: second + 10, last_seen: second + 50 },
    // The same model and task over a second endpoint is another row.
    { session_id: 's1', model: 'gemini-2.5-flash', task: 'vision', billing_base_url: `http://${privateText}:8080`, input_tokens: 7,
      first_seen: second + 20 },
    { session_id: 's1', model: 'gpt-5-mini', task: 'title_generation', input_tokens: 80, output_tokens: 10, cache_write_tokens: 4,
      actual_cost_usd: 0.001, first_seen: null, last_seen: second + 30 },
    { session_id: 's1', model: 'unknown', task: 'compression', input_tokens: 5, first_seen: null, last_seen: null },
    { session_id: 'aux-only', model: 'gpt-5-mini', task: 'background_review', input_tokens: 70, output_tokens: 7, first_seen: second + 101 },
  ]);
  const { events, diagnostics } = await scan(home);
  // The session row is untouched.
  assert.deepEqual(events.filter(event => event.id === sessionId('s1')).map(shape), [['gpt-5', iso(second), counted(1000, 200, 50), 0.4]]);
  assert.deepEqual(added(events, 's1').map(event => [event.id, ...shape(event), event.sessionId]), [
    [auxId('aux-only', 'background_review', 'gpt-5-mini'), 'gpt-5-mini', iso(second + 101), counted(70, 7), undefined, hash('hermes', 'aux-only')],
    // With no first_seen the last_seen dates a row, and with neither the session's start.
    [auxId('s1', 'compression', 'unknown'), 'unknown', iso(second), counted(5, 0), undefined, hash('hermes', 's1')],
    [auxId('s1', 'title_generation', 'gpt-5-mini'), 'gpt-5-mini', iso(second + 30), counted(80, 10, 0, 4), 0.001, hash('hermes', 's1')],
    // Reasoning is a part of the output, as in the session row; the estimate is never a bill.
    [auxId('s1', 'vision', 'google/gemini-2.5-flash'), 'gemini-2.5-flash', iso(second + 10), counted(300, 25), undefined, hash('hermes', 's1')],
    [auxId('s1', 'vision', 'gemini-2.5-flash'), 'gemini-2.5-flash', iso(second + 20), counted(7, 0), undefined, hash('hermes', 's1')],
  ]);
  assert.ok(events.every(event => event.aggregate === true));
  // No endpoint is kept, not even as a model name.
  assert.doesNotMatch(JSON.stringify(events), /example|8080|openrouter|https?:/);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Hermes adds nothing for task rows already inside the session totals, and shares a smaller excess by size', async t => {
  const home = await tree(t);
  await usageStore(home, [
    // Voice turns run the main loop under the voice_chat route, so the totals hold them.
    { id: 'voice', input_tokens: 1200, output_tokens: 300 },
    { id: 'mixed', input_tokens: 1200, output_tokens: 300 },
  ], [
    { session_id: 'voice', model: 'gpt-5', input_tokens: 1000, output_tokens: 250 },
    { session_id: 'voice', model: 'gpt-4.1-nano', task: 'voice_chat', input_tokens: 200, output_tokens: 50, actual_cost_usd: 0.2 },
    // The same, plus a vision call the totals never saw: 100 input and 10 output beyond them.
    { session_id: 'mixed', model: 'gpt-5', input_tokens: 1000, output_tokens: 250 },
    { session_id: 'mixed', model: 'gpt-4.1-nano', task: 'voice_chat', input_tokens: 200, output_tokens: 50, actual_cost_usd: 0.2 },
    { session_id: 'mixed', model: 'gemini-2.5-flash', task: 'vision', input_tokens: 100, output_tokens: 10, first_seen: second + 9 },
  ]);
  const { events } = await scan(home);
  // Nothing says which task rows the totals hold, so the excess is shared in proportion to each row's own
  // count, and a bill for a whole row is not kept for a part of it.
  const extra = added(events, 'voice', 'mixed');
  assert.deepEqual(extra.map(event => [event.id, event.tokens, event.recordedUsd]), [
    [auxId('mixed', 'voice_chat', 'gpt-4.1-nano'), counted(66, 8), undefined],
    [auxId('mixed', 'vision', 'gemini-2.5-flash'), counted(34, 2), undefined],
  ]);
  assert.equal(extra.reduce((sum, event) => sum + total(event.tokens), 0), 110);
});

test('Hermes adds nothing when the usage table holds less than the session totals, and the rest when its main rows hold more', async t => {
  const home = await tree(t);
  await usageStore(home, [
    // Absolute updates of the totals are not split into the table.
    { id: 'short', input_tokens: 1000, output_tokens: 100 },
    // Totals an older gateway overwrote with a smaller figure.
    { id: 'overwritten', input_tokens: 100, output_tokens: 10 },
  ], [
    { session_id: 'short', model: 'gpt-5', input_tokens: 400, output_tokens: 40 },
    { session_id: 'short', model: 'gemini-2.5-flash', task: 'vision', input_tokens: 100, output_tokens: 10 },
    { session_id: 'overwritten', model: 'gpt-5', input_tokens: 400, output_tokens: 40 },
    { session_id: 'overwritten', model: 'gemini-2.5-flash', task: 'vision', input_tokens: 50, output_tokens: 5 },
    // A row whose session the store no longer lists has no totals to measure against.
    { session_id: 'gone', model: 'gemini-2.5-flash', task: 'vision', input_tokens: 50, output_tokens: 5 },
  ]);
  const { events, diagnostics } = await scan(home);
  assert.deepEqual(added(events, 'short', 'overwritten').map(event => [event.id, event.tokens]), [
    [auxId('overwritten', '', 'gpt-5'), counted(300, 30)],
    [auxId('overwritten', 'vision', 'gemini-2.5-flash'), counted(50, 5)],
  ]);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Hermes reads the first usage table layout, and a store without one', async t => {
  const root = await tree(t);
  const sessions = [{ id: 's1', input_tokens: 500, output_tokens: 50 }];
  // Schema 20 seeded the table from the totals; before schema 22 every row is the main loop.
  await usageStore(join(root, 'first'), sessions, [{ session_id: 's1', model: 'gpt-5', input_tokens: 500, output_tokens: 50 }], FIRST_MODEL_USAGE);
  await usageStore(join(root, 'none'), sessions, [], '');
  await usageStore(join(root, 'empty'), sessions, []);
  const { events, diagnostics } = await scan(['first', 'none', 'empty'].map(name => join(root, name)));
  assert.deepEqual(events.map(event => [event.id, event.tokens]), Array(3).fill([sessionId('s1'), counted(500, 50)]));
  assert.deepEqual([diagnostics.files, diagnostics.unsupportedLogFiles, diagnostics.invalidRecords], [3, 0, 0]);

  // Main rows beyond the totals still count in the first layout, which has no bill to keep.
  await usageStore(join(root, 'grown'), sessions, [{ session_id: 's1', model: 'gpt-5', input_tokens: 700, output_tokens: 50 }], FIRST_MODEL_USAGE);
  const grown = await scan(join(root, 'grown'));
  assert.deepEqual(grown.events.map(event => [event.id, event.tokens, event.recordedUsd]), [
    [sessionId('s1'), counted(500, 50), undefined], [auxId('s1', '', 'gpt-5'), counted(200, 0), undefined]]);
});

test('Hermes counts auxiliary usage once across profiles, snapshots and repeated scans', async t => {
  const home = join(await tree(t), '.hermes');
  const live = [
    { session_id: 's1', model: 'gpt-5', input_tokens: 1000, output_tokens: 100 },
    { session_id: 's1', model: 'gemini-2.5-flash', task: 'vision', input_tokens: 300, output_tokens: 30, first_seen: second + 10 },
    { session_id: 's1', model: 'gemini-2.5-flash', task: 'vision', billing_base_url: privateText, input_tokens: 20, first_seen: second + 40 },
    { session_id: 's1', model: 'gpt-5-mini', task: 'title_generation', input_tokens: 50, output_tokens: 5, first_seen: second + 30 },
  ];
  await usageStore(home, [{ id: 's1', input_tokens: 1000, output_tokens: 100 }], live);
  // A snapshot taken earlier, before the second endpoint and the title were used.
  await usageStore(join(home, 'state-snapshots', '20261120-101500'), [{ id: 's1', input_tokens: 400, output_tokens: 40 }], [
    { session_id: 's1', model: 'gpt-5', input_tokens: 400, output_tokens: 40 },
    { session_id: 's1', model: 'gemini-2.5-flash', task: 'vision', input_tokens: 100, output_tokens: 10, first_seen: second + 10 },
  ]);
  // A profile repair copied the session into another profile.
  await usageStore(join(home, 'profiles', 'coder'), [{ id: 's1', input_tokens: 1000, output_tokens: 100 }], live);
  const expected = [
    [sessionId('s1'), counted(1000, 100)],
    [auxId('s1', 'vision', 'gemini-2.5-flash'), counted(300, 30)],
    [auxId('s1', 'title_generation', 'gpt-5-mini'), counted(50, 5)],
    [auxId('s1', 'vision', 'gemini-2.5-flash', 1), counted(20, 0)],
  ];
  const first = await scan(home);
  assert.equal(first.diagnostics.files, 3);
  assert.deepEqual(mergeEvents(first.events).map(event => [event.id, event.tokens]), expected);
  const again = await scan([home, join(home, 'profiles', 'coder')]);
  assert.deepEqual(new Set(again.events.map(event => event.id)), new Set(first.events.map(event => event.id)));
  assert.deepEqual(mergeEvents(again.events, first.events).map(event => [event.id, event.tokens]), expected);
});

test('Hermes counts a branch and its source each with only their own auxiliary usage', async t => {
  const home = await tree(t);
  await usageStore(home, [
    { id: 'source', input_tokens: 100, output_tokens: 10, ended_at: second + 50, end_reason: 'branched' },
    // A /branch copies the transcript but starts with no usage of its own.
    { id: 'branch', parent_session_id: 'source', started_at: second + 60, input_tokens: 20, output_tokens: 2,
      model_config: { _branched_from: 'source' } },
  ], [
    { session_id: 'source', model: 'gpt-5', input_tokens: 100, output_tokens: 10 },
    { session_id: 'source', model: 'gemini-2.5-flash', task: 'vision', input_tokens: 30 },
    { session_id: 'branch', model: 'gpt-5', input_tokens: 20, output_tokens: 2, first_seen: second + 61 },
    { session_id: 'branch', model: 'gpt-5-mini', task: 'title_generation', input_tokens: 9, first_seen: second + 62 },
  ]);
  const { events } = await scan(home);
  assert.deepEqual(events.map(event => [event.id, event.sessionId, event.tokens]), [
    [sessionId('source'), hash('hermes', 'source'), counted(100, 10)],
    [sessionId('branch'), hash('hermes', 'branch'), counted(20, 2)],
    [auxId('branch', 'title_generation', 'gpt-5-mini'), hash('hermes', 'branch'), counted(9, 0)],
    [auxId('source', 'vision', 'gemini-2.5-flash'), hash('hermes', 'source'), counted(30, 0)],
  ]);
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

const PINNED_HERMES = {
  events: [
    '3f103b07dee7495680d79583cb0cf6f93a88ac4c86fe71cbd28cb36338da7404',
    '64c02352c69e1e87ee64c0609a3daff91142f80a98c472176a750678fbad8485',
    '8ebab135d56e5e3069a10335f7ecd026ebfeeaf838b5c75388d667ca4d461c74',
    'a3b459b8487613254f3e681a090bf52bb3365926d4da705a140e7e8f8dc4594c',
    'afc75444b509e0998ed8fa59d0b2ce85be21230babbe13e9a6d35373504ef141',
    'ddf2b64fb9b2822133bc1b2105881146133ce5fa5c9aaa86bef3d5dae6f0f25f',
    'e8477ee8f6655b4aa4a982a4c7fe8505a33362808a56751ee3e29b6b94d210b3',
    'ef91125fcfc48c7ae0336c97878f9827d097e3b342daa08fed09157ae7db5ff5'],
  tools: [
    'c15283db932d08a051d747760e563bad0840e60aa9ea834a2b119caed2e9e76a',
    'd8f35c9fc1224703325f657fb10112962a8f6170de526abec30192ea9d988531'],
  activities: [
    '4443ad12844e67723ee380c83388033896170e28f619513cea79d0147dc6a61e'],
};

test('Hermes gives its rows, tool calls and thank-yous the ids exports from this version on rely on', async t => {
  const root = await tree(t);
  await store(join(root, 'main'), [{ id: 's1', cache_read_tokens: 40, actual_cost_usd: 0.2 },
    // A start in milliseconds, and none at all.
    { id: 's2', started_at: second * 1000 }, { id: 's3', started_at: 0, ended_at: second + 60 }], [
    user('s1', 1, thanks),
    assistant('s1', 2, [call('call_a', 'terminal'), call('call_b', 'mcp__github__create_issue')], { call_a: 'u-a', call_b: 'u-b' }),
    result('s1', 3, 'call_a', 'terminal', 'u-a')]);
  // Output below the reasoning it holds.
  await stateDb(join(root, 'second'), [{ id: 'r1', input_tokens: 10, output_tokens: 20, reasoning_tokens: 50 }]);
  await store(join(root, 'second', 'profiles', 'work'), [{ id: 'p1' }], []);
  // Auxiliary calls beyond the session's totals, two of a task and model over two endpoints.
  await usageStore(join(root, 'third'), [{ id: 'a1', input_tokens: 100, output_tokens: 10 }], [
    { session_id: 'a1', model: 'gpt-5', input_tokens: 100, output_tokens: 10 },
    { session_id: 'a1', model: 'google/gemini-2.5-flash', task: 'vision', input_tokens: 30, first_seen: second + 10 },
    { session_id: 'a1', model: 'google/gemini-2.5-flash', task: 'vision', billing_base_url: `http://${privateText}:8080`, input_tokens: 7, first_seen: second + 20 }]);
  const scanned = await scan([join(root, 'main'), join(root, 'second'), join(root, 'third')]);
  pinned(scanned, PINNED_HERMES);
});

test('Hermes rows keep their ids as a session grows and its auxiliary calls are written', async t => {
  const messages = [user('s1', 1, thanks), assistant('s1', 2, [call('call_a', 'terminal')], { call_a: 'u-a' }), result('s1', 3, 'call_a', 'terminal', 'u-a'),
    user('s1', 4, 'thank you so much'), assistant('s1', 5, [call('call_b', 'mcp__github__create_issue')], { call_b: 'u-b' })];
  const vision = { session_id: 'a1', model: 'google/gemini-2.5-flash', task: 'vision', first_seen: second + 10 };
  const scanOf = async (step, totals, usage) => {
    const root = await tree(t);
    await store(join(root, 'main'), [{ id: 's1', input_tokens: 10 * step, output_tokens: step }], messages.slice(0, step));
    await usageStore(join(root, 'aux'), [{ id: 'a1', input_tokens: totals[0], output_tokens: totals[1] }],
      [{ session_id: 'a1', model: 'gpt-5', input_tokens: totals[0], output_tokens: totals[1] }, ...usage]);
    return scan([join(root, 'main'), join(root, 'aux')]);
  };
  const full = await scanOf(5, [300, 30], [{ ...vision, input_tokens: 50, output_tokens: 2 },
    { session_id: 'a1', model: 'gpt-5-mini', task: 'title_generation', input_tokens: 9, first_seen: second + 30 },
    { ...vision, billing_base_url: `http://${privateText}:8080`, input_tokens: 7, first_seen: second + 20 }]);
  grows(await scanOf(1, [100, 10], []), full);
  grows(await scanOf(3, [200, 20], [{ ...vision, input_tokens: 30 }]), full);
  grows(await scanOf(4, [250, 25], [{ ...vision, input_tokens: 40, output_tokens: 1 }, { session_id: 'a1', model: 'gpt-5-mini', task: 'title_generation', input_tokens: 9, first_seen: second + 30 }]), full);
});
