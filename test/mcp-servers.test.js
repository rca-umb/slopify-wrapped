import test from 'node:test';
import assert from 'node:assert/strict';
import { identifyLocalServers, distinctServers } from '../src/mcp-servers.js';
import { applyToolPrivacy, hash, mergeToolEvents, SECRET_MCP } from '../src/core.js';

const rows = (names, machineId) => names.map((mcpServer, i) => ({
  agent: 'claude-code', id: hash(machineId, i), sessionId: hash(machineId), machineId,
  timestamp: '2026-01-01T12:00:00Z', mcpServer, name: 'test-tool',
}));

test('a private export preserves distinct servers per machine, including repeated calls', () => {
  const visible = identifyLocalServers(rows(['work', 'work', 'home'], 'A'), hash('a-secret'));
  const masked = applyToolPrivacy(visible, { mcp: false });
  assert.doesNotMatch(JSON.stringify(masked), /work|home/);
  assert.equal(masked[0].serverKey, masked[1].serverKey);
  assert.notEqual(masked[0].serverKey, masked[2].serverKey);
  assert.deepEqual(distinctServers(mergeToolEvents(masked, visible)), { mcpServers: 2, mcpServersMax: 2 });
});

test('cross-machine redactions bound ambiguous overlap, and earlier anonymous exports remain countable', () => {
  const a = identifyLocalServers(rows(['shared', 'alpha'], 'A'), hash('a-secret'));
  const b = identifyLocalServers(rows(['shared', 'beta'], 'B'), hash('b-secret'));
  assert.notEqual(a[0].serverKey, b[0].serverKey);
  assert.deepEqual(distinctServers([...a, ...b]), { mcpServers: 3, mcpServersMax: 3 });
  assert.deepEqual(distinctServers(applyToolPrivacy([...a, ...b], { tools: false })), { mcpServers: 2, mcpServersMax: 4 });
  assert.deepEqual(distinctServers(rows([SECRET_MCP, SECRET_MCP], 'legacy')), { mcpServers: 1, mcpServersMax: 2 });
  assert.deepEqual(distinctServers([...rows(['shared'], 'A'), ...applyToolPrivacy(a, { mcp: false })]),
    { mcpServers: 2, mcpServersMax: 3 });
});
