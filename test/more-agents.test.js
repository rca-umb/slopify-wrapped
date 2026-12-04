import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { estimateUsd } from '../src/pricing.js';
import { agentLabel } from '../src/story.js';

const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const at = Date.parse('2026-09-20T10:01:02.000Z');
const iso = new Date(at).toISOString();
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function put(path, ...lines) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines.map(line => JSON.stringify(line)).join('\n'));
}

// One request of 10 input and 5 output tokens in each agent's own layout,
// under the folder each agent uses by default.
async function home(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-more-agents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reply = model => ({ role: 'assistant', model, content: privateText,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.03 } } });
  for (const folder of ['.pi', '.omp']) {
    await put(join(root, folder, 'agent', 'sessions', privateText, '2026-09-20T10-00-00-000Z_s1.jsonl'),
      { type: 'session', id: 's1', timestamp: iso, cwd: privateText },
      { type: 'message', id: 'a1', parentId: null, timestamp: iso, message: reply('claude-sonnet-4-5') });
  }
  await mkdir(join(root, '.hermes'));
  const db = new DatabaseSync(join(root, '.hermes', 'state.db'));
  db.exec(`CREATE TABLE sessions (id TEXT, model TEXT, started_at REAL, input_tokens INTEGER, output_tokens INTEGER,
    cache_read_tokens INTEGER, cache_write_tokens INTEGER, actual_cost_usd REAL, title TEXT)`);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('h1', 'glm-5.3', at / 1000, 10, 5, 0, 0, 0.04, privateText);
  db.close();
  await put(join(root, '.local', 'share', 'amp', 'threads', 'T-1.json'), { id: 'T-1', title: privateText,
    messages: [{ role: 'user', content: privateText }, { role: 'assistant', messageId: 1,
      usage: { model: 'claude-sonnet-4-5', inputTokens: 10, outputTokens: 5, timestamp: iso } }] });
  await put(join(root, '.cline', 'tasks', 't1', 'ui_messages.json'), [{ type: 'say', say: 'api_req_started', ts: at,
    text: JSON.stringify({ request: privateText, tokensIn: 10, tokensOut: 5, cacheReads: 0, cacheWrites: 0, cost: 0.02 }),
    modelInfo: { modelId: 'claude-sonnet-4-5' } }]);
  await put(join(root, '.qwen', 'projects', privateText, 'chats', 'chat.jsonl'), { type: 'assistant', sessionId: 'q1', timestamp: iso,
    model: 'qwen3-coder-plus', text: privateText, usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } });
  await put(join(root, '.kimi-code', 'sessions', privateText, 'k1', 'agents', 'main', 'wire.jsonl'), { type: 'usage.record',
    usageScope: 'turn', time: at, model: 'kimi-code/k3', usage: { inputOther: 10, output: 5, inputCacheRead: 0, inputCacheCreation: 0 } });
  await put(join(root, '.openclaw', 'agents', 'main', 'sessions', 'o1.jsonl'), { type: 'message', timestamp: iso, message: reply('gpt-5.2') });
  await put(join(root, '.dsh', 'sessions', privateText, 'd1', 'session.jsonl'), { type: 'session', id: 'd1', createdAt: at, cwd: privateText },
    { type: 'request/context', seq: 1, time: at, data: { model: 'deepseek-v4-flash', prompt: privateText } },
    { type: 'assistant/message', seq: 2, time: at, data: { text: privateText, usage: { inputTokens: 10, outputTokens: 5 } } });
  const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, XDG_CONFIG_HOME: join(root, '.config'),
    XDG_DATA_HOME: join(root, '.local', 'share'), CLAUDE_CONFIG_DIR: root, CODEX_HOME: root };
  for (const name of ['PI_AGENT_DIR', 'HERMES_HOME', 'AMP_DATA_DIR', 'CLINE_DATA_DIR', 'QWEN_DATA_DIR', 'KIMI_DATA_DIR', 'OPENCLAW_DIR',
    'DSH_HOME', 'GROK_HOME', 'ANTIGRAVITY_DATA_DIR', 'OPENCODE_DATA_DIR']) delete env[name];
  return { root, env };
}

test('CLI finds the nine newer agents under the home directory and exports only their numbers', async t => {
  const { root, env } = await home(t);
  const path = join(root, 'stats.json');
  const exported = spawnSync(process.execPath, [cli, 'export', path, '--data-dir', join(root, 'data'), '--year', '2026'], { encoding: 'utf8', env });
  assert.equal(exported.status, 0, exported.stderr);
  const text = await readFile(path, 'utf8');
  assert.doesNotMatch(text + exported.stdout + exported.stderr, /PRIVATE_MARKER/);
  const { events } = JSON.parse(text);
  assert.deepEqual(events.map(event => [event.agent, event.model, event.tokens.input, event.tokens.output, event.recordedUsd]).sort(), [
    ['amp', 'claude-sonnet-4-5', 10, 5, undefined],
    ['cline', 'claude-sonnet-4-5', 10, 5, 0.02],
    ['deepseek-harness', 'deepseek-v4-flash', 10, 5, undefined],
    ['hermes', 'glm-5.3', 10, 5, 0.04],
    ['kimi-cli', 'k3', 10, 5, undefined],
    ['oh-my-pi', 'claude-sonnet-4-5', 10, 5, 0.03],
    ['openclaw', 'gpt-5.2', 10, 5, 0.03],
    ['pi', 'claude-sonnet-4-5', 10, 5, 0.03],
    ['qwen-code', 'qwen3-coder-plus', 10, 5, undefined],
  ]);
  assert.ok(events.every(event => event.timestamp === iso));
  // Every one has a recorded cost or a list price.
  assert.ok(events.every(event => estimateUsd(event) > 0));
  assert.ok(events.every(event => agentLabel(event.agent) !== event.agent || event.agent === 'oh-my-pi'));
});

test('a directory flag replaces that agent\'s default folder and leaves the others alone', async t => {
  const { root, env } = await home(t);
  const nowhere = join(root, 'nowhere');
  const flags = ['pi', 'omp', 'hermes', 'amp', 'cline', 'qwen', 'kimi', 'openclaw'].flatMap(name => [`--${name}-dir`, nowhere]);
  const shown = spawnSync(process.execPath, [cli, '--terminal', '--no-animation', '--data-dir', join(root, 'data'), '--year', '2026', ...flags],
    { encoding: 'utf8', env });
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /deepseek-harness +15/);
  assert.doesNotMatch(shown.stdout, /\b(pi|oh-my-pi|hermes|amp|cline|qwen-code|kimi-cli|openclaw) +\d/);
  const moved = spawnSync(process.execPath, [cli, '--terminal', '--no-animation', '--data-dir', join(root, 'other'), '--year', '2026', ...flags,
    '--deepseek-dir', nowhere, '--kimi-dir', join(root, '.kimi-code')], { encoding: 'utf8', env });
  assert.equal(moved.status, 0, moved.stderr);
  assert.match(moved.stdout, /kimi-cli +15/);
  assert.doesNotMatch(moved.stdout, /deepseek-harness/);
});
