import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { claude, codexUsage, codexCount } from './helpers.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const claudeDir = join(root, 'claude');
  const codexDir = join(root, 'codex');
  await mkdir(claudeDir);
  await mkdir(codexDir);
  // answer types these lines on standard input; run types nothing and closes it.
  const answer = (input, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      input, encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: join(root, 'data') },
      cwd: root,
    });
    if (result.error) throw result.error;
    return result;
  };
  const run = (...args) => answer('', ...args);
  const flags = ['--year', '2026', '--timezone', 'UTC', '--claude-dir', claudeDir, '--codex-dir', codexDir];
  return { root, claudeDir, codexDir, run, answer, flags };
}

test('scan → privacy export → import twice → rescan preserves exact totals', async t => {
  const { root, claudeDir, codexDir, run, flags } = await workspace(t);
  const rows = [claude({ model: 'acme-private' }), claude({ model: 'acme-private' }),
    { type: 'user', message: { content: 'PRIVATE_USER_PROMPT' } }];
  await writeFile(join(claudeDir, 'session.jsonl'), `${rows.map(row => JSON.stringify(row)).join('\n')}\nNOT JSON PRIVATE_PROMPT\n`);
  const usage = codexUsage(1000, 400, 100);
  await writeFile(join(codexDir, 'session.jsonl'), [
    { type: 'session_meta', payload: { id: 'codex-session', cwd: '/company/internal' } },
    { type: 'turn_context', payload: { model: 'gpt-5-codex' } },
    codexCount(usage), codexCount(usage),
  ].map(row => JSON.stringify(row)).join('\n'));
  const before = run(...flags);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /1,670 TOKENS/);
  assert.match(before.stderr, /1 malformed/);
  assert.ok(!before.stderr.includes('PRIVATE_PROMPT'));

  const exported = run('export', 'stats.json', '--exclude-model', 'acme-*', ...flags);
  assert.equal(exported.status, 0, exported.stderr);
  const content = await readFile(join(root, 'stats.json'), 'utf8');
  assert.ok(!content.includes('acme-private'));
  assert.ok(!content.includes('PRIVATE'));
  assert.ok(!content.includes('/company'));
  const data = JSON.parse(content);
  assert.equal(data.events.length, 2);
  if (process.platform !== 'win32') assert.equal((await stat(join(root, 'stats.json'))).mode & 0o777, 0o600);
  assert.equal(run('export', 'stats.json', ...flags).status, 1, 'existing files must not be overwritten');

  const first = run('import', 'stats.json');
  const second = run('import', 'stats.json');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Imported 2 new/);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Imported 0 new/);
  const after = run(...flags);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /1,670 TOKENS/);
  assert.ok(!after.stdout.includes('acme-private'), 'an imported hidden name must remain hidden');
});

test('Copilot CLI default discovery, privacy export, reimport, and custom roots work', async t => {
  const { root, run, flags } = await workspace(t);
  const session = join(root, '.copilot', 'session-state', 'copilot-session');
  await mkdir(session, { recursive: true });
  const usage = { type: 'session.usage_record', timestamp: '2026-03-14T12:00:00Z',
    data: { usage: { model: 'internal-copilot', inputTokens: 19675, outputTokens: 298,
      cacheWriteTokens: 19672, cacheReadTokens: 0, reasoningTokens: 67 } } };
  await writeFile(join(session, 'events.jsonl'), `${JSON.stringify(usage)}\n${JSON.stringify(usage)}`);
  const output = run('export', 'copilot.json', '--no-models', ...flags);
  assert.equal(output.status, 0, output.stderr);
  const data = JSON.parse(await readFile(join(root, 'copilot.json'), 'utf8'));
  assert.equal(data.events.length, 1);
  assert.equal(data.events[0].agent, 'copilot-cli');
  assert.equal(data.events[0].model, 'a secret model');
  assert.equal(run('import', 'copilot.json').status, 0);
  assert.match(run(...flags).stdout, /19,973 TOKENS/);
  const custom = run('export', '--copilot-dir', join(root, '.copilot', 'session-state'), ...flags);
  assert.equal(custom.status, 0, custom.stderr);
  assert.equal(JSON.parse(custom.stdout).events.length, 1);
});

test('CLI wires custom Copilot SQLite index paths and keeps stdout valid JSON', async t => {
  const { root, run, flags } = await workspace(t);
  const path = join(root, 'my usage.db');
  const database = new DatabaseSync(path);
  try {
    database.exec(`CREATE TABLE assistant_usage_events (session_id TEXT, turn_index INTEGER, model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
      cache_write_tokens INTEGER, reasoning_tokens INTEGER, created_at TEXT)`);
    database.exec(`INSERT INTO assistant_usage_events VALUES (
      'db-session', 0, 'internal-model', 19675, 298, 0, 19672, 67, '2026-03-14 12:00:00')`);
  } finally { database.close(); }
  const output = run('export', '--copilot-db', path, '--no-models', ...flags);
  assert.equal(output.status, 0, output.stderr);
  const data = JSON.parse(output.stdout);
  assert.equal(data.events.length, 1);
  assert.equal(data.events[0].agent, 'copilot-cli');
  assert.equal(data.events[0].model, 'a secret model');
  assert.match(output.stderr, /SQLite usage for 1 sessions/);
  assert.ok(!output.stdout.includes('internal-model'));
});

test('config privacy, empty scans, help, and input errors work', async t => {
  const { root, claudeDir, run, flags } = await workspace(t);
  assert.equal(run('--help').status, 0);
  assert.match(run('--help').stdout, /No network calls/);
  assert.match(run(...flags).stdout, /No usage found/);
  assert.equal(run('--year', 'abc').status, 1);
  assert.equal(run('--timezone', 'invalid-zone').status, 1);
  assert.equal(run('import').status, 1);
  await writeFile(join(root, '.slopifyrc'), JSON.stringify({ models: false, timezone: 'UTC' }));
  await writeFile(join(claudeDir, 'one.jsonl'), JSON.stringify(claude({ model: 'internal-only' })));
  const result = run(...flags);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /a secret model/);
  assert.ok(!result.stdout.includes('internal-only'));
});

test('overlapping log roots scan each file once; invalid usage is skipped', async t => {
  const { claudeDir, run, flags } = await workspace(t);
  await writeFile(join(claudeDir, 'one.jsonl'), [claude(), claude({ id: 'bad', input_tokens: -5 })]
    .map(row => JSON.stringify(row)).join('\n'));
  const result = run('export', '--claude-dir', claudeDir, ...flags);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).events.length, 1);
  assert.match(result.stderr, /1 invalid usage/);
});

test('a file in the way is asked about before the scan, and saved over only on a yes', async t => {
  const { root, claudeDir, answer, flags } = await workspace(t);
  // A scan warns about this record, so no warning means nothing was scanned.
  await writeFile(join(claudeDir, 'one.jsonl'), JSON.stringify(claude({ id: 'bad', input_tokens: -5 })));
  await writeFile(join(root, 'work.json'), 'mine');
  await writeFile(join(root, 'card.svg'), 'mine');
  const question = name => `replace ${name}? [y]es, [n]o, [r]ename: \n`;
  // No, and nobody there to answer, both stop the run before any work.
  for (const args of [['export', 'work.json', ...flags], ['--share', 'card.svg', '--terminal', ...flags], ['demo', '--share', 'card.svg']]) {
    for (const typed of ['n\n', '']) {
      const result = answer(typed, ...args);
      assert.equal(result.status, 1, args[0]);
      assert.equal(result.stderr, `${question(args.includes('card.svg') ? 'card.svg' : 'work.json')}slopify-wrapped: Nothing was saved.\n`);
      assert.equal(result.stdout, '');
    }
  }
  assert.equal(await readFile(join(root, 'work.json'), 'utf8'), 'mine');
  assert.equal(await readFile(join(root, 'card.svg'), 'utf8'), 'mine');

  // Rename takes the name offered on an empty line, or another one; a card must stay an .svg.
  const beside = answer('what\nr\n\n', 'export', 'work.json', ...flags);
  assert.equal(beside.status, 0, beside.stderr);
  assert.ok(beside.stderr.startsWith(`${question('work.json')}${question('work.json')}new name: \n`), beside.stderr);
  assert.match(beside.stderr, /1 invalid usage/);
  assert.equal(JSON.parse(await readFile(join(root, 'work_2.json'), 'utf8')).events.length, 0);
  const card = answer('r\nnotes.txt\ncard.svg\nr\nmine.svg\n', 'demo', '--share', 'card.svg', '--terminal', '--no-animation');
  assert.equal(card.status, 0, card.stderr);
  assert.equal(card.stderr, `${question('card.svg')}new name: \nChoose a .svg filename for the share card. new name: \n${question('card.svg')}new name: \n`);
  assert.match(await readFile(join(root, 'mine.svg'), 'utf8'), /^<svg/);
  assert.equal(await readFile(join(root, 'card.svg'), 'utf8'), 'mine');

  const over = answer('y\n', 'export', 'work.json', ...flags);
  assert.equal(over.status, 0, over.stderr);
  assert.equal(JSON.parse(await readFile(join(root, 'work.json'), 'utf8')).events.length, 0);
});

test('import rejects content-bearing documents and does not store them', async t => {
  const { root, run } = await workspace(t);
  await writeFile(join(root, 'unsafe.json'), JSON.stringify({ schemaVersion: 4, events: [], toolEvents: [], activityEvents: [], conversations: 'PRIVATE' }));
  const result = run('import', 'unsafe.json');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid stats file/);
  assert.ok(!result.stderr.includes('PRIVATE'));
  await assert.rejects(stat(join(root, 'data', 'slopify-wrapped', 'imported.json')), { code: 'ENOENT' });
});

test('tool counts scan all three agents, export with privacy, and deduplicate across imports', async t => {
  const { root, claudeDir, codexDir, run, flags } = await workspace(t);
  const time = '2026-03-14T12:00:00Z';
  const content = [{ type: 'tool_use', id: 'claude-call', name: 'Bash', input: { command: 'PRIVATE_COMMAND' } }];
  const row = { type: 'assistant', sessionId: 'claude-session', timestamp: time, message: { content } };
  await writeFile(join(claudeDir, 'tools.jsonl'), [row, row].map(record => JSON.stringify(record)).join('\n'));
  await writeFile(join(codexDir, 'tools.jsonl'), JSON.stringify({ type: 'response_item', timestamp: time,
    payload: { type: 'function_call', call_id: 'codex-call', name: 'mcp__acme-private__search', arguments: 'PRIVATE_ARGS' } }));
  const session = join(root, '.copilot', 'session-state', 'copilot-session');
  await mkdir(session, { recursive: true });
  await writeFile(join(session, 'events.jsonl'), JSON.stringify({ type: 'tool.execution_start', timestamp: time,
    data: { toolCallId: 'copilot-call', toolName: 'grep_search', arguments: { pattern: 'PRIVATE_PATTERN' } } }));
  const first = run(...flags);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /3 RECORDED TOOL CALLS/);
  for (const agent of ['claude-code', 'codex', 'copilot-cli']) assert.ok(first.stdout.includes(agent));
  const output = run('export', 'tools.json', '--no-tools', ...flags);
  assert.equal(output.status, 0, output.stderr);
  const text = await readFile(join(root, 'tools.json'), 'utf8');
  const data = JSON.parse(text);
  assert.equal(data.toolEvents.length, 3);
  for (const forbidden of ['Bash', 'acme-private', 'grep_search', 'PRIVATE', 'arguments', 'command', 'claude-call']) {
    assert.ok(!text.includes(forbidden), forbidden);
  }
  assert.equal(run('import', 'tools.json').status, 0);
  assert.match(run('import', 'tools.json').stdout, /0 new tool calls/);
  const after = run(...flags);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /3 RECORDED TOOL CALLS/);
  assert.ok(!after.stdout.includes('acme-private'));
  assert.ok(!after.stdout.includes('grep_search'));
});

test('tool/MCP config and flags mask names; a usage-only import keeps its usage and an older format is refused', async t => {
  const { root, claudeDir, run, flags } = await workspace(t);
  const row = claude();
  row.message.content = [{ type: 'tool_use', id: 'one', name: 'mcp__acme-private__search' },
    { type: 'tool_use', id: 'two', name: 'Bash' }];
  await writeFile(join(claudeDir, 'tools.jsonl'), JSON.stringify(row));
  for (const option of [['--no-mcp'], ['--exclude-mcp', 'acme-*'], ['--exclude-tool', 'mcp__*']]) {
    const result = run('export', ...option, ...flags);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes('acme-private'));
    assert.equal(JSON.parse(result.stdout).toolEvents.length, 2);
  }
  await writeFile(join(root, '.slopifyrc'), JSON.stringify({ tools: false, mcp: false, excludeTools: ['B*'], excludeMcp: ['acme-*'] }));
  assert.ok(!run(...flags).stdout.includes('Bash'));
  const exportData = JSON.parse(run('export', ...flags).stdout);
  // Record ids changed after version 3, so its files would be counted beside
  // the same usage under new ids. They are refused, with what to do instead.
  for (const schemaVersion of [1, 3]) {
    await writeFile(join(root, 'old.json'), JSON.stringify({ ...exportData, schemaVersion }));
    const old = run('import', 'old.json');
    assert.equal(old.status, 1);
    assert.match(old.stderr, /made by an older slopify-wrapped.*Export it again/);
  }
  await writeFile(join(root, 'newer.json'), JSON.stringify({ ...exportData, schemaVersion: 5 }));
  assert.match(run('import', 'newer.json').stderr, /made by a newer slopify-wrapped/);
  await writeFile(join(root, 'broken.json'), JSON.stringify({ ...exportData, events: 'none' }));
  assert.match(run('import', 'broken.json').stderr, /expected a version 4 Slopify export/);
  await writeFile(join(root, 'usage.json'), JSON.stringify({ ...exportData, toolEvents: [] }));
  const imported = run('import', 'usage.json');
  assert.equal(imported.status, 0, imported.stderr);
  const stored = JSON.parse(await readFile(join(root, 'data', 'slopify-wrapped', 'imported.json'), 'utf8'));
  assert.equal(stored.schemaVersion, 4);
  assert.equal(stored.events.length, 1);
  assert.deepEqual(stored.toolEvents, []);
  assert.match(run(...flags).stdout, /570 TOKENS/);
  // Imports kept from an older version stop every command until they are reset.
  const importedPath = join(root, 'data', 'slopify-wrapped', 'imported.json');
  await writeFile(importedPath, JSON.stringify({ ...stored, schemaVersion: 3 }));
  for (const command of [flags, ['export', ...flags], ['import', 'usage.json']]) {
    const stopped = run(...command);
    assert.equal(stopped.status, 1);
    assert.match(stopped.stderr, /imported on this machine were made by an older slopify-wrapped.*reset --yes/);
  }
  assert.equal(run('reset', '--yes').status, 0);
  assert.match(run(...flags).stdout, /TOKENS/);
});
