import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { scan } from '../src/scan.js';
import { agentLabel } from '../src/story.js';
import { robot, scanFrame, withScanProgress } from '../src/terminal.js';
import { claude } from './helpers.js';

const OPEN = '│  ●   ●  │', WINK = '│  ●   ━  │';
const visible = line => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

function terminal({ isTTY = true, columns = 80, rows = 24 } = {}) {
  const writes = [];
  return { writes, output: { isTTY, columns, rows, write: text => { writes.push(text); return true; } } };
}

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

test('the frame shows the robot open, then winking its right eye, then open again', () => {
  assert.deepEqual(robot(false), ['     ●', '╭────┴────╮', OPEN, '│   ╰─╯   │', '╰─────────╯']);
  assert.equal(robot(true)[2], WINK);
  const frames = [0, 19, 20, 24, 25].map(tick => scanFrame({ tick, agent: 'codex', files: 1234 }));
  assert.deepEqual(frames.map(lines => lines[2].includes(WINK) ? 'wink' : lines[2].includes(OPEN) ? 'open' : '?'),
    ['open', 'open', 'wink', 'wink', 'open']);
  const text = frames[0].join('\n');
  assert.match(text, /Reading your coding-agent logs/);
  assert.match(text, /Checking Codex/);
  assert.match(text, /1,234 files read/);
  assert.match(scanFrame({ agent: null }).join('\n'), /Adding it all up/);
  assert.match(scanFrame({}).join('\n'), /Looking for agent logs/);
  assert.match(scanFrame({ files: 1 }).join('\n'), /1 file read/);
});

test('frames fit the terminal: colour only when asked, one line when narrow or short, never the last column', () => {
  assert.ok(!scanFrame({ agent: 'claude-code' }).join('').includes('\x1b'));
  assert.ok(scanFrame({ agent: 'claude-code', color: true }).join('').includes('\x1b[38;5;191m'));
  for (const columns of [10, 30, 40, 41, 45, 60, 200]) {
    for (const rows of [3, 24]) {
      for (const color of [false, true]) {
        const lines = scanFrame({ tick: 22, agent: 'deepseek-harness', files: 1234567, columns, rows, color });
        assert.equal(lines.length, columns > 40 && rows >= 6 ? 5 : 1, `${columns}x${rows}`);
        for (const line of lines) assert.ok([...visible(line)].length < columns, `${columns}x${rows}: ${visible(line)}`);
      }
    }
  }
  assert.equal(scanFrame({ tick: 22, agent: 'codex', columns: 60, rows: 4 })[0], '[●‿━] ⠹ Checking Codex · 0 files read');
});

test('nothing is drawn when the stream is not an interactive terminal', async () => {
  for (const [stream, env] of [[{ isTTY: false }, {}], [{}, { CI: 'true' }], [{}, { TERM: 'dumb' }]]) {
    const { writes, output } = terminal(stream);
    const result = await withScanProgress(async onProgress => {
      onProgress({ agent: 'codex', diagnostics: { files: 3 } });
      await wait(250);
      return 'done';
    }, { output, env });
    assert.equal(result, 'done');
    assert.deepEqual(writes, []);
  }
});

test('on a terminal the robot animates, follows the agent, and the terminal is restored at the end', async () => {
  const { writes, output } = terminal();
  const listeners = process.listenerCount('SIGINT');
  const result = await withScanProgress(async onProgress => {
    assert.equal(process.listenerCount('SIGINT'), listeners + 1);
    onProgress({ agent: 'claude-code', diagnostics: { files: 7 } });
    await wait(350);
    onProgress({ agent: 'codex', diagnostics: { files: 9 } });
    return 'done';
  }, { output, env: {} });
  assert.equal(result, 'done');
  assert.ok(writes[0].startsWith('\x1b[?25l'), 'the cursor is hidden while drawing');
  assert.ok(writes.length >= 3, `${writes.length} frames`);
  assert.ok(writes.some(text => text.includes('Checking Claude Code') && text.includes('7 files read')));
  assert.ok(writes.some(text => text.includes('Checking Codex')), 'a new agent is drawn at once');
  assert.ok(writes.slice(1).every(text => text.startsWith('\x1b[4A\r\x1b[J')), 'each frame replaces the last');
  assert.equal(writes.at(-1), '\x1b[4A\r\x1b[J\x1b[?25h', 'the indicator is erased and the cursor shown');
  assert.equal(process.listenerCount('SIGINT'), listeners);
  assert.ok(writes.every(text => text.includes('\x1b[38;5;191m') || text.endsWith('\x1b[?25h')));
  const count = writes.length;
  await wait(250);
  assert.equal(writes.length, count, 'no timer keeps drawing');
});

test('NO_COLOR frames carry cursor movement but no colour', async () => {
  const { writes, output } = terminal();
  await withScanProgress(async onProgress => { onProgress({ agent: 'codex', diagnostics: { files: 1 } }); await wait(150); },
    { output, env: { NO_COLOR: '1' } });
  assert.ok(writes.length >= 2);
  assert.ok(writes.every(text => !/\x1b\[[0-9;]*m/.test(text)));
});

test('a scan that throws still erases the indicator and shows the cursor', async () => {
  const { writes, output } = terminal({ columns: 30 });
  const listeners = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM'), process.listenerCount('exit')];
  await assert.rejects(withScanProgress(async onProgress => {
    onProgress({ agent: 'copilot-cli', diagnostics: { files: 2 } });
    await wait(250);
    throw new Error('scan failed');
  }, { output, env: {} }), /scan failed/);
  assert.ok(writes.length >= 2);
  assert.ok(writes.some(text => text.includes('[●‿●]')), 'a narrow terminal gets the one-line robot');
  assert.equal(writes.at(-1), '\r\x1b[J\x1b[?25h');
  assert.deepEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM'), process.listenerCount('exit')], listeners);
  const count = writes.length;
  await wait(250);
  assert.equal(writes.length, count);
});

test('a scan that ends before the first frame draws nothing and leaves the cursor alone', async () => {
  const { writes, output } = terminal();
  assert.equal(await withScanProgress(async onProgress => { onProgress({ agent: 'codex', diagnostics: { files: 0 } }); return 1; },
    { output, env: {} }), 1);
  assert.deepEqual(writes, []);
});
