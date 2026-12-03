import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { summarize } from '../src/core.js';
import { buildRecap } from '../src/recap.js';
import { CARD_KINDS, renderShareCard } from '../src/share-card.js';
import { render, reveal } from '../src/terminal.js';

const demo = JSON.parse(await readFile(new URL('../examples/demo.json', import.meta.url), 'utf8'));
const stats = summarize(demo.events, { year: 2026, timezone: 'UTC', toolEvents: demo.toolEvents });

test('the same exclusions cover every output, including catalog-derived names', () => {
  const options = { year: 2026, timezone: 'UTC', privacy: { models: false, tools: false, mcp: false } };
  const hidden = buildRecap(demo, options);
  const names = [...demo.events.map(event => event.model), ...demo.toolEvents.map(event => event.name)];
  const output = [render(hidden), ...CARD_KINDS.map(kind => renderShareCard(hidden, kind))].join('\n');
  for (const name of names) assert.equal(output.includes(name), false, name);
  assert.match(output, /a secret model/);
  assert.equal(hidden.totalTokens, stats.totalTokens);
  assert.equal(hidden.toolCalls, stats.toolCalls);
  assert.equal(hidden.mcpServersMax, 1);
});

// A share image must not expose extra information even if the internal summary grows new fields.
test('final poster exposes only the first three agents, first five models, year and token total', () => {
  const summary = { ...stats, agents: Array.from({ length: 4 }, (_, i) => ({ name: `Agent${i}`, tokens: 40 - i })),
    models: Array.from({ length: 6 }, (_, i) => ({ name: `Model${i}`, tokens: 60 - i })),
    tools: [{ name: 'PRIVATE_TOOL' }], history: { earlyAdopter: { model: 'PRIVATE_HISTORY_MODEL' } },
    activity: { permissionModes: [{ mode: 'PRIVATE_MODE' }] }, unknown: '/secret/home' };
  const image = renderShareCard(summary);
  assert.match(image, /Agent2/);
  assert.match(image, /Model4/);
  assert.doesNotMatch(image, /Agent3|Model5|PRIVATE|\/secret\/home/);
  assert.match(image, new RegExp(summary.totalTokens.toLocaleString('en-US')));
});

test('all image templates keep labels as text and require no network or scripts', () => {
  const unsafe = '<script>alert(1)</script>';
  const summary = { ...stats, models: [{ name: unsafe }], weekendModel: { name: unsafe },
    pricing: { knownUsd: 0.003, pricedEvents: 1, unpricedEvents: 1, mostExpensiveDay: { date: '2026-12-03', usd: 0.003 } },
    activity: { gratitudeTurns: 2, pricedGratitudeTurns: 1, gratitudeUsd: .003, permissionModes: [] } };
  for (const kind of CARD_KINDS) {
    const svg = renderShareCard(summary, kind);
    assert.match(svg, /<svg[^>]+role="img"/);
    assert.doesNotMatch(svg, /<script|href\s*=|<foreignObject|@import|data:image/i);
  }
  assert.match(renderShareCard(summary, 'weekend'), /&lt;script&gt;/);
  assert.match(renderShareCard(summary, 'expensive-day'), /&lt;\$0\.01/);
  assert.match(renderShareCard(summary, 'gratitude'), /1 of 2 recorded turns/);
  assert.throws(() => renderShareCard(summary, 'toString'), /Unknown card/);
});

test('unpriced records and empty activity do not produce misleading cost estimates', () => {
  const summary = { ...stats, pricing: { knownUsd: 0, pricedEvents: 0, unpricedEvents: stats.events, mostExpensiveDay: null },
    activity: { gratitudeTurns: 3, pricedGratitudeTurns: 0, gratitudeUsd: 0, permissionModes: [] } };
  const day = renderShareCard(summary, 'expensive-day');
  const thanks = renderShareCard(summary, 'gratitude');
  assert.match(day, /Unavailable/);
  assert.match(thanks, /Unavailable/);
  assert.doesNotMatch(day + thanks + render(summary), /\$0\.00/);
});

test('model history cards show observed dates and both launch-week totals', () => {
  const history = {
    earlyAdopter: { model: 'new-model', days: 1, date: '2026-04-02' },
    legacyModel: { model: 'previous-model', successor: 'next-model', days: 30, date: '2026-05-01' },
    launchWeek: { model: 'new-model', tokens: 15000, priorWeekTokens: 12000 },
  };
  const early = renderShareCard({ ...stats, history }, 'early-adopter');
  const legacy = renderShareCard({ ...stats, history }, 'legacy-model');
  assert.match(early, />1 day</);
  assert.match(early, /new-model \/ 2026-04-02/);
  assert.match(early, /15,000 \/ 12,000 tokens/);
  assert.match(legacy, /30 days/);
  assert.match(legacy, /previous-model \/ 2026-05-01/);
  assert.match(legacy, />next-model</);
  for (const kind of ['early-adopter', 'legacy-model']) {
    const hidden = renderShareCard({ ...stats, history: {} }, kind);
    assert.match(hidden, /No eligible model history/);
    assert.doesNotMatch(hidden, /new-model|next-model|undefined|NaN/);
  }
});

test('piped reveal is identical to plain text and never emits terminal control codes', async () => {
  let contents = '';
  await reveal(stats, { output: { isTTY: false, write(value) { contents += value; } } });
  assert.equal(contents, render(stats));
  assert.doesNotMatch(contents, /\x1b/);
});
