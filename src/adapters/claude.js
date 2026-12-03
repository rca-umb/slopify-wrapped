import { claudeTokens, makeEvent } from '../core.js';
import { pricingFields } from '../pricing.js';

export function createClaudeParser(fallbackSession) {
  const chain = new Map();
  const firstResponse = new Set();
  const snapshots = new Map();
  return original => {
    // Some older files contain the actual assistant envelope inside a progress event.
    const nested = original?.type === 'progress' && original.data?.type === 'agent_progress'
      ? original.data.message : null;
    const record = nested?.type === 'assistant' ? nested : original;
    if (record?.type !== 'assistant' || !record.message?.usage) return null;
    const message = record.message;
    const session = record.sessionId ?? original.sessionId ?? fallbackSession;
    let identity;
    if (message.id && record.requestId) {
      identity = [message.id, record.requestId];
    } else if (message.id) {
      // A proxy can reuse an upstream message ID for successive API calls. A
      // parent link between assistant blocks proves continuity within a response.
      const messageKey = JSON.stringify([session, message.id]);
      const key = uuid => JSON.stringify([session, uuid]);
      const older = record.uuid && chain.get(key(record.uuid));
      const parent = record.parentUuid && chain.get(key(record.parentUuid));
      const timeKey = JSON.stringify([session, message.id, record.timestamp]);
      if (!record.uuid && snapshots.has(timeKey)) identity = snapshots.get(timeKey);
      else if (older?.messageKey === messageKey) identity = older.identity;
      else if (parent?.messageKey === messageKey) identity = parent.identity;
      else if (!firstResponse.has(messageKey)) {
        identity = [session, message.id]; // preserves the original export ID
        firstResponse.add(messageKey);
      } else identity = [session, message.id, record.uuid ?? record.timestamp];
      if (!record.uuid) snapshots.set(timeKey, identity);
      if (record.uuid) chain.set(key(record.uuid), { messageKey, identity });
    } else {
      identity = [session, record.uuid ?? record.timestamp, message.usage];
    }
    const event = makeEvent({ agent: 'claude-code', session, identity, model: message.model,
      time: record.timestamp ?? original.timestamp, tokens: claudeTokens(message.usage) });
    return { ...event, ...pricingFields('claude-code', message.usage, message) };
  };
}
