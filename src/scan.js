import { readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createClaudeParser } from './adapters/claude.js';
import { createCodexParser, createCodexLineage } from './adapters/codex.js';
import { createCopilotParser, canonicalizeCopilot } from './adapters/copilot.js';
import { createToolParser } from './adapters/tools.js';
import { createActivityParser, mergeActivityEvents } from './activity.js';
import { readCopilotDatabase } from './copilot-database.js';
import { mergeEvents, mergeToolEvents } from './core.js';
import { logCodec, readLogLines } from './log-files.js';

async function* logFiles(directory, diagnostics) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code !== 'ENOENT') diagnostics.unreadableFiles++;
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    // Do not follow symlinks out of the selected log roots.
    if (entry.isDirectory()) yield* logFiles(path, diagnostics);
    else if (entry.isFile() && logCodec(entry.name)) yield path;
  }
}

// Metadata-only sessions are legitimate. Warn only when a nonempty JSONL file
// contains no recognizable record envelope at all.
function knownEnvelope(agent, record) {
  if (!record || typeof record !== 'object') return false;
  if (agent === 'codex' && !record.type && (record.usage || record.response?.usage || record.result?.usage)) return true;
  if (typeof record.type !== 'string') return false;
  if (agent === 'copilot-cli') return /^[a-z_]+\.[a-z_]+/.test(record.type);
  if (agent === 'codex') return ['session_meta','event_msg','response_item','turn_context','compacted','token_usage_record','thread.started','turn.started','turn.completed','response.completed','item.started','item.updated','item.completed'].includes(record.type);
  return typeof record.sessionId === 'string' || ['assistant','user','system','progress','summary','file-history-snapshot','queue-operation'].includes(record.type);
}

async function scanFile(agent, path, session, state) {
  const { diagnostics, machineId, codexLineage, toolEvents, activityEvents } = state;
  const parse = agent === 'claude-code' ? createClaudeParser(session)
    : agent === 'copilot-cli' ? createCopilotParser(session) : createCodexParser(session, diagnostics, codexLineage);
  const events = agent === 'copilot-cli' ? state.copilotEvents : state.events;
  const parseTools = createToolParser(agent, session, diagnostics);
  const observe = createActivityParser(agent, session);
  let parsed = false, recognized = false;
  for await (const line of readLogLines(path, diagnostics)) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); }
    catch { diagnostics.malformedLines++; continue; }
    parsed = true;
    recognized ||= knownEnvelope(agent, record);
    let event;
    try { event = parse(record); }
    catch { diagnostics.invalidRecords++; }
    // Activity attribution observes input messages as well as usage events, and
    // attaches only a hashed turn reference to matched usage before it is copied.
    let activities = [], tools = [];
    try { activities = observe(record, event); }
    catch { diagnostics.invalidActivityRecords++; }
    try { tools = parseTools(record); }
    catch { diagnostics.invalidToolRecords++; }
    parse.observeAuxiliary?.(record, activities, tools);
    for (const activity of activities) activityEvents.push({ ...activity, machineId });
    for (const tool of tools) toolEvents.push({ ...tool, machineId });
    if (event) { recognized = true; events.push({ ...event, machineId }); }
  }
  if (parsed && !recognized) diagnostics.unsupportedLogFiles++;
}

export async function scan({ claudeDirs = [], codexDirs = [], copilotDirs = [], copilotDbs = [], machineId, extraAgents }) {
  const diagnostics = { files: 0, malformedLines: 0, invalidRecords: 0,
    unreadableFiles: 0, counterResets: 0, forkedSessions: 0, unresolvedForks: 0,
    copilotDatabaseErrors: 0, copilotDatabaseSessions: 0, invalidToolRecords: 0, invalidActivityRecords: 0,
    unsupportedCompressedFiles: 0, unsupportedLogFiles: 0, oversizedLines: 0 };
  const state = { machineId, diagnostics, events: [], toolEvents: [], activityEvents: [], copilotEvents: [], codexLineage: createCodexLineage() };
  const seen = new Set();
  for (const [agent, roots] of [['claude-code', claudeDirs], ['codex', codexDirs], ['copilot-cli', copilotDirs]]) {
    for (const root of roots) {
      for await (const path of logFiles(root, diagnostics)) {
        const filename = basename(path).replace(/\.jsonl(?:\.[^.]+)?$/, '');
        if (agent === 'copilot-cli' && filename !== 'events') continue;
        let canonical;
        try { canonical = `${agent}:${await realpath(path)}`; }
        catch { diagnostics.unreadableFiles++; continue; }
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        diagnostics.files++;
        await scanFile(agent, path, agent === 'copilot-cli' ? basename(dirname(path)) : filename, state);
      }
    }
  }
  const inherited = state.codexLineage.inheritedIds(diagnostics);
  const original = event => !inherited.has(event.id);
  const events = state.events.filter(original);
  const normalizedCopilot = canonicalizeCopilot(state.copilotEvents);
  for (const event of normalizedCopilot) events.push(event);
  const excludedSessions = new Set(normalizedCopilot.map(event => event.sessionId));
  const seenDatabases = new Set();
  for (const path of copilotDbs) {
    let canonical;
    try { canonical = await realpath(path); }
    catch (error) {
      if (error.code !== 'ENOENT') diagnostics.copilotDatabaseErrors++;
      continue;
    }
    if (seenDatabases.has(canonical)) continue;
    seenDatabases.add(canonical);
    for (const event of await readCopilotDatabase(canonical, { machineId, diagnostics, excludedSessions })) events.push(event);
  }
  let extra = {};
  if (extraAgents) {
    const { scanExtraAgents } = await import('./extra-agents/index.js');
    const nativeClaudeSessions = new Set(events.filter(event => event.agent === 'claude-code').map(event => event.sessionId));
    extra = await scanExtraAgents({ ...extraAgents, diagnostics, machineId, nativeClaudeSessions });
  }
  return { events: mergeEvents(events, extra.events ?? []), toolEvents: mergeToolEvents(state.toolEvents.filter(original), extra.toolEvents ?? []),
    activityEvents: mergeActivityEvents(state.activityEvents.filter(original), extra.activityEvents ?? []), diagnostics };
}
