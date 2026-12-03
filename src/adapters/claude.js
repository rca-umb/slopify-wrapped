import { claudeTokens, makeEvent } from '../core.js';

export function createClaudeParser(fallbackSession) {
  return record => {
    if (record?.type !== 'assistant' || !record.message?.usage) return null;
    const message = record.message;
    const session = record.sessionId ?? fallbackSession;
    const identity = message.id
      ? record.requestId ? [message.id, record.requestId] : [session, message.id]
      : [session, record.uuid ?? record.timestamp, message.usage];
    return makeEvent({ agent: 'claude-code', session, identity, model: message.model,
      time: record.timestamp, tokens: claudeTokens(message.usage) });
  };
}
