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
// Modes in which an agent acts without stopping to ask.
const HANDS_OFF = ['bypassPermissions', 'danger-full-access', 'allow-all', 'autopilot', 'autoApprove'];

// A thank-you anywhere in a message the person typed counts once for that message.
// Quoted or reported thanks ("she said thanks"), "thanks to X" in the sense of
// "because of X", and anything deep inside a long paste do not.
const thanks = /(?<![\p{L}\p{N}_"'“‘`])(?<!\b(?:say|says|said|saying|type|types|typed|typing|word)\s+)(?:thanks(?!\s+to\b)|thank\s+(?:you|u)|thx|tysm)(?![\p{L}\p{N}_"'”’`])/giu;
const bareThanks = /^ty[\s.!🙏❤️♥]*$/iu;
const EDGE = 500;

export function isGratitude(content) {
  if (Array.isArray(content)) {
    // Tool results answer a model request; attachments and images carry no typed words.
    if (content.some(block => block?.type === 'tool_result')) return false;
    content = content.filter(block => ['text', 'input_text'].includes(block?.type) && typeof block.text === 'string')
      .map(block => block.text).join(' ');
  }
  if (typeof content !== 'string') return false;
  const text = content.trim();
  // Harness wrappers (command output, reminders, relayed messages) open with a tag.
  if (!text || text.startsWith('<')) return false;
  if (bareThanks.test(text)) return true;
  for (const match of text.matchAll(thanks)) {
    if (match.index < EDGE || text.length - match.index - match[0].length < EDGE) return true;
  }
  return false;
}

export function createActivityParser(agent, fallbackSession) {
  let session = fallbackSession;
  let turn;
  let lastUser;
  let lastTime;
  let untimedModes = [];

  return (record, answered = false) => {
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
      // A mode-change record has no timestamp of its own: date it by the record
      // before it, or by the next dated record when it opens the file.
      time ??= lastTime;
      if (time) {
        lastTime = time;
        for (const mode of untimedModes.splice(0)) permission(modes.claude, mode);
        permission(modes.claude, record.permissionMode);
      } else if (modes.claude.includes(record.permissionMode)) untimedModes.push(record.permissionMode);
      if (record.type === 'user' && !record.isMeta && !record.isSidechain && !record.isCompactSummary) {
        const content = record.message?.content;
        // Tool results answer an existing model request and are never a human thank-you.
        if (!Array.isArray(content) || !content.every(block => block?.type === 'tool_result')) {
          user = { content, id: record.promptId ?? record.uuid };
        }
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
        if (turn !== undefined) lastUser = null;
        turn = nextTurn;
      }
      if (record.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(payload.type)) lastUser = null;
      if (record.type === 'response_item' && payload.role === 'assistant') lastUser = null;
      if (record.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
        user = { content: payload.content, id: payload.id, source: 'response' };
      }
      if (record.type === 'event_msg' && payload.type === 'user_message') {
        user = { content: payload.message, source: 'event' };
      }
    } else if (agent === 'copilot-cli') {
      if (record.checkpoint === true) return events;
      if (record.type === 'session.start') session = sessionId = data.sessionId ?? session;
      time = record.occurredAt ?? time;
      if (record.type === 'session.permissions_changed') permission(modes.copilot, data.mode);
      if (record.type === 'permission.requested') permission(modes.copilot, data.permissionMode);
      if (record.type === 'user.message') {
        user = { content: data.content, id: data.messageId ?? record.id,
          automated: data.agentAuthored || data.isAutopilotContinuation };
      }
    } else return events;

    if (user) {
      const grateful = !user.automated && isGratitude(user.content);
      // A Codex rollout can encode one input in two adjacent representations.
      // Match the mirror only once. No text, even hashed text, is retained.
      const mirror = user.source && lastUser?.source && lastUser.source !== user.source
        && lastUser.turn === turn && lastUser.grateful === grateful;
      lastUser = mirror ? null : { source: user.source, turn, grateful };
      if (!mirror && grateful) {
        const instant = timestamp(time);
        const id = hash(agent, 'gratitude', sessionId, user.id ?? instant);
        events.push({ kind: 'gratitude', mode: null, id, timestamp: instant, agent, sessionId: hash(agent, sessionId) });
      }
    }
    // A model response separates one input from the next.
    if (answered) lastUser = null;
    return events;
  };
}

export function mergeActivityEvents(...collections) {
  const unique = new Map();
  for (const event of collections.flat()) if (!unique.has(event.id)) unique.set(event.id, event);
  return [...unique.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
}

export function summarizeActivity(activityEvents) {
  const thankedAgents = new Map();
  const thankedSessions = new Set();
  const permissions = new Map();
  const handsOff = new Set();
  let gratitudeTurns = 0;
  for (const event of mergeActivityEvents(activityEvents)) {
    if (event.kind === 'gratitude') {
      gratitudeTurns++;
      thankedSessions.add(event.sessionId);
      thankedAgents.set(event.agent, (thankedAgents.get(event.agent) ?? 0) + 1);
    }
    if (event.kind === 'permission') {
      const sessions = permissions.get(event.mode) ?? new Set();
      sessions.add(event.sessionId);
      permissions.set(event.mode, sessions);
      if (HANDS_OFF.includes(event.mode)) handsOff.add(event.sessionId);
    }
  }
  return { gratitudeTurns, gratitudeSessions: thankedSessions.size, handsOffSessions: handsOff.size,
    gratitudeAgents: [...thankedAgents].map(([name, turns]) => ({ name, turns }))
      .sort((a, b) => b.turns - a.turns || a.name.localeCompare(b.name)),
    permissionModes: [...permissions].map(([mode, sessions]) => ({ mode, sessions: sessions.size }))
      .sort((a, b) => b.sessions - a.sessions || a.mode.localeCompare(b.mode)) };
}
