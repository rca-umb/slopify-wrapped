import test from 'node:test';
import assert from 'node:assert/strict';
import { createActivityParser, isGratitude, mergeActivityEvents, summarizeActivity } from '../src/activity.js';
import { hash } from '../src/core.js';

const time = '2026-04-15T15:00:00.000Z';
const source = 'private-session';
const usage = (agent, id) => ({ id, agent, timestamp: time, sessionId: hash(agent, source) });
const human = (id, content, extra = {}) => ({ uuid: id, sessionId: source, type: 'user', timestamp: time,
  message: { role: 'user', content }, ...extra });

test('only standalone thanks in human text qualifies', () => {
  for (const text of ['Thank you so much!', 'thanks 🙏', 'THX.', 'ty', [{ type:'text', text:'thank' }, { type:'text', text:'you!' }]]) assert.ok(isGratitude(text));
  for (const text of ['thanks, please deploy', 'say thanks', 'these are words', [{ type:'tool_result',content:'thanks'}],
    [{ type:'image' }, { type:'text',text:'thanks' }]]) assert.equal(isGratitude(text),false);
});

test('standalone thanks select the first observable API request, cost missing responses explicitly', () => {
  const parse = createActivityParser('claude-code', source);
  const activities = parse(human('id-1','Thanks!',{ permissionMode:'bypassPermissions' }));
  const first = usage('claude-code','api-1');
  parse({},first);
  const retry = usage('claude-code','api-2');
  parse({},retry);
  assert.equal(retry.gratitudeId,undefined);
  activities.push(...parse(human('id-2','thank you')));
  parse(human('id-3','PRIVATE_TASK_PROMPT'));
  const unrelated = usage('claude-code','api-3');
  parse({},unrelated);
  assert.equal(unrelated.gratitudeId,undefined);
  const summary = summarizeActivity([...activities,...activities],[first,retry,unrelated],()=>0.053);
  assert.deepEqual(summary,{gratitudeTurns:2,pricedGratitudeTurns:1,gratitudeUsd:0.053,
    permissionModes:[{mode:'bypassPermissions',sessions:1}]});
  assert.equal(summarizeActivity(activities,[first],()=>null).pricedGratitudeTurns,0);
  assert.ok(!JSON.stringify(activities).includes('Thanks'));
  assert.ok(!JSON.stringify(activities).includes(source));
});

test('Claude tool-result messages and assistant prose cannot create gratitude, block ambiguous price attribution', () => {
  const parse = createActivityParser('claude-code',source);
  parse(human('a','thanks'));
  assert.deepEqual(parse(human('b',[{type:'tool_result',content:'thanks'}])),[]);
  const first = usage('claude-code','api');
  assert.deepEqual(parse({type:'assistant',message:{content:'thank you'}},first),[]);
  assert.equal(first.gratitudeId,undefined);
  assert.deepEqual(parse(human('internal','thanks',{isMeta:true,permissionMode:'PRIVATE'})),[]);
});

test('Codex mirrored user records count one turn, stop pending association at turn boundaries', () => {
  const parse = createActivityParser('codex',source);
  const context = turn_id => ({type:'turn_context',timestamp:time,payload:{turn_id,approval_policy:'never',sandbox_policy:{type:'workspace-write',privateInfo:'ignore'}}});
  const events = parse(context('one'));
  events.push(...parse({type:'response_item',timestamp:time,payload:{type:'message',role:'user',content:[{type:'input_text',text:'thanks!'}]}}));
  events.push(...parse({type:'event_msg',timestamp:time,payload:{type:'user_message',message:'thanks!'}}));
  events.push(...parse(context('two')));
  const next = usage('codex','after');
  parse({},next);
  assert.equal(next.gratitudeId,undefined);
  assert.equal(mergeActivityEvents(events).filter(e=>e.kind==='gratitude').length,1);
  assert.deepEqual(summarizeActivity(events,[],()=>null).permissionModes,[{mode:'never',sessions:1},{mode:'workspace-write',sessions:1}]);
});

test('Copilot uses recorded permissions, excludes auto-authored messages, deduplicates by native message ID', () => {
  const parse = createActivityParser('copilot-cli',source);
  const message = (data={}) => ({type:'user.message',timestamp:time,data:{messageId:'raw-message',content:'THX',...data}});
  const events = [...parse(message()), ...parse(message()), ...parse(message({agentAuthored:true})),
    ...parse({type:'session.permissions_changed',timestamp:time,data:{mode:'allow-all'}}),
    ...parse({type:'session.mode_changed',timestamp:time,data:{newMode:'autopilot'}})];
  const result = summarizeActivity(events,[],()=>null);
  assert.equal(result.gratitudeTurns,1);
  assert.deepEqual(result.permissionModes,[{mode:'allow-all',sessions:1}]);
  assert.ok(!JSON.stringify(events).includes('raw-message'));
});
