import { applyToolPrivacy, dateParts, mergeToolEvents, summarize } from './core.js';
import { mergePrivateUsage, privateUsage } from './storage.js';
import { mergeActivityEvents, summarizeActivity } from './activity.js';
import { summarizePricing, estimateUsd } from './pricing.js';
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

export function buildRecap(collection, { year, timezone, privacy }) {
  const visible = privateUsage(collection.events, privacy);
  const selected = selectYear({ ...collection, events: visible }, year, timezone);
  const toolEvents = applyToolPrivacy(selected.toolEvents, privacy);
  const summary = summarize(selected.events, { year, timezone, toolEvents });
  return {
    ...summary,
    sessions: new Set([...selected.events, ...toolEvents, ...selected.activityEvents].map(event => event.sessionId)).size,
    ...distinctServers(toolEvents),
    pricing: summarizePricing(selected.events, { timezone }),
    activity: summarizeActivity(selected.activityEvents, visible, estimateUsd),
    history: summarizeModelHistory(visible, { year, timezone, privacy }),
  };
}
