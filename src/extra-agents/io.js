import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readLogLines } from '../log-files.js';
import { hash, makeEvent, makeToolEvent, timestamp } from '../core.js';
import { findModel } from '../model-catalog.js';

export async function children(root, diagnostics) {
  try {
    if (!(await lstat(root)).isDirectory()) return [];
    return (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if (error.code !== 'ENOENT') diagnostics.unreadableFiles++;
    return [];
  }
}

export async function* files(root, diagnostics, accepts, depth = 0) {
  for (const entry of await children(root, diagnostics)) {
    const path = join(root, entry.name);
    if (entry.isFile() && accepts(entry.name)) yield path;
    if (depth > 0 && entry.isDirectory()) yield* files(path, diagnostics, accepts, depth - 1);
  }
}

export async function* records(path, diagnostics) {
  diagnostics.files++;
  if (path.endsWith('.json')) {
    try {
      if ((await lstat(path)).size > 64 * 1024 * 1024) { diagnostics.oversizedLines++; return; }
      const content = await readFile(path, 'utf8');
      yield JSON.parse(content);
    } catch (error) {
      if (error instanceof SyntaxError) diagnostics.malformedLines++;
      else diagnostics.unreadableFiles++;
    }
    return;
  }
  for await (const line of readLogLines(path, diagnostics)) {
    if (!line.trim()) continue;
    try { yield JSON.parse(line); }
    catch { diagnostics.malformedLines++; }
  }
}

export const hasId = value => typeof value === 'string' && value.length > 0;
export function instant(time) {
  if (Number.isSafeInteger(time) && time > 0) return new Date(time).toISOString();
  return time;
}

export function addUsage(out, options, extra = {}) {
  try {
    out.events.push({ ...makeEvent({ ...options, time: instant(options.time) }), machineId: out.machineId, ...extra });
  } catch { out.diagnostics.invalidRecords++; }
}

export function addTool(out, options) {
  try {
    out.toolEvents.push({ ...makeToolEvent({ ...options, time: instant(options.time) }), machineId: out.machineId });
  } catch { out.diagnostics.invalidToolRecords++; }
}

export function addActivity(out, { agent, session, time, requestId, kind, mode = null }) {
  try {
    const at = timestamp(instant(time));
    const id = kind === 'permission' ? hash(agent, kind, session, at, mode) : hash(agent, kind, session, requestId);
    out.activityEvents.push({ id, kind, agent, mode, timestamp: at, sessionId: hash(agent, session), machineId: out.machineId });
    return id;
  } catch { out.diagnostics.invalidRecords++; }
}

// Routers and multi-provider agents prefix a model with its vendor
// ("anthropic/claude-sonnet-4.5"). Keep the bare name when it is one we know.
export function bareModel(name) {
  if (typeof name !== 'string' || findModel(name)) return name;
  const bare = name.slice(name.lastIndexOf('/') + 1);
  return findModel(bare) ?? findModel(bare.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '')) ? bare : name;
}
