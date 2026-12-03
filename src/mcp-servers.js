import { createHmac } from 'node:crypto';
import { SECRET_MCP } from './core.js';

// The key stays in the local data directory. A plain hash of a common server
// name would let the recipient recover it by hashing a short list of guesses.
export function identifyLocalServers(events, secret) {
  return events.map(event => {
    if (!event.mcpServer || event.mcpServer === SECRET_MCP) return event;
    const serverKey = createHmac('sha256', Buffer.from(secret, 'hex')).update(event.mcpServer).digest('hex');
    return { ...event, serverKey };
  });
}

export function distinctServers(events) {
  const visible = new Set();
  const knownNames = new Map();
  for (const { mcpServer, serverKey } of events) {
    if (mcpServer && mcpServer !== SECRET_MCP) {
      visible.add(mcpServer);
      if (serverKey) knownNames.set(serverKey, mcpServer);
    }
  }
  const byMachine = new Map();
  const unmatchedKeys = new Set();
  let anonymous = 0;
  for (const { machineId, mcpServer, serverKey } of events) {
    if (!mcpServer) continue;
    if (!byMachine.has(machineId)) byMachine.set(machineId, { names: new Set(), keys: new Set() });
    const local = byMachine.get(machineId);
    if (serverKey) local.keys.add(serverKey);
    const name = mcpServer !== SECRET_MCP ? mcpServer : knownNames.get(serverKey);
    if (name) local.names.add(name);
    else if (serverKey) {
      unmatchedKeys.add(serverKey);
    } else anonymous++;
  }
  const upper = visible.size + unmatchedKeys.size + anonymous;
  let lower = upper ? Math.max(1, visible.size) : 0;
  // An old visible label without a fingerprint can refer to one of this
  // machine's masked servers. Only comparable keys or labels prove inequality.
  for (const { names, keys } of byMachine.values()) lower = Math.max(lower, names.size, keys.size);
  return { mcpServers: lower, mcpServersMax: upper };
}
