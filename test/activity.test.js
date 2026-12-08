import test from 'node:test';
import assert from 'node:assert/strict';
import { manners, createActivityParser, summarizeActivity } from '../src/activity.js';

const isGratitude = content => manners(content).includes('gratitude');
const isPlease = content => manners(content).includes('please');
const isSwear = content => manners(content).includes('swear');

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

test('a typed please counts in any letter case, alone or beside a thank-you', () => {
  for (const text of ['please fix the tests', 'Could you PLEASE run it?', 'Please.', 'run it again pls', 'plz', 'yes please!',
    [{ type:'image' }, { type:'text', text:'one more time, please' }], 'x'.repeat(3000) + ' please']) {
    assert.deepEqual(manners(text), ['please'], JSON.stringify(text).slice(0, 60));
  }
  assert.deepEqual(manners('Thanks, please deploy'), ['gratitude', 'please']);
  assert.deepEqual(manners('Thank You'), ['gratitude']);
});

test('quoted, reported, pasted and injected pleases do not count, nor words that only contain one', () => {
  for (const text of ['say please', 'the button is labelled "Please wait"', 'I am pleased with this', 'displeased', 'plsql migration', '',
    '<system-reminder>please continue</system-reminder>', 'x'.repeat(800) + ' please ' + 'y'.repeat(800),
    [{ type:'tool_result', content:'please retry' }]]) assert.equal(isPlease(text), false, JSON.stringify(text).slice(0, 60));
});

test('a message with a please and a thank-you is one of each, and a Codex mirror of it adds nothing', () => {
  const parse = createActivityParser('claude-code', source);
  const both = parse(human('id-1', 'Please rerun that. Thanks!'));
  assert.deepEqual(both.map(event => event.kind), ['gratitude', 'please']);
  assert.equal(new Set(both.map(event => event.id)).size, 2);
  const summary = summarizeActivity([...both, ...parse(human('id-2', 'please stop'))]);
  assert.deepEqual([summary.gratitudeTurns, summary.pleaseTurns, summary.politeSessions, summary.politeAgents],
    [1, 2, 1, [{ name: 'claude-code', turns: 3 }]]);
  const codex = createActivityParser('codex', source);
  const time = '2026-03-14T12:00:00Z';
  const kinds = [
    ...codex({ type: 'response_item', timestamp: time, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'please fix it' }] } }),
    ...codex({ type: 'event_msg', timestamp: time, payload: { type: 'user_message', message: 'please fix it' } }),
  ].map(event => event.kind);
  assert.deepEqual(kinds, ['please']);
});

test('a typed swear counts in any letter case and spelling, once for the message', () => {
  for (const text of ['what the fuck is this', 'WTF', 'Fucking FIX IT', 'this is bullshit', 'holy shit', 'damn it', 'goddammit', 'dammit', 'that is crappy',
    'you dumbass', 'assholes', 'what the hell', 'f***ing tests', 'f**k', 'sh*t', 'ffs', 'pissed off now', 'shit shit shit',
    [{ type:'image' }, { type:'text', text:'oh for fucks sake' }], 'x'.repeat(3000) + ' fuck']) {
    assert.deepEqual(manners(text), ['swear'], JSON.stringify(text).slice(0, 60));
  }
  assert.deepEqual(manners('Shit, sorry. Please undo that, thanks'), ['gratitude', 'please', 'swear']);
});

test('words that only look like a swear, and quoted, reported, pasted or injected ones, do not count', () => {
  for (const text of ['brainfuck interpreter', 'the shell script says hello', 'pass the class and assert it', 'scrap that', 'rm f*.js', '**f** is bold',
    'a massive bass', 'Dick wrote the bloody parser', 'cockpit', 'shiitake', 'Scunthorpe', 'what the help text says', 'he said shit',
    'the test is named "damn"', '', '<task-notification>what the hell</task-notification>', 'x'.repeat(800) + ' fuck ' + 'y'.repeat(800),
    [{ type:'tool_result', content:'fuck' }]]) assert.equal(isSwear(text), false, JSON.stringify(text).slice(0, 60));
});

test('swears are summed apart from the courtesies, with their own sessions and agents', () => {
  const parse = createActivityParser('claude-code', source);
  const events = [...parse(human('id-1', 'fuck, that broke it')), ...parse(human('id-2', 'damn. please fix it')), ...parse(human('id-3', 'thanks'))];
  assert.deepEqual(events.map(event => event.kind), ['swear', 'please', 'swear', 'gratitude']);
  assert.ok(!/fuck|damn/.test(JSON.stringify(events)));
  const summary = summarizeActivity(events);
  assert.deepEqual([summary.swearTurns, summary.swearSessions, summary.swearAgents], [2, 1, [{ name: 'claude-code', turns: 2 }]]);
  assert.deepEqual([summary.gratitudeTurns, summary.pleaseTurns, summary.politeAgents], [1, 1, [{ name: 'claude-code', turns: 2 }]]);
  // Told which model each message went to, swears and courtesies are each ranked by model.
  const byModel = summarizeActivity(events, event => (event.id === events[0].id ? 'model-a' : event.kind === 'gratitude' ? undefined : 'model-b'));
  assert.deepEqual(byModel.swearModels, [{ name: 'model-a', turns: 1 }, { name: 'model-b', turns: 1 }]);
  // The thank-you went to a session with no usage record, so only the please has a model.
  assert.deepEqual(byModel.politeModels, [{ name: 'model-b', turns: 1 }]);
  assert.deepEqual([summary.swearModels, summary.politeModels], [[], []]);
});

test('thanks are counted per message, per session and per agent without keeping any text', () => {
  const parse = createActivityParser('claude-code', source);
  const activities = parse(human('id-1','Thanks!',{ permissionMode:'bypassPermissions' }));
  parse({},true);
  activities.push(...parse(human('id-2','thank you')));
  parse(human('id-3','PRIVATE_TASK_PROMPT'));
  const summary = summarizeActivity([...activities,...activities]);
  assert.deepEqual(summary,{gratitudeTurns:2,pleaseTurns:0,politeSessions:1,politeAgents:[{name:'claude-code',turns:2}],politeModels:[],
    swearTurns:0,swearSessions:0,swearAgents:[],swearModels:[],handsOffSessions:1,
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

test('Claude compaction summaries, metadata, prompts to sub-agents and tool results cannot create gratitude', () => {
  const parse = createActivityParser('claude-code',source);
  assert.deepEqual(parse(human('summary','The user said: great, thanks',{isCompactSummary:true})),[]);
  // What a sub-agent is asked was written by the model, not typed by a person.
  assert.deepEqual(parse(human('delegated','thanks',{isSidechain:true})),[]);
  assert.deepEqual(parse(human('internal','thanks',{isMeta:true,permissionMode:'PRIVATE'})),[]);
  assert.deepEqual(parse(human('result',[{type:'tool_result',content:'thanks'}])),[]);
});

test('Claude assistant prose cannot create gratitude', () => {
  const parse = createActivityParser('claude-code',source);
  assert.deepEqual(parse({type:'assistant',message:{content:'thank you'}},true),[]);
});

test('a Codex message typed after the model answered is a new message, not a mirror of the one before', () => {
  const typed = { type: 'response_item', timestamp: time, payload: { type: 'message', role: 'user', id: 'message-1', content: [{ type: 'input_text', text: 'thanks' }] } };
  const shown = { type: 'event_msg', timestamp: '2026-04-15T15:02:00.000Z', payload: { type: 'user_message', message: 'thanks' } };
  const usage = { type: 'event_msg', timestamp: '2026-04-15T15:01:00.000Z', payload: { type: 'token_count' } };
  const mirrored = createActivityParser('codex', source);
  assert.equal([...mirrored(typed), ...mirrored(shown)].length, 1);
  // The second argument says the record carried usage: the model answered in between.
  const answered = createActivityParser('codex', source);
  assert.deepEqual([...answered(typed), ...answered(usage, true), ...answered(shown)].map(event => [event.kind, event.timestamp]),
    [['gratitude', time], ['gratitude', '2026-04-15T15:02:00.000Z']]);
});

test('Codex turn settings record their approval and sandbox modes', () => {
  const parse = createActivityParser('codex',source);
  const context = turn_id => ({type:'turn_context',timestamp:time,payload:{turn_id,approval_policy:'never',sandbox_policy:{type:'workspace-write',privateInfo:'ignore'}}});
  const events = [...parse(context('one')), ...parse(context('two'))];
  assert.deepEqual(summarizeActivity(events).permissionModes,[{mode:'never',sessions:1},{mode:'workspace-write',sessions:1}]);
});

test('Copilot uses recorded permissions, excludes auto-authored messages, deduplicates by native message ID', () => {
  const parse = createActivityParser('copilot-cli',source);
  const message = (data={}) => ({type:'user.message',timestamp:time,data:{messageId:'raw-message',content:'THX',...data}});
  // A replay of a message, written later, is the same message.
  const events = [...parse(message()), ...parse({...message(),timestamp:'2026-04-15T15:05:00.000Z'}), ...parse(message({messageId:'automated',agentAuthored:true})),
    ...parse({type:'session.permissions_changed',timestamp:time,data:{mode:'allow-all'}}),
    ...parse({type:'session.mode_changed',timestamp:time,data:{newMode:'autopilot'}})];
  const result = summarizeActivity(events);
  assert.equal(result.gratitudeTurns,1);
  assert.deepEqual(result.permissionModes,[{mode:'allow-all',sessions:1}]);
  assert.ok(!JSON.stringify(events).includes('raw-message'));
});

test('a Copilot record forwarded later is dated when it happened, and a checkpoint copy adds nothing', () => {
  const parse = createActivityParser('copilot-cli', source);
  const forwarded = '2026-04-16T09:00:00.000Z';
  const message = (messageId, extra) => ({ type: 'user.message', timestamp: forwarded, data: { messageId, content: 'thanks' }, ...extra });
  assert.deepEqual(parse(message('typed-yesterday', { occurredAt: time })).map(event => [event.kind, event.timestamp]), [['gratitude', time]]);
  assert.deepEqual(parse({ type: 'session.permissions_changed', timestamp: forwarded, occurredAt: time, data: { mode: 'allow-all' } })
    .map(event => [event.mode, event.timestamp]), [['allow-all', time]]);
  // A checkpoint repeats records of the session it was taken from.
  assert.deepEqual(parse(message('in-a-checkpoint', { checkpoint: true })), []);
  assert.deepEqual(parse({ type: 'session.permissions_changed', timestamp: forwarded, checkpoint: true, data: { mode: 'autopilot' } }), []);
});
