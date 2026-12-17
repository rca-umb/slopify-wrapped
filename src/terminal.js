import { setTimeout as wait } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { currency, dailyEstimate, politeness, percent, number, rudeness } from './presentation.js';
import { ADDING, DRAWING, LOOKING, RUNNING, SLOT, SLOTS, STOPPED, back, writeAll } from './scan-indicator.js';
import { AGENTS } from './storage.js';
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

export async function reveal(summary, { animate = true, output = process.stdout } = {}) {
  const interactive = output.isTTY && process.env.TERM !== 'dumb' && !process.env.CI;
  const color = interactive && process.env.NO_COLOR === undefined;
  for (const [index, page] of chapters(summary).entries()) {
    if (index > 0 && animate && interactive) await wait(300);
    output.write(formatPage(page, color));
  }
}

// Animates the logo badge on the terminal while task(onProgress) runs, and
// always leaves the terminal as it found it. A worker thread draws the frames,
// so the animation keeps time however long the scan holds this thread. Anything
// that is not an interactive terminal (a pipe, a file, CI, TERM=dumb) gets nothing.
export async function withScanProgress(task, { output = process.stderr, env = process.env, platform = process.platform } = {}) {
  if (!output.isTTY || env.TERM === 'dumb' || env.CI) return task(() => {});
  const slots = new Int32Array(new SharedArrayBuffer(SLOTS * 4));
  const resize = () => {
    Atomics.store(slots, SLOT.columns, output.columns || 80);
    Atomics.store(slots, SLOT.rows, output.rows || 24);
  };
  resize();
  slots[SLOT.step] = LOOKING;
  const colors = env.NO_COLOR !== undefined ? null : /^(?:truecolor|24bit)$/i.test(env.COLORTERM ?? '') ? 'truecolor' : '256';
  // Windows Terminal, VS Code and anything that names itself in TERM can draw every
  // character of the indicator; the console window Windows had before them cannot.
  const plain = platform === 'win32' && !env.WT_SESSION && env.TERM_PROGRAM !== 'vscode' && !env.TERM;
  let worker;
  try {
    worker = new Worker(new URL('./scan-indicator-worker.js', import.meta.url),
      { workerData: { shared: slots.buffer, fd: output.fd, colors, plain, labels: AGENTS.map(agentLabel) } });
  } catch { return task(() => {}); }
  // A worker that fails to load draws nothing, and the scan carries on without it.
  worker.on('error', () => {});
  worker.unref();

  // The file count reaches the worker through the scan's own counter: while the
  // indicator runs, diagnostics.files also stores each new value in the shared slots.
  let counted, files = 0;
  const release = () => {
    if (counted) Object.defineProperty(counted, 'files', { value: files, writable: true, enumerable: true, configurable: true });
    counted = undefined;
  };
  const count = diagnostics => {
    release();
    counted = diagnostics;
    files = diagnostics.files;
    Atomics.store(slots, SLOT.files, files);
    Object.defineProperty(diagnostics, 'files', { enumerable: true, configurable: true, get: () => files,
      set: value => { files = value; Atomics.store(slots, SLOT.files, value); } });
  };

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupt);
    process.off('exit', stop);
    output.off?.('resize', resize);
    // Wait (briefly: this also runs in an exit handler) for a frame being written to finish.
    const deadline = Date.now() + 250;
    let drawing;
    while ((drawing = Atomics.compareExchange(slots, SLOT.state, RUNNING, STOPPED) === DRAWING) && Date.now() < deadline) {
      Atomics.wait(slots, SLOT.state, DRAWING, Math.max(1, deadline - Date.now()));
    }
    Atomics.store(slots, SLOT.state, STOPPED);
    Atomics.notify(slots, SLOT.state);
    // A worker stuck mid-frame may have hidden the cursor without recording a height.
    const height = Atomics.load(slots, SLOT.height);
    if (height || drawing) {
      try { writeAll(output.fd, `${height ? back(height) : '\r'}\x1b[J\x1b[?25h`); } catch { /* The terminal is gone. */ }
    }
    release();
  };
  // Clean up, then let the signal do what it would have done without us.
  const interrupt = signal => { stop(); process.kill(process.pid, signal); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrupt);
  process.on('exit', stop);
  output.on?.('resize', resize);
  try {
    return await task(({ agent, diagnostics }) => {
      const index = AGENTS.indexOf(agent);
      Atomics.store(slots, SLOT.step, agent === null ? ADDING : index >= 0 ? index : LOOKING);
      if (diagnostics && diagnostics !== counted) count(diagnostics);
    });
  } finally { stop(); }
}
