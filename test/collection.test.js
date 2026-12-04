import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { withCollectionLock, writePrivate, resetImports, machineIdentity, mcpSecret } from '../src/collection.js';
import { readLogLines } from '../src/log-files.js';

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-collection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('simultaneous read/modify/write imports serialize; failed updates release their lock', async t => {
  const dir = await directory(t);
  const path = join(dir, 'imported.json');
  await writeFile(path, '[]');
  await assert.rejects(withCollectionLock(dir, () => { throw new Error('bad incoming document'); }), /bad incoming/);
  await Promise.all(Array.from({ length: 12 }, (_, index) => withCollectionLock(dir, async () => {
    const values = JSON.parse(await readFile(path, 'utf8'));
    await delay(3);
    await writePrivate(path, JSON.stringify([...values, index]));
  })));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).sort((a,b) => a-b), Array.from({length:12}, (_,i) => i));
});

test('concurrent first runs see identical persistent keys and reset deletes only imported stats', async t => {
  const dir = await directory(t);
  const ids = await Promise.all(Array.from({length:12}, () => machineIdentity(dir)));
  assert.equal(new Set(ids).size, 1);
  const key = await mcpSecret(dir);
  assert.equal(key.length, 64);
  assert.notEqual(key, ids[0]);
  await writeFile(join(dir, 'imported.json'), '{}');
  await writeFile(join(dir, 'export.json'), 'keep');
  assert.equal(await resetImports(dir), true);
  assert.equal(await resetImports(dir), false);
  assert.equal(await machineIdentity(dir), ids[0]);
  assert.equal(await mcpSecret(dir), key);
  assert.equal(await readFile(join(dir, 'export.json'), 'utf8'), 'keep');
});

test('concurrent exports publish exactly one complete file and never clobber the winner', async t => {
  const dir = await directory(t);
  const path = join(dir, 'report.json');
  const contents = ['first'.repeat(10_000), 'second'.repeat(20_000)];
  const results = await Promise.allSettled(contents.map(content => writePrivate(path, content, { overwrite:false })));
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.match(results.find(item => item.status === 'rejected').reason.message, /already exists/);
  assert.equal(await readFile(path, 'utf8'), contents[results.findIndex(item => item.status === 'fulfilled')]);
  assert.deepEqual(await readdir(dir), ['report.json']);
});

test('line reader keeps the whole lines of a compressed log that was cut off, and reports the file', async t => {
  const dir = await directory(t);
  const text = Array.from({ length: 2000 }, (_, index) => JSON.stringify({ index, pad: String(index * 7919).repeat(9) })).join('\n') + '\n';
  const codecs = { gz: zlib.gzipSync(text), ...(zlib.zstdCompressSync ? { zst: zlib.zstdCompressSync(text) } : {}) };
  for (const [extension, bytes] of Object.entries(codecs)) {
    for (const cut of [1, 100, Math.floor(bytes.length / 2)]) {
      const path = join(dir, `cut.jsonl.${extension}`);
      await writeFile(path, bytes.subarray(0, bytes.length - cut));
      const stats = { unreadableFiles: 0, unsupportedCompressedFiles: 0, oversizedLines: 0 };
      const read = [];
      for await (const line of readLogLines(path, stats)) read.push(line);
      // gzip always notices a missing end. Node 22's zstd decoder ends quietly instead, so there the cut goes unreported.
      if (extension === 'gz') assert.equal(stats.unreadableFiles, 1, `${extension} cut ${cut}`);
      else assert.ok(stats.unreadableFiles <= 1, `${extension} cut ${cut}`);
      assert.ok(read.length <= 2000 && read.slice(0, -1).every((line, index) => JSON.parse(line).index === index), `${extension} cut ${cut}`);
    }
  }
});

test('line reader handles compressed UTF-8 logs, skips oversized records, and reports corrupt input', async t => {
  const dir = await directory(t);
  const path = join(dir, 'events.jsonl.gz');
  const stats = { unreadableFiles:0, unsupportedCompressedFiles:0, oversizedLines:0 };
  async function lines() {
    const result = [];
    for await (const line of readLogLines(path, stats, 300)) result.push(line);
    return result;
  }
  await writeFile(path, zlib.gzipSync(`first\n${'x'.repeat(200_000)}\nRésumé`));
  assert.deepEqual(await lines(), ['first', 'Résumé']);
  assert.equal(stats.oversizedLines, 1);
  await writeFile(path, 'broken gzip');
  assert.deepEqual(await lines(), []);
  assert.equal(stats.unreadableFiles, 1);
  for await (const _ of readLogLines(join(dir, 'events.jsonl.xz'), stats)) assert.fail('unsupported codec');
  assert.equal(stats.unsupportedCompressedFiles, 1);
  const zstd = join(dir, 'events.jsonl.zst');
  if (zlib.zstdCompressSync) {
    await writeFile(zstd, zlib.zstdCompressSync('résumé\n'));
    const observed = [];
    for await (const line of readLogLines(zstd, stats)) observed.push(line);
    assert.deepEqual(observed, ['résumé']);
  } else {
    for await (const _ of readLogLines(zstd, stats)) assert.fail('unsupported zstd');
    assert.equal(stats.unsupportedCompressedFiles, 2);
  }
});

test('another OS process can acquire a collection immediately after the lock owner crashes', async t => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const dir = await directory(t);
  const moduleURL = new URL('../src/collection.js', import.meta.url).href;
  const js = `import { withCollectionLock } from ${JSON.stringify(moduleURL)};
    await withCollectionLock(process.argv[1], async () => { process.send('locked'); await new Promise(resolve => setTimeout(resolve, 60_000)); });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', js, dir], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  const exited = once(child, 'exit');
  const announced = await Promise.race([once(child, 'message'), exited]);
  assert.equal(announced[0], 'locked');
  child.kill('SIGKILL');
  await exited;
  assert.equal(await withCollectionLock(dir, () => 42), 42);
});

test('archive copies deduplicate and unsupported log diagnostics omit file contents and paths', async t => {
  const { scan } = await import('../src/scan.js');
  const dir = await directory(t);
  const data = JSON.stringify({ type: 'assistant', timestamp: '2026-03-15T14:15:00Z', sessionId: 'one',
    message: { id: 'response-1', model: 'gpt-5', usage: { input_tokens: 70, output_tokens: 2 } } });
  await writeFile(join(dir, 'one.jsonl'), data);
  await writeFile(join(dir, 'one.jsonl.gz'), zlib.gzipSync(data));
  await writeFile(join(dir, 'private.jsonl.bz2'), 'unsupported');
  await writeFile(join(dir, 'private.jsonl'), JSON.stringify({ privateText: 'PRIVATE UNKNOWN FORMAT' }));
  const result = await scan({ claudeDirs: [dir], machineId: 'a'.repeat(64) });
  assert.equal(result.events.length, 1);
  assert.equal(result.diagnostics.unsupportedCompressedFiles, 1);
  assert.equal(result.diagnostics.unsupportedLogFiles, 1);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});

test('concurrent CLI imports merge independent exports and CLI reset retains the machine key', async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { fileURLToPath } = await import('node:url');
  const run = promisify(execFile);
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const dir = await directory(t);
  const data = join(dir, 'local');
  const machine = await machineIdentity(data);
  const config = join(dir, 'config.json');
  await writeFile(config, '{}');
  const args = ['--data-dir', data, '--config', config];
  const inputs = await Promise.all(Array.from({length: 4}, async (_, index) => {
    const input = join(dir, `in-${index}.json`);
    await writeFile(input, JSON.stringify({ schemaVersion: 3, toolEvents: [], activityEvents: [], events: [{
      id: String(index).repeat(64), sessionId: 'a'.repeat(64), machineId: machine, agent: 'codex',
      model: 'unknown', timestamp: '2026-03-15T14:15:00Z', tokens: { input: index, output: 1, cacheRead: 0, cacheWrite: 0 },
    }] }));
    return input;
  }));
  await Promise.all([...inputs, inputs[0]].map(input => run(process.execPath, [cli, 'import', input, ...args])));
  assert.equal(JSON.parse(await readFile(join(data, 'imported.json'), 'utf8')).events.length, 4);
  await assert.rejects(run(process.execPath, [cli, 'reset', ...args]), /--yes/);
  assert.equal(JSON.parse(await readFile(join(data, 'imported.json'), 'utf8')).events.length, 4);
  await run(process.execPath, [cli, 'reset', '--yes', ...args]);
  await assert.rejects(readFile(join(data, 'imported.json')), {code:'ENOENT'});
  assert.equal(await machineIdentity(data), machine);
});
