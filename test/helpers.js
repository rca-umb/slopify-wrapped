import { hash } from '../src/core.js';

export const machineId = hash('synthetic-machine');
export function claude({ id = 'msg-one', session = 'session-one', time = '2026-03-14T12:00:00Z', model = 'claude-sonnet-4-5', ...usage } = {}) {
  return { type: 'assistant', sessionId: session, requestId: `req-${id}`, timestamp: time,
    cwd: '/private/client/project', message: { id, model, content: [{ type: 'text', text: 'PRIVATE_ASSISTANT_CONTENT' }],
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 400,
        cache_creation_input_tokens: 50, ...usage } } };
}
export function codexUsage(input, cached, output) {
  return { input_tokens: input, cached_input_tokens: cached, output_tokens: output,
    reasoning_output_tokens: Math.floor(output / 2), total_tokens: input + output };
}
export function codexCount(usage, time = '2026-03-14T12:00:00Z') {
  return { type: 'event_msg', timestamp: time, payload: { type: 'token_count', info: {
    total_token_usage: usage, last_token_usage: usage,
  } } };
}
export const diagnostics = () => ({ counterResets: 0, forkedSessions: 0 });
