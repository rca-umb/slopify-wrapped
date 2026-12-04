import test from 'node:test';
import assert from 'node:assert/strict';
import { createActivityParser, isGratitude, mergeActivityEvents, summarizeActivity } from '../src/activity.js';

const time = '2026-04-15T15:00:00.000Z';
const source = 'private-session';
const human = (id, content, extra = {}) => ({ uuid: id, sessionId: source, type: 'user', timestamp: time,
  message: { role: 'user', content }, ...extra });

test('a typed thank-you counts wherever it sits in the message', () => {
  for (const text of ['Thank you so much!', 'thanks 🙏', 'THX.', 'ty', 'ok tysm', 'thanks, please deploy',
    'Wow, great work, thanks. But what do you mean by that?', 'that check should run, thanks for explaining. One more thing',
    [{ type:'text', text:'thank' }, { type:'text', text:'you!' }], [{ type:'image' }, { type:'text',text:'looks right, thanks' }],
    'x'.repeat(3000) + ' thanks']) assert.ok(isGratitude(text), JSON.stringify(text).slice(0, 60));
});

test('quoted, reported, idiomatic, pasted and injected thanks do not count', () => {
  for (const text of ['say thanks', 'he replied: "Thanks for the interest"', 'the cost of typing \'thanks\' is nothing',
    'thanks to the cache this is fast', 'use ty for type checking', 'thanksgiving plans', 'these are words', '',
    '<relayed-message>bob: thanks for checking</relayed-message>', 'x'.repeat(800) + ' thanks ' + 'y'.repeat(800),
    [{ type:'tool_result',content:'thanks'}], [{ type:'image' }]]) assert.equal(isGratitude(text), false, JSON.stringify(text).slice(0, 60));
});

test('thanks are counted per message, per session and per agent without keeping any text', () => {
  const parse = createActivityParser('claude-code', source);
  const activities = parse(human('id-1','Thanks!',{ permissionMode:'bypassPermissions' }));
  parse({},true);
  activities.push(...parse(human('id-2','thank you')));
  parse(human('id-3','PRIVATE_TASK_PROMPT'));
  const summary = summarizeActivity([...activities,...activities]);
  assert.deepEqual(summary,{gratitudeTurns:2,gratitudeSessions:1,handsOffSessions:1,gratitudeAgents:[{name:'claude-code',turns:2}],
    permissionModes:[{mode:'bypassPermissions',sessions:1}]});
  assert.ok(!JSON.stringify(activities).includes('Thanks'));
  assert.ok(!JSON.stringify(activities).includes(source));
});

test('Claude mode-change records without a timestamp are dated by their neighbours, not rejected', () => {
  const parse = createActivityParser('claude-code',source);
  const mode = permissionMode => ({type:'permission-mode',permissionMode,sessionId:source});
  assert.deepEqual(parse(mode('plan')),[]);
  const opened = parse(human('first','PRIVATE_TASK_PROMPT'));
  assert.deepEqual(opened.map(event=>[event.mode,event.timestamp]),[['plan',time]]);
  assert.deepEqual(parse(mode('acceptEdits')).map(event=>[event.mode,event.timestamp]),[['acceptEdits',time]]);
  assert.deepEqual(parse(mode('PRIVATE_MODE')),[]);
});

test('Claude compaction summaries, metadata and tool results cannot create gratitude', () => {
  const parse = createActivityParser('claude-code',source);
  assert.deepEqual(parse(human('summary','The user said: great, thanks',{isCompactSummary:true})),[]);
  assert.deepEqual(parse(human('internal','thanks',{isMeta:true,permissionMode:'PRIVATE'})),[]);
  assert.deepEqual(parse(human('result',[{type:'tool_result',content:'thanks'}])),[]);
});

test('Claude tool-result messages and assistant prose cannot create gratitude', () => {
  const parse = createActivityParser('claude-code',source);
  parse(human('a','thanks'));
  assert.deepEqual(parse(human('b',[{type:'tool_result',content:'thanks'}])),[]);
  assert.deepEqual(parse({type:'assistant',message:{content:'thank you'}},true),[]);
  assert.deepEqual(parse(human('internal','thanks',{isMeta:true,permissionMode:'PRIVATE'})),[]);
});

test('Codex mirrored user records count one turn', () => {
  const parse = createActivityParser('codex',source);
  const context = turn_id => ({type:'turn_context',timestamp:time,payload:{turn_id,approval_policy:'never',sandbox_policy:{type:'workspace-write',privateInfo:'ignore'}}});
  const events = parse(context('one'));
  events.push(...parse({type:'response_item',timestamp:time,payload:{type:'message',role:'user',content:[{type:'input_text',text:'thanks!'}]}}));
  events.push(...parse({type:'event_msg',timestamp:time,payload:{type:'user_message',message:'thanks!'}}));
  events.push(...parse(context('two')));
  assert.equal(mergeActivityEvents(events).filter(e=>e.kind==='gratitude').length,1);
  assert.deepEqual(summarizeActivity(events).permissionModes,[{mode:'never',sessions:1},{mode:'workspace-write',sessions:1}]);
});

test('Copilot uses recorded permissions, excludes auto-authored messages, deduplicates by native message ID', () => {
  const parse = createActivityParser('copilot-cli',source);
  const message = (data={}) => ({type:'user.message',timestamp:time,data:{messageId:'raw-message',content:'THX',...data}});
  const events = [...parse(message()), ...parse(message()), ...parse(message({agentAuthored:true})),
    ...parse({type:'session.permissions_changed',timestamp:time,data:{mode:'allow-all'}}),
    ...parse({type:'session.mode_changed',timestamp:time,data:{newMode:'autopilot'}})];
  const result = summarizeActivity(events);
  assert.equal(result.gratitudeTurns,1);
  assert.deepEqual(result.permissionModes,[{mode:'allow-all',sessions:1}]);
  assert.ok(!JSON.stringify(events).includes('raw-message'));
});
