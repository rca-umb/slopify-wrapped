import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scan } from '../src/scan.js';
import { buildRecap } from '../src/recap.js';
import { encodeExport, decodeCollection } from '../src/storage.js';
import { machineId } from './helpers.js';
import { createClaudeParser } from '../src/adapters/claude.js';
import { hash, mergeEvents, total } from '../src/core.js';
const when = minute => `2026-01-01T12:${String(minute).padStart(2,'0')}:00Z`;
const usage = n => ({input_tokens:n,output_tokens:1});
const legacy = (n,minute,extra={}) => ({type:'event_msg',timestamp:when(minute),payload:{type:'token_count',
  info:{last_token_usage:usage(n),...extra}}});
const modern = (n,minute,id,thread) => ({type:'token_usage_record',timestamp:when(minute),payload:{
  response_id:id, thread_id:thread, usage:usage(n)}});
const meta = (id,minute,parent) => ({type:'session_meta',timestamp:when(minute),payload:{id,forked_from_id:parent}});
const sum = events => mergeEvents(events).reduce((sum,e)=>sum+total(e.tokens),0);
// Scans Codex rollouts, one file per entry, in the order of their names.
async function scanCodex(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-lineage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, rows] of Object.entries(files)) {
    await writeFile(join(dir, name+'.jsonl'), rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  }
  return scan({codexDirs:[dir], machineId});
}
const tokensOf = (events, thread) => sum(events.filter(event => event.sessionId === hash('codex', thread)));

test('Claude requestless gateways separate reused IDs and merge linked assistant blocks or repeated UUIDs', () => {
  const parse = createClaudeParser('a');
  const row = (uuid,parentUuid,minute) => ({type:'assistant',uuid,parentUuid,timestamp:when(minute),
    message:{id:'shared-proxy-id',model:'gpt-5',usage:usage(8)}});
  const a = row('a','user1',1), b = row('b','a',2), c = row('c','user2',3);
  assert.equal(sum([a,b,b,c].map(parse)),18);
  const nested = {type:'progress',data:{type:'agent_progress',message:a}};
  assert.equal(parse(nested).id,parse(a).id);
});

test('fork replay comparisons work in child-first order, including a restamped parent suffix', async t => {
  const { events, diagnostics } = await scanCodex(t, { 'a-child': [meta('c',20,'p'),legacy(2,20),legacy(3,21),legacy(5,22)],
    'b-parent': [meta('p',0),legacy(1,1),legacy(2,2),legacy(3,3),legacy(99,25)] });
  // The child's first two calls are the parent's last two, restamped.
  assert.equal(tokensOf(events,'c'),6);
  assert.equal(tokensOf(events,'p'),109);
  assert.equal(diagnostics.unresolvedForks,0);
});

test('a fork\'s first call that repeats a parent call is counted as its own unless its time or response id shows a replay', async t => {
  // Each child forks at minute 10. Only its first call repeats a parent call (tokens 2); the second is new.
  const parent = [meta('p',0),legacy(1,1),modern(2,2,'resp-p','p'),legacy(99,25)];
  const { events, diagnostics } = await scanCodex(t, {
    // Made after the fork, at a time of its own: the scan keeps it and says the fork's history is uncertain.
    'a-later': [meta('later',10,'p'),legacy(2,11),legacy(7,12)],
    // Stamped with the parent call's time, the fork instant, or carrying its response id: a replay.
    'b-same-time': [meta('same-time',10,'p'),legacy(2,2),legacy(7,12)],
    'c-fork-instant': [meta('fork-instant',10,'p'),legacy(2,10),legacy(7,12)],
    'd-same-response': [meta('same-response',10,'p'),modern(2,11,'resp-p'),legacy(7,12)],
    'e-parent': parent });
  assert.equal(tokensOf(events,'later'),11);
  assert.equal(tokensOf(events,'same-time'),8);
  assert.equal(tokensOf(events,'fork-instant'),8);
  assert.equal(tokensOf(events,'same-response'),8);
  assert.equal(tokensOf(events,'p'),105);
  assert.equal(diagnostics.unresolvedForks,1);
});

test('a fork\'s calls after its own first record are counted even when they repeat the parent\'s', async t => {
  const settings = (thread,minute) => ({type:'event_msg',timestamp:when(minute),payload:{type:'thread_settings_applied',thread_id:thread}});
  const { events, diagnostics } = await scanCodex(t, {
    // The child's own settings, then two calls with the same counts as the parent's two.
    'a-settings': [meta('by-settings',10,'p'),settings('by-settings',10),legacy(1,11),legacy(2,12)],
    // The child's own usage record, then a call like the parent's second.
    'b-record': [meta('by-record',10,'p'),modern(1,11,'resp-own','by-record'),legacy(2,12)],
    'c-parent': [meta('p',0),legacy(1,1),legacy(2,2)] });
  assert.equal(tokensOf(events,'by-settings'),5);
  assert.equal(tokensOf(events,'by-record'),5);
  assert.equal(tokensOf(events,'p'),5);
  assert.equal(diagnostics.unresolvedForks,0);
});

test('missing parent unmarked legacy usage retained, explicit foreign usage/mirrors not charged to the child', async t => {
  const { events, diagnostics } = await scanCodex(t, { child: [meta('c',5,'absent'),legacy(10,5),modern(12,6,'old','absent'),legacy(12,6),
    modern(8,7,'new','c'),legacy(8,7)] });
  assert.equal(tokensOf(events,'c'),20);
  assert.equal(diagnostics.unresolvedForks,1);
});

test('last-only legacy, modern and cumulative formats coexist without replaying paired notifications', async t => {
  const { events } = await scanCodex(t, { s: [legacy(10,1),modern(10,1,'resp-a','s'),modern(20,2,'resp-b','s'),
    legacy(20,2),legacy(5,3,{total_token_usage:{input_tokens:35,output_tokens:3}}),
    {type:'turn.completed',timestamp:when(4),usage:{prompt_tokens:100,cached_tokens:50,completion_tokens:5}}] });
  const rows = events.toSorted((a,b)=>a.timestamp.localeCompare(b.timestamp));
  assert.equal(sum(rows.slice(0,-1)),38);
  assert.equal(rows.length,4);
  assert.deepEqual(rows.at(-1).tokens,{input:50,cacheRead:50,cacheWrite:0,output:5});
});

test('historical headless records accept explicit epoch seconds and response usage aliases', async t => {
  const { events } = await scanCodex(t, { run: [{ created_at: 1767225600, response: { id: 'r-one', model: 'gpt-5',
    usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens: 2 } } },
    { type: 'tool_result', created_at: 1767225601, result: { usage: { input: 1 } } }] });
  assert.deepEqual(events.map(event => [event.tokens, event.timestamp, event.model]),
    [[{ input: 90, cacheRead: 10, cacheWrite: 0, output: 2 }, '2026-01-01T00:00:00.000Z', 'gpt-5']]);
});

test('legacy-only child after marked foreign history uses the inherited counter as a baseline', async t => {
  const { events } = await scanCodex(t, { child: [{ type: 'token_usage_record', timestamp: when(1), payload: {
    session_id: 'parent', usage: usage(10), thread_token_usage: usage(10) } },
    legacy(10, 1, { total_token_usage: usage(10) }), legacy(5, 2, { total_token_usage: { input_tokens: 15, output_tokens: 2 } })] });
  assert.equal(tokensOf(events, 'child'), 6);
});

test('per-call pricing details reach events and cumulative-only cache write durations are unknown', async t => {
  const usage = {input_tokens: 100, output_tokens: 5,
    input_tokens_details: {cached_tokens: 15, cache_write_tokens: 25, cache_write_tokens_details: {ttl_12h_tokens: 10}}};
  const { events } = await scanCodex(t, { s: [{ type: 'turn_context', payload: { service_tier: 'priority' } },
    { type:'token_usage_record', timestamp:when(1), payload:{response_id:'r1',usage} },
    { type:'event_msg',timestamp:when(2),payload:{type:'token_count',
      info:{total_token_usage:{input_tokens:200, cached_input_tokens:15, cache_write_input_tokens:50, output_tokens:10}}}}] });
  const [call, delta] = events.toSorted((a,b)=>a.timestamp.localeCompare(b.timestamp));
  assert.equal(call.tokens.cacheWrite, 25);
  assert.equal(call.cacheWrite12h, 10);
  assert.equal(call.serviceTier, 'priority');
  assert.equal(delta.serviceTier, 'unknown');
});

test('fork replay removes tool calls and activities only with native evidence in the named parent', async t => {
  const rollout = (id, minute, parent) => [meta(id, minute, parent),
    {type:'turn_context', timestamp:when(minute), payload:{turn_id:'turn-a', approval_policy:'never'}},
    {type:'event_msg', timestamp:when(minute), payload:{type:'user_message', message:'thanks!'}},
    {type:'response_item', timestamp:when(minute), payload:{type:'function_call', name:'shell', call_id:'call-a'}},
    // A call with no ID of its own proves nothing about where it came from.
    {type:'response_item', timestamp:when(minute), payload:{type:'function_call', name:'shell'}},
    {type:'turn_context', timestamp:when(minute+1), payload:{turn_id:id+'-unique', approval_policy:'never'}}];
  const { toolEvents, activityEvents } = await scanCodex(t, { 'a-child': rollout('child', 20, 'parent'), 'b-parent': rollout('parent', 0) });
  const child = rows => rows.filter(row => row.sessionId === hash('codex', 'child'));
  // The child keeps only its call without an ID and the mode of its own turn.
  assert.equal(toolEvents.length, 3);
  assert.equal(child(toolEvents).length, 1);
  assert.equal(activityEvents.length, 4);
  assert.deepEqual(child(activityEvents).map(row => row.mode), ['never']);
});

test('Copilot forwarded receipts use the original instant and checkpoint copies add no usage', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-copilot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = {type:'session.usage_record', id:'call', timestamp:when(2), occurredAt:when(1),
    data:{usage:{inputTokens:200,outputTokens:30,model:'gpt-5'}}};
  await mkdir(join(dir, 's'));
  await writeFile(join(dir, 's', 'events.jsonl'), [entry, {...entry, id:'copy', checkpoint:true}].map(row=>JSON.stringify(row)).join('\n'));
  const { events } = await scan({ copilotDirs: [dir], machineId });
  assert.deepEqual(events.map(event => event.timestamp), ['2026-01-01T12:01:00.000Z']);
});


test('scan removes copied usage, tools and activity from fork rankings and exported records', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-lineage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const turn = (id, minute, approval, tool) => [
    {type:'turn_context', timestamp:when(minute), payload:{turn_id:id, model:'gpt-5', approval_policy:approval}},
    {type:'event_msg', timestamp:when(minute), payload:{type:'user_message',message:'thank you!'}},
    {type:'response_item', timestamp:when(minute), payload:{type:'function_call',name:tool,call_id:id+'-call'}},
  ];
  const parent = [meta('p',0), ...turn('parent-turn',1,'never','shell'), legacy(9,2), legacy(4,3)];
  const child = [meta('c',10,'p'), ...turn('parent-turn',10,'never','shell'), legacy(9,10), legacy(4,10),
    ...turn('own-turn',11,'on-request','apply_patch'), modern(2,12,'resp-new','c')];
  for (const [name, rows] of [['a-child', child], ['b-parent', parent]]) {
    await writeFile(join(dir, name+'.jsonl'), rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  }
  const collection = await scan({codexDirs:[dir], machineId});
  assert.equal(collection.events.length,3);
  assert.equal(collection.toolEvents.length,2);
  assert.equal(collection.activityEvents.length,4);
  const exported = encodeExport(collection.events, {}, collection.toolEvents, collection.activityEvents);
  assert.ok(!exported.includes('parent-turn') && !exported.includes('thank you!'));
  const summary = buildRecap(decodeCollection(JSON.parse(exported)),{year:2026,timezone:'UTC',privacy:{}});
  assert.equal(summary.totalTokens,18);
  assert.deepEqual(summary.agents,[{name:'codex',tokens:18}]);
  assert.deepEqual(summary.tools,[{name:'apply_patch',calls:1},{name:'shell',calls:1}]);
  assert.equal(summary.activity.gratitudeTurns,2);
  assert.deepEqual(summary.activity.permissionModes,[{mode:'never',sessions:1},{mode:'on-request',sessions:1}]);
});

test('scan drops empty Claude responses', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-claude-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { claude } = await import('./helpers.js');
  const empty = claude({ id: 'placeholder', model: '<synthetic>', input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  await writeFile(join(dir, 'session-one.jsonl'), [claude(), empty].map(row => JSON.stringify(row)).join('\n') + '\n');
  const collection = await scan({ claudeDirs: [dir], machineId });
  assert.deepEqual(collection.events.map(event => event.model), ['claude-sonnet-4-5']);
});
