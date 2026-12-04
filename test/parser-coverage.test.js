import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scan } from '../src/scan.js';
import { buildRecap } from '../src/recap.js';
import { encodeExport, decodeCollection } from '../src/storage.js';
import { machineId } from './helpers.js';
import { createCodexParser, createCodexLineage } from '../src/adapters/codex.js';
import { createClaudeParser } from '../src/adapters/claude.js';
import { mergeEvents, total } from '../src/core.js';
const when = minute => `2026-01-01T12:${String(minute).padStart(2,'0')}:00Z`;
const usage = n => ({input_tokens:n,output_tokens:1});
const legacy = (n,minute,extra={}) => ({type:'event_msg',timestamp:when(minute),payload:{type:'token_count',
  info:{last_token_usage:usage(n),...extra}}});
const modern = (n,minute,id,thread) => ({type:'token_usage_record',timestamp:when(minute),payload:{
  response_id:id, thread_id:thread, usage:usage(n)}});
const meta = (id,minute,parent) => ({type:'session_meta',timestamp:when(minute),payload:{id,forked_from_id:parent}});
const stats = () => ({forkedSessions:0,counterResets:0,unresolvedForks:0});
const sum = events => mergeEvents(events).reduce((sum,e)=>sum+total(e.tokens),0);

test('Claude requestless gateways separate reused IDs and merge linked assistant blocks or repeated UUIDs', () => {
  const parse = createClaudeParser('a');
  const row = (uuid,parentUuid,minute) => ({type:'assistant',uuid,parentUuid,timestamp:when(minute),
    message:{id:'shared-proxy-id',model:'gpt-5',usage:usage(8)}});
  const a = row('a','user1',1), b = row('b','a',2), c = row('c','user2',3);
  assert.equal(sum([a,b,b,c].map(parse)),18);
  const nested = {type:'progress',data:{type:'agent_progress',message:a}};
  assert.equal(parse(nested).id,parse(a).id);
});

test('fork replay comparisons work in child-first order, including a restamped parent suffix', () => {
  const lineage = createCodexLineage(), diag=stats();
  const child=createCodexParser('c',diag,lineage), parent=createCodexParser('p',diag,lineage);
  const events=[...([meta('c',20,'p'),legacy(2,20),legacy(3,21),legacy(5,22)].map(child)),
    ...([meta('p',0),legacy(1,1),legacy(2,2),legacy(3,3),legacy(99,25)].map(parent))].filter(Boolean);
  const inherited=lineage.inheritedIds(diag);
  assert.equal(inherited.size,2);
  assert.equal(sum(events.filter(e=>!inherited.has(e.id))),115);
  assert.equal(diag.unresolvedForks,0);
});

test('missing parent unmarked legacy usage retained, explicit foreign usage/mirrors discarded', () => {
  const lineage=createCodexLineage(),diag=stats(),parse=createCodexParser('c',diag,lineage);
  const events=[meta('c',5,'absent'),legacy(10,5),modern(12,6,'old','absent'),legacy(12,6),
    modern(8,7,'new','c'),legacy(8,7)].map(parse).filter(Boolean);
  assert.equal(sum(events),20);
  assert.equal(lineage.inheritedIds(diag).size,0);
  assert.equal(diag.unresolvedForks,1);
});

test('last-only legacy, modern and cumulative formats coexist without replaying paired notifications', () => {
  const parse=createCodexParser('s',stats());
  const events=[legacy(10,1),modern(10,1,'resp-a','s'),modern(20,2,'resp-b','s'),
    legacy(20,2),legacy(5,3,{total_token_usage:{input_tokens:35,output_tokens:3}})].map(parse).filter(Boolean);
  assert.equal(sum(events),38);
  assert.equal(events.length,3);
  const headless=parse({type:'turn.completed',timestamp:when(4),usage:{prompt_tokens:100,cached_tokens:50,completion_tokens:5}});
  assert.deepEqual(headless.tokens,{input:50,cacheRead:50,cacheWrite:0,output:5});
});

test('historical headless records accept explicit epoch seconds and response usage aliases', () => {
  const parse = createCodexParser('run', stats());
  const event = parse({ created_at: 1767225600, response: { id: 'r-one', model: 'gpt-5',
    usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens: 2 } } });
  assert.deepEqual(event.tokens, { input: 90, cacheRead: 10, cacheWrite: 0, output: 2 });
  assert.equal(event.timestamp, '2026-01-01T00:00:00.000Z');
  assert.equal(event.model, 'gpt-5');
  assert.equal(parse({ type: 'tool_result', result: { usage: { input: 1 } } }), null);
});

test('legacy-only child after marked foreign history uses the inherited counter as a baseline', () => {
  const parse = createCodexParser('child', stats());
  assert.equal(parse({ type: 'token_usage_record', timestamp: when(1), payload: {
    session_id: 'parent', usage: usage(10), thread_token_usage: usage(10) } }), null);
  assert.equal(parse(legacy(10, 1, { total_token_usage: usage(10) })), null);
  const own = parse(legacy(5, 2, { total_token_usage: { input_tokens: 15, output_tokens: 2 } }));
  assert.equal(total(own.tokens), 6);
});

test('per-call pricing details reach events and cumulative-only cache write durations are unknown', () => {
  const parse = createCodexParser('s', stats());
  parse({ type: 'turn_context', payload: { service_tier: 'priority' } });
  const usage = {input_tokens: 100, output_tokens: 5,
    input_tokens_details: {cached_tokens: 15, cache_write_tokens: 25, cache_write_tokens_details: {ttl_12h_tokens: 10}}};
  const event = parse({ type:'token_usage_record', timestamp:when(1), payload:{response_id:'r1',usage} });
  assert.equal(event.tokens.cacheWrite, 25);
  assert.equal(event.cacheWrite12h, 10);
  assert.equal(event.serviceTier, 'priority');
  const delta = parse({ type:'event_msg',timestamp:when(2),payload:{type:'token_count',
    info:{total_token_usage:{input_tokens:200, cached_input_tokens:15, cache_write_input_tokens:50, output_tokens:10}}}});
  assert.equal(delta.serviceTier, 'unknown');
});

test('fork replay removes tool calls and activities only with native evidence in the named parent', () => {
  const diag = stats(), lineage = createCodexLineage();
  for (const [id, minute, parent] of [['child', 20, 'parent'], ['parent', 0, null]]) {
    const parse = createCodexParser(id, diag, lineage);
    parse(meta(id, minute, parent));
    parse.observeAuxiliary({type:'turn_context',payload:{turn_id:'turn-a'}},[
      {id:id+'-mode',kind:'permission',mode:'never'}],[]);
    parse.observeAuxiliary({payload:{type:'user_message'}},[{id:id+'-thanks',kind:'gratitude',mode:null}],[]);
    parse.observeAuxiliary({payload:{type:'function_call',call_id:'call-a'}},[],[{id:id+'-tool'}]);
    parse.observeAuxiliary({payload:{type:'function_call'}},[],[{id:id+'-unproven'}]);
    parse.observeAuxiliary({type:'turn_context',payload:{turn_id:id+'-unique'}},[
      {id:id+'-unique-mode',kind:'permission',mode:'never'}],[]);
  }
  assert.deepEqual([...lineage.inheritedIds(diag)].sort(),['child-mode','child-thanks','child-tool']);
});

test('Copilot forwarded receipts use the original instant and checkpoint copies add no usage', async () => {
  const { createCopilotParser } = await import('../src/adapters/copilot.js');
  const parse = createCopilotParser('s');
  const entry = {type:'session.usage_record', timestamp:when(2), occurredAt:when(1),
    data:{usage:{inputTokens:200,outputTokens:30,model:'gpt-5'}}};
  assert.equal(parse(entry).timestamp, '2026-01-01T12:01:00.000Z');
  assert.equal(parse({...entry,checkpoint:true}), null);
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

test('scan drops empty Claude responses and keeps an untimestamped mode change', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'slopify-claude-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { claude } = await import('./helpers.js');
  const empty = claude({ id: 'placeholder', model: '<synthetic>', input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  const rows = [{ type: 'permission-mode', permissionMode: 'auto', sessionId: 'session-one' }, claude(), empty];
  await writeFile(join(dir, 'session-one.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const collection = await scan({ claudeDirs: [dir], machineId });
  assert.deepEqual(collection.events.map(event => event.model), ['claude-sonnet-4-5']);
  assert.deepEqual(collection.activityEvents.map(event => [event.mode, event.timestamp]), [['auto', '2026-03-14T12:00:00.000Z']]);
  assert.equal(collection.diagnostics.invalidActivityRecords, 0);
  const recap = buildRecap(collection, { year: 2026, timezone: 'UTC', privacy: {} });
  assert.equal(recap.events, 1);
  assert.equal(recap.pricing.unpricedEvents, 0);
  assert.deepEqual(recap.activity.permissionModes, [{ mode: 'auto', sessions: 1 }]);
});
