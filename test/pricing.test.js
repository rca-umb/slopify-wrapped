import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateUsd, pricingFields, summarizePricing } from '../src/pricing.js';
import { findModel, MODELS } from '../src/model-catalog.js';
import { summarizeModelHistory } from '../src/model-history.js';

function call(model, date, input, other = {}) {
  return { model, timestamp: date.includes('T') ? date : date + 'T12:00:00Z',
    tokens: { input, output: 0, cacheRead: 0, cacheWrite: 0, ...other } };
}
const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-10, value + ' != ' + expected);

test('every bundled alias resolves uniquely, has dated release evidence and an API price source', () => {
  for (const model of MODELS) {
    for (const id of [model.id, ...model.aliases]) assert.equal(findModel(id), model);
    assert.match(model.releaseSource, /^https:\/\//);
    assert.match(model.prices, /^https:\/\//);
    assert.match(model.released, /^\d{4}-\d{2}-\d{2}$/);
  }
});

test('Claude cache durations and batch are priced once, with the context boundary inclusive', () => {
  const event = call('claude-sonnet-4-5-20250929', '2025-10-01', 180000, { cacheRead: 5000, cacheWrite: 15000, output: 1000 });
  const metadata = { cache_creation_input_tokens: 15000, cache_creation: { ephemeral_5m_input_tokens: 5000, ephemeral_1h_input_tokens: 10000 } };
  const fields = pricingFields('claude-code', metadata, { service_tier: 'batch' });
  assert.deepEqual(fields, { cacheWrite1h: 10000, serviceTier: 'batch' });
  const input = (180000 * 3 + 5000 * 0.3 + 5000 * 3.75 + 10000 * 6);
  near(estimateUsd({ ...event, ...fields }), (input + 1000 * 15) * 0.5 / 1e6);
  event.tokens.cacheRead++;
  near(estimateUsd({ ...event, ...fields }), ((input + 0.3) * 2 + 1000 * 22.5) * 0.5 / 1e6);
});

test('cache write rates distinguish older GPT models and extended retention', () => {
  const src = { input_tokens_details: { cache_write_tokens: 20, cache_write_tokens_details: { ttl_12h_tokens: 8, ttl_30m_tokens: 12 } } };
  const raw = call('gpt-6.2-astra', '2026-12-01', 100, { cacheRead: 60, cacheWrite: 20, output: 10 });
  near(estimateUsd({ ...raw, ...pricingFields('codex', src, { service_tier: 'fast' }) }),
    2 * (100 * 8 + 60 * .4 + 12 * 10 + 8 * 20 + 10 * 40) / 1e6);
  near(estimateUsd({ ...raw, model: 'gpt-5.5', serviceTier: 'priority' }),
    2.5 * (120 * 5 + 60 * .5 + 10 * 30) / 1e6);
  raw.tokens.input = 272001;
  assert.equal(estimateUsd({ ...raw, model: 'gpt-5.5', serviceTier: 'fast' }), null);
  near(estimateUsd(raw), ((272001 * 8 + 60 * .4 + 20 * 10) * 2 + 10 * 40 * 1.5) / 1e6);
});

test('malformed billing metadata and unsupported pricing are unknown, including imported private models', () => {
  const event = call('gemini-2.5-pro', '2025-07-01', 200000, { cacheRead: 1, output: 5 });
  near(estimateUsd(event), (200000 * 2.5 + .25 + 5 * 15) / 1e6);
  assert.equal(estimateUsd({ ...event, model: 'local/gemini-2.5-pro' }), null);
  assert.equal(estimateUsd({ ...event, serviceTier: 'flex' }), null);
  assert.equal(estimateUsd({ ...event, model: 'a secret model' }), null);
  assert.equal(estimateUsd({ ...event, model: 'a secret model', apiUsd: 1.25 }), 1.25);
  assert.deepEqual(pricingFields('claude-code', { service_tier: 'a private plan' }), { serviceTier: 'unknown' });
  assert.deepEqual(pricingFields('claude-code', { cache_creation_input_tokens: 3, cache_creation: { ephemeral_1h_input_tokens: 10 } }), { serviceTier: 'unknown' });
  assert.deepEqual(pricingFields('claude-code', { cache_creation_input_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 1 } }), { serviceTier: 'unknown' });
  assert.equal(estimateUsd({ ...event, model: 'claude-opus-5', serviceTier: 'priority' }), null);
});

test('highest known day uses the recap timezone and excludes unpriced records', () => {
  const events = [call('gpt-5', '2026-01-01T22:00:00Z', 1e6), call('gpt-5', '2026-01-02T03:00:00Z', 1e6),
    call('gpt-5', '2026-01-02T22:00:00Z', 1e6), call('internal model', '2026-01-03', 9e6)];
  const summary = summarizePricing(events, { timezone: 'America/Los_Angeles' });
  assert.deepEqual(summary, { knownUsd: 3.75, pricedEvents: 3, unpricedEvents: 1, mostExpensiveDay: { date: '2026-01-01', usd: 2.5 } });
  assert.deepEqual(summarizePricing(events.slice(-1)), { knownUsd: 0, pricedEvents: 0, unpricedEvents: 1, mostExpensiveDay: null });
});

test('adoption counts first observed usage across years and aliases, and launch week includes all agents', () => {
  const events = [call('gpt-5.1', '2025-11-13', 100), call('gpt-5.1-2025-11-13', '2026-01-11', 20),
    call('gpt-5.3-codex', '2026-02-05T23:10:00Z', 50), call('local', '2026-02-03', 100), call('local', '2026-02-07', 200)];
  const history = summarizeModelHistory(events, { year: 2026, timezone: 'Europe/Paris' });
  assert.deepEqual(history.earlyAdopter, { model: 'gpt-5.3-codex', date: '2026-02-06', days: 1 });
  assert.deepEqual(history.launchWeek, { model: 'gpt-5.3-codex', tokens: 250, priorWeekTokens: 100 });
  assert.equal(history.legacyModel, null);
});

test('legacy use waits 60 local days after a release in the same family and honors privacy', () => {
  const event = call('claude-opus-4.5', '2026-05-20', 200);
  const history = summarizeModelHistory([event], { year: 2026, privacy: { excludeModels: ['claude-opus-4-6'] } });
  assert.deepEqual(history.legacyModel, { model: 'claude-opus-4-5', successor: 'a secret model', days: 104, date: '2026-05-20' });
  assert.deepEqual(summarizeModelHistory([event], { privacy: { models: false } }), {
    earlyAdopter: null, legacyModel: null, launchWeek: null,
  });
  assert.equal(summarizeModelHistory([call('gemini-3-pro-preview', '2026-05-20', 200)]).legacyModel, null);
});
