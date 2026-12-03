import { hash, timestamp } from './core.js';

// Only these source-defined policy values may enter a portable record.
const modes = {
  claude: ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto', 'delegate'],
  approval: ['untrusted', 'on-request', 'on-failure', 'never', 'granular'],
  sandbox: ['read-only', 'workspace-write', 'danger-full-access', 'external-sandbox'],
  copilot: ['manual', 'assisted', 'allow-all'],
  vscode: ['default', 'autoApprove', 'autopilot'],
};
export const PERMISSION_MODES = Object.values(modes).flat();

const thanks = /^(?:thanks(?:\s+(?:a\s+lot|so\s+much|very\s+much))?|thank\s+you(?:\s+(?:so\s+much|very\s+much))?|thx|ty)[\s.!🙏❤️♥]*$/iu;

export function isGratitude(content) {
  if (Array.isArray(content)) {
    if (!content.length || !content.every(block => ['text', 'input_text'].includes(block?.type) && typeof block.text === 'string')) return false;
    content = content.map(block => block.text).join(' ');
  }
  return typeof content === 'string' && thanks.test(content.trim());
}

export function createActivityParser(agent, fallbackSession) {
  let session = fallbackSession;
  let turn;
  let pending;
  let lastUser;
  const linked = new Set();
  const seenUsage = new Set();

  return (record, usage) => {
    const events = [];
    if (!record || typeof record !== 'object') return events;
    const payload = record.payload ?? {};
    const data = record.data ?? {};
    let sessionId = session;
    let time = record.timestamp;
    let user;
    function permission(sourceModes, mode) {
      if (!sourceModes.includes(mode)) return;
      const instant = timestamp(time);
      events.push({ kind: 'permission', mode, agent, timestamp: instant, sessionId: hash(agent, sessionId),
        id: hash(agent, 'permission', sessionId, instant, mode) });
    }
    if (agent === 'claude-code') {
      sessionId = record.sessionId ?? session;
      permission(modes.claude, record.permissionMode);
      if (record.type === 'user' && !record.isMeta && !record.isSidechain) {
        const content = record.message?.content;
        // Tool results answer an existing model request and are never a human thank-you.
        if (!Array.isArray(content) || !content.every(block => block?.type === 'tool_result')) {
          user = { content, id: record.promptId ?? record.uuid };
        } else pending = null;
      }
    } else if (agent === 'codex') {
      if (record.type === 'session_meta') session = sessionId = payload.id ?? session;
      if (record.type === 'thread.started') session = sessionId = record.thread_id ?? session;
      if (record.type === 'turn_context') {
        permission(modes.approval, typeof payload.approval_policy === 'object' && payload.approval_policy?.granular ? 'granular' : payload.approval_policy);
        permission(modes.sandbox, payload.sandbox_policy?.type);
      }
      const nextTurn = payload.turn_id;
      if (nextTurn && nextTurn !== turn) {
        if (turn !== undefined) { pending = null; lastUser = null; }
        turn = nextTurn;
      }
      if (record.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(payload.type)) { pending = null; lastUser = null; }
      if (record.type === 'response_item' && payload.role === 'assistant') lastUser = null;
      if (record.type === 'response_item' && ['function_call_output', 'custom_tool_call_output'].includes(payload.type)) pending = null;
      if (record.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
        user = { content: payload.content, id: payload.id, source: 'response' };
      }
      if (record.type === 'event_msg' && payload.type === 'user_message') {
        user = { content: payload.message, source: 'event',
          attached: payload.images?.length || payload.local_images?.length };
      }
    } else if (agent === 'copilot-cli') {
      if (record.checkpoint === true) return events;
      if (record.type === 'session.start') session = sessionId = data.sessionId ?? session;
      time = record.occurredAt ?? time;
      if (record.type === 'session.permissions_changed') permission(modes.copilot, data.mode);
      if (record.type === 'permission.requested') permission(modes.copilot, data.permissionMode);
      if (['assistant.turn_end', 'session.shutdown', 'tool.execution_complete'].includes(record.type)) pending = null;
      if (record.type === 'user.message') {
        user = { content: data.content, id: data.messageId ?? record.id,
          attached: data.attachments?.length || data.agentAuthored || data.isAutopilotContinuation };
      }
    } else return events;

    if (user) {
      const grateful = !user.attached && isGratitude(user.content);
      // A Codex rollout can encode one input in two adjacent representations.
      // Match the mirror only once. No text, even hashed text, is retained.
      const mirror = user.source && lastUser?.source && lastUser.source !== user.source
        && lastUser.turn === turn && lastUser.grateful === grateful;
      lastUser = mirror ? null : { source: user.source, turn, grateful };
      if (!mirror) {
        pending = null;
        if (grateful) {
          const instant = timestamp(time);
          const id = hash(agent, 'gratitude', sessionId, user.id ?? instant);
          events.push({ kind: 'gratitude', mode: null, id, timestamp: instant, agent, sessionId: hash(agent, sessionId) });
          if (!linked.has(id)) pending = { id, sessionId: hash(agent, sessionId), instant };
        }
      }
    }
    if (usage && !seenUsage.has(usage.id)) {
      seenUsage.add(usage.id);
      lastUser = null;
      if (pending && usage.sessionId === pending.sessionId && usage.timestamp >= pending.instant) {
        usage.gratitudeId = pending.id;
        linked.add(pending.id);
        pending = null;
      }
    }
    return events;
  };
}

export function mergeActivityEvents(...collections) {
  const unique = new Map();
  for (const event of collections.flat()) if (!unique.has(event.id)) unique.set(event.id, event);
  return [...unique.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
}

export function summarizeActivity(activityEvents, usageEvents, estimateCost) {
  const gratitude = new Map();
  const permissions = new Map();
  for (const event of mergeActivityEvents(activityEvents)) {
    if (event.kind === 'gratitude') gratitude.set(event.id, event.sessionId);
    if (event.kind === 'permission') {
      const sessions = permissions.get(event.mode) ?? new Set();
      sessions.add(event.sessionId);
      permissions.set(event.mode, sessions);
    }
  }
  const matched = new Set();
  let gratitudeUsd = 0;
  let pricedGratitudeTurns = 0;
  for (const event of usageEvents) {
    if (!event.gratitudeId || gratitude.get(event.gratitudeId) !== event.sessionId || matched.has(event.gratitudeId)) continue;
    matched.add(event.gratitudeId);
    const cost = estimateCost(event);
    if (Number.isFinite(cost) && cost >= 0) {
      pricedGratitudeTurns++;
      gratitudeUsd += cost;
    }
  }
  return { gratitudeTurns: gratitude.size, pricedGratitudeTurns, gratitudeUsd,
    permissionModes: [...permissions].map(([mode, sessions]) => ({ mode, sessions: sessions.size }))
      .sort((a, b) => b.sessions - a.sessions || a.mode.localeCompare(b.mode)) };
}
