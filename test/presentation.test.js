import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { summarize } from '../src/core.js';
import { buildRecap } from '../src/recap.js';
import { CARD_KINDS, heatField, renderShareCard } from '../src/share-card.js';
import { agentLabel, buildStory, compact, modelLabel } from '../src/story.js';
import { reveal } from '../src/terminal.js';

const demo = JSON.parse(await readFile(new URL('../examples/demo.json', import.meta.url), 'utf8'));
const stats = summarize(demo.events, { year: 2026, timezone: 'UTC', toolEvents: demo.toolEvents });

// The recap as it is printed to a pipe.
async function printed(summary) {
  let text = '';
  await reveal(summary, { output: { isTTY: false, write(value) { text += value; } } });
  return text;
}

test('the same exclusions cover every output, including catalog-derived names', async () => {
  const options = { year: 2026, timezone: 'UTC', privacy: { models: false, tools: false, mcp: false } };
  const hidden = buildRecap(demo, options);
  const names = [...demo.events.map(event => event.model), ...demo.toolEvents.map(event => event.name)];
  const story = buildStory(hidden).map(slide => renderShareCard(hidden, slide.id));
  assert.ok(story.length > 8);
  const text = await printed(hidden);
  const output = [text, ...story].join('\n');
  // A name is a whole label, on a line or in a text node of its own; "edit" inside "edits" is not one.
  const labels = new Set([...text.split(/\n| · |\s{2,}/), ...story.join('').matchAll(/>([^<>]+)</g)].flat().map(label => String(label).trim()));
  for (const name of names) {
    assert.equal(labels.has(name) || labels.has(modelLabel(name)), false, name);
    if (name.length > 6) assert.equal(output.includes(name), false, name);
  }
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

// The words on a card, whatever lines they were wrapped onto.
const words = svg => [...svg.matchAll(/>([^<>]+)<\/text>/g)].map(match => match[1]).join(' ');

test('every poster keeps labels as text and needs no network, script or font file', () => {
  const unsafe = '<script>alert("1")</script>';
  const summary = { ...stats, models: [{ name: unsafe, tokens: 5 }], weekendModel: { name: unsafe },
    tools: [{ name: unsafe, calls: 3 }], mcpServers: 1, mcpServersMax: 1, mcpServerCalls: [{ name: unsafe, calls: 3 }],
    pricing: { knownUsd: 0.003, recordedUsd: 0, pricedEvents: 1, unpricedEvents: 1, mostExpensiveDay: { date: '2026-12-03', usd: 0.003 } },
    activity: { gratitudeTurns: 2, pleaseTurns: 0, politeSessions: 1, politeAgents: [{ name: unsafe, turns: 2 }], handsOffSessions: 0,
      swearTurns: 3, swearSessions: 1, swearAgents: [{ name: unsafe, turns: 3 }], permissionModes: [{ mode: 'default', sessions: 1 }] },
    history: { earlyAdopter: { model: unsafe, days: 1, date: '2026-04-02' },
      legacyModel: { model: unsafe, successor: 'next-model', days: 30, date: '2026-05-01' },
      launchWeek: { model: unsafe, tokens: 15000, priorWeekTokens: 12000 } } };
  const story = buildStory(summary).map(slide => slide.id);
  assert.deepEqual([...story].sort(), [...CARD_KINDS].sort());
  for (const kind of CARD_KINDS) {
    const svg = renderShareCard(summary, kind);
    assert.match(svg, /<svg[^>]+width="1080" height="1920"[^>]+role="img"/);
    assert.doesNotMatch(svg, /<script|href\s*=|<foreignObject|@import|data:image|url\((?!#)|<image|<style/i);
    assert.doesNotMatch(svg, /undefined|NaN|null/);
    // A saved card is XML, where a tag that sets one attribute twice makes the whole file unreadable.
    for (const [tag] of svg.matchAll(/<[a-zA-Z][^>]*>/g)) {
      const names = [...tag.matchAll(/\s([\w:-]+)=/g)].map(match => match[1]);
      assert.equal(new Set(names).size, names.length, `${kind}: ${tag.slice(0, 80)}`);
    }
  }
  assert.match(renderShareCard(summary, 'weekend'), /&lt;script&gt;/);
  // The cost card carries the most expensive day, and owns up to what it could not price.
  const cost = words(renderShareCard(summary, 'cost'));
  assert.match(cost, /Most expensive day December 3 · &lt;\$0\.01/);
  assert.match(cost, /Left out, no public price 50% of requests/);
  assert.doesNotMatch(cost, /cost records|list prices|Usage records/i);
  assert.throws(() => renderShareCard(summary, 'expensive-day'), /Unknown card/);
  const mcp = words(renderShareCard(summary, 'mcp'));
  assert.match(mcp, /MCP server plugged into your agents, called 2 times\./);
  assert.match(mcp, /&lt;script&gt;alert\("1"\)&lt;\/script&gt; 3/);
  const polite = renderShareCard(summary, 'polite');
  assert.match(polite, /How polite!/);
  assert.match(polite, /data-count="2"[^>]*data-final="2">2<\/text>/);
  assert.match(polite, />times you said</);
  assert.match(polite, /&lt;script&gt;alert\("1"\)&lt;\/script&gt; · 2/);
  assert.doesNotMatch(polite, /\$/);
  assert.match(renderShareCard(summary, 'permissions'), />Never</);
  assert.throws(() => renderShareCard(summary, 'toString'), /Unknown card/);
});

test('a card with nothing to show is refused rather than drawn empty', async () => {
  const summary = { ...stats, pricing: { knownUsd: 0, recordedUsd: 0, pricedEvents: 0, unpricedEvents: stats.events, mostExpensiveDay: null },
    activity: { gratitudeTurns: 0, pleaseTurns: 0, politeSessions: 0, politeAgents: [], permissionModes: [] }, history: {} };
  const kinds = buildStory(summary).map(slide => slide.id);
  for (const kind of ['cost', 'polite', 'rude', 'early-adopter', 'legacy-model', 'permissions']) {
    assert.ok(!kinds.includes(kind), kind);
    assert.throws(() => renderShareCard(summary, kind), /nothing to put on it/);
  }
  assert.doesNotMatch(await printed(summary), /\$0\.00|POLITE|RUDE/);
  const thanked = { ...summary, activity: { gratitudeTurns: 1, pleaseTurns: 0, politeSessions: 1, politeAgents: [{ name: 'codex', turns: 1 }], permissionModes: [] } };
  assert.match(await printed(thanked), /HOW POLITE!\n  You said thanks 1 time\n  Across 1 session\n  Most polite to · codex · 1\n/);
  assert.match(words(renderShareCard(thanked, 'polite')), /time you said thanks to an agent\./);
  assert.match(renderShareCard(thanked, 'polite'), />Codex · 1</);
  const sworn = { ...summary, activity: { gratitudeTurns: 2, pleaseTurns: 5, politeSessions: 3, politeAgents: [{ name: 'codex', turns: 7 }],
    swearTurns: 12, swearSessions: 4, swearAgents: [{ name: 'claude-code', turns: 9 }, { name: 'codex', turns: 3 }], permissionModes: [] } };
  assert.match(await printed(sworn), /HOW RUDE!\n  You swore 12 times\n  Across 4 sessions\n  Most sworn at · claude-code · 9\n/);
  const rude = renderShareCard(sworn, 'rude');
  assert.match(rude, /How rude!/i);
  assert.match(rude, /data-final="12">12</);
  assert.match(words(rude), /times you swore in a prompt\./);
  assert.match(words(rude), /Most sworn at Claude Code · 9 Sessions with a swear 4 Please and thank you 7/i);
  assert.ok(buildStory(sworn).map(slide => slide.id).join().includes('polite,rude'));
  // Swearing alone makes a rude card and no polite one.
  const onlyRude = { ...summary, activity: { ...sworn.activity, gratitudeTurns: 0, pleaseTurns: 0, politeSessions: 0, politeAgents: [] } };
  assert.throws(() => renderShareCard(onlyRude, 'polite'), /nothing to put on it/);
  assert.doesNotMatch(renderShareCard(onlyRude, 'rude'), /please and thank you/i);
  const asked = { ...summary, activity: { gratitudeTurns: 0, pleaseTurns: 1200, politeSessions: 40, politeAgents: [{ name: 'codex', turns: 1200 }], permissionModes: [] } };
  assert.match(await printed(asked), /HOW POLITE!\n  You said please 1,200 times\n  Across 40 sessions\n/);
  assert.match(words(renderShareCard(asked, 'polite')), /times you said please to an agent\./);
  const both = { ...summary, activity: { gratitudeTurns: 3, pleaseTurns: 1, politeSessions: 2, politeAgents: [{ name: 'codex', turns: 4 }], permissionModes: [] } };
  assert.match(await printed(both), /You said please 1 time and thanks 3 times\n/);
  const card = renderShareCard(both, 'polite');
  assert.match(card, /data-final="4">4</);
  assert.match(words(card), /times you said please or thanks to an agent\./);
  assert.match(words(card), /Please 1 Thank you 3 Most polite to Codex · 4/i);
  const empty = buildStory(buildRecap({ events: [], toolEvents: [], activityEvents: [] }, { year: 2031, timezone: 'UTC', privacy: {} }));
  assert.deepEqual(empty.map(slide => slide.id), ['intro']);
  assert.match(empty[0].lines, /No usage found/);
});

test('politeness is credited to the model where one is known, and the weekend comment follows the share shown', async () => {
  const activity = { gratitudeTurns: 3, pleaseTurns: 1, politeSessions: 2, politeAgents: [{ name: 'codex', turns: 4 }],
    politeModels: [{ name: 'gpt-5', turns: 3 }, { name: 'claude-fable-5-2', turns: 1 }], permissionModes: [] };
  assert.match(words(renderShareCard({ ...stats, activity }, 'polite')), /Most polite to GPT-5 · 3/);
  assert.match(await printed({ ...stats, activity }), /Most polite to · gpt-5 · 3\n/);
  assert.match(words(renderShareCard({ ...stats, activity: { ...activity, politeModels: [] } }, 'polite')), /Most polite to Codex · 4/);
  const weekend = share => words(renderShareCard({ ...stats, totalTokens: 1000, weekendTokens: share * 10 }, 'weekend'));
  for (const [share, comment] of [[0, 'You mostly took weekends off.'], [24, 'You mostly took weekends off.'], [25, 'No days off.'], [28, 'No days off.'],
    [33, 'No days off.'], [34, 'Weekends were your busiest days.'], [80, 'Weekends were your busiest days.']]) {
    assert.match(weekend(share).replace(/\s+/g, ' '), new RegExp(`${share}% of your tokens were spent on Saturdays and Sundays\\. ${comment.replace('.', '\\.')}`), String(share));
  }
});

test('model history posters show observed dates and how total usage moved in launch week', () => {
  const history = {
    earlyAdopter: { model: 'claude-fable-5-2', days: 1, date: '2026-04-02' },
    legacyModel: { model: 'gpt-5', successor: 'gpt-5.1-2025-11-13', days: 30, date: '2026-05-01' },
    launchWeek: { model: 'claude-fable-5-2', tokens: 15000, priorWeekTokens: 12000 },
  };
  const early = renderShareCard({ ...stats, history }, 'early-adopter');
  const legacy = renderShareCard({ ...stats, history }, 'legacy-model');
  assert.match(early, />1 day</);
  assert.match(words(early), /All your usage in its launch week Up 25% on the week before/);
  assert.match(early, />April 2</);
  // Another model's launch is named, since the card is otherwise about the one adopted soonest.
  const surge = { ...history, launchWeek: { model: 'gpt-5', tokens: 42000, priorWeekTokens: 12000 } };
  assert.match(words(renderShareCard({ ...stats, history: surge }, 'early-adopter')), /All usage, GPT-5 launch week 3\.5× the week before/);
  assert.match(legacy, />30 days</);
  assert.match(legacy, /after GPT-5\.1 launched/);
  assert.match(legacy, />May 1</);
  const dayOne = renderShareCard({ ...stats, history: { earlyAdopter: { model: 'new-model', days: 0, date: '2026-04-01' } } }, 'early-adopter');
  assert.match(dayOne, />Day one</);
  assert.doesNotMatch(dayOne, /week before/i);
});

test('names and big numbers are made readable without changing what they refer to', () => {
  for (const [id, label] of [['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5'],
    ['claude-3-5-sonnet', 'Claude 3.5 Sonnet'], ['claude-sonnet-4', 'Claude Sonnet 4'], ['gpt-5.4-2026-03-05', 'GPT-5.4'],
    ['gpt-5.3-codex', 'GPT-5.3 Codex'], ['gpt-4o-mini', 'GPT-4o Mini'], ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
    ['a secret model', 'a secret model'], ['internal/model-7', 'internal/model-7'], ['o3', 'o3']]) assert.equal(modelLabel(id), label);
  assert.equal(agentLabel('copilot-cli'), 'Copilot CLI');
  assert.equal(agentLabel('in-house'), 'in-house');
  for (const [value, label] of [[0, '0'], [999, '999'], [1000, '1.00K'], [35_821_906, '35.8M'], [404_000_000, '404M'],
    [999_999, '1.00M'], [3_045_263_870, '3.05B'], [2.5e12, '2.50T']]) assert.equal(compact(value), label);
});

test('a piped recap carries no terminal control codes', async () => {
  const contents = await printed(stats);
  assert.match(contents, /YOUR 2026 WRAPPED/);
  assert.doesNotMatch(contents, /\x1b/);
});

// The heat filter runs on every frame its blobs drift, so its region is the part that can be seen:
// all the blobs can reach, on the poster, with room for the blur and nothing beyond.
test('every heat filter is worked out over the blobs\' reach on the poster, not the default margin', () => {
  // Turned a quarter, a wide blob stands tall; it drifts from its centre and grows.
  assert.match(heatField('x', 'green', [['soft', 500, 500, 300, 100, 90, 1]]), /<filter id="heat-x" filterUnits="userSpaceOnUse" x="254" y="112" width="434" height="888"/);
  const field = heatField('x', 'green', [['soft', 500, 500, 300, 100, 0, 1]], { within: [0, 0, 700, 2000] });
  assert.match(field, /<filter id="heat-x" filterUnits="userSpaceOnUse" x="112" y="312" width="676" height="434"/);
  // Heat in one corner is not worked out down the rest of the poster.
  assert.match(renderShareCard(stats, 'tokens'), /<filter id="heat-tokens" filterUnits="userSpaceOnUse" x="-88" y="-88" width="\d+" height="\d{3}"/);
  const summary = { ...stats, models: [{ name: 'gpt-5', tokens: 9 }], tools: [{ name: 'read', calls: 3 }] };
  for (const card of buildStory(summary).map(slide => slide.id)) {
    const poster = renderShareCard(summary, card);
    const regions = [...poster.matchAll(/<filter id="heat-[^"]+" filterUnits="userSpaceOnUse" x="(-?\d+)" y="(-?\d+)" width="(\d+)" height="(\d+)"/g)];
    assert.equal(regions.length, 1, card);
    const [x, y, width, height] = regions[0].slice(1).map(Number);
    assert.ok(x >= -88 && y >= -88 && x + width <= 1168 && y + height <= 2008, `${card}: ${regions[0][0]}`);
  }
});
