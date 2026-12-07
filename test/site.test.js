import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderSite } from '../scripts/build.js';

test('the published site is current, offers the install line and loads nothing', async () => {
  const page = await renderSite();
  // The page embeds real posters, so a change to the cards means running node site/build.js again.
  const stored = (await readFile(new URL('../site/index.html', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  // Two long pages that differ are unreadable as a diff, so say where they part.
  const at = Array.from({ length: Math.max(page.length, stored.length) }).findIndex((_, index) => page[index] !== stored[index]);
  assert.equal(at, -1, `site/index.html is out of date at character ${at}: built ${JSON.stringify(page.slice(Math.max(0, at - 60), at + 60))}, stored ${JSON.stringify(stored.slice(Math.max(0, at - 60), at + 60))}`);
  assert.match(page, /<code id="command">npm install -g slopify-wrapped<\/code>/);
  assert.match(page, /href="https:\/\/github\.com\/rca-umb\/slopify-wrapped"/);
  assert.equal((page.match(/role="img" aria-label="Slopify Wrapped 2026 \/ /g) ?? []).length, 6);
  assert.match(page, /demo · synthetic data, not real usage/);
  assert.doesNotMatch(page, /<img|<iframe|<object|<embed|\ssrc=|@import|url\((?!#)|fetch\(|import\(|XMLHttpRequest|WebSocket|sendBeacon/i);
  assert.deepEqual([...page.matchAll(/<link[^>]+>/g)].map(match => /href="([a-z]+):/.exec(match[0])[1]), ['data']);
  assert.equal((page.match(/<script>/g) ?? []).length, 1);
  // Without the script the hero's heat is worked out over all its blobs can reach, which takes in the whole hero.
  const [x, y, width, height] = /<filter id="heat-site" filterUnits="userSpaceOnUse" x="(-?\d+)" y="(-?\d+)" width="(\d+)" height="(\d+)"/.exec(page).slice(1).map(Number);
  assert.ok(x < -88 && y < -88 && x + width > 1288 && y + height > 708, 'the hero heat region misses part of the hero');
});
