import { readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { applyClaudeTallies, createClaudeParser, observeClaudeCost } from './adapters/claude.js';
import { claudeStatsRows, observeClaudeLine, readClaudeStats } from './adapters/claude-stats.js';
import { codexThreadRows, createCodexParser, createCodexLineage, readCodexThreads } from './adapters/codex.js';
import { createCopilotLedger, createCopilotParser, copilotUsage } from './adapters/copilot.js';
import { createToolParser } from './adapters/tools.js';
import { createActivityParser, mergeActivityEvents } from './activity.js';
import { readCopilotDatabase } from './copilot-database.js';
import { mergeEvents, mergeToolEvents, total } from './core.js';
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
    : agent === 'copilot-cli' ? createCopilotParser(session, state.copilotLedger) : createCodexParser(session, diagnostics, codexLineage);
  const events = agent === 'copilot-cli' ? state.copilotEvents : state.events;
  const parseTools = createToolParser(agent, session, diagnostics);
  const observe = createActivityParser(agent, session);
  let parsed = false, recognized = false, lastTime;
  const ids = [];
  for await (const line of readLogLines(path, diagnostics)) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); }
    catch { diagnostics.malformedLines++; continue; }
    parsed = true;
    recognized ||= knownEnvelope(agent, record);
    if (agent === 'claude-code') {
      if (typeof record?.timestamp === 'string') lastTime = record.timestamp;
      try { observeClaudeCost(state.claudeCosts, record, lastTime, ids); }
      catch { diagnostics.invalidRecords++; }
      // The usage parser below already reports a line it cannot read.
      try { observeClaudeLine(state.claudeLines, record, path.includes(`${sep}subagents${sep}`)); } catch {}
    }
    let usage = [];
    try { usage = [parse(record)].flat().filter(Boolean); }
    catch { diagnostics.invalidRecords++; }
    let activities = [], tools = [];
    try { activities = observe(record, usage.length > 0); }
    catch { diagnostics.invalidActivityRecords++; }
    try { tools = parseTools(record); }
    catch { diagnostics.invalidToolRecords++; }
    parse.observeAuxiliary?.(record, activities, tools);
    for (const activity of activities) activityEvents.push({ ...activity, machineId });
    for (const tool of tools) toolEvents.push({ ...tool, machineId });
    for (const row of usage) { recognized = true; ids.push(row.id); events.push({ ...row, machineId }); }
  }
  if (parsed && !recognized) diagnostics.unsupportedLogFiles++;
}

// onProgress({ agent, diagnostics }) is called as each agent's logs are started,
// and with agent null once every agent is read and the results are combined.
// diagnostics is the live counter object, so diagnostics.files can be read at any
// time for a running count without a callback per file.
export async function scan({ claudeDirs = [], codexDirs = [], copilotDirs = [], copilotDbs = [], machineId, extraAgents, onProgress = () => {} }) {
  const diagnostics = { files: 0, malformedLines: 0, invalidRecords: 0,
    unreadableFiles: 0, counterResets: 0, forkedSessions: 0, unresolvedForks: 0,
    copilotDatabaseErrors: 0, copilotDatabaseSessions: 0, invalidToolRecords: 0, invalidActivityRecords: 0,
    unsupportedCompressedFiles: 0, unsupportedLogFiles: 0, oversizedLines: 0 };
  const state = { machineId, diagnostics, events: [], toolEvents: [], activityEvents: [], copilotEvents: [], copilotLedger: createCopilotLedger(), claudeCosts: new Map(), claudeLines: new Map(), codexLineage: createCodexLineage() };
  const seen = new Set();
  for (const [agent, roots] of [['claude-code', claudeDirs], ['codex', codexDirs], ['copilot-cli', copilotDirs]]) {
    onProgress({ agent, diagnostics });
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
  for (const event of state.codexLineage.orphans()) events.push({ ...event, machineId });
  // Codex keeps its thread index beside the rollout folders.
  const codexThreads = [], seenHomes = new Set();
  for (const root of codexDirs) {
    let home;
    try { home = await realpath(dirname(root)); } catch { continue; }
    if (seenHomes.has(home)) continue;
    seenHomes.add(home);
    codexThreads.push(...await readCodexThreads(home, diagnostics));
  }
  const codex = mergeEvents(events.filter(event => event.agent === 'codex'));
  for (const event of codexThreadRows(codexThreads, state.codexLineage, codex, machineId)) events.push(event);
  const copilotDatabase = [];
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
    for (const event of await readCopilotDatabase(canonical, { machineId, diagnostics })) copilotDatabase.push(event);
  }
  for (const event of copilotUsage(state.copilotEvents, state.copilotLedger, copilotDatabase, { machineId, diagnostics })) events.push(event);
  let extra = {};
  if (extraAgents) {
    const { scanExtraAgents } = await import('./extra-agents/index.js');
    const nativeClaudeSessions = new Set(events.filter(event => event.agent === 'claude-code').map(event => event.sessionId));
    extra = await scanExtraAgents({ ...extraAgents, diagnostics, machineId, nativeClaudeSessions, onProgress });
  }
  onProgress({ agent: null, diagnostics });
  // An empty response (for example a client-side placeholder) is not usage.
  const usage = mergeEvents(events, extra.events ?? []).filter(event => total(event.tokens) > 0);
  applyClaudeTallies(usage, state.claudeCosts, machineId);
  // Claude Code keeps its stats cache beside the transcripts directory.
  const caches = [], seenCaches = new Set();
  for (const root of claudeDirs) {
    const path = join(dirname(root), 'stats-cache.json');
    let canonical;
    try { canonical = await realpath(path); } catch { continue; }
    if (seenCaches.has(canonical)) continue;
    seenCaches.add(canonical);
    const stats = await readClaudeStats(canonical);
    if (stats) caches.push(stats);
  }
  const recorded = mergeEvents(state.events.filter(event => event.agent === 'claude-code'));
  return { events: mergeEvents(usage, claudeStatsRows(caches, state.claudeLines, recorded, machineId)), toolEvents: mergeToolEvents(state.toolEvents.filter(original), extra.toolEvents ?? []),
    activityEvents: mergeActivityEvents(state.activityEvents.filter(original), extra.activityEvents ?? []), diagnostics };
}
