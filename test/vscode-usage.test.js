import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanExtraAgents } from '../src/extra-agents/index.js';
import { TYPICAL_COPILOT_CALL } from '../src/extra-agents/vscode.js';
import { hash, mergeEvents, total } from '../src/core.js';

const ms = Date.parse('2026-03-20T10:00:00.000Z');
const at = offset => new Date(ms + offset).toISOString();
const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const others = { geminiDirs: [], opencodeDirs: [], antigravityDirs: [], grokDirs: [], piDirs: [], ohMyPiDirs: [],
  hermesDirs: [], ampDirs: [], clineDirs: [], qwenDirs: [], kimiDirs: [], openClawDirs: [], deepSeekDirs: [] };

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-vscode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(root, name, data) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Array.isArray(data) ? data.map(x => JSON.stringify(x)).join('\n') : JSON.stringify(data));
}
async function scan(options) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const result = await scanExtraAgents({ machineId: 'local-machine', home: '/nonexistent-slopify-home', env: {},
    diagnostics, ...others, ...options });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(privateText));
  assert.equal(diagnostics.invalidRecords, 0);
  return result.events;
}
const round = (id, offset, extra = {}) => ({ id, timestamp: offset === undefined ? undefined : ms + offset,
  response: privateText, toolCalls: [{ id: `${id}-tool`, name: 'read_file', arguments: privateText }], ...extra });
const request = (requestId, rounds, metadata = {}, extra = {}) => ({ requestId, modelId: 'copilot/gpt-5', timestamp: ms,
  message: { text: privateText }, result: { metadata: { resolvedModel: 'gpt-5-2025-08-07', toolCallRounds: rounds, ...metadata } },
  ...extra });
const tokens = events => events.map(event => [event.tokens.input, event.tokens.output]);
const call = (session, requestId, place) => hash('vscode-copilot', [session, requestId, 'call', place]);
const byId = (events, ids) => ids.map(id => events.find(event => event.id === id));

test('VS Code counts one row per model call, estimating the calls with no figure', async t => {
  const root = await tree(t);
  await put(root, 'w/chatSessions/one.json', { sessionId: 'one', requests: [
    // The pair is the latest call's; completionTokens is every call's output.
    request('r1', [round('a', 0), round('b', 1000), round('c')], { promptTokens: 900, outputTokens: 30 }, { completionTokens: 90 }),
    request('r2', [round('d', 5000, { modelId: 'gpt-5' })], { promptTokens: 300, outputTokens: 10 }, { completionTokens: 10 }),
  ] });
  await put(root, 'w/chatSessions/two.json', { sessionId: 'two', requests: [
    request('r3', [round('e', 9000), round('f', 9500)], { resolvedModel: undefined }, { modelId: 'copilot/other-model' }),
  ] });
  const events = await scan({ vscodeDirs: [root] });
  const first = byId(events, [0, 1, 2].map(place => call('one', 'r1', place)));
  assert.equal(events.length, 6);
  // Same model's average recorded input, (900 + 300) / 2. The output after the
  // latest call's 30 is split evenly over the other calls.
  assert.deepEqual(tokens(first), [[600, 30], [600, 30], [900, 30]]);
  // A round without its own time took place after the one before it.
  assert.deepEqual(first.map(e => e.timestamp), [at(0), at(1000), at(1000)]);
  // No call of this model has a figure: the average of every recorded call.
  assert.deepEqual(tokens(events.filter(e => e.model === 'other-model')), [[600, 20], [600, 20]]);
  assert.equal(events.find(e => e.timestamp === at(5000)).model, 'gpt-5');
  assert.ok(events.every(e => e.agent === 'vscode-copilot' && !e.aggregate && e.tokens.cacheRead === 0));
  const again = await scan({ vscodeDirs: [root] });
  assert.deepEqual(again.map(e => [e.id, e.tokens]), events.map(e => [e.id, e.tokens]));
  assert.equal(new Set(events.map(e => e.id)).size, 6);
});

test('VS Code counts calls at a typical size when no call on the machine has a figure', async t => {
  const root = await tree(t);
  await put(root, 'w/chatSessions/s.json', { requests: [request('r', [round('a', 0), round('b', 10)])] });
  const events = await scan({ vscodeDirs: [root] });
  assert.deepEqual(tokens(events), [[TYPICAL_COPILOT_CALL.input, TYPICAL_COPILOT_CALL.output],
    [TYPICAL_COPILOT_CALL.input, TYPICAL_COPILOT_CALL.output]]);
});

test('VS Code estimates the other calls when the output total is only the latest call', async t => {
  const root = await tree(t);
  await put(root, 'w/chatSessions/s.json', { requests: [
    request('r', [round('a', 0), round('b', 10)], { promptTokens: 800, outputTokens: 40 }, { completionTokens: 40 })] });
  assert.deepEqual(tokens(await scan({ vscodeDirs: [root] })), [[800, 40], [800, 40]]);
});

test('VS Code counts the calls of a request that ended in an error', async t => {
  const root = await tree(t);
  // A cancelled request keeps its rounds and its output so far, but no latest-call pair.
  await put(root, 'w/chatSessions/s.json', { requests: [{ requestId: 'r', modelId: 'copilot/gpt-5', timestamp: ms, completionTokens: 7,
    result: { errorDetails: { code: 'canceled', message: privateText },
      metadata: { toolCallRounds: [round('a', 0), { id: 'b', timestamp: ms + 10, response: '', toolCalls: [] }] } } }] });
  const events = await scan({ vscodeDirs: [root] });
  assert.deepEqual(tokens(events), [[TYPICAL_COPILOT_CALL.input, 4], [TYPICAL_COPILOT_CALL.input, 3]]);
  assert.equal(events[0].model, 'gpt-5');
});

test('VS Code takes whole-turn model totals as complete, with oversized caches as their own bucket', async t => {
  const root = await tree(t);
  await put(root, 'w/chatSessions/s.json', { sessionId: 's', requests: [request('r', [round('a', 0), round('b', 10)],
    { promptTokens: 900, outputTokens: 30 }, { completionTokens: 90, modelTotals: [
      { model: 'gpt-5', inputTokens: 100, cachedTokens: 40, outputTokens: 5 },
      { model: 'gpt-5-mini', inputTokens: 10, cachedTokens: 50, outputTokens: 1 },
    ] })] });
  const events = await scan({ vscodeDirs: [root] });
  // Each total is split over its model's calls; a model no call names is a row of its own.
  assert.deepEqual(byId(events, [call('s', 'r', 0), call('s', 'r', 1), hash('vscode-copilot', ['s', 'r', 'gpt-5-mini'])])
    .map(e => [e.model, e.tokens]), [
    ['gpt-5-2025-08-07', { input: 30, cacheRead: 20, cacheWrite: 0, output: 3 }],
    ['gpt-5-2025-08-07', { input: 30, cacheRead: 20, cacheWrite: 0, output: 2 }],
    ['gpt-5-mini', { input: 10, cacheRead: 50, cacheWrite: 0, output: 1 }],
  ]);
  assert.equal(events.length, 3);
});

test('VS Code counts a compaction call once, however many requests list it', async t => {
  const root = await tree(t);
  const summary = { toolCallRoundId: 'a', text: privateText, model: 'gpt-5-mini',
    usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 200 } } };
  await put(root, 'w/chatSessions/s.json', { requests: [
    request('r1', [round('a', 0)], { promptTokens: 400, outputTokens: 20, summaries: [summary] }),
    request('r2', [round('b', 100)], { promptTokens: 500, outputTokens: 10, summaries: [{ ...summary }] }, { timestamp: ms + 50 }),
  ] });
  const events = await scan({ vscodeDirs: [root] });
  const compaction = events.filter(e => e.model === 'gpt-5-mini');
  assert.deepEqual(compaction.map(e => [e.timestamp, e.tokens]), [[at(0), { input: 800, cacheRead: 200, cacheWrite: 0, output: 50 }]]);
  assert.deepEqual(tokens(events.filter(e => e.model !== 'gpt-5-mini')), [[400, 20], [500, 10]]);
});

// Exports made from this version on are merged by these ids: changing one counts its row twice.
test('VS Code row ids stay as exports from this version wrote them', async t => {
  const root = await tree(t);
  const summary = { toolCallRoundId: 'a', model: 'gpt-5-mini', usage: { prompt_tokens: 1000, completion_tokens: 50 } };
  await put(root, 'w/chatSessions/s.json', { sessionId: 's', requests: [
    request('r1', [round('a', 0), round('b', 1000)], { promptTokens: 900, outputTokens: 30, summaries: [summary] },
      { completionTokens: 90, message: { text: 'Please run it. Thanks!' }, modeInfo: { permissionLevel: 'autopilot' } }),
    request('r2', [round('c', 2000)], {}, { modelTotals: [{ model: 'gpt-5', inputTokens: 100, cachedTokens: 40, outputTokens: 5 },
      { model: 'gpt-5-mini', inputTokens: 10, outputTokens: 1 }] }),
  ] });
  const result = await scanExtraAgents({ machineId: 'local-machine', home: '/nonexistent-slopify-home', env: {},
    diagnostics: { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0, unreadableFiles: 0, oversizedLines: 0,
      unsupportedLogFiles: 0 }, ...others, vscodeDirs: [root] });
  const ids = rows => rows.map(row => row.id).sort();
  // r1's two calls, its compaction, r2's one call (holding the gpt-5 total) and its gpt-5-mini total.
  assert.deepEqual(ids(result.events), [
    '077fa71b15735c39f1353e40ee0666e0ff332ffe9081ea5ad5d756365776a7cb',
    '49eeb0ff45c393759444c028b971c5cb3f2b5b8265830a67503a06c210c6a70d',
    'a660a4b1e34f290c0c426a99934e1f51e2e62340a09f64fd19e4c7cbff22ee5d',
    'c4a360e84c3519f65ce9b69b8b7fa2d3f4938b8a2d1ac41301972c73eec4bccd',
    'c595d649c70ec5b889e89ba9ad417224b72c573f1111905be5f58e9b0f0cb531',
  ]);
  assert.deepEqual(ids(result.toolEvents), [
    '3023a252f1002d52b883277625909006a21336cd18db19bb794b7df3696337ff',
    '92e556801b437aa628b0020d1812bcf9483ec34f38ddbefb718fd7e0e3a5b948',
    'a6d9200bb51d85f56265fa5564fb91e3ad32f03f8de431b3952699e607822fe4',
  ]);
  assert.deepEqual(ids(result.activityEvents), [
    'a32733115102a58ae94e92b1c8919e1c7733770e56f89e8e0e2ed16f67eb5c5a',
    'ec539ca303f4954cb9f341babe23b7c2c2620242ed58ec5e01c5e444e6b8a1ab',
    'ed76dfdae7d42a4c98f50e44cb7cd713335bf60835ad2d92f7b11f34aec697ee',
  ]);
});

// A chat is scanned part-way, then whole: requests added, a reply finishing,
// a compaction and whole-turn totals arriving, and a copy of the chat appearing.
const growing = [
  { kind: 0, v: { sessionId: 'g', requests: [] } },
  { kind: 2, k: ['requests'], v: [request('r1', [round('a', 0), round('b', 1000)], { promptTokens: 800, outputTokens: 40 },
    { completionTokens: 100, modeInfo: { permissionLevel: 'autopilot' } })] },
  { kind: 2, k: ['requests'], v: [request('r3', [round('d', 2000)], { promptTokens: 700, outputTokens: 20 })] },
  // Copilot writes a request's output so far before its result.
  { kind: 2, k: ['requests'], v: [{ requestId: 'r2', modelId: 'copilot/gpt-5', timestamp: ms + 3000, completionTokens: 30,
    message: { text: 'Thanks' } }] },
  { kind: 1, k: ['requests', 2, 'completionTokens'], v: 50 },
  { kind: 1, k: ['requests', 2, 'result'], v: { metadata: { resolvedModel: 'gpt-5-2025-08-07', promptTokens: 900, outputTokens: 50,
    toolCallRounds: [round('c', 3000)], summaries: [{ toolCallRoundId: 'c', model: 'gpt-5-mini', usage: { prompt_tokens: 500, completion_tokens: 9 } }] } } },
  { kind: 1, k: ['requests', 1, 'modelTotals'], v: [{ model: 'gpt-5', inputTokens: 700, cachedTokens: 0, outputTokens: 20 }] },
];

async function grows(t, short, full) {
  const before = await tree(t), after = await tree(t);
  for (const [root, files] of [[before, short], [after, full]]) {
    for (const [name, entries] of Object.entries(files)) await put(root, name, entries);
  }
  const options = { machineId: 'local-machine', home: '/nonexistent-slopify-home', env: {}, ...others };
  const diagnostics = () => ({ files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0, unreadableFiles: 0,
    oversizedLines: 0, unsupportedLogFiles: 0 });
  const [a, b] = [await scanExtraAgents({ ...options, diagnostics: diagnostics(), vscodeDirs: [before] }),
    await scanExtraAgents({ ...options, diagnostics: diagnostics(), vscodeDirs: [after] })];
  for (const kind of ['events', 'toolEvents', 'activityEvents']) {
    const later = new Set(b[kind].map(row => row.id));
    assert.deepEqual(a[kind].filter(row => !later.has(row.id)), [], kind);
  }
  const sum = rows => rows.reduce((all, e) => all + total(e.tokens), 0);
  return { excess: sum(mergeEvents(a.events, b.events)) - sum(b.events), short: a.events, full: b.events };
}

test('VS Code keeps every row of a chat scanned part-way when the chat grows, at no more than its later figures', async t => {
  const { excess, short, full } = await grows(t, { 'w1/chatSessions/g.jsonl': growing.slice(0, 4) },
    { 'w1/chatSessions/g.jsonl': growing, 'w2/chatSessions/g.jsonl': growing });
  assert.equal(excess, 0);
  assert.equal(short.length, 4);
  assert.equal(full.length, 5);
});

// Where an estimate or a figure's kind changes as the chat grows, the merge keeps the larger.
test('VS Code merges a part-way scan above the later one only by the estimates and figures that fell', async t => {
  const { excess } = await grows(t, { 'w/chatSessions/s.json': { sessionId: 's', requests: [
    request('r1', [round('a', 0), round('b', 1000)], { promptTokens: 900, outputTokens: 40 }, { completionTokens: 100 }),
    { requestId: 'r2', modelId: 'copilot/gpt-5', timestamp: ms + 2000, completionTokens: 30 },
    request('r3', [round('d', 3000)], { promptTokens: 700, outputTokens: 20 }),
  ] } }, { 'w/chatSessions/s.json': { sessionId: 's', requests: [
    request('r1', [round('a', 0), round('b', 1000)], { promptTokens: 900, outputTokens: 40 }, { completionTokens: 100 }),
    request('r2', [round('c', 2000), round('e', 2500)], { promptTokens: 500, outputTokens: 40 }, { completionTokens: 50 }),
    request('r3', [round('d', 3000)], {}, { modelTotals: [{ model: 'gpt-5', inputTokens: 700, cachedTokens: 100, outputTokens: 20 }] }),
  ] } });
  // The first calls of r1 and r2: estimated at (900 + 700) / 2 = 800 in, then at (900 + 500) / 2 = 700: 200.
  // r2's output so far, 30, sat on its first call, which ends with 50 - 40 = 10: 20.
  // r3's prompt counted 100 cached tokens as input until its totals said otherwise: 100.
  assert.equal(excess, 320);
});

test('VS Code counts a compaction that names no round once, however many requests list it', async t => {
  const root = await tree(t);
  const summary = { text: privateText, model: 'gpt-5-mini', usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 200 } } };
  await put(root, 'w/chatSessions/s.json', { sessionId: 's', requests: [
    request('r1', [round('a', 0)], { promptTokens: 400, outputTokens: 20, summaries: [summary] }),
    request('r2', [round('b', 100)], { promptTokens: 500, outputTokens: 10, summary: { ...summary } }, { timestamp: ms + 50 }),
  ] });
  const compaction = (await scan({ vscodeDirs: [root] })).filter(e => e.model === 'gpt-5-mini');
  // Known by its model and counts as written; the id is a promise to exports from this version on.
  assert.deepEqual(compaction.map(e => [e.id, e.timestamp, e.tokens]), [[
    'f783e06290c3e88dbfaa2a3136fbf49ebc1128568e10a48e13d862cf40c70490', at(0), { input: 800, cacheRead: 200, cacheWrite: 0, output: 50 }]]);
});

test('VS Code reads empty-window chats and the Insiders and VSCodium folders by default', async t => {
  const root = await tree(t);
  const base = process.platform === 'darwin' ? join(root, 'Library', 'Application Support')
    : process.platform === 'win32' ? join(root, 'AppData', 'Roaming') : join(root, '.config');
  const chat = id => ({ sessionId: id, requests: [request(id, [round(id, 0)], { promptTokens: 100, outputTokens: 1 })] });
  await put(base, 'Code/User/globalStorage/emptyWindowChatSessions/a.jsonl', [{ kind: 0, v: chat('a') }]);
  await put(base, 'Code - Insiders/User/workspaceStorage/w/chatSessions/b.json', chat('b'));
  await put(base, 'VSCodium/User/workspaceStorage/w/chatSessions/c.json', chat('c'));
  const { vscodeDirs, ...rest } = others;
  assert.equal(vscodeDirs, undefined);
  assert.equal((await scan({ ...rest, home: root })).length, 3);
  // A directory given by hand may be the empty-window folder itself.
  assert.equal((await scan({ vscodeDirs: [join(base, 'Code/User/globalStorage/emptyWindowChatSessions')] })).length, 1);
});
