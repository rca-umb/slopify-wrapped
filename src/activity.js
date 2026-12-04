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

// A thank-you, a please or a swear anywhere in a message the person typed
// counts once each for that message, in any letter case. Quoted or reported
// words ("she said thanks"), "thanks to X" in the sense of "because of X", and
// anything deep inside a long paste do not.
const worded = words => new RegExp('(?<![\\p{L}\\p{N}_"\'“‘`])(?<!\\b(?:say|says|said|saying|type|types|typed|typing|word)\\s+)'
  + `(?:${words})` + '(?![\\p{L}\\p{N}_"\'”’`])', 'giu');
const thanks = worded('thanks(?!\\s+to\\b)|thank\\s+(?:you|u)|thx|tysm');
const please = worded('please|pls|plz');
// Swear words and their common spellings, not insults in general, and no slurs:
// a slur is not something to put a number on a card for. Words with an innocent
// reading in code or as a name ("ass", "dick", "bloody") are left out.
const swear = worded([
  '(?:mother|cluster|bull|horse|dip|dog|bat)?(?:fuck|shit)\\p{L}*', 'f\\*{2,}\\p{L}+', 'f\\*{3,}', 'sh\\*+t\\p{L}*', 'wtf', 'ffs', 'stfu', 'omfg', 'jfc', 'effing',
  '(?:god)?dam(?:n(?:ed|it)?|mit)', 'crap(?:py)?', 'ass(?:hole|hat|wipe)s?', '(?:dumb|jack|smart)ass(?:es)?', 'arse(?:hole)?s?',
  'bitch\\p{L}*', 'bastards?', 'piss(?:ed|ing|es)?', 'dickheads?', 'cunts?', 'twats?', 'wankers?', 'bollocks', 'bugger\\p{L}*',
  '(?:what|who|why|how|where) the hell', 'bloody hell', 'hell no', 'go to hell', 'screw (?:you|this|that)',
].join('|'));
const bareThanks = /^ty[\s.!🙏❤️♥]*$/iu;
const EDGE = 500;
const said = (text, words) => text.matchAll(words).some(match => match.index < EDGE || text.length - match.index - match[0].length < EDGE);
export const COURTESIES = ['gratitude', 'please'];
export const MANNERS = [...COURTESIES, 'swear'];

// What a message shows of its writer's manners: 'gratitude' for a thank-you,
// 'please' for a please, 'swear' for a swear word.
export function manners(content) {
  if (Array.isArray(content)) {
    // Tool results answer a model request; attachments and images carry no typed words.
    if (content.some(block => block?.type === 'tool_result')) return [];
    content = content.filter(block => ['text', 'input_text'].includes(block?.type) && typeof block.text === 'string')
      .map(block => block.text).join(' ');
  }
  if (typeof content !== 'string') return [];
  const text = content.trim();
  // Harness wrappers (command output, reminders, relayed messages) open with a tag.
  if (!text || text.startsWith('<')) return [];
  return [...(bareThanks.test(text) || said(text, thanks) ? ['gratitude'] : []), ...(said(text, please) ? ['please'] : []),
    ...(said(text, swear) ? ['swear'] : [])];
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
      const kinds = user.automated ? [] : manners(user.content);
      const polite = kinds.join();
      // A Codex rollout can encode one input in two adjacent representations.
      // Match the mirror only once. No text, even hashed text, is retained.
      const mirror = user.source && lastUser?.source && lastUser.source !== user.source
        && lastUser.turn === turn && lastUser.polite === polite;
      lastUser = mirror ? null : { source: user.source, turn, polite };
      for (const kind of mirror ? [] : kinds) {
        const instant = timestamp(time);
        const id = hash(agent, kind, sessionId, user.id ?? instant);
        events.push({ kind, mode: null, id, timestamp: instant, agent, sessionId: hash(agent, sessionId) });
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

// `modelOf` names the model a message was sent to, where the usage records can tell.
export function summarizeActivity(activityEvents, modelOf = () => undefined) {
  const politeAgents = new Map();
  const politeSessions = new Set();
  const swearAgents = new Map();
  const swearSessions = new Set();
  const politeModels = new Map();
  const swearModels = new Map();
  const permissions = new Map();
  const handsOff = new Set();
  const turns = { gratitude: 0, please: 0, swear: 0 };
  for (const event of mergeActivityEvents(activityEvents)) {
    if (MANNERS.includes(event.kind)) {
      turns[event.kind]++;
      const [sessions, agents, models] = COURTESIES.includes(event.kind)
        ? [politeSessions, politeAgents, politeModels] : [swearSessions, swearAgents, swearModels];
      sessions.add(event.sessionId);
      agents.set(event.agent, (agents.get(event.agent) ?? 0) + 1);
      const model = modelOf(event);
      if (model) models.set(model, (models.get(model) ?? 0) + 1);
    }
    if (event.kind === 'permission') {
      const sessions = permissions.get(event.mode) ?? new Set();
      sessions.add(event.sessionId);
      permissions.set(event.mode, sessions);
      if (HANDS_OFF.includes(event.mode)) handsOff.add(event.sessionId);
    }
  }
  // A message with both a please and a thank-you counts under each, and twice for its agent.
  const ranked = agents => [...agents].map(([name, turns]) => ({ name, turns })).sort((a, b) => b.turns - a.turns || a.name.localeCompare(b.name));
  return { gratitudeTurns: turns.gratitude, pleaseTurns: turns.please, politeSessions: politeSessions.size, politeAgents: ranked(politeAgents), politeModels: ranked(politeModels),
    swearTurns: turns.swear, swearSessions: swearSessions.size, swearAgents: ranked(swearAgents), swearModels: ranked(swearModels), handsOffSessions: handsOff.size,
    permissionModes: [...permissions].map(([mode, sessions]) => ({ mode, sessions: sessions.size }))
      .sort((a, b) => b.sessions - a.sessions || a.mode.localeCompare(b.mode)) };
}
