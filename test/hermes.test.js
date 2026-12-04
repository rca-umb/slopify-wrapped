import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { hermesRoots, scanHermes } from '../src/extra-agents/hermes.js';
import { hash, mergeEvents, total } from '../src/core.js';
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
  assert.deepEqual(events.map(event => [event.agent, event.sessionId, event.id, event.machineId]), [
    ['hermes', hash('hermes', 's1'), hash('hermes', ['session', 's1']), 'local-machine'],
    ['hermes', hash('hermes', 's2'), hash('hermes', ['session', 's2']), 'local-machine'],
  ]);
  // The messages table is never read, so there are no tool calls or thank-yous.
  assert.deepEqual([toolEvents, activityEvents], [[], []]);
  assert.deepEqual(diagnostics, { files: 1, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 });
});

test('Hermes reasoning tokens are already inside the output and are not added again', async t => {
  const home = await tree(t);
  await stateDb(home, [
    { id: 's1', input_tokens: 1_000_000, output_tokens: 500_000, reasoning_tokens: 300_000 },
    // Reasoning alone, with nothing in the four buckets, is not usage.
    { id: 's2', reasoning_tokens: 300 },
  ]);
  const { events, diagnostics } = await scan(home);
  assert.deepEqual(events.map(event => event.tokens), [{ input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 500_000 }]);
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
    // A cost with no tokens beside it is not a usage record.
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

test('Hermes start times are seconds, and a row with no usable time is counted and skipped', async t => {
  const home = await tree(t);
  const usage = { input_tokens: 100, output_tokens: 50 };
  await stateDb(home, [
    { id: 'whole', ...usage, started_at: second },
    { id: 'fraction', ...usage, started_at: second + 0.5 },
    { id: 'numeric-text', ...usage, started_at: String(second + 2) },
    // Never milliseconds, however large: this is the year 2286.
    { id: 'far', ...usage, started_at: 10_000_000_000.125 },
    { id: 'text', ...usage, started_at: privateText },
    { id: 'missing', ...usage, started_at: null },
    { id: 'zero', ...usage, started_at: 0 },
    { id: 'negative', ...usage, started_at: -5 },
    { id: 'milliseconds', ...usage, started_at: second * 1000 },
    { id: 'beyond', ...usage, started_at: 1_000_000_000_001 },
    { id: 'infinite', ...usage, started_at: Infinity },
    // No usage: skipped without a diagnostic, whatever else is wrong with it.
    { id: 'empty', started_at: privateText },
  ]);
  const { events, diagnostics } = await scan(home);
  assert.deepEqual(events.map(event => event.timestamp).sort(),
    [iso(second), iso(second + 0.5), iso(second + 2), '2286-11-20T17:46:40.125Z']);
  assert.equal(diagnostics.invalidRecords, 7);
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
