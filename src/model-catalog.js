// USD per million text tokens. Column order is uncached input, cached read, output.
export const PRICE_DATE = '2026-12-03';
const claudePrices = 'https://platform.claude.com/docs/en/about-claude/pricing';
const geminiPrices = 'https://ai.google.dev/gemini-api/docs/pricing';
const googleReleases = 'https://ai.google.dev/gemini-api/docs/changelog';
const longGpt = { threshold: 272_000, inputFactor: 2, outputFactor: 1.5 };
const longSonnet = { threshold: 200_000, inputFactor: 2, outputFactor: 1.5 };
const longGemini = { threshold: 200_000, inputFactor: 2, outputFactor: 1.5 };

function claude(id, rates, released, article, family, aliases = [], options = {}) {
  return { id, provider: 'anthropic', rates, released, family, aliases, prices: claudePrices,
    releaseSource: 'https://www.anthropic.com/news/' + article, tiers: { batch: 0.5 }, ...options };
}

function gpt(id, rates, released, article, family, aliases = [], options = {}) {
  return { id, provider: 'openai', rates, released, family, aliases,
    prices: 'https://developers.openai.com/api/docs/models/' + id,
    releaseSource: article && 'https://openai.com/index/' + article, ...options };
}

function gemini(id, rates, released, family, options = {}) {
  return { id, provider: 'google', rates, released, family, aliases: ['models/' + id],
    prices: geminiPrices, releaseSource: googleReleases, ...options };
}

const gptTiers = { fast: 2, priority: 2, batch: 0.5, flex: 0.5 };
const codexTiers = { fast: 2, priority: 2 };
const nextGpt = { long: longGpt, meteredWrites: true };
const nextGptTiers = { ...gptTiers, ultrafast: 6 };
const gpt62Tiers = { batch: 0.5, priority: 2, fast: 2, ultrafast: 3 };
const fastClaude = { batch: 0.5, fast: 2 };

// Model nicknames, arbitrary version suffixes and deployment names never match by prefix.
export const MODELS = [
  claude('claude-3-7-sonnet', [3, 0.30, 15], '2025-02-24', 'claude-3-7-sonnet', 'Claude Sonnet', ['claude-3-7-sonnet-20250219']),
  claude('claude-sonnet-4', [3, 0.30, 15], '2025-05-22', 'claude-4', 'Claude Sonnet', ['claude-sonnet-4-20250514'], { long: longSonnet }),
  claude('claude-sonnet-4-5', [3, 0.30, 15], '2025-09-29', 'claude-sonnet-4-5', 'Claude Sonnet', ['claude-sonnet-4.5', 'claude-sonnet-4-5-20250929'], { long: longSonnet }),
  claude('claude-sonnet-4-6', [3, 0.30, 15], '2026-02-17', 'claude-sonnet-4-6', 'Claude Sonnet', ['claude-sonnet-4.6']),
  claude('claude-sonnet-5', [2, 0.20, 10], '2026-06-30', 'claude-sonnet-5', 'Claude Sonnet'),
  claude('claude-sonnet-5-5', [2, 0.10, 10], '2026-09-28', 'claude-sonnet-5-5', 'Claude Sonnet', ['claude-sonnet-5.5']),
  claude('claude-opus-4', [15, 1.50, 75], '2025-05-22', 'claude-4', 'Claude Opus', ['claude-opus-4-20250514']),
  claude('claude-opus-4-1', [15, 1.50, 75], '2025-08-05', 'claude-opus-4-1', 'Claude Opus', ['claude-opus-4.1', 'claude-opus-4-1-20250805']),
  claude('claude-opus-4-5', [5, 0.50, 25], '2025-11-24', 'claude-opus-4-5', 'Claude Opus', ['claude-opus-4.5', 'claude-opus-4-5-20251101']),
  claude('claude-opus-4-6', [5, 0.50, 25], '2026-02-05', 'claude-opus-4-6', 'Claude Opus', ['claude-opus-4.6']),
  claude('claude-opus-4-7', [5, 0.50, 25], '2026-04-16', 'claude-opus-4-7', 'Claude Opus', ['claude-opus-4.7']),
  claude('claude-opus-4-8', [5, 0.50, 25], '2026-05-28', 'claude-opus-4-8', 'Claude Opus', ['claude-opus-4.8']),
  claude('claude-opus-5', [5, 0.50, 25], '2026-07-24', 'claude-opus-5', 'Claude Opus', [], { tiers: fastClaude }),
  claude('claude-opus-5-5', [4, 0.20, 20], '2026-09-22', 'claude-opus-5-5', 'Claude Opus', ['claude-opus-5.5'], { tiers: fastClaude }),
  claude('claude-haiku-4-5', [1, 0.10, 5], '2025-10-15', 'claude-haiku-4-5', 'Claude Haiku', ['claude-haiku-4.5', 'claude-haiku-4-5-20251001']),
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
];

const modelIds = new Map();
for (const model of MODELS) {
  for (const alias of [model.id, ...model.aliases]) modelIds.set(alias, model);
}

export function findModel(id) {
  return typeof id === 'string' ? modelIds.get(id.toLowerCase()) : undefined;
}
