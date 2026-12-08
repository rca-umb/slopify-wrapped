import test from 'node:test';
import assert from 'node:assert/strict';
import { hash, makeEvent, makeToolEvent, modelName, toolName, SECRET_MODEL } from '../src/core.js';
import { estimateUsd } from '../src/pricing.js';
import { buildRecap, combine } from '../src/recap.js';
import { decodeCollection, encodeExport } from '../src/storage.js';
import { renderShareCard } from '../src/share-card.js';
import { buildStory } from '../src/story.js';
import { reveal } from '../src/terminal.js';

const machineId = hash('demo machine');
const time = '2026-01-01T00:00:01Z';
const options = { timezone: 'UTC', year: 2026, privacy: {} };
function usage() {
  return { ...makeEvent({ agent: 'claude-code', session: 'session', identity: 'request', model: 'claude-sonnet-4-5',
    time, tokens: { input: 1000, output: 30, cacheRead: 10, cacheWrite: 500 } }), machineId, cacheWrite1h: 300 };
}
const collection = (events, activityEvents = [], toolEvents = []) => ({ events, activityEvents, toolEvents });

// The recap as it is printed to a pipe.
async function printed(summary) {
  let text = '';
  await reveal(summary, { output: { isTTY: false, write(value) { text += value; } } });
  return text;
}

test('masked price follows the full usage snapshot across exports and merge orders', async () => {
  const partial = usage();
  const finished = { ...partial, tokens: { ...partial.tokens, output: 60 } };
  const masked = decodeCollection(JSON.parse(encodeExport([partial], { models: false })));
  assert.equal(masked.events[0].apiUsd, estimateUsd(partial));
  for (const merged of [combine(masked, collection([finished])), combine(collection([finished]), masked)]) {
    const exported = encodeExport(merged.events, {});
    assert.ok(!exported.includes(finished.model));
    assert.equal(merged.events[0].model, SECRET_MODEL);
    const recap = buildRecap(decodeCollection(JSON.parse(exported)), options);
    assert.equal(recap.pricing.knownUsd, estimateUsd(finished));
    assert.equal(recap.events, 1);
    for (const { id } of buildStory(recap)) assert.ok(!renderShareCard(recap, id).includes(finished.model));
    assert.ok(!(await printed(recap)).includes(finished.model));
  }
});

test('a thank-you on New Year’s Eve counts in its own year, and empty responses are not usage', () => {
  const event = usage();
  const id = hash('thank-you');
  const observed = { id, sessionId: event.sessionId, machineId, agent: event.agent, timestamp: '2025-12-31T23:59:59Z',
    kind: 'gratitude', mode: null };
  const recap = buildRecap(collection([event], [observed]), { ...options, year: 2025 });
  assert.equal(recap.totalTokens, 0);
  assert.equal(recap.sessions, 0);
  assert.equal(recap.activity.gratitudeTurns, 1);
  // A session that never reached a model is not counted, whatever it recorded.
  const stub = { ...observed, id: hash('stub mode'), sessionId: hash('stub session'), kind: 'permission', mode: 'plan' };
  assert.deepEqual(buildRecap(collection([event], [observed, stub]), { ...options, year: 2025 }).activity.permissionModes, []);
  assert.equal(recap.pricing.knownUsd, 0);
  const empty = { ...usage(), id: hash('empty response'), model: 'unknown', tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const current = buildRecap(collection([event, empty], [observed]), options);
  assert.equal(current.events, 1);
  assert.deepEqual(current.models.map(model => model.name), ['claude-sonnet-4-5']);
  assert.equal(current.pricing.unpricedEvents, 0);
  assert.equal(current.activity.gratitudeTurns, 0);
});

test('cache duration details belong to one snapshot when a later record supersedes it', () => {
  const earlier = usage();
  const later = { ...earlier, cacheWrite12h: 350, tokens: { ...earlier.tokens, output: 100 } };
  delete later.cacheWrite1h;
  const merged = combine(collection([earlier]), collection([later]));
  assert.equal(merged.events[0].cacheWrite1h, undefined);
  assert.equal(merged.events[0].cacheWrite12h, 350);
  assert.doesNotThrow(() => encodeExport(merged.events, {}));
});

test('portable records reject paths, endpoints, invalid cost inputs, and content-bearing activity', () => {
  for (const label of ['C:/Users/example', 'https://work.example/models', '/home/example', 'mcp__/home/example__call']) {
    assert.equal(modelName(label), 'unknown');
    assert.equal(toolName(label), 'unknown');
  }
  assert.equal(modelName('provider/model'), 'provider/model');
  const event = usage();
  const doc = JSON.parse(encodeExport([event], {}));
  const invalid = [{ model: 'C:/Users/client' }, { serviceTier: 'client/private' }, { cacheWrite1h: 501 },
    { cacheWrite12h: -1 }, { apiUsd: -1 }];
  for (const fields of invalid) assert.throws(() => decodeCollection({ ...doc, events: [{ ...event, ...fields }] }));
  const activity = { id: hash('permission'), sessionId: event.sessionId, machineId, agent: event.agent,
    timestamp: time, kind: 'permission', mode: 'autopilot' };
  assert.throws(() => decodeCollection({ ...doc, activityEvents: [{ ...activity, text: 'PRIVATE' }] }));
  assert.throws(() => decodeCollection({ ...doc, activityEvents: [{ ...activity, mode: '/private/location' }] }));
  const tool = { ...makeToolEvent({ agent: event.agent, session: 'session', identity: 'tool', name: 'read', time }), machineId };
  assert.throws(() => decodeCollection({ ...doc, toolEvents: [{ ...tool, serverKey: hash('fingerprint') }] }));
});
