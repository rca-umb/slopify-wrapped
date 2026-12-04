import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));

// The README says nothing is sent anywhere. A change that breaks that fails here first.
test('no source file can reach the network: only the local page server and the browser launcher', async () => {
  const reach = /fetch\(|node:(?:https?|net|tls|dgram|dns|child_process)|WebSocket/;
  const found = [];
  for (const name of (await readdir(new URL('src/', root), { recursive: true })).filter(name => name.endsWith('.js')).sort()) {
    for (const line of (await readFile(new URL(`src/${name}`, root), 'utf8')).split('\n')) if (reach.test(line)) found.push(`${name}: ${line.trim()}`);
  }
  assert.deepEqual(found, ["web.js: import { createServer } from 'node:http';", "web.js: import { spawn } from 'node:child_process';"]);
  assert.match(await readFile(new URL('src/web.js', root), 'utf8'), /server\.listen\(port, '127\.0\.0\.1'/);
});

// One name everywhere: what npx runs and what a global install adds are the same command.
test('the installed command carries the package name', () => {
  assert.deepEqual(manifest.bin, { [manifest.name]: 'src/cli.js' });
});

test('the package installs nothing else and runs nothing on install', () => {
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies']) assert.equal(manifest[field], undefined, field);
  for (const script of ['preinstall', 'install', 'postinstall', 'prepare']) assert.equal(manifest.scripts[script], undefined, script);
  assert.equal(manifest.license, 'MIT');
  assert.notEqual(manifest.private, true);
});
