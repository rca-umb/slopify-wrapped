import { setTimeout as wait } from 'node:timers/promises';
import { currency, dailyEstimate, politeness, percent, number, rudeness } from './presentation.js';
import { agentLabel } from './story.js';

function ranking(rows, field, limit) {
  return rows.slice(0, limit).map(row => `${row.name.padEnd(26)} ${number(row[field])}`);
}

function chapters(summary) {
  const pages = [];
  const add = (title, ...lines) => pages.push({ title, lines });
  const { pricing, activity, history } = summary;
  const hasActivity = activity?.gratitudeTurns || activity?.pleaseTurns || activity?.swearTurns || activity?.permissionModes?.length;
  add(`SLOPIFY WRAPPED / ${summary.year}`,
    `${number(summary.sessions)} sessions · ${number(summary.events)} usage records · ${summary.timezone}`);
  if (!summary.events && !summary.toolCalls && !hasActivity) {
    add('No usage found for this year.', 'Choose another --year or run slopify-wrapped demo.');
    return pages;
  }
  if (summary.events) {
    const week = [
      `${number(summary.weekendTokens)} weekend tokens · ${percent(summary.weekendTokens, summary.totalTokens)} of your usage`,
      `${number(summary.weekdayTokens)} weekday tokens`,
    ];
    if (summary.weekendModel) week.push(`Weekend favorite · ${summary.weekendModel.name}`);
    if (summary.busiestWeekday) week.push(`Busiest weekday · ${summary.busiestWeekday.name}`);
    if (summary.busiestDay) week.push(`Busiest date · ${summary.busiestDay.name} · ${number(summary.busiestDay.tokens)} tokens`);
    if (summary.lateNights > 0) week.push(`3 am usage on ${number(summary.lateNights)} ${summary.lateNights === 1 ? 'night' : 'nights'}`);
    add('WEEKEND WARRIOR', ...week);
    add('ON REPEAT', `${number(summary.tokens.cacheRead)} tokens read from cache`, `${number(summary.tokens.cacheWrite)} tokens written to cache`);
  }
  if (pricing && summary.events) {
    const cost = dailyEstimate(summary);
    const estimates = pricing.pricedEvents ? [`${currency(pricing.knownUsd)} across priced usage records`] : ['Estimate unavailable'];
    if (cost.recorded) estimates.push(cost.recorded);
    estimates.push(cost.coverage);
    if (cost.day) estimates.push(`${cost.day.date} · ${currency(cost.day.usd)} · highest known daily estimate`);
    add('WHAT THIS WOULD HAVE COST AT API PRICES', ...estimates);
  }
  if (activity) {
    const thanks = politeness(summary);
    if (thanks.turns) add('HOW POLITE!', thanks.said, `Across ${thanks.sessions}`, ...(thanks.favorite ? [`Most polite to · ${thanks.favorite}`] : []));
    const swears = rudeness(summary);
    if (swears.turns) add('HOW RUDE!', swears.said, `Across ${swears.sessions}`, ...(swears.favorite ? [`Most sworn at · ${swears.favorite}`] : []));
    if (activity.permissionModes.length) add('RECORDED PERMISSION MODES', ...activity.permissionModes.map(({ mode, sessions }) =>
      `${mode} · ${number(sessions)} ${sessions === 1 ? 'session' : 'sessions'}`));
  }
  if (history?.earlyAdopter) {
    const { model, days, date } = history.earlyAdopter;
    add('EARLY ADOPTER', `${model} · ${date}`, days === 0 ? 'First observed use on launch day' : `First observed use ${number(days)} days after launch`);
  }
  if (history?.legacyModel) {
    const { model, successor, days, date } = history.legacyModel;
    add('THE ONE YOU KEPT', `${model} · ${date}`, `Used ${number(days)} days after ${successor} launched`);
  }
  if (history?.launchWeek) {
    const { model, tokens, priorWeekTokens } = history.launchWeek;
    add('LAUNCH WEEK', `${model} launch · ${number(tokens)} tokens across all models`, `Preceding week · ${number(priorWeekTokens)} tokens`);
  }
  if (summary.toolCalls) {
    const servers = summary.mcpServersMax > summary.mcpServers ? `${number(summary.mcpServers)}–${number(summary.mcpServersMax)}` : number(summary.mcpServers ?? 0);
    const noun = servers === '1' ? 'server' : 'servers';
    add(`${number(summary.toolCalls)} RECORDED TOOL CALLS`, ...ranking(summary.toolsByAgent, 'calls', Infinity),
      `${number(summary.mcpCalls)} MCP calls${summary.mcpServers === undefined ? '' : ` · ${servers} distinct ${noun}`}`);
    add('YOUR TOOLS', ...ranking(summary.tools, 'calls', 5));
  } else add('TOOL CALLS', 'No tool calls found in available logs.');
  const finale = [`${number(summary.totalTokens)} TOKENS`];
  if (summary.events) {
    finale.push('', 'TOP AGENTS BY TOKENS', ...ranking(summary.agents, 'tokens', 3),
      '', 'TOP MODELS BY TOKENS', ...ranking(summary.models, 'tokens', 5));
  }
  add(`YOUR ${summary.year} WRAPPED`, ...finale);
  return pages;
}

function formatPage(page, color) {
  const title = color ? `\x1b[1;96m${page.title}\x1b[0m` : page.title;
  return `\n  ${title}\n${page.lines.map(line => `  ${line}\n`).join('')}`;
}

export function render(summary) {
  return chapters(summary).map(page => formatPage(page, false)).join('');
}

export async function reveal(summary, { animate = true, output = process.stdout } = {}) {
  const interactive = output.isTTY && process.env.TERM !== 'dumb' && !process.env.CI;
  const color = interactive && process.env.NO_COLOR === undefined;
  for (const [index, page] of chapters(summary).entries()) {
    if (index > 0 && animate && interactive) await wait(300);
    output.write(formatPage(page, color));
  }
}

// The winking robot of the share-card badge: an antenna, a rounded head, a round
// left eye, a right eye that closes to a bar, and a smile.
export function robot(winking) {
  return ['     ●', '╭────┴────╮', `│  ●   ${winking ? '━' : '●'}  │`, '│   ╰─╯   │', '╰─────────╯'];
}

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const FRAME_MS = 100;
// The robot winks for the last 5 of every 25 frames: 2 s open, then 0.5 s shut.
const BLINK = 25, SHUT = 5;
const fit = (text, width) => text.length > width ? text.slice(0, Math.max(0, width - 1)) + (width > 0 ? '…' : '') : text;

// One frame of the scan indicator, as lines that never reach the last column.
// Narrow or short terminals get a one-line version instead of the robot.
export function scanFrame({ tick = 0, agent, files = 0, columns = 80, rows = 24, color = false }) {
  const winking = tick % BLINK >= BLINK - SHUT;
  const paint = (code, text) => color && code && text ? `\x1b[${code}m${text}\x1b[0m` : text;
  const step = agent ? `Checking ${agentLabel(agent)}` : agent === null ? 'Adding it all up' : 'Looking for agent logs';
  const doing = `${SPINNER[tick % SPINNER.length]} ${step}`;
  const count = `${number(files)} ${files === 1 ? 'file' : 'files'} read`;
  const width = columns - 1;
  if (width < 40 || rows < 6) {
    return [paint('38;5;191', fit(`[●‿${winking ? '━' : '●'}]`, width)) + fit(` ${doing} · ${count}`, width - 5)];
  }
  const text = ['', 'Reading your coding-agent logs', doing, count, ''];
  const styles = [null, '1', null, '2', null];
  return robot(winking).map((line, i) => text[i]
    ? paint('38;5;191', line.padEnd(11)) + '   ' + paint(styles[i], fit(text[i], width - 14)) : paint('38;5;191', line));
}

// Animates scanFrame on a terminal while task(onProgress) runs, and always
// leaves the terminal as it found it. Anything that is not an interactive
// terminal (a pipe, a file, CI, TERM=dumb) gets nothing at all.
export async function withScanProgress(task, { output = process.stderr, env = process.env } = {}) {
  if (!output.isTTY || env.TERM === 'dumb' || env.CI) return task(() => {});
  const color = env.NO_COLOR === undefined;
  let agent, diagnostics, tick = 0, height = 0;
  const erase = () => height > 1 ? `\x1b[${height - 1}A\r\x1b[J` : '\r\x1b[J';
  const draw = () => {
    const lines = scanFrame({ tick: tick++, agent, files: diagnostics?.files ?? 0,
      columns: output.columns || 80, rows: output.rows || 24, color });
    output.write((height ? erase() : '\x1b[?25l') + lines.join('\n'));
    height = lines.length;
  };
  const restore = () => {
    if (height) output.write(erase() + '\x1b[?25h');
    height = 0;
  };
  // Clean up, then let the signal do what it would have done without us.
  const interrupt = signal => { stop(); process.kill(process.pid, signal); };
  const timer = setInterval(draw, FRAME_MS);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupt);
    process.off('exit', restore);
    restore();
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrupt);
  process.on('exit', restore);
  try {
    return await task(update => {
      const changed = update.agent !== agent;
      ({ agent, diagnostics } = update);
      // Show a new step at once: the work after it may not let the timer run for a while.
      if (changed && height) draw();
    });
  } finally { stop(); }
}
