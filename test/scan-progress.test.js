import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { scan } from '../src/scan.js';
import { agentLabel } from '../src/story.js';
import { frameWriter, scanFrame } from '../src/scan-indicator.js';
import { AGENTS } from '../src/storage.js';
import { withScanProgress } from '../src/terminal.js';
import { claude } from './helpers.js';

const visible = line => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const busy = ms => { const end = Date.now() + ms; while (Date.now() < end); };
const frames = text => text.split('\x1b[K\x1b[J').length - 1;
// Holds the thread, as a scan does, until the terminal shows what the test waits for. However long
// the worker takes to start, the test sees the same thing; the limit only ends a run where it never draws.
function hold(written, shown, each = () => {}) {
  for (const end = Date.now() + 20_000; !shown(written()) && Date.now() < end; busy(20)) each();
}

// A stand-in terminal: a file the worker writes to, as it would to stderr.
async function terminal(t, { isTTY = true, columns = 100, rows = 30 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-indicator-'));
  const path = join(root, 'tty');
  const fd = openSync(path, 'w');
  t.after(() => { try { closeSync(fd); } catch {} return rm(root, { recursive: true, force: true }); });
  return { output: { isTTY, columns, rows, fd }, written: () => readFileSync(path, 'utf8') };
}
// The badge is 25 columns by 12 lines.
const BADGE_COLUMNS = 25, BADGE_ROWS = 12;
// The badge as a full-size frame draws it, winking or not: each line's first 25
// columns, with the codes that end its colour.
function badge(winking, colors) {
  return scanFrame({ tick: winking ? 20 : 0, columns: 200, rows: 40, colors }).map(line => {
    let columns = 0, at = 0;
    while (columns < BADGE_COLUMNS) {
      const code = /^\x1b\[[0-9;]*m/.exec(line.slice(at));
      if (code) at += code[0].length;
      else { at += [...line.slice(at)][0].length; columns++; }
    }
    return line.slice(0, at) + /^(?:\x1b\[[0-9;]*m)*/.exec(line.slice(at))[0];
  });
}
const listeners = () => ['SIGINT', 'SIGTERM', 'exit'].map(name => process.listenerCount(name));

test('scan reports every agent as it starts, then the combining step, with a live file count', async t => {
  const root = await mkdtemp(join(tmpdir(), 'slopify-progress-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const claudeDir = join(root, 'claude');
  await mkdir(claudeDir);
  await writeFile(join(claudeDir, 'one.jsonl'), JSON.stringify(claude()));
  await writeFile(join(claudeDir, 'two.jsonl'), JSON.stringify(claude({ id: 'msg-two' })));
  const seen = [];
  const result = await scan({ claudeDirs: [claudeDir], codexDirs: [join(root, 'none')], machineId: 'machine',
    extraAgents: { home: root, env: {} }, onProgress: ({ agent, diagnostics }) => seen.push([agent, diagnostics.files]) });
  assert.equal(result.events.length, 2);
  const agents = seen.slice(0, -1).map(([agent]) => agent);
  assert.deepEqual(agents.toSorted(), AGENTS.toSorted());
  assert.equal(seen.at(-1)[0], null);
  assert.deepEqual([seen[0][1], seen.at(-1)[1]], [0, 2], 'the count is read while scanning, not after');
  // Every agent is shown by the name the rest of the product uses.
  assert.deepEqual(Object.fromEntries(agents.map(agent => [agent, agentLabel(agent)])), { 'claude-code': 'Claude Code', codex: 'Codex',
    'copilot-cli': 'Copilot CLI', 'vscode-copilot': 'VS Code Copilot', 'gemini-cli': 'Gemini CLI', opencode: 'OpenCode', grok: 'Grok Build',
    pi: 'Pi', 'oh-my-pi': 'oh-my-pi', hermes: 'Hermes', amp: 'Amp', cline: 'Cline', 'qwen-code': 'Qwen Code', 'kimi-cli': 'Kimi CLI',
    openclaw: 'OpenClaw', 'deepseek-harness': 'DeepSeek Harness', antigravity: 'Antigravity' });
});

test('the badge is drawn two pixels to a cell, in truecolor, 256 colours, or none', () => {
  for (const colors of ['truecolor', '256', null]) {
    for (const winking of [false, true]) {
      const lines = badge(winking, colors);
      assert.equal(lines.length, BADGE_ROWS);
      for (const line of lines) {
        assert.equal([...visible(line)].length, BADGE_COLUMNS);
        assert.equal((line.match(/\x1b\[[0-9;]*m/g) ?? ['\x1b[0m']).at(-1), '\x1b[0m', 'no colour leaks past the badge');
      }
    }
  }
  // In colour, a cell of one colour is a space on that background, so a
  // terminal that leaves a gap above its block characters shows no stripes.
  const lime = '2;205;236;116', dark = '2;31;31;31', truecolor = badge(false, 'truecolor');
  assert.ok(!/[█▀]/.test(truecolor.join('')));
  assert.ok(truecolor[5].startsWith(`\x1b[0;48;${lime}m      \x1b[0;48;${dark}m  \x1b[0;48;${dark};38;${lime}m▄▄▄`));
  // The disc's top edge sits on the terminal's own background; its bottom edge
  // needs that background below lime, which reverse video gives.
  assert.ok(truecolor[0].startsWith(`      \x1b[0;38;${lime}m▄▄▄\x1b[0;48;${lime}m       `));
  assert.ok(truecolor.at(-1).startsWith(`      \x1b[0;7;38;${lime}m▄▄▄\x1b[0;48;${lime}m       `));
  assert.ok(badge(false, '256')[5].startsWith('\x1b[0;48;5;192m      \x1b[0;48;5;234m  \x1b[0;48;5;234;38;5;192m▄▄▄'));
  assert.ok(!badge(false, null).join('').includes('\x1b'));
  assert.equal(badge(false, null)[0], '      ▄▄▄███████▄▄▄      ');
  assert.equal(badge(false, null)[6], '██████  ███   ███  ██████');
  assert.equal(badge(true, null)[6], '██████  ███   ▀▀▀  ██████');
});

test('frames carry the status beside the badge, wink on schedule, and never reach the last column', () => {
  const frame = tick => scanFrame({ tick, step: 'Codex', count: 1234 });
  const text = frame(0).map(visible).join('\n');
  assert.match(text, /Reading your coding-agent logs/);
  assert.match(text, /Checking Codex/);
  assert.match(text, /1,234 files read/);
  const badgeOf = lines => lines.map(line => visible(line).slice(0, BADGE_COLUMNS));
  assert.deepEqual([0, 19, 20, 24, 25].map(tick => badgeOf(frame(tick)).join() === badgeOf(frame(0)).join() ? 'open' : 'wink'),
    ['open', 'open', 'wink', 'wink', 'open']);
  assert.match(scanFrame({ step: null }).join(''), /Adding it all up/);
  assert.match(scanFrame({}).join(''), /Looking for agent logs/);
  assert.match(scanFrame({ count: 1 }).join(''), /1 file read/);
  for (const columns of [10, 30, 52, 53, 60, 200]) {
    for (const rows of [5, 13, 14, 40]) {
      for (const colors of ['truecolor', '256', null]) {
        const lines = scanFrame({ tick: 22, step: 'DeepSeek Harness', count: 1234567, columns, rows, colors });
        assert.equal(lines.length, columns > 52 && rows >= 14 ? BADGE_ROWS : 1, `${columns}x${rows}`);
        for (const line of lines) assert.ok([...visible(line)].length < columns, `${columns}x${rows}: ${visible(line)}`);
      }
    }
  }
  assert.equal(scanFrame({ tick: 22, step: 'Codex', columns: 60, rows: 4 })[0], '[●‿━] ⠹ Checking Codex · 0 files read');
  // A terminal with no fallback font gets a spinner and a face it can draw.
  assert.equal(scanFrame({ tick: 22, step: 'Codex', columns: 60, rows: 4, plain: true })[0], '[o_-] - Checking Codex · 0 files read');
  assert.doesNotMatch(scanFrame({ tick: 3, step: 'Codex', plain: true }).join(''), /[\u2800-\u28ff]/);
});

test('a Windows console is drawn on through a tty stream, as text; anything else gets the bytes', async t => {
  const { output, written } = await terminal(t);
  const streamed = [];
  class Console { constructor(fd) { this.fd = fd; } on() {} write(text) { streamed.push([this.fd, text]); } }
  assert.equal(frameWriter(output.fd, { platform: 'win32', Stream: Console })('▄ ⠋'), true);
  assert.deepEqual(streamed, [[output.fd, '▄ ⠋']]);
  assert.equal(written(), '');
  // Not a console after all, like this stand-in file: the bytes are written as they are.
  class Refuses { constructor() { throw new Error('not a console'); } }
  assert.equal(frameWriter(output.fd, { platform: 'win32', Stream: Refuses })('a'), true);
  assert.equal(frameWriter(output.fd, { platform: 'linux', Stream: Console })('▄'), true);
  assert.equal(written(), 'a▄');
  assert.equal(streamed.length, 1);
});

test('the console window Windows had before Windows Terminal gets a spinner made of ASCII', async t => {
  const spinners = async env => {
    const { output, written } = await terminal(t);
    await withScanProgress(async onProgress => {
      onProgress({ agent: 'codex', diagnostics: { files: 1 } });
      hold(written, text => frames(text) >= 2);
    }, { output, env: { NO_COLOR: '1', ...env }, platform: 'win32' });
    return new Set(written().match(/. (?=Checking Codex)/g).map(match => match[0]));
  };
  assert.ok([...await spinners({})].every(spinner => '|/-\\'.includes(spinner)));
  for (const env of [{ WT_SESSION: 'a-session-id' }, { TERM_PROGRAM: 'vscode' }, { TERM: 'xterm-256color' }]) {
    assert.ok([...await spinners(env)].every(spinner => /[\u2800-\u28ff]/.test(spinner)), JSON.stringify(env));
  }
});

test('nothing is drawn when the stream is not an interactive terminal', async t => {
  for (const [stream, env] of [[{ isTTY: false }, {}], [{}, { CI: 'true' }], [{}, { TERM: 'dumb' }]]) {
    const { output, written } = await terminal(t, stream);
    const result = await withScanProgress(async onProgress => {
      onProgress({ agent: 'codex', diagnostics: { files: 3 } });
      busy(300);
      return 'done';
    }, { output, env });
    assert.equal(result, 'done');
    assert.equal(written(), '');
  }
});

test('the worker keeps drawing while the scan holds the main thread, then the terminal is restored', async t => {
  const { output, written } = await terminal(t);
  const before = listeners();
  const diagnostics = { files: 0 };
  let read = 0;
  const result = await withScanProgress(async onProgress => {
    assert.deepEqual(listeners(), before.map(count => count + 1));
    onProgress({ agent: 'claude-code', diagnostics });
    // Never yield to the event loop: only another thread can draw now.
    hold(written, text => frames(text) >= 5 && new Set(text.match(/[\d,]+ files read/g)).size >= 3, () => { diagnostics.files++; read++; });
    onProgress({ agent: null, diagnostics });
    hold(written, text => text.includes('Adding it all up'));
    return 'done';
  }, { output, env: { COLORTERM: 'truecolor' } });
  assert.equal(result, 'done');
  const text = written();
  assert.ok(frames(text) >= 5, `${frames(text)} frames`);
  assert.ok(text.startsWith('\x1b[?25l'), 'the cursor is hidden while drawing');
  assert.match(text, /38;2;205;236;116/);
  assert.match(text, /Checking Claude Code/);
  assert.match(text, /Adding it all up/);
  assert.ok(new Set(text.match(/[\d,]+ files read/g)).size >= 3, 'the file count moves');
  assert.ok(text.endsWith(`\x1b[${BADGE_ROWS - 1}A\r\x1b[J\x1b[?25h`), 'the indicator is erased and the cursor shown');
  assert.deepEqual(listeners(), before);
  assert.ok(read >= 3);
  assert.equal(diagnostics.files, read, 'the scan keeps its own count');
  await wait(250);
  assert.equal(written(), text, 'nothing is drawn after the end');
});

test('NO_COLOR frames move the cursor but carry no colour', async t => {
  const { output, written } = await terminal(t);
  await withScanProgress(async onProgress => {
    onProgress({ agent: 'codex', diagnostics: { files: 1 } });
    hold(written, text => frames(text) >= 2);
  }, { output, env: { NO_COLOR: '1', COLORTERM: 'truecolor' } });
  const text = written();
  assert.ok(frames(text) >= 2);
  assert.ok(!/\x1b\[[0-9;]*m/.test(text));
  assert.ok(text.includes(badge(false, null)[5]));
});

test('a scan that throws still erases the indicator and shows the cursor', async t => {
  const { output, written } = await terminal(t, { columns: 30 });
  const before = listeners();
  await assert.rejects(withScanProgress(async onProgress => {
    onProgress({ agent: 'copilot-cli', diagnostics: { files: 2 } });
    hold(written, text => frames(text) >= 1);
    throw new Error('scan failed');
    // WT_SESSION is needed so that we only have to check for one set of characters on Windows.
  }, { output, env: {WT_SESSION: 'test'}}), /scan failed/);
  const text = written();
  assert.ok(text.includes('[●‿●]'), 'a narrow terminal gets the one-line form');
  assert.ok(text.endsWith('\r\x1b[J\x1b[?25h'));
  assert.deepEqual(listeners(), before);
  await wait(250);
  assert.equal(written(), text);
});

test('a scan that ends before the first frame draws nothing and leaves the cursor alone', async t => {
  const { output, written } = await terminal(t);
  assert.equal(await withScanProgress(async onProgress => { onProgress({ agent: 'codex', diagnostics: { files: 0 } }); return 1; },
    { output, env: {} }), 1);
  await wait(200);
  assert.equal(written(), '');
});

test('a terminal that cannot be written to does not disturb the scan', async () => {
  const result = await withScanProgress(async onProgress => {
    onProgress({ agent: 'codex', diagnostics: { files: 0 } });
    busy(300);
    await wait(50);
    return 'done';
  }, { output: { isTTY: true, fd: 987654, columns: 100, rows: 30 }, env: {} });
  assert.equal(result, 'done');
});
