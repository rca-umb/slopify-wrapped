import { homedir } from 'node:os';
import { join } from 'node:path';
import { mergeEvents, mergeToolEvents } from '../core.js';
import { mergeActivityEvents } from '../activity.js';
import { scanGemini } from './gemini.js';
import { children } from './io.js';
import { scanVsCode, vscodeStores } from './vscode.js';
import { scanOpenCode } from './opencode.js';
import { scanAntigravity } from './antigravity.js';
import { scanGrok } from './grok.js';
import { ohMyPiRoots, piRoots, scanPi } from './pi.js';
import { hermesRoots, scanHermes } from './hermes.js';
import { ampRoots, scanAmp } from './amp.js';
import { clineRoots, scanCline } from './cline.js';
import { qwenRoots, scanQwen } from './qwen.js';
import { kimiRoots, scanKimi } from './kimi.js';
import { openClawRoots, scanOpenClaw } from './openclaw.js';
import { deepSeekRoots, scanDeepSeek } from './deepseek.js';

// [agent, scan option, reader, default roots] for agents that keep everything under one kind of folder.
const READERS = [
  ['pi', 'piDirs', scanPi, piRoots],
  ['oh-my-pi', 'ohMyPiDirs', (root, out) => scanPi(root, out, 'oh-my-pi'), ohMyPiRoots],
  ['hermes', 'hermesDirs', scanHermes, hermesRoots],
  ['amp', 'ampDirs', scanAmp, ampRoots],
  ['cline', 'clineDirs', scanCline, clineRoots],
  ['qwen-code', 'qwenDirs', scanQwen, qwenRoots],
  ['kimi-cli', 'kimiDirs', scanKimi, kimiRoots],
  ['openclaw', 'openClawDirs', scanOpenClaw, openClawRoots],
  ['deepseek-harness', 'deepSeekDirs', scanDeepSeek, deepSeekRoots],
];

function vscodeRoot(home, env) {
  if (process.platform === 'win32') return env.APPDATA ?? join(home, 'AppData', 'Roaming');
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support');
  return env.XDG_CONFIG_HOME ?? join(home, '.config');
}

// Google kept Antigravity's conversations in a different folder for each product
// it shipped during 2026 (the editor, the standalone app, the CLI, backups).
async function antigravityRoots(home, env, diagnostics) {
  const configured = env.ANTIGRAVITY_DATA_DIR?.split(',').map(path => path.trim()).filter(Boolean);
  if (configured?.length) return configured;
  const gemini = join(home, '.gemini');
  const named = (await children(gemini, diagnostics)).filter(entry => entry.isDirectory() && /^antigravity(?:-[\w.-]+)?$/.test(entry.name));
  return [...named.map(entry => join(gemini, entry.name)), join(home, '.config', 'antigravity')];
}

// `home` and `env` say where the default folders are looked for; every `...Dirs` option replaces one agent's defaults.
// onProgress({ agent, diagnostics }) is called as each agent is started, as in scan().
export async function scanExtraAgents({ machineId, diagnostics, nativeClaudeSessions, home = homedir(), env = process.env, onProgress = () => {}, ...dirs }) {
  const { vscodeDirs, geminiDirs, opencodeDirs, antigravityDirs, grokDirs } = dirs;
  const sources = [
    // Read as one, so a call with no figure is estimated from every store's recorded calls.
    ['vscode-copilot', scanVsCode, [vscodeDirs ?? vscodeStores(vscodeRoot(home, env))]],
    ['gemini-cli', scanGemini, geminiDirs ?? [join(home, '.gemini', 'tmp')]],
    ['opencode', scanOpenCode, opencodeDirs ?? [env.OPENCODE_DATA_DIR ?? join(env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'opencode')]],
    ['grok', scanGrok, grokDirs ?? [env.GROK_HOME || join(home, '.grok')]],
    ...READERS.map(([agent, option, reader, roots]) => [agent, reader, dirs[option] ?? roots(home, env)]),
  ];
  const out = { machineId, diagnostics, nativeClaudeSessions, events: [], toolEvents: [], activityEvents: [] };
  for (const [agent, scanSource, roots] of sources) {
    onProgress({ agent, diagnostics });
    for (const root of new Set(roots)) await scanSource(root, out);
  }
  // Copies of one conversation are matched across every Antigravity folder at once.
  onProgress({ agent: 'antigravity', diagnostics });
  await scanAntigravity([...new Set(antigravityDirs ?? await antigravityRoots(home, env, diagnostics))], out);
  return { events: mergeEvents(out.events), toolEvents: mergeToolEvents(out.toolEvents),
    activityEvents: mergeActivityEvents(out.activityEvents) };
}
