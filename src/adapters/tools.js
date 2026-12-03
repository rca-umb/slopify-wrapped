import { makeToolEvent } from '../core.js';

const hasId = value => typeof value === 'string' && value.length > 0;
const builtinCodex = { local_shell_call: 'shell', web_search_call: 'web_search',
  image_generation_call: 'image_generation', tool_search_call: 'tool_search' };

export function createToolParser(agent, fallbackSession, diagnostics) {
  let session = fallbackSession;
  return record => {
    const events = [];
    const add = options => {
      try { events.push(makeToolEvent({ agent, session, ...options })); }
      catch { diagnostics.invalidToolRecords++; }
    };
    if (agent === 'claude-code') {
      if (record?.type !== 'assistant' || !Array.isArray(record.message?.content)) return events;
      const sourceSession = record.sessionId ?? session;
      record.message.content.forEach((block, index) => {
        if (block?.type !== 'tool_use') return;
        // Native Claude tool-use IDs identify copied responses across transcripts.
        const identity = hasId(block.id) ? ['claude', block.id]
          : [sourceSession, record.message.id ?? record.uuid ?? record.timestamp, index];
        add({ session: sourceSession, identity, name: block.name, time: record.timestamp });
      });
    } else if (agent === 'codex') {
      if (record?.type === 'session_meta') { session = record.payload?.id ?? session; return events; }
      if (record?.type !== 'response_item') return events;
      const item = record.payload;
      if (!item) return events;
      const named = ['function_call', 'custom_tool_call'].includes(item.type);
      const builtin = Object.hasOwn(builtinCodex, item.type ?? '') ? builtinCodex[item.type] : null;
      if (!named && !builtin) return events;
      let name = builtin ?? item.name;
      let mcpServer = null;
      if (typeof item.namespace === 'string' && item.namespace.startsWith('mcp__')) {
        mcpServer = item.namespace.slice(5);
        name = `${item.namespace}__${name}`;
      } else if (item.namespace && item.namespace !== 'functions') {
        name = `${item.namespace}.${name}`;
      }
      const id = hasId(item.call_id) ? item.call_id : hasId(item.id) ? item.id : null;
      add({ identity: [session, id ?? ['fallback', item.type, record.timestamp]],
        name, mcpServer, time: record.timestamp });
    } else if (agent === 'copilot-cli') {
      if (record?.type === 'session.start') {
        if (hasId(record.data?.sessionId)) session = record.data.sessionId;
        return events;
      }
      // Tool requests in assistant.message and execution_complete mirror these starts.
      if (record?.type !== 'tool.execution_start' || record.checkpoint === true) return events;
      const data = record.data;
      if (!data || typeof data !== 'object') { diagnostics.invalidToolRecords++; return events; }
      const id = hasId(data.toolCallId) ? data.toolCallId : hasId(record.id) ? record.id : null;
      add({ identity: [session, id ?? ['fallback', record.occurredAt ?? record.timestamp]],
        name: data.toolName, time: record.occurredAt ?? record.timestamp,
        mcpServer: data.mcpConfigServerName ?? data.mcpServerName ?? null });
    }
    return events;
  };
}
