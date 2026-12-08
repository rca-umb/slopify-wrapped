import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { scanExtraAgents } from '../src/extra-agents/index.js';
import { hash, mergeEvents, summarize, TOKEN_KEYS } from '../src/core.js';
import { estimateUsd, summarizePricing } from '../src/pricing.js';

const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const second = Date.parse('2026-09-20T10:01:02.000Z') / 1000;
const iso = offset => new Date((second + offset) * 1000).toISOString();

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-new-agents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function scan(options, { clean = true } = {}) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const result = await scanExtraAgents({ machineId: 'local-machine', vscodeDirs: [], geminiDirs: [], opencodeDirs: [],
    antigravityDirs: [], grokDirs: [], home: '/nonexistent-slopify-home', env: {}, diagnostics, ...options });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(privateText));
  if (clean) assert.equal(diagnostics.unreadableFiles, 0);
  return { ...result, diagnostics };
}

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

// A protobuf writer for fixtures: [field, number] is a varint, [field, bytes|string] a length-delimited value.
function varint(value) {
  const bytes = [];
  for (let rest = BigInt(value); ; rest >>= 7n) {
    const low = Number(rest & 0x7fn);
    if (rest >> 7n) bytes.push(low | 0x80); else { bytes.push(low); return bytes; }
  }
}
function proto(...fields) {
  const out = [];
  for (const [field, value] of fields) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'number') out.push(...varint(field * 8), ...varint(value));
    else {
      const bytes = typeof value === 'string' ? Buffer.from(value) : value;
      out.push(...varint(field * 8 + 2), ...varint(bytes.length), ...bytes);
    }
  }
  return Uint8Array.from(out);
}
const stamp = (seconds, nanos = 0) => proto([1, seconds], [2, nanos || undefined]);
const usage = ({ input = 0, output = 0, write = 0, read = 0, reasoning = 0, visible = 0, model, message, response, provider } = {}) =>
  proto([1, model], [2, input], [3, output], [4, write], [5, read], [9, reasoning], [10, visible],
    [7, message], [11, response], [12, provider]);
const retry = row => proto([2, usage(row)]);
// A generation row also carries the conversation; field 2 of the call stands in for it here.
function generation({ label, modelId, row, time, retries = [], steps = [] }) {
  const call = proto([2, privateText], [3, modelId], [4, row && usage(row)], [9, time && proto([4, stamp(...[time].flat())])],
    ...retries.map(item => [17, retry(item)]), [19, label]);
  return proto([1, call], ...steps.map(index => [2, index]));
}
function stepRow({ label, modelId, row, time, retries = [] }) {
  return proto([5, privateText], [8, time && stamp(time)], [9, row && usage(row)],
    [24, (label || modelId) && proto([1, modelId], [12, label])], ...retries.map(item => [28, retry(item)]));
}
async function conversation(path, { generations = [], steps = [], started } = {}) {
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, content BLOB, metadata BLOB); CREATE TABLE trajectory_metadata_blob (data BLOB)');
  generations.forEach(([idx, row]) => db.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(idx, row instanceof Uint8Array ? row : generation(row)));
  steps.forEach(([idx, row]) => db.prepare('INSERT INTO steps VALUES (?,?,?)').run(idx, Buffer.from(privateText), row && stepRow(row)));
  if (started) db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(proto([2, stamp(started)]));
  db.close();
}

test('Antigravity reads token buckets, model labels and times from conversation databases', async t => {
  const root = await tree(t);
  await writeFile(join(root, 'session.json'), JSON.stringify({ oauth: privateText }));
  await conversation(join(root, 'conversations', 'chat-one.db'), { generations: [
    // Out of order on disk: rows are read by index.
    [2, { row: { input: 300, output: 100, reasoning: 25, visible: 75, response: 'r2' }, time: second + 1 }],
    [1, { label: 'Gemini 3.8 Flash (High)', modelId: 1318, time: [second, 123_000_000],
      row: { model: 1318, input: 400, output: 200, write: 30, read: 500, reasoning: 50, visible: 150, response: 'r1', message: 'm1' } }],
    [3, { label: 'Claude Opus 5.5 (Thinking)', time: second + 2, row: { input: 5, visible: 9, reasoning: 4, response: 'r3' } }],
  ] });
  const { events, toolEvents, activityEvents, diagnostics } = await scan({ antigravityDirs: [root] });
  assert.deepEqual(events.map(event => [event.model, event.timestamp, event.tokens]), [
    ['gemini-3.8-flash', iso(0.123), { input: 400, cacheRead: 500, cacheWrite: 30, output: 200 }],
    // A row that names no model carries on with the one before it.
    ['gemini-3.8-flash', iso(1), { input: 300, cacheRead: 0, cacheWrite: 0, output: 100 }],
    // Output is the visible reply plus the thinking, when no total was written.
    ['claude-opus-5-5', iso(2), { input: 5, cacheRead: 0, cacheWrite: 0, output: 13 }],
  ]);
  assert.ok(events.every(event => event.agent === 'antigravity' && event.sessionId === hash('antigravity', 'chat-one')
    && event.machineId === 'local-machine'));
  assert.equal(new Set(events.map(event => event.id)).size, 3);
  assert.deepEqual([toolEvents, activityEvents], [[], []]);
  assert.equal(diagnostics.invalidRecords, 0);
  assert.ok(estimateUsd(events[1]) > 0);
});

test('Antigravity counts a response once across its step, its generation, retries and copied folders', async t => {
  const root = await tree(t);
  const shared = { input: 100, output: 50, write: 5, read: 7, reasoning: 10, visible: 40, message: 'm1', response: 'r1', provider: 'p1' };
  const unkeyed = { input: 15_027, output: 49, visible: 49, read: 500_131 };
  const layout = { generations: [
    // The retry list repeats the attempt that succeeded (same counts, same identifiers) and adds a real second attempt.
    [1, { label: 'gemini-3-pro', time: second + 1, row: shared, retries: [shared, { input: 80, output: 30, response: 'retry', message: 'other' }] }],
    // No identifiers at all: the link to step 7 is what marks the copy.
    [2, { label: 'gemini-4-argon', time: second + 5, row: unkeyed, retries: [unkeyed], steps: [7] }],
  ], steps: [
    [1, { row: shared, time: second }],
    [2, { label: 'gemini-3-flash-agent', time: second + 2, retries: [{ input: 11, output: 22, response: 'step-retry' }] }],
    [7, { label: 'gemini-4-argon-medium', row: unkeyed }],
    [8, null],
  ] };
  for (const folder of ['antigravity-cli', 'antigravity-backup']) await conversation(join(root, folder, 'conversations', 'chat.db'), layout);
  const { events } = await scan({ antigravityDirs: [join(root, 'antigravity-cli'), join(root, 'antigravity-backup', 'conversations')] });
  assert.deepEqual(events.map(event => [event.model, event.timestamp, event.tokens.input, event.tokens.output]), [
    ['gemini-3-pro-preview', iso(0), 100, 50],
    ['gemini-3-pro-preview', iso(1), 80, 30],
    ['gemini-3.5-flash', iso(2), 11, 22],
    // The step copy has no time of its own and takes the generation's.
    ['gemini-4-argon', iso(5), 15_027, 49],
  ]);
  assert.equal(events.at(-1).tokens.cacheRead, 500_131);
});

test('Antigravity model labels resolve to one name per model, and unknown ones stay unknown', async t => {
  const root = await tree(t);
  const labels = [['Gemini 3.8 Flash (High)', 'gemini-3.8-flash'], ['Gemini 3.6 Flash (Low)', 'gemini-3.6-flash'],
    ['MODEL_PLACEHOLDER_M318', 'gemini-3.8-flash'], ['model_placeholder_m402', 'claude-opus-5-5'],
    ['Gemini 3 Pro', 'gemini-3-pro-preview'], ['gemini-3.1-pro-high', 'gemini-3.1-pro-preview'],
    ['gemini-pro-agent', 'gemini-3.1-pro-preview'], ['Gemini 2.5 Flash Thinking', 'gemini-2.5-flash'],
    ['Claude Sonnet 4.5 (Thinking)', 'claude-sonnet-4-5'], ['Claude 3.7 Sonnet', 'claude-3-7-sonnet'],
    ['gemini-4-argon-medium', 'gemini-4-argon'], ['GPT-OSS 120B (Medium)', 'gpt-oss-120b'],
    ['MODEL_PLACEHOLDER_M9999', 'unknown'], ['/Users/someone/model', 'unknown'], [`gemini ${privateText} and more words`, 'unknown']];
  await conversation(join(root, 'conversations', 'labels.db'), { generations: labels.map(([label], index) =>
    [index + 1, { label, time: second + index, row: { input: index + 1, output: 1, response: `r${index}` } }]) });
  const { events } = await scan({ antigravityDirs: [root] });
  assert.deepEqual(events.toSorted((a, b) => a.tokens.input - b.tokens.input).map(event => event.model), labels.map(([, model]) => model));
});

test('Antigravity dates undated rows by their neighbours or the conversation start, counts step-only databases, and skips what it cannot read', async t => {
  const root = await tree(t);
  const dir = join(root, 'conversations');
  await conversation(join(dir, 'dated-by-start.db'), { started: second + 9,
    generations: [[1, { modelId: 246, row: { input: 4, output: 2 } }], [2, Uint8Array.from([0x0a, 0x7f, 0x01])],
      [3, { label: 'MODEL_PLACEHOLDER_M9999', row: { input: 1, output: 1, response: 'x' } }], [4, { label: 'Gemini 3 Pro' }]] });
  await conversation(join(dir, 'undated.db'), { generations: [[1, { label: 'Gemini 3 Pro', row: { input: 9, output: 9 } }]] });
  // An undated row between dated ones takes the time of the one before it; a first undated row, the one after it.
  await conversation(join(dir, 'neighbours.db'), { started: second, generations: [
    [1, { label: 'Gemini 3 Pro', row: { input: 21, output: 1, response: 'n1' } }],
    [2, { label: 'Gemini 3 Pro', time: second + 20, row: { input: 22, output: 1, response: 'n2' } }],
    [3, { label: 'Gemini 3 Pro', row: { input: 23, output: 1, response: 'n3' } }],
    [4, { label: 'Gemini 3 Pro', time: second + 40, row: { input: 24, output: 1, response: 'n4' } }]] });
  await writeFile(join(dir, 'empty.db'), '');
  const summaries = new DatabaseSync(join(dir, 'conversation_summaries.db'));
  summaries.exec('CREATE TABLE summaries (id TEXT, text TEXT)');
  summaries.close();
  // Steps with no generations still carry their usage.
  const orphan = new DatabaseSync(join(dir, 'steps-only.db'));
  orphan.exec('CREATE TABLE steps (idx INTEGER, metadata BLOB)');
  orphan.prepare('INSERT INTO steps VALUES (?,?)').run(1, stepRow({ label: 'gemini-3-flash-agent', time: second + 30, row: { input: 6, output: 3, response: 's1' } }));
  orphan.close();
  await writeFile(join(dir, 'notes.txt'), privateText);
  const { events, diagnostics } = await scan({ antigravityDirs: [root] });
  assert.deepEqual(events.map(event => [event.model, event.timestamp, event.tokens.input]).sort((a, b) => b[2] - a[2]), [
    ['gemini-3-pro-preview', iso(40), 24], ['gemini-3-pro-preview', iso(20), 23], ['gemini-3-pro-preview', iso(20), 22],
    ['gemini-3-pro-preview', iso(20), 21], ['gemini-3.5-flash', iso(30), 6], ['gemini-2.5-pro', iso(9), 4], ['unknown', iso(9), 1]]);
  // One undecodable row and one row with no time anywhere in its database.
  assert.equal(diagnostics.invalidRecords, 2);
  assert.equal(diagnostics.unsupportedLogFiles, 0);
  assert.equal(diagnostics.files, 6);

  await writeFile(join(dir, 'broken.db'), 'this is not a database');
  const broken = await scan({ antigravityDirs: [root] }, { clean: false });
  assert.equal(broken.diagnostics.unreadableFiles, 1);
  assert.equal(broken.events.length, 7);
});

const PINNED_ANTIGRAVITY = {
  events: [
    '47daaae5bfcf269820aeb7a69d2547eb9aced5a9408fec760653101c1f3f7035',
    '5f11ffc96a3a5efef0f470dbea006f530612ea0df0872ba72cedc20217a01e9b',
    '9b42d8e5a2fa29c5cd3115317ed4f9da96c0f2828d4d69d5522b8beba54c50f0',
    '9bdd2c1f0dea8d4e96084a364a98e49441523664030c2d864817ddb51375977b',
    'b8e6ef3c7cfa0122ab4cfac16b6263ebc77eb9c7c4eb20f2cb7e4e5e7ac97029',
    'd06d6ab0587cbe16fd0fb68d6ea12f7a72f7598a5bac86e97739601511fc762f'],
  tools: [],
  activities: [],
};

test('Antigravity gives its rows the ids exports from this version on rely on', async t => {
  const root = await tree(t);
  const shared = { input: 100, output: 50, read: 7, response: 'r1', message: 'm1' };
  const layout = { started: second, generations: [
    [1, { label: 'gemini-3-pro', time: second + 1, row: shared, retries: [shared, { input: 80, output: 30, response: 'retry' }] }],
    // Undated rows, with and without a response ID.
    [2, { label: 'Gemini 3 Pro', row: { input: 21, output: 1, response: 'n1' } }],
    [3, { label: 'Gemini 3 Pro', time: second + 20, row: { input: 22, output: 1 } }],
    [4, { label: 'Gemini 3 Pro', row: { input: 23, output: 1 }, steps: [7] }],
  ], steps: [[1, { row: shared, time: second }], [7, { label: 'gemini-3-flash-agent', row: { input: 23, output: 1 } }]] };
  for (const folder of ['antigravity', 'antigravity-backup']) await conversation(join(root, folder, 'conversations', 'chat.db'), layout);
  const orphan = new DatabaseSync(join(root, 'antigravity', 'conversations', 'steps-only.db'));
  orphan.exec('CREATE TABLE steps (idx INTEGER, metadata BLOB)');
  orphan.prepare('INSERT INTO steps VALUES (?,?)').run(1, stepRow({ label: 'gemini-3-flash-agent', time: second + 30, row: { input: 6, output: 3, response: 's1' } }));
  orphan.close();
  const result = await scan({ antigravityDirs: [join(root, 'antigravity'), join(root, 'antigravity-backup')] });
  pinned(result, PINNED_ANTIGRAVITY);
});

test('Antigravity rows keep their ids as a conversation grows, a step meets its generation and a backup appears', async t => {
  const shared = { input: 100, output: 50, read: 7, response: 'r1', message: 'm1' };
  const generations = [
    [1, { label: 'gemini-3-pro', time: second + 1, row: shared, retries: [{ input: 80, output: 30, response: 'retry' }] }],
    [2, { label: 'Gemini 3 Pro', row: { input: 21, output: 1, response: 'n1' } }],
    [3, { label: 'Gemini 3 Pro', time: second + 20, row: { input: 22, output: 1 } }],
    [4, { label: 'Gemini 3 Pro', row: { input: 23, output: 1 }, steps: [7] }]];
  const steps = [[1, { row: shared, time: second }], [7, { label: 'gemini-3-flash-agent', row: { input: 23, output: 1 } }]];
  const scanOf = async (gens, stepRows, backup) => {
    const root = await tree(t);
    await conversation(join(root, 'antigravity', 'conversations', 'chat.db'), { started: second, generations: gens, steps: stepRows });
    if (backup) await conversation(join(root, 'antigravity-backup', 'conversations', 'chat.db'), { started: second, generations: gens, steps: stepRows });
    return scan({ antigravityDirs: [join(root, 'antigravity'), join(root, 'antigravity-backup')] });
  };
  const full = await scanOf(generations, steps, true);
  for (const [gens, stepRows] of [[generations.slice(0, 1), []], [generations.slice(0, 1), steps.slice(0, 1)], [generations.slice(0, 3), steps],
    // A step written before its generation.
    [generations.slice(0, 3), steps.slice(0, 1)]]) grows(await scanOf(gens, stepRows, false), full);
});

const turn = ({ session = 's1', event, at, seconds = second, usage: row, extra = {} }) => ({ timestamp: seconds, method: '_x.ai/session/update',
  params: { sessionId: session, update: { sessionUpdate: 'turn_completed', prompt_id: 'p', stop_reason: 'end_turn', agent_result: privateText, usage: row, ...extra },
    _meta: { ...(event ? { eventId: event } : {}), ...(at ? { agentTimestampMs: at } : {}) } } });
async function session(root, name, lines, extra = {}) {
  const dir = join(root, 'sessions', '%2Fhome%2Fsomeone%2Fproject', name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'updates.jsonl'), lines.map(line => JSON.stringify(line)).join('\n'));
  for (const [file, data] of Object.entries(extra)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), JSON.stringify(data));
  }
}

test('Grok Build splits a turn by model, takes cache out of the prompt count and uses the recorded cost', async t => {
  const root = await tree(t);
  await session(root, 's1', [
    { timestamp: second, params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', title: privateText } } },
    { timestamp: second, params: { sessionId: 's1', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'thanks, that worked' } }, _meta: { eventId: 'u1' } } },
    { timestamp: second, params: { sessionId: 's1', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: privateText } }, _meta: { eventId: 'u2' } } },
    turn({ event: 'e1', at: (second + 3) * 1000, usage: { inputTokens: 1100, outputTokens: 220, cachedReadTokens: 440, reasoningTokens: 110, totalTokens: 1320, costUsdTicks: 126_890_500,
      modelUsage: { 'grok-4.5-build': { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 400, reasoningTokens: 100, modelCalls: 3, costUsdTicks: 100_000_000 },
        'claude-sonnet-5-5': { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, cacheCreationTokens: 50, costUsdTicks: 26_890_500 } } } }),
    turn({ event: 'no-usage' }),
    turn({ event: 'zero', usage: { inputTokens: 0, outputTokens: 0 } }),
    turn({ event: 'bad', usage: { inputTokens: -4, outputTokens: 1 } }),
  ]);
  const { events, activityEvents, toolEvents, diagnostics } = await scan({ grokDirs: [root] });
  assert.deepEqual(events.map(event => [event.model, event.timestamp, event.tokens, event.recordedUsd]), [
    ['claude-sonnet-5-5', iso(3), { input: 10, cacheRead: 40, cacheWrite: 50, output: 20 }, 0.00268905],
    ['grok-4.5', iso(3), { input: 600, cacheRead: 400, cacheWrite: 0, output: 200 }, 0.01],
  ].sort((a, b) => events.findIndex(e => e.model === a[0]) - events.findIndex(e => e.model === b[0])));
  assert.ok(events.every(event => event.agent === 'grok' && event.sessionId === hash('grok', 's1')));
  assert.equal(estimateUsd(events.find(event => event.model === 'grok-4.5')), 0.01);
  assert.deepEqual(activityEvents.map(event => [event.kind, event.agent, event.sessionId]), [['gratitude', 'grok', hash('grok', 's1')]]);
  assert.deepEqual(toolEvents, []);
  assert.equal(diagnostics.invalidRecords, 1);
});

test('Grok Build counts a copied turn once, leaves subagent sessions to their parent and floors partial costs', async t => {
  const root = await tree(t);
  const row = { inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 0, modelUsage: { 'grok-4.7-build-fast': { inputTokens: 1_000_000, outputTokens: 100_000 } } };
  await session(root, 'parent', [
    turn({ session: 'parent', event: 'e1', usage: row }),
    // No model breakdown: the session's own model applies. The total's cost is used.
    turn({ session: 'parent', event: 'e2', seconds: second + 60, usage: { inputTokens: 10, outputTokens: 5, costUsdTicks: 50_000_000 } }),
    // A cost Grok flagged as a partial sum is a floor under the estimate; one on a turn it flagged incomplete is the estimate's business.
    turn({ session: 'parent', event: 'e3', seconds: second + 120, usage: { inputTokens: 1_000_000, outputTokens: 0, modelUsage: { 'grok-4.5': { inputTokens: 1_000_000, outputTokens: 0, costUsdTicks: 5, costIsPartial: true } } } }),
    turn({ session: 'parent', event: 'e4', seconds: second + 180, usage: { inputTokens: 1_000_000, outputTokens: 0, usageIsIncomplete: true, costUsdTicks: 7, modelUsage: { 'grok-4.3': { inputTokens: 1_000_000, outputTokens: 0, costUsdTicks: 7 } } } }),
    // A turn that prices only its total shares it across its models.
    turn({ session: 'parent', event: 'e5', seconds: second + 240, usage: { inputTokens: 2000, outputTokens: 0, costUsdTicks: 30_000_000_000,
      modelUsage: { 'grok-4.6': { inputTokens: 1000, outputTokens: 0 }, 'grok-4.7': { inputTokens: 1000, outputTokens: 0 } } } }),
  ], { 'summary.json': { info: { id: 'parent', cwd: privateText }, title: privateText, current_model_id: 'grok-4.5-build' },
    'subagents/a1/meta.json': { subagent_id: 'a1', parent_session_id: 'parent', child_session_id: 'child', prompt: privateText } });
  // A fork starts from a copy of the conversation, under the same event.
  await session(root, 'fork', [turn({ session: 'fork', event: 'e1', usage: row }), turn({ session: 'fork', event: 'f1', seconds: second + 300, usage: row })]);
  await session(root, 'child', [turn({ session: 'child', event: 'c1', usage: row })]);
  // Without an event ID the turn is identified by where and when it happened;
  // one with no time takes the time of the update before it.
  await session(root, 'old', [turn({ session: 'old', seconds: second + 400, usage: row }), turn({ session: 'old', seconds: second + 400, usage: row }),
    turn({ session: 'old', seconds: 0, usage: row })]);
  const { events, diagnostics } = await scan({ grokDirs: [root] });
  const old = events.filter(event => event.sessionId === hash('grok', 'old'));
  assert.deepEqual(old.map(event => event.timestamp), [iso(400), iso(400)]);
  const seen = events.filter(event => !old.includes(event))
    .map(event => [event.model, event.timestamp, event.recordedUsd === undefined ? null : Number(event.recordedUsd.toFixed(6)), estimateUsd(event)]);
  assert.deepEqual(seen.map(row => row.slice(0, 3)), [
    ['grok-4.7-fast', iso(0), null], ['grok-4.5', iso(60), 0.005], ['grok-4.5', iso(120), 2], ['grok-4.3', iso(180), null],
    ['grok-4.7', iso(240), 1.5], ['grok-4.6', iso(240), 1.5], ['grok-4.7-fast', iso(300), null],
  ]);
  // Estimates use the base rates: $4 in and $12 out per million for Grok 4.7 Fast.
  assert.equal(seen[0][3], 4 + 1.2);
  assert.equal(seen[2][3], 2);
  assert.equal(seen[3][3], 1.25);
  assert.equal(events.filter(event => event.sessionId === hash('grok', 'child')).length, 0);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Grok Build counts a subagent whose parent turn never completed, what a turn holds beyond its models, and a partial cost above the estimate', async t => {
  const root = await tree(t);
  await session(root, 'parent', [
    // A child's turn relayed into the parent's own file is still the child's.
    turn({ session: 'child', event: 'c1', seconds: second - 30, usage: { inputTokens: 70, outputTokens: 7 } }),
    // The turn's totals hold 500 more input and 50 more output than its models.
    turn({ session: 'parent', event: 'p1', usage: { inputTokens: 1500, outputTokens: 150, cachedReadTokens: 400,
      modelUsage: { 'grok-4.5-build': { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 400, costUsdTicks: 9_000_000_000, costIsPartial: true } } } }),
    // Then a turn that was cut off: no turn_completed.
    { timestamp: second + 100, params: { sessionId: 'parent', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: privateText } } } },
    turn({ session: 'child', event: 'c2', seconds: second + 110, usage: { inputTokens: 80, outputTokens: 8 } }),
  ], { 'summary.json': { current_model_id: 'grok-4.7-build-fast' },
    'subagents/a1/meta.json': { parent_session_id: 'parent', child_session_id: 'child' } });
  await session(root, 'child', [
    // Included in the parent's completed turn.
    turn({ session: 'child', event: 'c1', seconds: second - 30, usage: { inputTokens: 70, outputTokens: 7 } }),
    // Run during the turn that never completed.
    turn({ session: 'child', event: 'c2', seconds: second + 110, usage: { inputTokens: 80, outputTokens: 8 } }),
  ], { 'summary.json': { current_model_id: 'grok-4.5-build' } });
  const { events } = await scan({ grokDirs: [root] });
  assert.deepEqual(events.map(event => [event.sessionId === hash('grok', 'child'), event.model, event.tokens]), [
    [false, 'grok-4.5', { input: 600, cacheRead: 400, cacheWrite: 0, output: 100 }],
    [false, 'grok-4.7-fast', { input: 500, cacheRead: 0, cacheWrite: 0, output: 50 }],
    [true, 'grok-4.5', { input: 80, cacheRead: 0, cacheWrite: 0, output: 8 }],
  ].sort((a, b) => events.findIndex(e => e.model === a[1] && (e.sessionId === hash('grok', 'child')) === a[0])
    - events.findIndex(e => e.model === b[1] && (e.sessionId === hash('grok', 'child')) === b[0])));
  // The partial cost ($0.90) is above the list price for those tokens, so it stands.
  assert.equal(events.find(event => event.model === 'grok-4.5' && event.tokens.input === 600).recordedUsd, 0.9);
  assert.equal(events.find(event => event.model === 'grok-4.7-fast').recordedUsd, undefined);
});

const PINNED_GROK = {
  events: [
    '1f0a0c8ab916dfa512ac3ebad81ac050cf158a2c7f2bd1c00566dcd48e53a106',
    '3ed302a4a7437d92c4a92575dc1c4a555b6b9939e28d0faaacf4b46a69aedcaa',
    '53f8da1660b295b3c8acde4c713fe343d0f55f3f64de2cd89c31606b7cf1016b',
    '6a62ecf86ad98e9c8f49a43a1f0fbf948458e07cc0794b9ae3ea7dba89588ca8',
    '9f30cedb18b324ae28cac4a1d2dba1fac08e9924dbf0b6e1d0496f538785513c',
    'b698963c4da9d23f28545b158546376ca37b29150649ec2b02c56cb421d04977',
    'bbd782fde889d4f715faf735f231fea423da44358dafaf41aafbd6bc112cabfe',
    'f84a1be1f2214e5b87bc759864716757e83508e3f50ed23042ea26c91385a381'],
  tools: [],
  activities: [
    '34529fedc0793c8cb0c291d3fb3bf858e4523b013f71410a8c6a854cf3c97d3d',
    '7308b1b4869bed608863c3db8c0940fe28f1fc83213eb2fc92dbba036415a17c',
    '89e1e4f1ce6925b2308f03493f009cbf2be429d8a7de834427d5b054ae4433ab'],
};

test('Grok Build gives its rows and thank-yous the ids exports from this version on rely on', async t => {
  const root = await tree(t);
  const typed = (text, seconds, event) => ({ timestamp: seconds, params: { sessionId: 's1', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } },
    _meta: event ? { eventId: event } : {} } });
  await session(root, 's1', [typed('thanks a lot', second), typed('please go on', second, 'u2'),
    turn({ event: 'e1', usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 150 } }),
    // Without an event ID a turn is known by its time and its counts as written, caches above the prompt included.
    turn({ seconds: second + 1, usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 150 } }),
    turn({ seconds: second + 2, usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 50, cacheCreationTokens: 80 } }),
    turn({ seconds: second + 3, usage: { inputTokens: 300, outputTokens: 30, modelUsage: { 'grok-4.5-build': { inputTokens: 100, outputTokens: 10, cachedReadTokens: 20 },
      'grok-4.3': { inputTokens: 50, outputTokens: 5 } } } }),
    turn({ seconds: 0, usage: { inputTokens: 7, outputTokens: 1 } }),
    typed('thank you', second + 5),
  ], { 'summary.json': { current_model_id: 'grok-4.5-build' }, 'subagents/c1/meta.json': { child_session_id: 'child', parent_session_id: 's1' } });
  await session(root, 'child', [turn({ session: 'child', seconds: second + 1, usage: { inputTokens: 40, outputTokens: 4 } })]);
  // A turn undated in one session and dated in a copy of it: one row, under its event.
  await session(root, 's2', [turn({ session: 's2', event: 'e9', seconds: 0, usage: { inputTokens: 9, outputTokens: 1 } })]);
  await session(root, 's3', [turn({ session: 's3', event: 'e9', seconds: second + 9, usage: { inputTokens: 9, outputTokens: 1 } })]);
  const result = await scan({ grokDirs: [root] });
  assert.equal(result.events.filter(event => event.tokens.input === 9).length, 1);
  pinned(result, PINNED_GROK);
});

test('Grok Build rows keep their ids as a session grows, a copy of it appears and a subagent joins', async t => {
  const typed = (text, seconds, event) => ({ timestamp: seconds, params: { sessionId: 's1', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } },
    _meta: event ? { eventId: event } : {} } });
  const lines = [typed('thanks a lot', second), turn({ event: 'e1', usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 150 } }),
    turn({ seconds: 0, usage: { inputTokens: 7, outputTokens: 1 } }),
    turn({ seconds: second + 1, usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 150 } }),
    turn({ seconds: second + 1, usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 150 } }),
    turn({ event: 'e2', seconds: second + 3, usage: { inputTokens: 300, outputTokens: 30, modelUsage: { 'grok-4.5-build': { inputTokens: 100, outputTokens: 10 } } } }),
    typed('thank you', second + 5, 'u2'), turn({ event: 'e3', seconds: second + 6, usage: { inputTokens: 5, outputTokens: 1 } })];
  const scanOf = async (cut, more) => {
    const root = await tree(t);
    await session(root, 's1', lines.slice(0, cut), more ? { 'subagents/c1/meta.json': { child_session_id: 'child', parent_session_id: 's1' } } : {});
    if (more) {
      await session(root, 'child', [turn({ session: 'child', seconds: second + 2, usage: { inputTokens: 40, outputTokens: 4 } })]);
      // A copy of the session carries its turns under the same events.
      await session(root, 'copy', [turn({ session: 'copy', event: 'e1', usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 150 } }),
        turn({ session: 'copy', event: 'e4', seconds: second + 7, usage: { inputTokens: 6, outputTokens: 1 } })]);
    }
    return scan({ grokDirs: [root] });
  };
  const full = await scanOf(lines.length, true);
  for (let cut = 1; cut < lines.length; cut++) grows(await scanOf(cut, false), full);
});

test('Grok Build names and prompt counts are normalized', async t => {
  const root = await tree(t);
  // Only Grok Build's own aliases are renamed; caches larger than the prompt they would sit inside are buckets of their own.
  await session(root, 's1', [turn({ event: 'e1', usage: { modelUsage: {
    'grok-build-0.1': { inputTokens: 100, outputTokens: 7, cachedReadTokens: 90, cacheCreationTokens: 40 },
    'claude-fable-5-2': { inputTokens: 10, outputTokens: 1 } } } })]);
  const { events } = await scan({ grokDirs: [root] });
  assert.deepEqual(events.map(event => [event.model, event.tokens]).sort(), [
    ['claude-fable-5-2', { input: 10, cacheRead: 0, cacheWrite: 0, output: 1 }],
    ['grok-build-0.1', { input: 100, cacheRead: 90, cacheWrite: 40, output: 7 }]]);
});

test('CLI finds both agents under the home directory and carries them through an export', async t => {
  const root = await tree(t);
  await conversation(join(root, '.gemini', 'antigravity-ide', 'conversations', 'chat.db'), { generations: [
    [1, { label: 'Gemini 3.8 Flash (High)', time: second, row: { input: 1_000_000, output: 1000, response: 'r1' } }]] });
  await mkdir(join(root, '.gemini', 'antigravity'), { recursive: true });
  await writeFile(join(root, '.gemini', 'antigravity', 'session.json'), JSON.stringify({ token: privateText }));
  await session(join(root, '.grok'), 's1', [turn({ event: 'e1', usage: { inputTokens: 500, outputTokens: 50, modelUsage: { 'grok-4.5-build': { inputTokens: 500, outputTokens: 50, costUsdTicks: 20_000_000_000 } } } })]);
  const path = join(root, 'stats.json');
  const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, CLAUDE_CONFIG_DIR: root, CODEX_HOME: root };
  delete env.GROK_HOME;
  delete env.ANTIGRAVITY_DATA_DIR;
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const exported = spawnSync(process.execPath, [cli, 'export', path, '--data-dir', join(root, 'data'), '--year', '2026'], { encoding: 'utf8', env });
  assert.equal(exported.status, 0, exported.stderr);
  const text = await readFile(path, 'utf8');
  assert.doesNotMatch(text, /PRIVATE_MARKER|someone/);
  const data = JSON.parse(text);
  assert.deepEqual(data.events.map(event => [event.agent, event.model, event.recordedUsd]).sort(), [['antigravity', 'gemini-3.8-flash', undefined], ['grok', 'grok-4.5', 2]]);
  const summary = summarize(data.events, { year: 2026 });
  assert.deepEqual(summary.agents.map(row => row.name), ['antigravity', 'grok']);
  assert.deepEqual(summarizePricing(data.events).recordedUsd, 2);

  const shown = spawnSync(process.execPath, [cli, '--terminal', '--no-animation', '--data-dir', join(root, 'data'), '--year', '2026',
    '--antigravity-dir', join(root, 'nowhere')], { encoding: 'utf8', env: { ...env, GROK_HOME: join(root, '.grok') } });
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /grok +550/);
  assert.doesNotMatch(shown.stdout, /antigravity/);
});
