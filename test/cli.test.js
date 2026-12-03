import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claude, codexUsage, codexCount } from './helpers.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const claudeDir = join(root, 'claude');
  const codexDir = join(root, 'codex');
  await mkdir(claudeDir);
  await mkdir(codexDir);
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8', env: { ...process.env, HOME: root, XDG_DATA_HOME: join(root, 'data') },
      cwd: root,
    });
    if (result.error) throw result.error;
    return result;
  };
  const flags = ['--year', '2026', '--timezone', 'UTC', '--claude-dir', claudeDir, '--codex-dir', codexDir];
  return { root, claudeDir, codexDir, run, flags };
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
  assert.equal((await stat(join(root, 'stats.json'))).mode & 0o777, 0o600);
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

test('stdout export is valid JSON, with diagnostics kept on stderr', async t => {
  const { claudeDir, run, flags } = await workspace(t);
  await writeFile(join(claudeDir, 'one.jsonl'), `${JSON.stringify(claude())}\n{unfinished`);
  const output = run('export', '--no-models', ...flags);
  assert.equal(output.status, 0, output.stderr);
  assert.equal(JSON.parse(output.stdout).events[0].model, 'a secret model');
  assert.match(output.stderr, /malformed/);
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

test('import rejects content-bearing documents and does not store them', async t => {
  const { root, run } = await workspace(t);
  await writeFile(join(root, 'unsafe.json'), JSON.stringify({ schemaVersion: 1, events: [], conversations: 'PRIVATE' }));
  const result = run('import', 'unsafe.json');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid stats file/);
  assert.ok(!result.stderr.includes('PRIVATE'));
  await assert.rejects(stat(join(root, 'data', 'slopify-wrapped', 'imported.json')), { code: 'ENOENT' });
});
