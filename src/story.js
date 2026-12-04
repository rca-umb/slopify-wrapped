import { currency, number, percent, politeness, rudeness } from './presentation.js';

// The Wrapped as an ordered list of screens. Each screen is plain data, built
// only from the recap summary, so the page and the share images cannot show
// anything the terminal recap would not. A screen with nothing to say is left out.

const AGENTS = { 'claude-code': 'Claude Code', codex: 'Codex', 'copilot-cli': 'Copilot CLI',
  'gemini-cli': 'Gemini CLI', 'vscode-copilot': 'VS Code Copilot', opencode: 'OpenCode', antigravity: 'Antigravity', grok: 'Grok Build',
  pi: 'Pi', 'oh-my-pi': 'oh-my-pi', hermes: 'Hermes', amp: 'Amp', cline: 'Cline', 'qwen-code': 'Qwen Code',
  'kimi-cli': 'Kimi CLI', openclaw: 'OpenClaw', 'deepseek-harness': 'DeepSeek Harness' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];
const WEEKDAYS = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday' };

const capital = word => word.charAt(0).toUpperCase() + word.slice(1);
const words = suffix => suffix.split('-').filter(Boolean).map(word => ` ${capital(word)}`).join('');
const plural = (count, one, many = `${one}s`) => count === 1 ? one : many;

export const agentLabel = id => AGENTS[id] ?? id;

// A readable name for a well-known model ID. Anything unfamiliar is shown as recorded.
export function modelLabel(id) {
  if (typeof id !== 'string') return String(id);
  const name = id.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
  let match;
  if ((match = /^claude-([a-z]+)-(\d+)(?:[-.](\d+))?$/.exec(name))) return `Claude ${capital(match[1])} ${match[2]}${match[3] ? `.${match[3]}` : ''}`;
  if ((match = /^claude-(\d+)(?:[-.](\d+))?-([a-z]+)$/.exec(name))) return `Claude ${match[1]}${match[2] ? `.${match[2]}` : ''} ${capital(match[3])}`;
  if ((match = /^gpt-(\d[a-z\d.]*)((?:-[a-z]+)*)$/.exec(name))) return `GPT-${match[1]}${words(match[2])}`;
  if ((match = /^gemini-(\d[\d.]*)((?:-[a-z]+)*)$/.exec(name))) return `Gemini ${match[1]}${words(match[2])}`;
  return id;
}

export function compact(value) {
  const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  for (const [index, [size, unit]] of units.entries()) {
    if (value < size) continue;
    const scaled = value / size;
    const digits = scaled >= 100 ? Math.round(scaled) : scaled >= 10 ? scaled.toFixed(1) : scaled.toFixed(2);
    return Number(digits) >= 1000 && index ? `1.00${units[index - 1][1]}` : `${digits}${unit}`;
  }
  return String(Math.round(value));
}

function day(date) {
  const [, month, dayOfMonth] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)?.slice(1).map(Number) ?? [];
  return MONTHS[month - 1] ? `${MONTHS[month - 1]} ${dayOfMonth}` : date;
}

const dollars = usd => usd >= 1000 ? { text: `$${number(Math.round(usd))}`, count: { value: Math.round(usd), prefix: '$' } }
  : usd >= 0.01 ? { text: currency(usd), count: { value: usd, prefix: '$', decimals: 2 } } : { text: currency(usd) };
const whole = (value, suffix = '') => ({ text: `${number(value)}${suffix}`, count: { value, suffix } });
const ranked = (rows, field, label, limit = 5) => {
  const top = rows[0]?.[field] || 1;
  return rows.slice(0, limit).map(row => ({ name: label(row.name), value: compact(row[field]), share: row[field] / top }));
};

export function buildStory(summary) {
  const s = summary;
  const slides = [];
  const add = slide => slides.push(slide);
  const { pricing, activity, history } = s;

  add({ id: 'intro', theme: 'ink', layout: 'hero', eyebrow: 'SLOPIFY WRAPPED', hero: { text: String(s.year) },
    lines: s.events || s.toolCalls ? 'Your year with AI coding agents, in numbers.' : 'No usage found for this year. Try another --year, or run slopify demo.',
    facts: s.events ? [{ label: 'SESSIONS', value: number(s.sessions) },
      { label: plural(s.agents.length, 'AGENT').toUpperCase(), value: number(s.agents.length) },
      { label: plural(s.models.length, 'MODEL').toUpperCase(), value: number(s.models.length) }] : [] });

  if (s.events && s.totalTokens) {
    add({ id: 'tokens', theme: 'cobalt', layout: 'hero', eyebrow: 'TOTAL TOKENS',
      hero: { text: compact(s.totalTokens), count: { value: s.totalTokens, compact: true } },
      lines: `${number(s.totalTokens)} tokens went through a model on your behalf.`,
      facts: [{ label: 'READ FROM CACHE', value: `${compact(s.tokens.cacheRead)} · ${percent(s.tokens.cacheRead, s.totalTokens)}` },
        { label: 'NEW INPUT', value: compact(s.tokens.input + s.tokens.cacheWrite) },
        { label: 'WRITTEN BY MODELS', value: compact(s.tokens.output) }] });
    add({ id: 'agents', theme: 'lime', layout: 'rank', eyebrow: plural(s.agents.length, 'YOUR AGENT', 'YOUR TOP AGENTS'),
      headline: agentLabel(s.agents[0].name),
      lines: s.agents.length === 1 ? 'The only agent you needed.' : `${percent(s.agents[0].tokens, s.totalTokens)} of your tokens, across ${number(s.agents.length)} agents.`,
      ranks: ranked(s.agents, 'tokens', agentLabel) });
    add({ id: 'models', theme: 'pink', layout: 'rank', eyebrow: plural(s.models.length, 'YOUR MODEL', 'YOUR TOP MODELS'),
      headline: modelLabel(s.models[0].name),
      lines: s.models.length === 1 ? 'One model, all year.' : `${percent(s.models[0].tokens, s.totalTokens)} of your tokens, out of ${number(s.models.length)} models you tried.`,
      ranks: ranked(s.models, 'tokens', modelLabel) });
  }

  if (pricing?.pricedEvents > 0) {
    const records = pricing.pricedEvents + pricing.unpricedEvents;
    const facts = [];
    if (pricing.recordedUsd > 0) {
      facts.push({ label: 'FROM YOUR AGENTS’ OWN COST RECORDS', value: currency(pricing.recordedUsd) },
        { label: 'ESTIMATED FROM LIST PRICES', value: currency(Math.max(0, pricing.knownUsd - pricing.recordedUsd)) });
    }
    facts.push({ label: 'USAGE RECORDS WITH A PRICE', value: `${number(pricing.pricedEvents)} of ${number(records)}` });
    add({ id: 'cost', theme: 'sun', layout: 'hero', eyebrow: 'AT API PRICES', hero: dollars(pricing.knownUsd),
      lines: 'What this year would have cost pay-as-you-go.', facts });
    if (pricing.mostExpensiveDay) {
      const top = pricing.mostExpensiveDay;
      add({ id: 'expensive-day', theme: 'coral', layout: 'hero', eyebrow: 'MOST EXPENSIVE DAY', hero: dollars(top.usd),
        lines: `On ${day(top.date)} you burned through more than on any other day.`,
        facts: s.busiestDay ? [{ label: 'BUSIEST DAY BY TOKENS', value: `${day(s.busiestDay.name)} · ${compact(s.busiestDay.tokens)}` }] : [] });
    }
  }

  if (s.events && s.totalTokens) {
    const share = s.weekendTokens / s.totalTokens;
    const facts = [];
    if (s.weekendModel) facts.push({ label: 'WEEKEND FAVORITE', value: modelLabel(s.weekendModel.name) });
    if (s.busiestWeekday) facts.push({ label: 'BUSIEST DAY OF THE WEEK', value: WEEKDAYS[s.busiestWeekday.name] ?? s.busiestWeekday.name });
    const pct = Math.round(share * 100);
    add({ id: 'weekend', theme: 'violet', layout: 'hero', eyebrow: 'WEEKEND WARRIOR', hero: { text: `${pct}%`, count: { value: pct, suffix: '%' } },
      // Two days in seven is an even spread.
      lines: `of your tokens were spent on Saturdays and Sundays. ${share > 2 / 7 ? 'No days off.' : 'Weekends were mostly yours.'}`, facts });
    if (s.lateNights > 0) {
      add({ id: 'late-night', theme: 'ink', layout: 'hero', eyebrow: 'LATE-NIGHT PROMPTING', hero: whole(s.lateNights),
        lines: `${plural(s.lateNights, 'night')} you were still prompting at 3 am.`, facts: [] });
    }
  }

  const polite = politeness(s);
  if (polite.turns > 0) {
    const favorite = activity.politeAgents[0];
    const words = [polite.pleases && 'please', polite.thanks && 'thanks'].filter(Boolean).join(' or ');
    add({ id: 'polite', theme: 'pink', layout: 'hero', eyebrow: 'HOW POLITE!', hero: whole(polite.turns),
      lines: `${plural(polite.turns, 'time')} you said ${words} to an agent.`,
      facts: [{ label: 'PLEASE', value: number(polite.pleases) }, { label: 'THANK YOU', value: number(polite.thanks) },
        ...(favorite ? [{ label: 'MOST POLITE TO', value: `${agentLabel(favorite.name)} · ${number(favorite.turns)}` }] : [])] });
  }

  const rude = rudeness(s);
  if (rude.turns > 0) {
    const target = activity.swearAgents[0];
    add({ id: 'rude', theme: 'coral', layout: 'hero', eyebrow: 'HOW RUDE!', hero: whole(rude.turns),
      lines: `${plural(rude.turns, 'time')} you swore in a prompt.`,
      facts: [...(target ? [{ label: 'MOST SWORN AT', value: `${agentLabel(target.name)} · ${number(target.turns)}` }] : []),
        { label: 'SESSIONS WITH A SWEAR', value: number(activity.swearSessions) },
        ...(polite.turns ? [{ label: 'PLEASE AND THANK YOU', value: number(polite.turns) }] : [])] });
  }

  if (history?.earlyAdopter) {
    const { model, days, date } = history.earlyAdopter;
    const facts = [{ label: 'FIRST RECORDED USE', value: day(date) }];
    if (history.launchWeek) {
      const week = history.launchWeek;
      facts.push({ label: `${modelLabel(week.model).toUpperCase()} LAUNCH WEEK`, value: `${compact(week.tokens)} tokens` },
        { label: 'THE WEEK BEFORE', value: `${compact(week.priorWeekTokens)} tokens` });
    }
    add({ id: 'early-adopter', theme: 'lime', layout: 'hero', eyebrow: 'EARLY ADOPTER',
      hero: days === 0 ? { text: 'Day one' } : whole(days, ` ${plural(days, 'day')}`),
      lines: days === 0 ? `You were using ${modelLabel(model)} the day it launched.` : `from the launch of ${modelLabel(model)} to your first session with it.`, facts });
  }
  if (history?.legacyModel) {
    const { model, successor, days, date } = history.legacyModel;
    add({ id: 'legacy-model', theme: 'paper', layout: 'hero', eyebrow: 'THE ONE YOU WON’T LET GO', hero: whole(days, ` ${plural(days, 'day')}`),
      lines: `after ${modelLabel(successor)} launched, you were still using ${modelLabel(model)}.`,
      facts: [{ label: 'LAST RECORDED USE', value: day(date) }] });
  }

  if (s.toolCalls > 0) {
    add({ id: 'tools', theme: 'sun', layout: 'rank', eyebrow: 'TOOL CALLS', headline: number(s.toolCalls), count: { value: s.toolCalls },
      lines: 'commands, edits and lookups your agents ran for you.',
      ranks: s.tools.slice(0, 5).map(row => ({ name: row.name, value: number(row.calls), share: row.calls / (s.tools[0].calls || 1) })) });
    if (s.mcpCalls > 0 && s.mcpServers !== undefined) {
      const range = s.mcpServersMax > s.mcpServers;
      add({ id: 'mcp', theme: 'violet', layout: 'hero', eyebrow: 'MCP COLLECTOR',
        hero: range ? { text: `${number(s.mcpServers)}–${number(s.mcpServersMax)}` } : whole(s.mcpServers),
        lines: `MCP ${plural(range ? 2 : s.mcpServers, 'server')} plugged into your agents.`,
        facts: [{ label: 'CALLS TO MCP TOOLS', value: number(s.mcpCalls) }] });
    }
  }

  if (activity?.permissionModes?.length) {
    const handsOff = activity.handsOffSessions ?? 0;
    const most = activity.permissionModes[0].sessions || 1;
    add({ id: 'permissions', theme: 'coral', layout: 'rank', eyebrow: 'YOLO MODE', headline: handsOff ? number(handsOff) : 'Never', ...(handsOff ? { count: { value: handsOff } } : {}),
      lines: handsOff ? `${plural(handsOff, 'session')} ran with permission prompts switched off.` : 'Not one session ran with permission prompts switched off.',
      ranks: activity.permissionModes.slice(0, 5).map(row => ({ name: row.mode,
        value: `${number(row.sessions)} ${plural(row.sessions, 'session')}`, share: row.sessions / most })) });
  }

  // The closing card shows only the year, the token total, three agents and five models.
  if (s.events) {
    add({ id: 'summary', theme: 'cobalt', layout: 'summary', eyebrow: `YOUR ${s.year} WRAPPED`, hero: { text: number(s.totalTokens) },
      lines: 'tokens',
      columns: [{ label: 'TOP AGENTS', rows: s.agents.slice(0, 3).map(row => agentLabel(row.name)) },
        { label: 'TOP MODELS', rows: s.models.slice(0, 5).map(row => modelLabel(row.name)) }] });
  }
  return slides;
}
