import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { scan } from '../src/scan.js';
import { agentLabel } from '../src/story.js';
import { BADGE, badge, badgePixels, scanFrame, xterm256 } from '../src/scan-indicator.js';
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
  const open = badgePixels(BADGE, false), wink = badgePixels(BADGE, true);
  const at = (pixels, x, y) => pixels[Math.floor(y / 76 * BADGE)][Math.floor(x / 76 * BADGE)];
  // Round: each row is symmetric, the corners are off the disc, the middle rows are full.
  for (const row of open) assert.deepEqual(row.map(Boolean), row.map(Boolean).reverse());
  for (const [x, y] of [[0, 0], [75, 0], [0, 75], [75, 75]]) assert.equal(at(open, x, y), null);
  assert.ok(open[BADGE / 2].every(Boolean));
  assert.deepEqual(open.map(row => row.filter(Boolean).length), open.map(row => row.filter(Boolean).length).reverse());
  assert.deepEqual(at(open, 10, 38).rgb, [205, 236, 116], 'the disc is the lime accent');
  assert.deepEqual(at(open, 38, 31).rgb, [31, 31, 31], 'the head is the card ground');
  assert.equal(at(open, 30, 40).lit, true, 'left eye');
  assert.equal(at(open, 38, 53).lit, true, 'smile');
  assert.equal(at(open, 38, 46).lit, false, 'between the eyes and the smile');
  assert.equal(at(open, 46, 37).lit, true, 'the open right eye is round');
  assert.equal(at(wink, 46, 37).lit, false, 'the winking eye is a bar, with nothing above it');
  assert.equal(at(wink, 46, 40).lit, true);
  assert.deepEqual(open.map(row => row.map(Boolean)), wink.map(row => row.map(Boolean)), 'only the eye changes');
});

test('the badge is drawn in half blocks in truecolor, 256 colours, or none', () => {
  assert.equal(xterm256([205, 236, 116]), 192);
  assert.equal(xterm256([31, 31, 31]), 234);
  for (const colors of ['truecolor', '256', null]) {
    const lines = badge(false, colors);
    assert.equal(lines.length, BADGE / 2);
    for (const line of lines) assert.equal([...visible(line)].length, BADGE);
  }
  assert.match(badge(false, 'truecolor').join(''), /\x1b\[0;38;2;205;236;116m█/);
  assert.match(badge(false, '256').join(''), /\x1b\[0;38;5;192m█/);
  assert.ok(!badge(false, null).join('').includes('\x1b'));
  assert.equal(badge(false, null)[0], '      ▄▄▄██████▄▄▄      ');
  assert.notDeepEqual(badge(true, null), badge(false, null));
});

test('frames carry the status beside the badge, wink on schedule, and never reach the last column', () => {
  const frame = tick => scanFrame({ tick, step: 'Codex', count: 1234 });
  const text = frame(0).map(visible).join('\n');
  assert.match(text, /Reading your coding-agent logs/);
  assert.match(text, /Checking Codex/);
  assert.match(text, /1,234 files read/);
  const badgeOf = lines => lines.map(line => visible(line).slice(0, BADGE));
  assert.deepEqual([0, 19, 20, 24, 25].map(tick => badgeOf(frame(tick)).join() === badgeOf(frame(0)).join() ? 'open' : 'wink'),
    ['open', 'open', 'wink', 'wink', 'open']);
  assert.match(scanFrame({ step: null }).join(''), /Adding it all up/);
  assert.match(scanFrame({}).join(''), /Looking for agent logs/);
  assert.match(scanFrame({ count: 1 }).join(''), /1 file read/);
  for (const columns of [10, 30, 51, 52, 60, 200]) {
    for (const rows of [5, 13, 14, 40]) {
      for (const colors of ['truecolor', '256', null]) {
        const lines = scanFrame({ tick: 22, step: 'DeepSeek Harness', count: 1234567, columns, rows, colors });
        assert.equal(lines.length, columns > BADGE + 27 && rows >= BADGE / 2 + 2 ? BADGE / 2 : 1, `${columns}x${rows}`);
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
  assert.ok(text.endsWith(`\x1b[${BADGE / 2 - 1}A\r\x1b[J\x1b[?25h`), 'the indicator is erased and the cursor shown');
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
