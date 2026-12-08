import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanExtraAgents } from '../src/extra-agents/index.js';
import { hash, mergeEvents, TOKEN_KEYS } from '../src/core.js';

const time = '2026-03-20T10:01:02.000Z';
const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-gemini-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(root, name, data) {
  await mkdir(dirname(join(root, name)), { recursive: true });
  await writeFile(join(root, name), Array.isArray(data) ? data.map(x => JSON.stringify(x)).join('\n') : JSON.stringify(data));
}
async function scan(options) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const result = await scanExtraAgents({ machineId: 'local-machine', vscodeDirs: [], geminiDirs: [], opencodeDirs: [],
    antigravityDirs: [], grokDirs: [], home: '/nonexistent-slopify-home', env: {}, diagnostics, ...options });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(privateText));
  return { ...result, diagnostics };
}
const reply = (id, tokens) => ({ type: 'gemini', model: 'gemini-2.5-pro', ...(id ? { id } : {}), timestamp: time, content: privateText, tokens });

test('Gemini reads a malformed or missing count as zero and a cache larger than the input as its own bucket', async t => {
  const root = await tree(t);
  await put(root, 'project/chats/session-a.json', { sessionId: 'a', messages: [
    reply('g1', { input: null, output: 6, cached: 0 }),
    reply('g2', { input: 40, output: 'x', thoughts: 3 }),
    // A legacy recording kept uncached input, and no total says so.
    reply('g3', { input: 10, cached: 90, output: 2 }),
    reply('g4', { input: 0, output: 0 }),
  ] });
  const { events, diagnostics } = await scan({ geminiDirs: [root] });
  // The scan drops rows that sum to zero.
  assert.deepEqual(events.map(event => event.tokens).filter(tokens => Object.values(tokens).some(Boolean)).sort((a, b) => a.input - b.input || a.output - b.output), [
    { input: 0, cacheRead: 0, cacheWrite: 0, output: 6 },
    { input: 10, cacheRead: 90, cacheWrite: 0, output: 2 },
    { input: 40, cacheRead: 0, cacheWrite: 0, output: 3 },
  ]);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Gemini names a session by its file and a message by its time and counts when either has no ID', async t => {
  const root = await tree(t);
  const user = { type: 'user', timestamp: time, content: 'thanks' };
  // Lines, then a rewrite of the whole list: the messages without IDs line up by their time and counts.
  // A file in chats/ that is not a chat recording at all.
  await put(root, 'project/chats/settings.json', { theme: 'dark', note: privateText });
  await put(root, 'project/chats/session-nameless.jsonl', [{ projectHash: 'synthetic' }, user, reply(null, { input: 5, output: 1 }),
    { $set: { messages: [user, reply(null, { input: 5, output: 1 }), reply(null, { input: 7, output: 2 })] } }]);
  const { events, activityEvents, diagnostics } = await scan({ geminiDirs: [root] });
  assert.deepEqual(events.map(event => event.tokens.input).sort(), [5, 7]);
  assert.ok(events.every(event => event.sessionId === hash('gemini-cli', 'session-nameless')));
  // A typed turn without an ID cannot be told from its copies, so it is not counted as a thank-you.
  assert.deepEqual(activityEvents, []);
  assert.equal(diagnostics.unsupportedLogFiles, 1);
});

// Ids are a promise to every export made from this version on: a later scan
// of the same records gives every row, tool call and message the id pinned here.
function pinned(result, { events, tools = [], activities = [] }) {
  for (const [kind, ids] of [['events', events], ['toolEvents', tools], ['activityEvents', activities]]) {
    assert.deepEqual([...new Set(result[kind].map(event => event.id))].sort(), ids, kind);
  }
}

// A scan taken part-way through a session merges exactly with one taken later:
// every row, tool call and message it had keeps its id, and nothing is counted twice.
function grows(short, full) {
  for (const kind of ['events', 'toolEvents', 'activityEvents']) {
    const later = new Set(full[kind].map(event => event.id));
    for (const event of short[kind]) assert.ok(later.has(event.id), `${kind} ${event.id}`);
  }
  const sum = rows => Object.fromEntries(TOKEN_KEYS.map(key => [key, rows.reduce((whole, event) => whole + event.tokens[key], 0)]));
  assert.deepEqual(sum(mergeEvents(short.events, full.events)), sum(mergeEvents(full.events)));
}

const PINNED_GEMINI = {
  events: [
    '40cff8a007f2a4fdb21ff4b8e819b5cb0ce9a6d1661c3150aa5c1530249fc456',
    '54908a9230fdc51e301565f8ec4c829bd4fc51f1c6886bee1aef44421b87211a',
    '6b8cfa62a2c3a94361c79a76f167a7b1d4e8ef8eb0b7f1aa906499c031b7ed4a',
    '6f9d9a63818625011986549d2f9842933b2c41d8b27f5daa77273cf91a66b1b4',
    'bcde7ce6d61dbf9e389cd7591957d11175ead5ea5236ab2a6923ee0f821c7920',
    'df48f6a07ffed450f1e139e49586469f5873ee39ffbe360b996afc6c663a3f22',
    'e6c387f126b449aff8bd78edeacb179a1b17d3e781660944921ef93d728d1e60',
    'ed6bd96382133c6f3209a5cab31037e9e02dfe434ce00f7390c220e94ab66cc9'],
  tools: [
    '84747df7c0c481e8166ec8117672596c0841ea9b896ee27abeb197333da8c097'],
  activities: [
    '1ac00fdbee25d75224742cb2b048c5bfa4f60e7908b0fd9a028b682d97a6fb96'],
};

test('Gemini gives its rows, tool calls and messages the ids exports from this version on rely on', async t => {
  const root = await tree(t);
  const user = { type: 'user', id: 'u1', timestamp: time, content: 'thanks' };
  const called = { ...reply('g1', { input: 100, cached: 40, output: 9, thoughts: 1 }), toolCalls: [{ id: 'call-1', name: 'read_file', timestamp: time }] };
  // A reply before the line that names the session, replies without IDs (two alike, one undated), a cache above
  // the input, a malformed count, and a rewrite of the list after a rewind removed some of them.
  await put(root, 'project/chats/session-pin.jsonl', [reply('g0', { input: 3, output: 1 }), { sessionId: 'pin', projectHash: 'synthetic' }, user, called,
    reply(null, { input: 5, output: 1 }), reply(null, { input: 5, output: 1 }), { ...reply(null, { input: 6, output: 1 }), timestamp: undefined },
    reply('g2', { input: 10, cached: 90, output: 2 }), reply('g3', { input: 10, cached: 30, output: 2, total: 42 }), reply('g4', { input: 20, output: 'x' }),
    { $set: { messages: [user, called, reply(null, { input: 5, output: 1 }), reply('g5', { input: 50, cached: 10, output: 5 })] } }]);
  const result = await scan({ geminiDirs: [root] });
  pinned(result, PINNED_GEMINI);
  // Two replies of 6 tokens each, not three: the rewrite's copy is the first of them.
  assert.equal(mergeEvents(result.events).filter(event => event.tokens.input === 5).length, 2);
});

test('Gemini gives a reply without an ID the same row after a rewind removes one before it', async t => {
  const root = await tree(t);
  const at = second => `2026-03-20T10:01:${String(second).padStart(2, '0')}.000Z`;
  const user = { type: 'user', id: 'u1', timestamp: time, content: 'thanks' };
  const [first, second] = [{ ...reply(null, { input: 5, output: 1 }), timestamp: at(3) }, { ...reply(null, { input: 7, output: 2 }), timestamp: at(4) }];
  // The list is rewritten without the first reply, which a rewind removed. Both were sold.
  await put(root, 'project/chats/session-rewound.jsonl', [{ sessionId: 'rewound' }, user, first, second, { $set: { messages: [user, second] } }]);
  const { events } = await scan({ geminiDirs: [root] });
  assert.deepEqual(mergeEvents(events).map(event => [event.tokens.input, event.tokens.output]).sort(), [[5, 1], [7, 2]]);
});

test('Gemini rows keep their ids as a recording grows, line by line or rewritten whole', async t => {
  const user = { type: 'user', id: 'u1', timestamp: time, content: 'thanks' };
  const at = second => `2026-03-20T10:01:${String(second).padStart(2, '0')}.000Z`;
  const called = { ...reply('g1', { input: 100, cached: 40, output: 9 }), toolCalls: [{ id: 'call-1', name: 'read_file', timestamp: time }] };
  const messages = [user, called, { ...reply(null, { input: 5, output: 1 }), timestamp: at(3) }, { ...reply(null, { input: 5, output: 1 }), timestamp: at(3) },
    { ...reply(null, { input: 6, output: 1 }), timestamp: undefined }, { ...reply(null, { input: 7, output: 2 }), timestamp: at(9) },
    { ...user, id: 'u2', timestamp: at(9) }, reply('g2', { input: 10, cached: 90, output: 2 })];
  const scanOf = async (lines, list) => {
    const root = await tree(t);
    await put(root, 'project/chats/session-lines.jsonl', [{ sessionId: 'lines', projectHash: 'synthetic' }, ...lines]);
    await put(root, 'project/chats/session-whole.json', { sessionId: 'whole', messages: list });
    return scan({ geminiDirs: [root] });
  };
  // The full recording ends with a rewrite of its whole list.
  const full = await scanOf([...messages, { $set: { messages } }], messages);
  for (let cut = 1; cut < messages.length; cut++) grows(await scanOf(messages.slice(0, cut), messages.slice(0, cut)), full);
});
