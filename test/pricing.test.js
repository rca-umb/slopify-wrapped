import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateUsd, pricingFields, summarizePricing } from '../src/pricing.js';
import { canonicalModel, findModel, MODELS } from '../src/model-catalog.js';
import { hash, summarize } from '../src/core.js';
import { buildRecap } from '../src/recap.js';
import { summarizeModelHistory } from '../src/model-history.js';

function call(model, date, input, other = {}) {
  return { model, timestamp: date.includes('T') ? date : date + 'T12:00:00Z',
    tokens: { input, output: 0, cacheRead: 0, cacheWrite: 0, ...other } };
}
const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-10, value + ' != ' + expected);

test('every bundled alias resolves uniquely and has an API price source; a launch date comes with its evidence', () => {
  for (const model of MODELS) {
    for (const id of [model.id, ...model.aliases]) assert.equal(findModel(id), model);
    assert.match(model.prices, /^https:\/\//);
    assert.equal(model.rates.length, 3);
    // A model its vendor gives away is listed at zero; nothing is partly free.
    assert.ok(model.rates.every(rate => rate > 0) || model.rates.every(rate => rate === 0), model.id);
    assert.ok(model.family, model.id);
    // Price-only rows are allowed; they take no part in the model-history cards.
    if (model.released === undefined) continue;
    assert.match(model.released, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(model.releaseSource, /^https:\/\//);
  }
});

test('DeepSeek, Kimi and GLM models are priced under the names agents log them by', () => {
  const tokens = { cacheRead: 1e6, cacheWrite: 1e6, output: 1e6 };
  // No vendor here charges more than input for writing to its cache.
  near(estimateUsd(call('deepseek-flash', '2026-12-01', 1e6, tokens)), 0.15 + 0.003 + 0.15 + 0.60);
  near(estimateUsd(call('deepseek-v4-flash', '2026-12-01', 1e6, tokens)), 0.15 + 0.003 + 0.15 + 0.60);
  near(estimateUsd(call('deepseek-v4-pro', '2026-12-01', 1e6, tokens)), 0.66 + 0.022 + 0.66 + 1.98);
  near(estimateUsd(call('kimi-k3.1-pro', '2026-12-01', 1e6, tokens)), 2 + 0.20 + 2 + 10);
  near(estimateUsd(call('k3-256k', '2026-12-01', 1e6, tokens)), 3 + 0.30 + 3 + 15);
  near(estimateUsd(call('kimi-k2.6', '2026-12-01', 1e6, tokens)), 0.95 + 0.16 + 0.95 + 4);
  near(estimateUsd(call('glm-5.3', '2026-12-01', 1e6, tokens)), 1.40 + 0.26 + 1.40 + 4.40);
  near(estimateUsd(call('glm-4.7', '2026-12-01', 1e6, tokens)), 0.60 + 0.11 + 0.60 + 2.20);
  // A free model costs nothing, which is a price; a plan's moving nickname has none.
  assert.equal(estimateUsd(call('glm-4.7-flash', '2026-12-01', 1e6, tokens)), 0);
  for (const model of ['kimi-for-coding', 'deepseek-chat', 'coder-model', 'qwen-plus']) assert.equal(estimateUsd(call(model, '2026-12-01', 1e6)), null);
});

test('Qwen models bill a whole request at the band its prompt length falls in', () => {
  const cost = (model, input, other) => estimateUsd(call(model, '2026-12-01', input, other));
  // One band: input, a cache read at a fifth of input, and output.
  near(cost('qwen3.7-max', 1e5, { cacheRead: 1e5, output: 1e5 }), 0.25 + 0.05 + 0.75);
  near(cost('qwen3.7-max-2026-06-08', 1e5), 0.25);
  // Three models carry a cache rate of their own.
  near(cost('qwen4-max', 1e5, { cacheRead: 1e5, output: 1e5 }), 0.15 + 0.0075 + 0.45);
  near(cost('qwen3.8-max-0902', 0, { cacheRead: 1e6 }), 0.25);
  near(cost('qwen3.8-flash', 0, { cacheRead: 1e6 }), 0.016);
  // The band is chosen by the whole prompt, cache reads included, and prices every token of the request.
  near(cost('qwen3.7-plus', 256_000, { output: 1000 }), 0.256 * 0.40 + 0.001 * 1.60);
  near(cost('qwen3.7-plus', 256_001, { output: 1000 }), 0.256001 * 1.20 + 0.001 * 4.80);
  near(cost('qwen3.7-plus', 1, { cacheRead: 256_000, output: 1000 }), 0.000001 * 1.20 + 0.256 * 0.24 + 0.001 * 4.80);
  near(cost('qwen3.6-plus', 300_000, { output: 1000 }), 0.3 * 2 + 0.001 * 6);
  const coder = [[32_000, 0.30, 1.50], [32_001, 0.50, 2.50], [128_001, 0.80, 4], [256_001, 1.60, 9.60]];
  for (const [input, rate, output] of coder) near(cost('qwen3-coder-flash', input, { output: 1e6 }), input * rate / 1e6 + output);
  near(cost('qwen3.7-flash', 100_000, { cacheRead: 100_000 }), 0.1 * 0.10 + 0.1 * 0.02);
  near(cost('qwen3-coder-plus', 200_000, { cacheRead: 100_000, output: 1000 }), 0.2 * 6 + 0.1 * 1.20 + 0.001 * 60);
  for (const model of MODELS) for (const band of model.bands ?? []) assert.ok(band.above > 0 && band.rates.length === 3 && band.rates.every(rate => rate > 0), model.id);
});

test('current Claude models are priced, including fast mode and the Haiku prompt-length step', () => {
  const tokens = { cacheRead: 1e6, cacheWrite: 1e6, output: 1e6 };
  const fable = call('claude-fable-5-2', '2026-12-01', 1e6, tokens);
  near(estimateUsd(fable), 8 + 0.20 + 10 + 40);
  near(estimateUsd({ ...fable, ...pricingFields('claude-code', { speed: 'fast', service_tier: 'standard' }) }), 2 * (8 + 0.20 + 10 + 40));
  near(estimateUsd({ ...fable, model: 'claude-fable-5-1' }), 10 + 0.25 + 12.5 + 50);
  near(estimateUsd({ ...fable, model: 'claude-fable-5' }), 10 + 1 + 12.5 + 50);
  near(estimateUsd({ ...fable, model: 'claude-mythos-5-2' }), 8 + 0.20 + 10 + 40);
  const haiku = call('claude-haiku-5-5', '2026-12-01', 60000, { cacheRead: 30000, cacheWrite: 10000, output: 1000 });
  near(estimateUsd(haiku), (60000 * 0.10 + 30000 * 0.01 + 10000 * 0.125 + 1000 * 0.50) / 1e6);
  haiku.tokens.input++;
  near(estimateUsd(haiku), (60001 * 0.50 + 30000 * 0.05 + 10000 * 0.625 + 1000 * 2.50) / 1e6);
});

test('price-only rows estimate cost but stay out of the model-history cards', () => {
  near(estimateUsd(call('gpt-5.6-terra', '2026-12-01', 1e5, { cacheRead: 1e5, output: 1e6 })), 0.2 + 0.02 + 12);
  near(estimateUsd(call('gpt-6.1-terra', '2026-12-01', 272001, { output: 1000 })), (272001 * 2 + 1000 * 7.5) / 1e6);
  near(estimateUsd(call('gemini-4-carbon', '2026-12-01', 1e6, { cacheRead: 1e6, output: 1e6 })), 4 + 0.20 + 20);
  near(estimateUsd(call('o3', '2026-12-01', 1e6, { output: 1e6 })), 10);
  assert.deepEqual(summarizeModelHistory([call('gpt-5.6-terra', '2026-12-01', 100), call('gemini-4-neon', '2026-12-01', 100)], { year: 2026 }),
    { earlyAdopter: null, legacyModel: null, launchWeek: null });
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
  assert.deepEqual(summary, { knownUsd: 3.75, recordedUsd: 0, pricedEvents: 3, unpricedEvents: 1, mostExpensiveDay: { date: '2026-01-01', usd: 2.5 } });
  assert.deepEqual(summarizePricing(events.slice(-1)), { knownUsd: 0, recordedUsd: 0, pricedEvents: 0, unpricedEvents: 1, mostExpensiveDay: null });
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

test('aliases and dated snapshots of one model are counted together, under one name', () => {
  for (const [id, name] of [['claude-sonnet-4.6', 'claude-sonnet-4-6'], ['claude-haiku-4-5-20251001', 'claude-haiku-4-5'],
    ['gpt-5.4-2026-03-05', 'gpt-5.4'], ['models/gemini-2.5-pro', 'gemini-2.5-pro'], ['GPT-5.4', 'gpt-5.4'],
    ['internal-model-20260101', 'internal-model'], ['internal-model', 'internal-model'], ['a secret model', 'a secret model'],
    ['gpt-5.4-mini', 'gpt-5.4-mini'], ['claude-opus-5-5', 'claude-opus-5-5']]) assert.equal(canonicalModel(id), name);
  const events = [call('claude-sonnet-4.6', '2026-01-03', 100), call('claude-sonnet-4-6', '2026-01-04', 50),
    call('gpt-5.4-2026-03-05', '2026-03-07', 30), call('gpt-5.4', '2026-03-09', 30)]
    .map((event, index) => ({ ...event, id: hash('call', index), sessionId: hash('session'), machineId: hash('machine'), agent: 'codex' }));
  const summary = summarize(events, { year: 2026 });
  assert.deepEqual(summary.models.map(model => [model.name, model.tokens]), [['claude-sonnet-4-6', 150], ['gpt-5.4', 60]]);
  assert.equal(summary.weekendModel.name, 'claude-sonnet-4-6');
  // Hiding one spelling hides only the usage recorded under it.
  const hidden = buildRecap({ events, toolEvents: [], activityEvents: [] }, { year: 2026, timezone: 'UTC', privacy: { excludeModels: ['*-2026-03-05'] } });
  assert.deepEqual(hidden.models.map(model => [model.name, model.tokens]), [['claude-sonnet-4-6', 150], ['a secret model', 30], ['gpt-5.4', 30]]);
});
