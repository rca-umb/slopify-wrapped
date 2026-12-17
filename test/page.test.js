import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildRecap } from '../src/recap.js';
import { renderPage } from '../src/page.js';
import { buildStory, modelLabel } from '../src/story.js';
import { serve } from '../src/web.js';

const demo = JSON.parse(await readFile(new URL('../examples/demo.json', import.meta.url), 'utf8'));
const options = { year: 2026, timezone: 'UTC', privacy: {} };
const recap = buildRecap(demo, options);

function get(url, { method = 'GET', host } = {}) {
  return new Promise((resolve, reject) => {
    const call = request(url, { method, ...(host ? { headers: { Host: host } } : {}) }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    call.on('error', reject);
    call.end();
  });
}

test('the page is one self-contained document with a screen, a share and a save button per card', () => {
  const page = renderPage(recap);
  const story = buildStory(recap);
  assert.equal(story.at(0).id, 'intro');
  assert.equal(story.at(-1).id, 'summary');
  assert.equal((page.match(/<section class="slide"/g) ?? []).length, story.length);
  assert.equal((page.match(/<button[^>]*>Share<\/button>/g) ?? []).length, story.length);
  assert.equal((page.match(/<button[^>]*>Save image<\/button>/g) ?? []).length, story.length);
  for (const { id } of story) assert.ok(page.includes(`data-id="${id}"`), id);
  // Nothing is fetched: no links, sources, imports or addresses other than the SVG namespace.
  assert.doesNotMatch(page, /<link|<img|<iframe|<object|<embed|\s(?:src|href|action)=["']|@import|XMLHttpRequest|WebSocket|sendBeacon/i);
  // The only url() a poster may hold points at its own filter or gradient.
  assert.doesNotMatch(page, /url\((?!#)|fetch\(|import\(/);
  assert.deepEqual([...new Set(page.match(/https?:\/\/[^"'\s<)]+/g))], ['http://www.w3.org/2000/svg']);
  assert.doesNotMatch(page, /DEMO/);
  assert.match(renderPage(recap, { demo: true }), /DEMO · SYNTHETIC DATA[\s\S]*demo · synthetic data, not real usage/);
  // Share posts a line with the image: where to make one, and a tag to find it by. A demo does not pass as someone's year.
  assert.match(page, /<body data-year="2026" data-share="My AI coding year, wrapped\. Make yours: slopifywrapped\.dev #SlopifyWrapped">/);
  assert.match(renderPage(recap, { demo: true }), /data-share="A demo of Slopify Wrapped: [^"]*Make yours: slopifywrapped\.dev #SlopifyWrapped"/);
  assert.match(page, /text: document\.body\.dataset\.share/);
});

test('the page shows hidden names as hidden and never carries markup from a label', () => {
  const hidden = renderPage(buildRecap(demo, { ...options, privacy: { models: false, tools: false, mcp: false } }));
  const labels = new Set([...hidden.matchAll(/>([^<>]+)</g)].map(match => match[1].trim()));
  for (const name of [...demo.events.map(event => event.model), ...demo.toolEvents.map(event => event.name)]) {
    assert.equal(labels.has(name) || labels.has(modelLabel(name)), false, name);
    if (name.length > 6) assert.equal(hidden.includes(name), false, name);
  }
  assert.match(hidden, /a secret model/);
  const unsafe = '</text><script>alert(1)</script>"onload="x';
  const page = renderPage({ ...recap, models: [{ name: unsafe, tokens: 9 }], agents: [{ name: unsafe, tokens: 9 }], tools: [{ name: unsafe, calls: 1 }] });
  assert.equal((page.match(/<script>/g) ?? []).length, 1);
  assert.doesNotMatch(page, /"onload="/);
  assert.match(page, /&lt;\/text&gt;&lt;script&gt;/);
});

test('the local page answers only this machine, at its unguessable address, and loads nothing else', async t => {
  const { url, close } = await serve('<!doctype html><title>stats</title>');
  t.after(close);
  const { port, pathname } = new URL(url);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}\/$/);
  const page = await get(url);
  assert.equal(page.status, 200);
  assert.equal(page.body, '<!doctype html><title>stats</title>');
  assert.match(page.headers['content-security-policy'], /^default-src 'none';/);
  assert.doesNotMatch(page.headers['content-security-policy'], /https?:|\*|connect-src/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal((await get(`http://localhost:${port}${pathname}`, { host: `localhost:${port}` })).status, 200);
  for (const path of ['/', '/favicon.ico', `${pathname}x`, `/${'0'.repeat(32)}/`]) {
    const miss = await get(`http://127.0.0.1:${port}${path}`);
    assert.equal(miss.status, 404, path);
    assert.doesNotMatch(miss.body, /stats/);
  }
  // A web page that resolves its own name to this machine is still a stranger.
  assert.equal((await get(url, { host: `attacker.example:${port}` })).status, 403);
  assert.equal((await get(url, { method: 'POST' })).status, 405);
  await assert.rejects(serve('x', { port: Number(port) }), /already in use/);
});

test('the CLI serves the demo page until interrupted, and prints text when asked or piped', async () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'demo', '--no-open'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = /http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}\//.exec(output);
      if (match) resolve(match[0]);
    });
    child.once('exit', () => reject(new Error(`exited early: ${output}`)));
  });
  const page = await get(url);
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>Slopify Wrapped 2026<\/title>/);
  assert.match(page.body, /DEMO · SYNTHETIC DATA/);
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGINT');
  // Windows has no signals: there, kill ends the process outright and it reports no exit code.
  assert.equal(await exited, process.platform === 'win32' ? null : 0);
  await assert.rejects(get(url));

  const text = spawn(process.execPath, [cli, 'demo', '--terminal', '--no-animation'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let printed = '';
  text.stdout.on('data', chunk => { printed += chunk; });
  assert.equal(await new Promise(resolve => text.once('exit', resolve)), 0);
  assert.match(printed, /YOUR 2026 WRAPPED/);
  assert.doesNotMatch(printed, /http:/);
});
