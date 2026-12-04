// USD per million text tokens. Column order is uncached input, cached read, output.
export const PRICE_DATE = '2026-12-04';
const claudePrices = 'https://platform.claude.com/docs/en/about-claude/pricing';
const claudeReleases = 'https://platform.claude.com/docs/en/release-notes/overview';
const geminiPrices = 'https://ai.google.dev/gemini-api/docs/pricing';
const googleReleases = 'https://ai.google.dev/gemini-api/docs/changelog';
const grokPrices = 'https://docs.grok.com/developers/pricing';
const deepseekPrices = 'https://api-docs.deepseek.com/quick_start/pricing';
const kimiPrices = 'https://platform.moonshot.ai/docs/pricing/chat';
const glmPrices = 'https://docs.z.ai/guides/overview/pricing';
const qwenPrices = 'https://www.alibabacloud.com/help/en/model-studio/model-pricing';
const longGpt = { threshold: 272_000, inputFactor: 2, outputFactor: 1.5 };
const longSonnet = { threshold: 200_000, inputFactor: 2, outputFactor: 1.5 };
const longGemini = { threshold: 200_000, inputFactor: 2, outputFactor: 1.5 };
// Haiku 5.5 charges five times its base rates for a prompt over 100,000 tokens.
const longHaiku = { threshold: 100_000, inputFactor: 5, outputFactor: 5 };

function claude(id, rates, released, article, family, aliases = [], options = {}) {
  return { id, provider: 'anthropic', rates, released, family, aliases, prices: claudePrices,
    releaseSource: article ? 'https://www.anthropic.com/news/' + article : claudeReleases, tiers: { batch: 0.5 }, ...options };
}

function gpt(id, rates, released, article, family, aliases = [], options = {}) {
  return { id, provider: 'openai', rates, released, family, aliases,
    prices: 'https://developers.openai.com/api/docs/models/' + id,
    releaseSource: article && 'https://openai.com/index/' + article, ...options };
}

function gemini(id, rates, released, family, options = {}) {
  return { id, provider: 'google', rates, released, family, aliases: ['models/' + id],
    prices: geminiPrices, releaseSource: released && googleReleases, ...options };
}

// xAI doubles its rates for a request whose prompt reaches 200,000 tokens. Grok
// Build logs a turn as the sum of its requests, so that rule cannot be applied
// to an estimate; the cost Grok itself recorded is used wherever it wrote one.
function grok(id, rates, family, aliases = []) {
  return { id, provider: 'xai', rates, released: undefined, family, aliases, prices: grokPrices, releaseSource: undefined };
}

// Models that reach these tools through other vendors' agents. None is dated,
// so they are priced but take no part in the model-history cards.
function listed(provider, prices, family) {
  return (id, rates, aliases = []) => ({ id, provider, rates, released: undefined, family, aliases, prices, releaseSource: undefined });
}
const deepseek = listed('deepseek', deepseekPrices, 'DeepSeek');
const kimi = listed('moonshot', kimiPrices, 'Kimi');
const glm = listed('zai', glmPrices, 'GLM');

// Alibaba's International (Singapore) list prices; its other regions differ.
// Each band is [prompt tokens above, input, output], and a request is billed
// whole at the band its prompt falls in. A cache read costs a fifth of input,
// the implicit-cache rate, unless the row gives its own rate.
function qwen(id, bands, aliases = [], cacheRead) {
  const rates = ([, input, output]) => [input, cacheRead ?? Math.round(input * 200_000) / 1_000_000, output];
  return { id, provider: 'alibaba', rates: rates(bands[0]), released: undefined, family: 'Qwen', aliases, prices: qwenPrices,
    releaseSource: undefined, ...(bands.length > 1 && { bands: bands.slice(1).map(band => ({ above: band[0], rates: rates(band) })) }) };
}

const gptTiers = { fast: 2, priority: 2, batch: 0.5, flex: 0.5 };
const codexTiers = { fast: 2, priority: 2 };
const nextGpt = { long: longGpt, meteredWrites: true };
const nextGptTiers = { ...gptTiers, ultrafast: 6 };
const gpt62Tiers = { batch: 0.5, priority: 2, fast: 2, ultrafast: 3 };
const fastClaude = { batch: 0.5, fast: 2 };

// Model nicknames, arbitrary version suffixes and deployment names never match by prefix.
// A row without a launch date is priced but takes no part in the model-history cards.
export const MODELS = [
  claude('claude-3-7-sonnet', [3, 0.30, 15], '2025-02-24', 'claude-3-7-sonnet', 'Claude Sonnet', ['claude-3-7-sonnet-20250219']),
  claude('claude-sonnet-4', [3, 0.30, 15], '2025-05-22', 'claude-4', 'Claude Sonnet', ['claude-sonnet-4-20250514'], { long: longSonnet }),
  claude('claude-sonnet-4-5', [3, 0.30, 15], '2025-09-29', 'claude-sonnet-4-5', 'Claude Sonnet', ['claude-sonnet-4.5', 'claude-sonnet-4-5-20250929'], { long: longSonnet }),
  claude('claude-sonnet-4-6', [3, 0.30, 15], '2026-02-17', 'claude-sonnet-4-6', 'Claude Sonnet', ['claude-sonnet-4.6']),
  claude('claude-sonnet-5', [2, 0.20, 10], '2026-06-30', 'claude-sonnet-5', 'Claude Sonnet'),
  claude('claude-sonnet-5-5', [2, 0.10, 10], '2026-09-28', 'claude-sonnet-5-5', 'Claude Sonnet', ['claude-sonnet-5.5']),
  claude('claude-fable-5', [10, 1, 50], '2026-06-09', null, 'Claude Fable'),
  claude('claude-fable-5-1', [10, 0.25, 50], '2026-09-01', null, 'Claude Fable', ['claude-fable-5.1']),
  claude('claude-fable-5-2', [8, 0.20, 40], '2026-11-09', null, 'Claude Fable', ['claude-fable-5.2'], { tiers: fastClaude }),
  claude('claude-mythos-5', [10, 1, 50], '2026-06-09', null, 'Claude Mythos'),
  claude('claude-mythos-5-1', [10, 0.25, 50], '2026-09-01', null, 'Claude Mythos', ['claude-mythos-5.1']),
  claude('claude-mythos-5-2', [8, 0.20, 40], '2026-11-09', null, 'Claude Mythos', ['claude-mythos-5.2'], { tiers: fastClaude }),
  claude('claude-opus-4', [15, 1.50, 75], '2025-05-22', 'claude-4', 'Claude Opus', ['claude-opus-4-20250514']),
  claude('claude-opus-4-1', [15, 1.50, 75], '2025-08-05', 'claude-opus-4-1', 'Claude Opus', ['claude-opus-4.1', 'claude-opus-4-1-20250805']),
  claude('claude-opus-4-5', [5, 0.50, 25], '2025-11-24', 'claude-opus-4-5', 'Claude Opus', ['claude-opus-4.5', 'claude-opus-4-5-20251101']),
  claude('claude-opus-4-6', [5, 0.50, 25], '2026-02-05', 'claude-opus-4-6', 'Claude Opus', ['claude-opus-4.6']),
  claude('claude-opus-4-7', [5, 0.50, 25], '2026-04-16', 'claude-opus-4-7', 'Claude Opus', ['claude-opus-4.7']),
  claude('claude-opus-4-8', [5, 0.50, 25], '2026-05-28', 'claude-opus-4-8', 'Claude Opus', ['claude-opus-4.8']),
  claude('claude-opus-5', [5, 0.50, 25], '2026-07-24', 'claude-opus-5', 'Claude Opus', [], { tiers: fastClaude }),
  claude('claude-opus-5-5', [4, 0.20, 20], '2026-09-22', 'claude-opus-5-5', 'Claude Opus', ['claude-opus-5.5'], { tiers: fastClaude }),
  claude('claude-haiku-4-5', [1, 0.10, 5], '2025-10-15', 'claude-haiku-4-5', 'Claude Haiku', ['claude-haiku-4.5', 'claude-haiku-4-5-20251001']),
  claude('claude-haiku-5-5', [0.10, 0.01, 0.50], '2026-10-07', null, 'Claude Haiku', ['claude-haiku-5.5'], { long: longHaiku }),
  gpt('gpt-4.1', [2, 0.50, 8], '2025-04-14', 'gpt-4-1', 'GPT', ['gpt-4.1-2025-04-14'], { tiers: { batch: 0.5 } }),
  gpt('gpt-4.1-mini', [0.40, 0.10, 1.60], '2025-04-14', 'gpt-4-1', 'GPT Mini', ['gpt-4.1-mini-2025-04-14'], { tiers: { batch: 0.5 } }),
  gpt('gpt-4.1-nano', [0.10, 0.025, 0.40], '2025-04-14', 'gpt-4-1', 'GPT Nano', ['gpt-4.1-nano-2025-04-14'], { tiers: { batch: 0.5 } }),
  gpt('gpt-5', [1.25, 0.125, 10], '2025-08-07', 'introducing-gpt-5', 'GPT', ['gpt-5-2025-08-07'], { tiers: gptTiers }),
  gpt('gpt-5-mini', [0.25, 0.025, 2], '2025-08-07', 'introducing-gpt-5', 'GPT Mini', ['gpt-5-mini-2025-08-07'], { tiers: { batch: 0.5, flex: 0.5 } }),
  gpt('gpt-5-nano', [0.05, 0.005, 0.40], '2025-08-07', 'introducing-gpt-5', 'GPT Nano', ['gpt-5-nano-2025-08-07'], { tiers: { batch: 0.5, flex: 0.5 } }),
  gpt('gpt-5-codex', [1.25, 0.125, 10], '2025-09-15', 'introducing-upgrades-to-codex', 'GPT Codex'),
  gpt('gpt-5.1', [1.25, 0.125, 10], '2025-11-13', 'gpt-5-1-for-developers', 'GPT', ['gpt-5.1-2025-11-13'], { tiers: gptTiers }),
  gpt('gpt-5.1-codex', [1.25, 0.125, 10], '2025-11-13', 'gpt-5-1-for-developers', 'GPT Codex'),
  gpt('gpt-5.1-codex-max', [1.25, 0.125, 10], '2025-11-19', 'gpt-5-1-codex-max', 'GPT Codex'),
  gpt('gpt-5.2', [1.75, 0.175, 14], '2025-12-11', 'introducing-gpt-5-2', 'GPT', ['gpt-5.2-2025-12-11'], { tiers: gptTiers }),
  gpt('gpt-5.2-codex', [1.75, 0.175, 14], '2025-12-18', 'introducing-gpt-5-2-codex', 'GPT Codex'),
  gpt('gpt-5.3-codex', [1.75, 0.175, 14], '2026-02-05', 'introducing-gpt-5-3-codex', 'GPT Codex', [], { tiers: codexTiers }),
  gpt('gpt-5.4', [2.5, 0.25, 15], '2026-03-05', 'introducing-gpt-5-4', 'GPT', ['gpt-5.4-2026-03-05'], { long: longGpt, fastLongFallback: true, tiers: gptTiers }),
  gpt('gpt-5.4-mini', [0.75, 0.075, 4.50], '2026-03-17', 'introducing-gpt-5-4-mini-and-nano', 'GPT Mini', ['gpt-5.4-mini-2026-03-17'], { shortFastOnly: true, tiers: gptTiers }),
  gpt('gpt-5.4-nano', [0.20, 0.02, 1.25], '2026-03-17', 'introducing-gpt-5-4-mini-and-nano', 'GPT Nano', ['gpt-5.4-nano-2026-03-17'], { tiers: { batch: 0.5, flex: 0.5 } }),
  gpt('gpt-5.5', [5, 0.50, 30], '2026-04-23', 'introducing-gpt-5-5', 'GPT', ['gpt-5.5-2026-04-23'], { long: longGpt, shortFastOnly: true, tiers: { ...gptTiers, priority: 2.5, fast: 2.5 } }),
  gpt('gpt-4o', [2.50, 1.25, 10], undefined, null, 'GPT', [], { tiers: { batch: 0.5 } }),
  gpt('gpt-4o-mini', [0.15, 0.075, 0.60], undefined, null, 'GPT Mini', [], { tiers: { batch: 0.5 } }),
  gpt('o3', [2, 0.50, 8], undefined, null, 'OpenAI o-series', [], { tiers: { batch: 0.5, flex: 0.5 } }),
  gpt('gpt-5.6-sol', [5, 0.50, 30], undefined, null, 'GPT Sol', [], { ...nextGpt, tiers: gptTiers }),
  gpt('gpt-5.6-terra', [2, 0.20, 12], undefined, null, 'GPT Terra', [], { ...nextGpt, tiers: gptTiers }),
  gpt('gpt-5.6-luna', [0.20, 0.02, 1.20], undefined, null, 'GPT Luna', [], { ...nextGpt, tiers: gptTiers }),
  gpt('gpt-6-luna', [0.10, 0.01, 0.50], undefined, null, 'GPT Luna', [], { ...nextGpt, tiers: gptTiers }),
  gpt('gpt-6.1-terra', [1, 0.05, 5], undefined, null, 'GPT Terra', [], { ...nextGpt, tiers: gptTiers }),
  gpt('gpt-6-astra', [10, 1, 50], '2026-09-03', 'gpt-6-astra', 'GPT Astra', [], { ...nextGpt, tiers: nextGptTiers }),
  gpt('gpt-6-sol', [2, 0.20, 10], '2026-09-22', 'introducing-gpt-6-sol-and-luna', 'GPT Sol', [], { ...nextGpt, tiers: gptTiers }),
  gpt('gpt-6.1-sol', [2, 0.10, 10], '2026-09-29', 'introducing-gpt-6-1-sol', 'GPT Sol', [], { ...nextGpt, tiers: nextGptTiers }),
  gpt('gpt-6.2-sol', [2, 0.10, 10], '2026-11-17', 'introducing-gpt-6-2-astra-sol', 'GPT Sol', [], { ...nextGpt, tiers: gpt62Tiers }),
  gpt('gpt-6.2-astra', [8, 0.40, 40], '2026-11-17', 'introducing-gpt-6-2-astra-sol', 'GPT Astra', [], { ...nextGpt, tiers: gpt62Tiers }),
  gemini('gemini-2.5-pro', [1.25, 0.125, 10], '2025-06-17', 'Gemini Pro', { long: longGemini }),
  gemini('gemini-2.5-flash', [0.30, 0.03, 2.50], '2025-06-17', 'Gemini Flash'),
  gemini('gemini-2.5-flash-lite', [0.10, 0.01, 0.40], '2025-07-22', 'Gemini Flash-Lite'),
  gemini('gemini-3-pro-preview', [2, 0.20, 12], '2025-11-18', 'Gemini Pro', { long: longGemini, redirected: '2026-03-09' }),
  gemini('gemini-3.1-pro-preview', [2, 0.20, 12], '2026-02-19', 'Gemini Pro', { long: longGemini }),
  gemini('gemini-3-flash-preview', [0.50, 0.05, 3], '2025-12-17', 'Gemini Flash'),
  gemini('gemini-3.1-flash-lite', [0.25, 0.025, 1.50], '2026-05-07', 'Gemini Flash-Lite'),
  gemini('gemini-3.5-flash-lite', [0.30, 0.03, 2.50], '2026-07-21', 'Gemini Flash-Lite'),
  // Both retired on 2026-10-08 and since dropped from Google's page: these are their last listed rates.
  gemini('gemini-3.5-flash', [1.50, 0.15, 9], '2026-05-19', 'Gemini Flash'),
  gemini('gemini-3.7-flash', [0.75, 0.075, 3.75], '2026-08-13', 'Gemini Flash'),
  // Rates in effect through 2026-12-31; both Flash rows double on 2027-01-01.
  gemini('gemini-3.6-flash', [0.75, 0.075, 3.75], '2026-07-21', 'Gemini Flash'),
  gemini('gemini-3.8-flash', [0.75, 0.075, 3.75], '2026-09-02', 'Gemini Flash'),
  gemini('gemini-4-hydrogen', [1.50, 0.075, 7.50], undefined, 'Gemini 4'),
  gemini('gemini-4-neon', [3, 0.15, 15], undefined, 'Gemini 4'),
  gemini('gemini-4-carbon', [4, 0.20, 20], undefined, 'Gemini 4'),
  gemini('gemini-4-argon', [4, 0.20, 20], undefined, 'Gemini 4'),
  grok('grok-4.3', [1.25, 0.20, 2.50], 'Grok'),
  grok('grok-4.5', [2, 0.30, 6], 'Grok', ['grok-4.5-latest', 'grok-build-latest']),
  grok('grok-4.6', [2, 0.50, 6], 'Grok'),
  grok('grok-4.7', [2, 0.50, 6], 'Grok'),
  // Sold only inside Grok Build and Cursor.
  grok('grok-4.7-fast', [4, 1, 12], 'Grok Fast'),
  // DeepSeek's off-peak rates. It doubles them on weekdays from 01:00 to 04:00
  // and 06:00 to 10:00 UTC, Chinese public holidays excepted; that is not applied.
  // The retired V4 Flash names are served and billed as Flash.
  deepseek('deepseek-flash', [0.15, 0.003, 0.60], ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']),
  deepseek('deepseek-v4-pro', [0.66, 0.022, 1.98]),
  // The short names are what the Kimi Code plan calls the same models:
  // https://www.kimi.com/code/docs/en/kimi-code/models. Its `kimi-for-coding` has
  // been a different model every few months and is K2.8 Preview now, which has no
  // API price, so that name stays unpriced.
  kimi('kimi-k3.1-pro', [2, 0.20, 10], ['k3.1-pro']),
  kimi('kimi-k3.1-pro-highspeed', [4, 0.20, 20], ['k3.1-pro-highspeed']),
  kimi('kimi-k3', [3, 0.30, 15], ['k3', 'k3-256k']),
  kimi('kimi-k2.7-code', [0.95, 0.19, 4]),
  kimi('kimi-k2.7-code-highspeed', [1.90, 0.38, 8]),
  kimi('kimi-k2.6', [0.95, 0.16, 4]),
  glm('glm-5.4', [1.40, 0.26, 4.40]),
  glm('glm-5.3', [1.40, 0.26, 4.40]),
  glm('glm-5.2', [1.40, 0.26, 4.40]),
  glm('glm-5.1', [1.40, 0.26, 4.40]),
  glm('glm-5', [1, 0.20, 3.20]),
  glm('glm-4.7', [0.60, 0.11, 2.20]),
  glm('glm-4.6', [0.60, 0.11, 2.20]),
  glm('glm-4.5', [0.60, 0.11, 2.20]),
  glm('glm-5.3-flash', [0.15, 0.03, 0.50]),
  glm('glm-5.3-flashx', [0.37, 0.075, 1.25]),
  glm('glm-4.7-flashx', [0.07, 0.01, 0.40]),
  glm('glm-4.5-air', [0.20, 0.03, 1.10]),
  // Alibaba publishes the cache rate of these three only in its console. The
  // figures are from models.dev (2026-12-04), which carries the same input and output prices.
  qwen('qwen4-max', [[0, 1.50, 4.50]], [], 0.075),
  qwen('qwen3.8-max', [[0, 2, 6]], ['qwen3.8-max-0902'], 0.25),
  qwen('qwen3.8-flash', [[0, 0.15, 0.47]], [], 0.016),
  qwen('qwen3.7-max', [[0, 2.50, 7.50]], ['qwen3.7-max-2026-06-08', 'qwen3.7-max-2026-05-20', 'qwen3.7-max-preview', 'qwen3.7-max-2026-05-17']),
  qwen('qwen-max', [[0, 1.60, 6.40]]),
  qwen('qwen3.7-plus', [[0, 0.40, 1.60], [256_000, 1.20, 4.80]], ['qwen3.7-plus-2026-05-26']),
  qwen('qwen3.6-plus', [[0, 0.50, 3], [256_000, 2, 6]], ['qwen3.6-plus-2026-04-02']),
  qwen('qwen3.5-plus', [[0, 0.40, 2.40], [256_000, 0.50, 3]], ['qwen3.5-plus-2026-04-20', 'qwen3.5-plus-2026-02-15']),
  qwen('qwen3.7-flash', [[0, 0.03, 0.13], [32_000, 0.10, 0.40], [256_000, 0.20, 0.80]], ['qwen3.7-flash-2026-07-15']),
  qwen('qwen3.6-flash', [[0, 0.25, 1.50], [256_000, 1, 4]], ['qwen3.6-flash-2026-04-16']),
  qwen('qwen3.5-flash', [[0, 0.10, 0.40]], ['qwen3.5-flash-2026-02-23']),
  qwen('qwen-flash', [[0, 0.05, 0.40], [256_000, 0.25, 2]], ['qwen-flash-2025-07-28']),
  qwen('qwen3-coder-flash', [[0, 0.30, 1.50], [32_000, 0.50, 2.50], [128_000, 0.80, 4], [256_000, 1.60, 9.60]], ['qwen3-coder-flash-2025-07-28']),
  // Retired on 2026-10-10 and since dropped from Alibaba's page: these are its last listed rates.
  qwen('qwen3-coder-plus', [[0, 1, 5], [32_000, 1.80, 9], [128_000, 3, 15], [256_000, 6, 60]], ['qwen3-coder-plus-2025-09-23', 'qwen3-coder-plus-2025-07-22']),
  // Z.ai lists both as free.
  glm('glm-4.7-flash', [0, 0, 0]),
  glm('glm-4.5-flash', [0, 0, 0]),
];

const modelIds = new Map();
for (const model of MODELS) {
  for (const alias of [model.id, ...model.aliases]) modelIds.set(alias, model);
}

export function findModel(id) {
  return typeof id === 'string' ? modelIds.get(id.toLowerCase()) : undefined;
}

// One name for a model however a tool spelled it: a listed alias (Copilot writes
// claude-sonnet-4.6), or a dated snapshot (gpt-5.4-2026-03-05). This groups
// usage for display only. A price still needs the exact ID to be listed.
export function canonicalModel(id) {
  if (typeof id !== 'string') return id;
  const undated = id.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
  return (findModel(id) ?? findModel(undated))?.id ?? undated;
}
