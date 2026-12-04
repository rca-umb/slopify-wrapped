import { applyToolPrivacy, dateParts, mergeToolEvents, summarize, total } from './core.js';
import { canonicalModel } from './model-catalog.js';
import { mergePrivateUsage, privateUsage } from './storage.js';
import { mergeActivityEvents, summarizeActivity } from './activity.js';
import { summarizePricing } from './pricing.js';
import { summarizeModelHistory } from './model-history.js';
import { distinctServers } from './mcp-servers.js';

export function combine(...collections) {
  return {
    events: mergePrivateUsage(...collections.map(c => c.events)),
    toolEvents: mergeToolEvents(...collections.map(c => c.toolEvents)),
    activityEvents: mergeActivityEvents(...collections.map(c => c.activityEvents ?? [])),
  };
}

export function selectYear(collection, year, timezone) {
  const matches = event => dateParts(event.timestamp, timezone).year === year;
  return {
    events: collection.events.filter(matches),
    toolEvents: collection.toolEvents.filter(matches),
    activityEvents: collection.activityEvents.filter(matches),
  };
}

// The model a typed message went to: the one behind the next reply in its
// session, or the last reply before it when nothing followed.
function modelAt(events) {
  const sessions = new Map();
  for (const { sessionId, timestamp, model } of events) {
    if (!sessions.has(sessionId)) sessions.set(sessionId, []);
    sessions.get(sessionId).push([timestamp, model]);
  }
  for (const replies of sessions.values()) replies.sort(([a], [b]) => a.localeCompare(b));
  return ({ sessionId, timestamp }) => {
    const replies = sessions.get(sessionId);
    if (!replies) return undefined;
    return canonicalModel((replies.find(([time]) => time >= timestamp) ?? replies.at(-1))[1]);
  };
}

export function buildRecap(collection, { year, timezone, privacy }) {
  const visible = privateUsage(collection.events.filter(event => total(event.tokens) > 0), privacy);
  const selected = selectYear({ ...collection, events: visible }, year, timezone);
  const toolEvents = applyToolPrivacy(selected.toolEvents, privacy);
  const summary = summarize(selected.events, { year, timezone, toolEvents });
  // A session that was opened but never reached a model leaves only a mode
  // record behind. It is not a session of use, in any year.
  const used = new Set([...visible, ...collection.toolEvents].map(event => event.sessionId));
  return {
    ...summary,
    sessions: new Set([...selected.events, ...toolEvents].map(event => event.sessionId)).size,
    ...distinctServers(toolEvents),
    pricing: summarizePricing(selected.events, { timezone }),
    activity: summarizeActivity(selected.activityEvents.filter(event => used.has(event.sessionId)), modelAt(visible)),
    history: summarizeModelHistory(visible, { year, timezone, privacy }),
  };
}
