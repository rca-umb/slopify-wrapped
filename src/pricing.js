import { dateParts, SECRET_MODEL } from './core.js';
import { findModel, PRICE_DATE } from './model-catalog.js';

export { PRICE_DATE };
const knownTiers = new Set(['standard', 'priority', 'batch', 'flex', 'fast', 'ultrafast']);

// Only extract bounded, non-text billing fields from source records.
export function pricingFields(agent, usage = {}, context = {}) {
  const fields = {};
  const tier = usage.service_tier ?? usage.serviceTier ?? context.service_tier ?? context.serviceTier;
  const speed = usage.speed ?? context.speed;
  if (tier != null) {
    if (tier === 'default') fields.serviceTier = 'standard';
    else fields.serviceTier = knownTiers.has(tier) ? tier : 'unknown';
  }
  if (speed === 'fast') {
    fields.serviceTier = [undefined, 'standard', 'fast'].includes(fields.serviceTier) ? 'fast' : 'unknown';
  } else if (speed != null && !['standard', 'normal'].includes(speed)) fields.serviceTier = 'unknown';

  const creation = usage.cache_creation;
  const writes = usage.input_tokens_details?.cache_write_tokens_details;
  const totalWrites = usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens
    ?? usage.input_tokens_details?.cache_write_tokens ?? usage.cacheWriteTokens ?? 0;
  for (const [name, short, long] of [
    ['cacheWrite1h', creation?.ephemeral_5m_input_tokens, creation?.ephemeral_1h_input_tokens],
    ['cacheWrite12h', writes?.ttl_30m_tokens, writes?.ttl_12h_tokens],
  ]) {
    if (short === undefined && long === undefined) continue;
    const valid = value => Number.isSafeInteger(value) && value >= 0 && value <= totalWrites;
    if ((short !== undefined && !valid(short)) || (long !== undefined && !valid(long))
      || (short !== undefined && long !== undefined && short + long !== totalWrites)) {
      return { serviceTier: 'unknown' };
    }
    fields[name] = long ?? totalWrites - short;
  }
  if ((fields.cacheWrite1h ?? 0) + (fields.cacheWrite12h ?? 0) > totalWrites) return { serviceTier: 'unknown' };
  return fields;
}

const amount = value => Number.isFinite(value) && value >= 0;

// What a usage record cost: the agent's own recorded figure where one exists,
// otherwise the list-price estimate (preserved in `apiUsd` when the model name
// has been hidden).
export function estimateUsd(event) {
  if (amount(event.recordedUsd)) return event.recordedUsd;
  if (event.model === SECRET_MODEL) return amount(event.apiUsd) ? event.apiUsd : null;
  return listPriceUsd(event);
}

// Share a recorded dollar total across the records it covers, in proportion to
// their list-price estimates, or to a rough token weighting when none exists.
export function allocateUsd(events, usd) {
  const listed = events.map(listPriceUsd);
  const weights = listed.every(value => value !== null) && listed.some(value => value > 0) ? listed
    : events.map(({ tokens }) => tokens.input + tokens.cacheRead * 0.1 + tokens.cacheWrite * 1.25 + tokens.output * 5);
  const sum = weights.reduce((total, weight) => total + weight, 0);
  if (!(sum > 0) || !Number.isFinite(usd) || usd < 0) return false;
  events.forEach((event, index) => { event.recordedUsd = usd * weights[index] / sum; });
  return true;
}

// The list-price estimate from the bundled table.
export function listPriceUsd(event) {
  const model = findModel(event.model);
  if (!model) return null;
  const tier = event.serviceTier ?? 'standard';
  let factor = tier === 'standard' ? 1 : Object.hasOwn(model.tiers ?? {}, tier) ? model.tiers[tier] : null;
  if (factor === null) return null;
  const { input, cacheRead, cacheWrite, output } = event.tokens;
  const oneHour = event.cacheWrite1h ?? 0;
  const twelveHours = event.cacheWrite12h ?? 0;
  if (oneHour + twelveHours > cacheWrite || (oneHour && model.provider !== 'anthropic')
      || (twelveHours && !model.meteredWrites)) return null;

  // A row that sums many requests has no single prompt length to price by.
  const inputLength = event.aggregate ? 0 : input + cacheRead + cacheWrite;
  // A banded model bills a whole request at the rates of the band its prompt length falls in.
  const [inputRate, readRate, outputRate] = model.bands?.findLast(band => inputLength > band.above)?.rates ?? model.rates;
  let writes = cacheWrite * inputRate;
  if (model.provider === 'anthropic') writes = ((cacheWrite - oneHour) * 1.25 + oneHour * 2) * inputRate;
  else if (model.meteredWrites) writes = ((cacheWrite - twelveHours) * 1.25 + twelveHours * 2.5) * inputRate;
  else if (model.provider === 'google' && cacheWrite > 0) return null;

  const long = model.long && inputLength > model.long.threshold ? model.long : null;
  if (inputLength > 272_000 && (tier === 'fast' || tier === 'priority')) {
    if (model.shortFastOnly) return null;
    if (model.fastLongFallback) factor = 1;
  }
  const inputCost = (input * inputRate + cacheRead * readRate + writes) * (long?.inputFactor ?? 1);
  return (inputCost + output * outputRate * (long?.outputFactor ?? 1)) * factor / 1_000_000;
}

export function summarizePricing(events, { timezone = 'UTC' } = {}) {
  const days = new Map();
  let knownUsd = 0, recordedUsd = 0, pricedEvents = 0, unpricedEvents = 0;
  for (const event of events) {
    const usd = estimateUsd(event);
    if (usd === null) { unpricedEvents++; continue; }
    if (amount(event.recordedUsd)) recordedUsd += usd;
    const { date } = dateParts(event.timestamp, timezone);
    days.set(date, (days.get(date) ?? 0) + usd);
    knownUsd += usd;
    pricedEvents++;
  }
  const [day] = [...days].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  return { knownUsd, recordedUsd, pricedEvents, unpricedEvents, mostExpensiveDay: day ? { date: day[0], usd: day[1] } : null };
}
