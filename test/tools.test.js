import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolParser } from '../src/adapters/tools.js';
import { applyToolPrivacy, hash, mergeToolEvents, summarize, SECRET_TOOL, SECRET_MCP } from '../src/core.js';
import { decodeCollection, encodeExport } from '../src/storage.js';
import { render } from '../src/terminal.js';
import { machineId } from './helpers.js';

const time = '2026-03-14T12:00:00Z';
const diagnostic = () => ({ invalidToolRecords: 0 });
const parser = (agent, stats = diagnostic()) => createToolParser(agent, 'session', stats);
const withMachine = events => events.map(event => ({ ...event, machineId }));
const claude = (content, timestamp = time) => ({ type: 'assistant', timestamp, sessionId: 'session',
  message: { id: 'message', content } });
const copilot = (type = 'tool.execution_start', data = {}) => ({ type, timestamp: time,
  id: 'event', data: { toolCallId: 'call', toolName: 'grep_search', arguments: { query: 'PRIVATE_ARGS' }, ...data } });
const codex = (type, id, name, rest = {}) => ({ type: 'response_item', timestamp: time,
  payload: { type, call_id: id, name, arguments: 'PRIVATE_ARGUMENTS', ...rest } });

test('Claude counts every tool-use block once across streaming/copy records, without requiring token usage', () => {
  const parse = parser('claude-code');
  const blocks = [{ type: 'tool_use', id: 'tool-one', name: 'Bash', input: { command: 'PRIVATE_COMMAND' } },
    { type: 'text', text: 'PRIVATE_TEXT' }, { type: 'tool_use', id: 'tool-two', name: 'Read', input: { path: '/private' } }];
  const first = parse(claude(blocks));
  const repeated = parse(claude([blocks[0]], '2026-03-14T12:01:00Z'));
  const copied = parser('claude-code')({ ...claude([blocks[0]]), sessionId: 'another-session' });
  assert.equal(mergeToolEvents(first, repeated, copied).length, 2);
  assert.equal(parse({ type: 'user', timestamp: time, message: { content: [{ type: 'tool_result', tool_use_id: 'tool-one' }] } }).length, 0);
});

test('Codex counts named and built-in calls; duplicate statuses, outputs and event mirrors do not add calls', () => {
  const parse = parser('codex');
  const records = [codex('function_call', 'one', 'exec_command'), codex('custom_tool_call', 'two', 'apply_patch'),
    codex('local_shell_call', 'three'), codex('web_search_call', undefined, undefined, { id: 'web-one' }),
    codex('image_generation_call', undefined, undefined, { id: 'image-one', revised_prompt: 'PRIVATE_PROMPT' }),
    codex('tool_search_call', 'six')];
  const events = records.flatMap(parse);
  assert.equal(mergeToolEvents(events, records.flatMap(parse)).length, 6);
  assert.deepEqual(new Set(events.map(event => event.name)), new Set(['exec_command', 'apply_patch', 'shell', 'web_search', 'image_generation', 'tool_search']));
  for (const type of ['function_call_output', 'custom_tool_call_output', 'tool_search_output', 'message', 'reasoning']) {
    assert.equal(parse(codex(type, 'one', 'exec_command')).length, 0);
  }
  assert.equal(parse({ type: 'event_msg', timestamp: time, payload: { type: 'item_completed', item: { type: 'command_execution' } } }).length, 0);
});

test('Codex namespaces identify MCP calls; native call IDs are scoped to sessions', () => {
  const parse = parser('codex');
  parse({ type: 'session_meta', payload: { id: 'actual-session' } });
  const [event] = parse(codex('function_call', 'one', 'create_issue', { namespace: 'mcp__internal' }));
  assert.equal(event.name, 'mcp__internal__create_issue');
  assert.equal(event.mcpServer, 'internal');
  assert.equal(event.sessionId, hash('codex', 'actual-session'));
  assert.notEqual(event.id, parser('codex')(codex('function_call', 'one', event.name))[0].id);
  assert.equal(parse(codex('function_call', 'two', 'exec_command', { namespace: 'functions' }))[0].name, 'exec_command');
});

test('Copilot counts starts once, ignores checkpoints/mirrors/results, and uses occurredAt for forwarded records', () => {
  const parse = parser('copilot-cli');
  parse({ type: 'session.start', data: { sessionId: 'actual-session' } });
  const event = copilot();
  const forwarded = { ...event, id: 'copy', occurredAt: time, timestamp: '2027-01-01T12:00:00Z' };
  assert.equal(mergeToolEvents(parse(event), parse(forwarded)).length, 1);
  assert.equal(parse(forwarded)[0].timestamp, '2026-03-14T12:00:00.000Z');
  assert.equal(parse({ ...event, checkpoint: true }).length, 0);
  for (const type of ['tool.execution_complete', 'tool.execution_progress', 'permission.request', 'assistant.message']) {
    assert.equal(parse(copilot(type)).length, 0);
  }
  const [mcp] = parse(copilot('tool.execution_start', { toolCallId: 'mcp-call', mcpServerName: 'display', mcpConfigServerName: 'configured-key' }));
  assert.equal(mcp.mcpServer, 'configured-key');
});

test('missing tool-call IDs use stable fallbacks without names, arguments or text in portable IDs', () => {
  const parse = parser('codex');
  const [one] = parse(codex('function_call', undefined, 'secret-name'));
  const [two] = parse(codex('function_call', undefined, 'another-name', { arguments: 'OTHER_PRIVATE_TEXT' }));
  assert.equal(one.id, two.id);
  assert.equal(mergeToolEvents([one, two]).length, 1);
});

test('tool/MCP privacy masks names and keeps totals, identities and redactions through merges', () => {
  const events = withMachine(parser('claude-code')(claude([
    { type: 'tool_use', id: 'native', name: 'Bash' },
    { type: 'tool_use', id: 'mcp', name: 'mcp__acme-private__search' },
  ])));
  const masked = applyToolPrivacy(events, { excludeMcp: ['acme-*'] });
  assert.equal(masked[1].name, SECRET_TOOL);
  assert.equal(masked[1].mcpServer, SECRET_MCP);
  assert.equal(masked[0].name, 'Bash');
  assert.deepEqual(masked.map(event => event.id), events.map(event => event.id));
  for (const merged of [mergeToolEvents(events, masked), mergeToolEvents(masked, events)]) {
    assert.equal(merged.length, 2);
    assert.ok(merged.some(event => event.name === SECRET_TOOL && event.mcpServer === SECRET_MCP));
  }
  assert.ok(applyToolPrivacy(events, { tools: false }).every(event => event.name === SECRET_TOOL));
  assert.ok(applyToolPrivacy(events, { mcp: false }).some(event => event.name === SECRET_TOOL));
  assert.equal(applyToolPrivacy(events, { excludeTools: ['B*'] })[0].name, SECRET_TOOL);
});

test('tool-only summaries respect timezone/year, rank calls and render without requiring token events', () => {
  const tools = withMachine(parser('copilot-cli')({ ...copilot(), timestamp: '2027-01-01T00:30:00Z' }));
  assert.equal(summarize([], { toolEvents: tools, year: 2026, timezone: 'UTC' }).toolCalls, 0);
  const summary = summarize([], { toolEvents: [...tools, ...tools], year: 2026, timezone: 'America/Los_Angeles' });
  assert.equal(summary.toolCalls, 1);
  assert.equal(summary.totalTokens, 0);
  assert.equal(summary.sessions, 1);
  assert.equal(summary.tools[0].name, 'grep_search');
  assert.equal(summary.toolsByAgent[0].name, 'copilot-cli');
  assert.match(render(summary), /1 RECORDED TOOL CALLS/);
  assert.ok(!render(summary).includes('No usage found'));
});

test('tool exports reject extra fields, missing arrays and other format versions', () => {
  const toolEvents = withMachine(parser('copilot-cli')(copilot()));
  const encoded = encodeExport([], { tools: false }, toolEvents);
  const decoded = decodeCollection(JSON.parse(encoded));
  assert.equal(JSON.parse(encoded).schemaVersion, 4);
  assert.equal(decoded.toolEvents.length, 1);
  assert.equal(decoded.toolEvents[0].name, SECRET_TOOL);
  for (const secret of ['PRIVATE', 'grep_search', 'toolCallId', 'arguments']) {
    assert.ok(!encoded.includes(secret));
  }
  const empty = { schemaVersion: 4, events: [], toolEvents: [], activityEvents: [] };
  assert.deepEqual(decodeCollection(empty), { events: [], toolEvents: [], activityEvents: [] });
  const base = toolEvents[0];
  for (const invalid of [{ ...base, arguments: 'PRIVATE' }, { ...base, name: { content: 'PRIVATE' } },
    { ...base, mcpServer: '\u001b[31msecret' }, { ...base, timestamp: 'yesterday' }, { ...base, id: 'raw-call-id' }]) {
    assert.throws(() => decodeCollection({ ...empty, toolEvents: [invalid] }));
  }
  for (const missing of ['events', 'toolEvents', 'activityEvents']) assert.throws(() => decodeCollection({ ...empty, [missing]: undefined }), /Missing records/);
  for (const schemaVersion of [1, 2, 3, 5, '4']) assert.throws(() => decodeCollection({ ...empty, schemaVersion }), /Unsupported export format/);
});

test('a malformed tool record does not throw or expose raw content', () => {
  const stats = diagnostic();
  const parse = parser('copilot-cli', stats);
  assert.deepEqual(parse({ ...copilot(), timestamp: 'PRIVATE_BAD_TIME' }), []);
  assert.equal(stats.invalidToolRecords, 1);
  assert.equal(parse(copilot()).length, 1);
});
