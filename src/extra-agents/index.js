import { homedir } from 'node:os';
import { join } from 'node:path';
import { mergeEvents, mergeToolEvents } from '../core.js';
import { mergeActivityEvents } from '../activity.js';
import { scanGemini } from './gemini.js';
import { children } from './io.js';
import { scanVsCode } from './vscode.js';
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

// [scan option, reader, default roots] for agents that keep everything under one kind of folder.
const READERS = [
  ['piDirs', scanPi, piRoots],
  ['ohMyPiDirs', (root, out) => scanPi(root, out, 'oh-my-pi'), ohMyPiRoots],
  ['hermesDirs', scanHermes, hermesRoots],
  ['ampDirs', scanAmp, ampRoots],
  ['clineDirs', scanCline, clineRoots],
  ['qwenDirs', scanQwen, qwenRoots],
  ['kimiDirs', scanKimi, kimiRoots],
  ['openClawDirs', scanOpenClaw, openClawRoots],
  ['deepSeekDirs', scanDeepSeek, deepSeekRoots],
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
export async function scanExtraAgents({ machineId, diagnostics, nativeClaudeSessions, home = homedir(), env = process.env, ...dirs }) {
  const { vscodeDirs, geminiDirs, opencodeDirs, antigravityDirs, grokDirs } = dirs;
  const sources = [
    [scanVsCode, vscodeDirs ?? [join(vscodeRoot(home, env), 'Code', 'User', 'workspaceStorage')]],
    [scanGemini, geminiDirs ?? [join(home, '.gemini', 'tmp')]],
    [scanOpenCode, opencodeDirs ?? [env.OPENCODE_DATA_DIR ?? join(env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'opencode')]],
    [scanGrok, grokDirs ?? [env.GROK_HOME || join(home, '.grok')]],
    ...READERS.map(([option, reader, roots]) => [reader, dirs[option] ?? roots(home, env)]),
  ];
  const out = { machineId, diagnostics, nativeClaudeSessions, events: [], toolEvents: [], activityEvents: [] };
  for (const [scanSource, roots] of sources) {
    for (const root of new Set(roots)) await scanSource(root, out);
  }
  // Copies of one conversation are matched across every Antigravity folder at once.
  await scanAntigravity([...new Set(antigravityDirs ?? await antigravityRoots(home, env, diagnostics))], out);
  return { events: mergeEvents(out.events), toolEvents: mergeToolEvents(out.toolEvents),
    activityEvents: mergeActivityEvents(out.activityEvents) };
}
