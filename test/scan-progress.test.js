import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { scan } from '../src/scan.js';
import { agentLabel } from '../src/story.js';
import { BADGE_COLUMNS, BADGE_ROWS, badge, badgePixels, scanFrame } from '../src/scan-indicator.js';
import { withScanProgress } from '../src/terminal.js';
import { claude } from './helpers.js';

const visible = line => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const busy = ms => { const end = Date.now() + ms; while (Date.now() < end); };

// A stand-in terminal: a file the worker writes to, as it would to stderr.
async function terminal(t, { isTTY = true, columns = 100, rows = 30 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-indicator-'));
  const path = join(root, 'tty');
  const fd = openSync(path, 'w');
  t.after(() => { try { closeSync(fd); } catch {} return rm(root, { recursive: true, force: true }); });
  return { output: { isTTY, columns, rows, fd }, written: () => readFileSync(path, 'utf8') };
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
  assert.deepEqual(seen.map(([agent]) => agent), ['claude-code', 'codex', 'copilot-cli', 'vscode-copilot', 'gemini-cli',
    'opencode', 'grok', 'pi', 'oh-my-pi', 'hermes', 'amp', 'cline', 'qwen-code', 'kimi-cli', 'openclaw',
    'deepseek-harness', 'antigravity', null]);
  assert.deepEqual(seen.slice(0, 2).map(([, files]) => files), [0, 2], 'the count is read while scanning, not after');
  // Every agent is shown by the name the rest of the product uses.
  assert.deepEqual(seen.slice(0, -1).map(([agent]) => agentLabel(agent)), ['Claude Code', 'Codex', 'Copilot CLI',
    'VS Code Copilot', 'Gemini CLI', 'OpenCode', 'Grok Build', 'Pi', 'oh-my-pi', 'Hermes', 'Amp', 'Cline', 'Qwen Code',
    'Kimi CLI', 'OpenClaw', 'DeepSeek Harness', 'Antigravity']);
});

test('scan without extra agents or a progress callback still works', async () => {
  const result = await scan({ claudeDirs: [join(tmpdir(), 'slopify-missing-dir')], machineId: 'machine' });
  assert.deepEqual(result.events, []);
});

test('the badge is a round disc with a dark head, lime eyes and smile, and winks its right eye', () => {
  const open = badgePixels(false), wink = badgePixels(true);
  assert.equal(open.length, BADGE_ROWS * 2);
  // Round: every row is one unbroken span centred on the badge, the disc is the
  // same below the middle as above, and only the middle rows reach the sides.
  for (const row of open) {
    assert.equal(row.length, BADGE_COLUMNS);
    assert.match(row, /^(\.*)[#o]+\1$/);
  }
  const widths = open.map(row => row.replaceAll('.', '').length);
  assert.deepEqual(widths, widths.toReversed());
  assert.deepEqual(widths.slice(0, BADGE_ROWS), widths.slice(0, BADGE_ROWS).toSorted((a, b) => a - b));
  assert.ok(widths[0] < BADGE_COLUMNS / 2);
  assert.equal(widths[BADGE_ROWS], BADGE_COLUMNS);
  assert.equal(open[12][3], '#', 'the disc is lime');
  assert.equal(open[4][12], 'o', 'antenna');
  assert.equal(open[9][12], 'o', 'head');
  assert.equal(open[12][9], '#', 'left eye');
  assert.equal(open[11][15], '#', 'the open right eye matches the left');
  assert.equal(open[17][12], '#', 'smile');
  assert.equal(open[14][12], 'o', 'between the eyes and the smile');
  assert.equal(wink[12][15], '#', 'the winking eye is a bar');
  const changed = open.flatMap((row, y) => [...row].flatMap((pixel, x) => pixel === wink[y][x] ? [] : [`${x},${y}:${wink[y][x]}`]));
  assert.deepEqual(changed, ['14,11:o', '15,11:o', '16,11:o', '14,13:o', '15,13:o', '16,13:o'], 'only the eye changes');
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
        assert.equal(lines.length, columns > BADGE_COLUMNS + 27 && rows >= BADGE_ROWS + 2 ? BADGE_ROWS : 1, `${columns}x${rows}`);
        for (const line of lines) assert.ok([...visible(line)].length < columns, `${columns}x${rows}: ${visible(line)}`);
      }
    }
  }
  assert.equal(scanFrame({ tick: 22, step: 'Codex', columns: 60, rows: 4 })[0], '[●‿━] ⠹ Checking Codex · 0 files read');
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
  const result = await withScanProgress(async onProgress => {
    assert.deepEqual(listeners(), before.map(count => count + 1));
    onProgress({ agent: 'claude-code', diagnostics });
    // Never yield to the event loop: only another thread can draw now.
    const end = Date.now() + 700;
    while (Date.now() < end) { diagnostics.files++; busy(20); }
    onProgress({ agent: null, diagnostics });
    busy(250);
    return 'done';
  }, { output, env: { COLORTERM: 'truecolor' } });
  assert.equal(result, 'done');
  const text = written();
  const frames = text.split('\x1b[K\x1b[J').length - 1;
  assert.ok(frames >= 5, `${frames} frames`);
  assert.ok(text.startsWith('\x1b[?25l'), 'the cursor is hidden while drawing');
  assert.match(text, /38;2;205;236;116/);
  assert.match(text, /Checking Claude Code/);
  assert.match(text, /Adding it all up/);
  assert.ok(new Set(text.match(/[\d,]+ files read/g)).size >= 3, 'the file count moves');
  assert.ok(text.endsWith(`\x1b[${BADGE_ROWS - 1}A\r\x1b[J\x1b[?25h`), 'the indicator is erased and the cursor shown');
  assert.deepEqual(listeners(), before);
  assert.deepEqual(Object.getOwnPropertyDescriptor(diagnostics, 'files'),
    { value: diagnostics.files, writable: true, enumerable: true, configurable: true });
  assert.ok(diagnostics.files > 10);
  await wait(250);
  assert.equal(written(), text, 'nothing is drawn after the end');
});

test('NO_COLOR frames move the cursor but carry no colour', async t => {
  const { output, written } = await terminal(t);
  await withScanProgress(async onProgress => { onProgress({ agent: 'codex', diagnostics: { files: 1 } }); busy(350); },
    { output, env: { NO_COLOR: '1', COLORTERM: 'truecolor' } });
  const text = written();
  assert.ok(text.split('\x1b[K\x1b[J').length > 2);
  assert.ok(!/\x1b\[[0-9;]*m/.test(text));
  assert.ok(text.includes(badge(false, null)[5]));
});

test('a scan that throws still erases the indicator and shows the cursor', async t => {
  const { output, written } = await terminal(t, { columns: 30 });
  const before = listeners();
  await assert.rejects(withScanProgress(async onProgress => {
    onProgress({ agent: 'copilot-cli', diagnostics: { files: 2 } });
    busy(350);
    throw new Error('scan failed');
  }, { output, env: {} }), /scan failed/);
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
