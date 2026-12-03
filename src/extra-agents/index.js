import { homedir } from 'node:os';
import { join } from 'node:path';
import { mergeEvents, mergeToolEvents } from '../core.js';
import { mergeActivityEvents } from '../activity.js';
import { scanGemini } from './gemini.js';
import { scanVsCode } from './vscode.js';
import { scanOpenCode } from './opencode.js';

function vscodeRoot(home) {
  if (process.platform === 'win32') return process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support');
  return process.env.XDG_CONFIG_HOME ?? join(home, '.config');
}

export async function scanExtraAgents({ machineId, vscodeDirs, geminiDirs, opencodeDirs, diagnostics, nativeClaudeSessions }) {
  const home = homedir();
  const sources = [
    [scanVsCode, vscodeDirs ?? [join(vscodeRoot(home), 'Code', 'User', 'workspaceStorage')]],
    [scanGemini, geminiDirs ?? [join(home, '.gemini', 'tmp')]],
    [scanOpenCode, opencodeDirs ?? [process.env.OPENCODE_DATA_DIR ?? join(process.env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'opencode')]],
  ];
  const out = { machineId, diagnostics, nativeClaudeSessions, events: [], toolEvents: [], activityEvents: [] };
  for (const [scanSource, roots] of sources) {
    for (const root of new Set(roots)) await scanSource(root, out);
  }
  return { events: mergeEvents(out.events), toolEvents: mergeToolEvents(out.toolEvents),
    activityEvents: mergeActivityEvents(out.activityEvents) };
}
