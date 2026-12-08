import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ohMyPiRoots, piRoots, scanPi } from '../src/extra-agents/pi.js';
import { hash, mergeEvents, mergeToolEvents, TOKEN_KEYS } from '../src/core.js';
import { estimateUsd } from '../src/pricing.js';

const privateText = 'PRIVATE_MARKER_DO_NOT_EXPORT';
const project = `--Users-${privateText}-project--`;

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-pi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function scan(root, agent) {
  const diagnostics = { files: 0, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 };
  const out = { machineId: 'local-machine', diagnostics, events: [], toolEvents: [], activityEvents: [] };
  await (agent ? scanPi(root, out, agent) : scanPi(root, out));
  assert.doesNotMatch(JSON.stringify(out), new RegExp(privateText));
  assert.equal(diagnostics.unreadableFiles, 0);
  return out;
}
// One session file. Strings are written as they are, to plant broken lines.
async function write(root, name, lines) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n'));
  return path;
}

const day = (hour, date = '02') => `2026-01-${date}T${String(hour).padStart(2, '0')}:00:00.000Z`;
const header = (id, time, parent, extra = {}) => ({ type: 'session', version: 3, id, timestamp: time, cwd: `/Users/${privateText}/project`,
  ...(parent === undefined ? {} : { parentSession: parent }), ...extra });
// oh-my-pi's line in front of the header.
const title = { type: 'title', v: 1, title: privateText, updatedAt: day(0), pad: '        ' };
// An assistant entry as Pi writes it, with the conversation it must never leak.
function reply(time, usage, { id, parent, model = 'gpt-5', ...rest } = {}) {
  return { type: 'message', ...(id ? { id, parentId: parent ?? null } : {}), ...(time === null ? {} : { timestamp: time }),
    message: { role: 'assistant', content: [{ type: 'text', text: privateText }, { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: privateText } }],
      provider: 'openai', ...(model === null ? {} : { model }), usage, stopReason: 'stop' }, ...rest };
}
// The four counts, cost optional, with the total Pi declares.
const counts = (input, output = 10, cacheRead = 20, cacheWrite = 3, cost) => ({ input, output, cacheRead, cacheWrite,
  totalTokens: input + output + cacheRead + cacheWrite, ...(cost === undefined ? {} : { cost: { input: 0, output: 0, total: cost } }) });
const said = (id, parent, time, words = privateText) => ({ type: 'message', id, parentId: parent, timestamp: time,
  message: { role: 'user', content: words } });
// What each session was left with: [session, input tokens], sorted.
function kept(events, agent, names) {
  const sessions = new Map(names.map(name => [hash(agent, name), name]));
  return mergeEvents(events).map(event => [sessions.get(event.sessionId) ?? '?', event.tokens.input])
    .sort(([a, x], [b, y]) => a.localeCompare(b) || x - y);
}

test('Pi reads the four token counts, the model, the time and the recorded cost of each call', async t => {
  const root = await tree(t);
  await write(root, `${project}/2026-01-02T10-00-00-000Z_session-one.jsonl`, [
    header('session-one', day(9)),
    said('u1', null, day(9)),
    { type: 'model_change', id: 'm1', parentId: 'u1', timestamp: day(9), provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
    reply(day(10), { input: 100, output: 50, cacheRead: 400, cacheWrite: 30, totalTokens: 580, cost: { input: 0.1, output: 0.2, total: 0.0125 } },
      { id: 'a1', parent: 'm1', model: 'anthropic/claude-sonnet-4.5' }),
    // A time zone offset is converted; a zero cost means Pi had no price for the model.
    reply('2026-01-02T13:30:00+02:00', { input: 7, output: 1, cost: { total: 0 } }, { id: 'a2', parent: 'a1', model: 'some-local-model' }),
    // Pi's total is the four counts added up, so what a total adds beyond them is output the provider left out.
    reply(day(12), { input: 5, output: 0, totalTokens: 900 }, { id: 'a3', parent: 'a2', model: null }),
    // Counts that are not whole numbers read as zero, and so does everything this adapter does not know.
    reply(day(13), { input: -4, output: 9, cacheRead: 1.5, cacheWrite: '8', reasoning: 77, cost: { total: -1.25 } }, { id: 'a4', parent: 'a3' }),
    reply(day(14), { input: 2, output: 2, cost: 0 }, { id: 'a5', parent: 'a4' }),
    reply(day(15), { input: 3, output: 3, cost: { total: '0.5' } }, { id: 'a6', parent: 'a5' }),
  ]);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.model, event.timestamp, event.tokens, event.recordedUsd]), [
    ['claude-sonnet-4.5', day(10), { input: 100, cacheRead: 400, cacheWrite: 30, output: 50 }, 0.0125],
    ['some-local-model', '2026-01-02T11:30:00.000Z', { input: 7, cacheRead: 0, cacheWrite: 0, output: 1 }, undefined],
    ['unknown', day(12), { input: 5, cacheRead: 0, cacheWrite: 0, output: 895 }, undefined],
    ['gpt-5', day(13), { input: 0, cacheRead: 0, cacheWrite: 0, output: 9 }, undefined],
    ['gpt-5', day(14), { input: 2, cacheRead: 0, cacheWrite: 0, output: 2 }, undefined],
    ['gpt-5', day(15), { input: 3, cacheRead: 0, cacheWrite: 0, output: 3 }, undefined],
  ]);
  assert.ok(events.every(event => event.agent === 'pi' && event.sessionId === hash('pi', 'session-one') && event.machineId === 'local-machine'));
  assert.equal(new Set(events.map(event => event.id)).size, 6);
  // The recorded cost wins over the list price; without one the list price applies.
  assert.equal(estimateUsd(events[0]), 0.0125);
  assert.equal(estimateUsd(events[1]), null);
  assert.ok(estimateUsd(events[3]) > 0);
  // Every reply called a tool under the same id, as some models do: six calls, not one.
  assert.deepEqual(toolEvents.map(event => [event.name, event.timestamp]), events.map(event => ['bash', event.timestamp]));
  assert.equal(new Set(toolEvents.map(event => event.id)).size, 6);
  assert.deepEqual(activityEvents, []);
  assert.deepEqual(diagnostics, { files: 1, invalidRecords: 0, invalidToolRecords: 0, malformedLines: 0,
    unreadableFiles: 0, oversizedLines: 0, unsupportedLogFiles: 0 });
});

test('Pi counts every call it can size, dating one without a usable time by its neighbours, and skips what is not a call', async t => {
  const root = await tree(t);
  await write(root, `${project}/2026-01-02T10-00-00-000Z_session-one.jsonl`, [
    header('session-one', day(9)),
    'not json',
    reply(day(10), counts(100)),
    // The same line twice is one call.
    reply(day(10), counts(100)),
    // No time, a time without a zone, a time that is not one: the nearest earlier time in the file stands in.
    reply(null, counts(1)),
    reply('2026-01-02T10:00:00', counts(2)),
    reply(privateText, counts(3)),
    // Unusable: counts too large to add, usage that is not an object.
    reply(day(11), { input: 18446744073709551615, output: 1 }),
    reply(day(11), privateText),
    // A total alone takes the mix of the calls before it in the file.
    reply(day(11), { totalTokens: 333 }),
    // Not usage at all: nothing counted, no usage, a user's message, an entry Pi never gives usage.
    reply(null, { input: 0, output: 0 }),
    reply(day(11), null),
    { type: 'message', timestamp: day(11), message: { role: 'user', content: privateText, usage: counts(4) } },
    { type: 'custom_message', timestamp: day(11), message: { role: 'assistant', usage: counts(6) } },
    { type: 'compaction', timestamp: day(11), summary: privateText },
    5, null, [reply(day(11), counts(7))],
    // An entry with no type at all is still read.
    { timestamp: day(12), message: { role: 'assistant', model: 'gpt-5-mini', usage: counts(8) } },
  ]);
  // Files that are not sessions, and one that is not Pi's at all.
  await write(root, `${project}/notes.txt`, [privateText]);
  await write(root, `${project}/other.jsonl`, [{ event: 'something else', text: privateText }]);
  await write(root, `${project}/empty.jsonl`, []);
  const { events, diagnostics } = await scan(root);
  const merged = mergeEvents(events);
  assert.deepEqual(merged.map(event => [event.model, event.timestamp, event.tokens.input]).sort(), [['gpt-5', day(10), 100],
    ['gpt-5', day(10), 1], ['gpt-5', day(10), 2], ['gpt-5', day(10), 3], ['gpt-5', day(11), 187], ['gpt-5-mini', day(12), 8]].sort());
  // 333 split as the earlier calls' 206 input, 50 output, 100 cache reads and 15 cache writes.
  assert.deepEqual(merged.find(event => event.tokens.input === 187).tokens, { input: 187, cacheRead: 89, cacheWrite: 13, output: 44 });
  assert.equal(diagnostics.invalidRecords, 2);
  assert.equal(diagnostics.malformedLines, 1);
  assert.equal(diagnostics.unsupportedLogFiles, 1);
  assert.equal(diagnostics.files, 3);

  // A missing root is normal and silent.
  const missing = await scan(join(root, 'nowhere'));
  assert.deepEqual([missing.events, missing.diagnostics.files, missing.diagnostics.unreadableFiles], [[], 0, 0]);
});

test('Pi names sessions by their header, falling back to the file name, and keeps separate sessions apart', async t => {
  const root = await tree(t);
  // Without a header the id is what follows the first underscore of the file name.
  await write(root, 'project-a/2026-01-02T10-00-00-000Z_old_session.jsonl', [reply(day(10), counts(10))]);
  await write(root, 'loose.jsonl', [reply(day(10), counts(11))]);
  // Two projects can hold a session of the same id. Different calls stay different,
  await write(root, 'project-a/agent_same.jsonl', [header('same', day(9)), reply(day(10), counts(20)), reply(day(11), counts(30), { id: 'a1' })]);
  // and a call that is in both files is one call.
  await write(root, 'project-b/agent_same.jsonl', [header('same', day(9)), reply(day(10), counts(21)), reply(day(11), counts(30), { id: 'a1' })]);
  // Two calls at the same instant in one file differ by their counts.
  await write(root, 'project-b/agent_tied.jsonl', [header('tied', day(9)), reply(day(10), counts(40)), reply(day(10), counts(41))]);
  const { events } = await scan(root);
  assert.deepEqual(kept(events, 'pi', ['old_session', 'loose', 'same', 'tied']),
    [['loose', 11], ['old_session', 10], ['same', 20], ['same', 21], ['same', 30], ['tied', 40], ['tied', 41]]);
});

test('Pi counts the calls a fork copied from its parent once', async t => {
  const root = await tree(t);
  const rootFile = await write(root, 'project-a/root.jsonl', [header('root', day(0, '01')),
    reply(day(10), counts(100)), reply(day(0, '03'), counts(200)), reply(day(0, '04'), counts(50))]);
  // The parent is named by path. Its calls up to the moment of the fork are the copies;
  // the third one is later than that and so is the fork's own.
  await write(root, 'project-a/child-a.jsonl', [header('child-a', day(0, '03'), rootFile),
    reply(day(10), counts(100)), reply(day(0, '03'), counts(200)), reply(day(0, '04'), counts(50))]);
  // The first difference ends the copy: that call and all later ones are the fork's.
  await write(root, 'project-a/child-b.jsonl', [header('child-b', day(0, '03'), rootFile),
    reply(day(10), counts(100)), reply(day(0, '03'), counts(200, 20, 30, 999)), reply(day(1, '03'), counts(70))]);
  // A fork of a fork is compared with its own parent's whole file, and a relative path is relative to the fork.
  await write(root, 'project-a/grandchild.jsonl', [header('grandchild', day(0, '05'), 'child-a.jsonl'),
    reply(day(10), counts(100)), reply(day(0, '03'), counts(200)), reply(day(0, '04'), counts(50)), reply(day(1, '05'), counts(400))]);
  const { events } = await scan(root);
  assert.deepEqual(kept(events, 'pi', ['root', 'child-a', 'child-b', 'grandchild']), [
    ['child-a', 50], ['child-b', 70], ['child-b', 200], ['grandchild', 400], ['root', 50], ['root', 100], ['root', 200]]);
});

test('Pi compares every count, the model, the declared total and the cost before calling something a copy', async t => {
  const root = await tree(t);
  const usage = (input, output, cacheRead, cacheWrite, totalTokens, cost) => ({ input, output, cacheRead, cacheWrite, totalTokens,
    ...(cost === undefined ? {} : { cost: { total: cost } }) });
  const parent = await write(root, 'p/root.jsonl', [header('root', day(0, '01')), reply(day(10), usage(10, 20, 30, 40, 100))]);
  const priced = await write(root, 'p/priced.jsonl', [header('priced', day(0, '01')), reply(day(10), usage(10, 20, 30, 40, 100, 1))]);
  const variants = { input: [parent, 'gpt-5', usage(11, 20, 30, 40, 101)], output: [parent, 'gpt-5', usage(10, 21, 30, 40, 101)],
    read: [parent, 'gpt-5', usage(10, 20, 31, 40, 101)], write: [parent, 'gpt-5', usage(10, 20, 30, 41, 101)],
    model: [parent, 'gpt-5-mini', usage(10, 20, 30, 40, 100)], total: [parent, 'gpt-5', usage(10, 20, 30, 40, 110)],
    cost: [priced, 'gpt-5', usage(10, 20, 30, 40, 100, 2)],
    // Copies all the same: a total that under-reports, a cost of zero where the parent wrote none, the same cost.
    'under-reported': [parent, 'gpt-5', usage(10, 20, 30, 40, 99)], 'zero-cost': [parent, 'gpt-5', usage(10, 20, 30, 40, 100, -0)],
    'same-cost': [priced, 'gpt-5', usage(10, 20, 30, 40, 100, 1)] };
  for (const [name, [from, model, row]] of Object.entries(variants)) {
    await write(root, `p/${name}.jsonl`, [header(name, day(0, '03'), from), reply(day(10), row, { model }), reply(day(1, '03'), counts(1))]);
  }
  const { events } = await scan(root);
  const sessions = new Map(Object.keys(variants).map(name => [hash('pi', name), name]));
  const calls = {};
  for (const event of events) if (sessions.has(event.sessionId)) calls[sessions.get(event.sessionId)] = (calls[sessions.get(event.sessionId)] ?? 0) + 1;
  assert.deepEqual(calls, { input: 2, output: 2, read: 2, write: 2, model: 2, total: 2, cost: 2, 'under-reported': 1, 'zero-cost': 1, 'same-cost': 1 });
});

test('Pi follows the active branch of a tree session and the whole file of an oh-my-pi fork', async t => {
  const root = await tree(t);
  // Pi: an abandoned branch (x) and a stray root stay in the parent; the fork copied a -> y -> z under new ids.
  const parent = await write(root, 'pi/root.jsonl', [header('root', day(0, '01')),
    reply(day(8), counts(50), { id: 'stray' }), reply(day(10), counts(100), { id: 'a' }), reply(day(11), counts(200), { id: 'x', parent: 'a' }),
    reply(day(12), counts(300), { id: 'y', parent: 'a' }), reply(day(13), counts(400), { id: 'z', parent: 'y' })]);
  await write(root, 'pi/child.jsonl', [header('child', day(0, '03'), parent),
    reply(day(10), counts(100), { id: 'copy-a' }), reply(day(12), counts(300), { id: 'copy-y', parent: 'copy-a' }),
    reply(day(13), counts(400), { id: 'copy-z', parent: 'copy-y' }), reply(day(1, '03'), counts(500), { id: 'own', parent: 'copy-z' })]);
  // oh-my-pi: a title line first, the parent named by session id, and the whole file copied, abandoned branch included.
  const branched = cost => [said('u1', null, day(10)), reply(day(10), counts(1000, 10, 20, 3, cost(0.5)), { id: 'a1', parent: 'u1' }),
    said('u2', 'a1', day(11)), reply(day(11), counts(2000, 10, 20, 3, cost(0.2)), { id: 'a2', parent: 'u2' }),
    said('u3', 'a1', day(12)), reply(day(12), counts(3000, 10, 20, 3, cost(0.3)), { id: 'a3', parent: 'u3' })];
  await write(root, '--work--/2026-01-02T09-00-00-000Z_parent.jsonl', [title, header('parent', day(9)), ...branched(paid => paid)]);
  await write(root, '--other--/2026-01-02T14-00-00-000Z_fork.jsonl', [title, header('fork', day(14), 'parent'), ...branched(paid => paid),
    said('u4', 'a3', day(15)), reply(day(15), counts(400, 10, 20, 3, 0.25), { id: 'b1', parent: 'u4' })]);
  // A fork of the fork, with the header on the first line.
  await write(root, '--other--/2026-01-02T16-00-00-000Z_chain.jsonl', [header('chain', day(16), 'fork'), ...branched(paid => paid),
    said('u4', 'a3', day(15)), reply(day(15), counts(400, 10, 20, 3, 0.25), { id: 'b1', parent: 'u4' }),
    said('u5', 'b1', day(17)), reply(day(17), counts(600, 10, 20, 3, 0.25), { id: 'c1', parent: 'u5' })]);
  for (const agent of ['pi', 'oh-my-pi']) {
    const { events } = await scan(root, agent);
    assert.ok(events.every(event => event.agent === agent));
    assert.deepEqual(kept(events, agent, ['root', 'child', 'parent', 'fork', 'chain']), [['chain', 600], ['child', 500], ['fork', 400],
      ['parent', 1000], ['parent', 2000], ['parent', 3000], ['root', 50], ['root', 100], ['root', 200], ['root', 300], ['root', 400]]);
  }
});

test('Pi drops what a /tan clone inherited at no cost, and never calls that zero a price', async t => {
  const root = await tree(t);
  const paid = [said('u1', null, day(10)), reply(day(10), counts(1000, 10, 20, 3, 0.5), { id: 'a1', parent: 'u1' })];
  const clone = (id, through, parent, own) => [title, header(id, day(11), parent, through ? { inheritedThroughEntryId: through } : {}),
    said('u1', null, day(10)), reply(day(10), counts(1000, 10, 20, 3, 0), { id: 'a1', parent: 'u1' }),
    { type: 'custom', customType: 'tan-fork-boundary', id: 't1', parentId: 'a1', timestamp: day(11) },
    said('u2', 't1', day(12)), reply(day(12), counts(own, 10, 20, 3, 0.25), { id: 'b1', parent: 'u2' })];
  await write(root, '--work--/2026-01-02T09-00-00-000Z_parent.jsonl', [title, header('parent', day(9)), ...paid]);
  // The header says where the inherited entries end; older clones only have the boundary entry.
  await write(root, '--work--/2026-01-02T09-00-00-000Z_parent/marked.jsonl', clone('marked', 'a1', 'parent', 200));
  await write(root, '--work--/2026-01-02T09-00-00-000Z_parent/legacy.jsonl', clone('legacy', null, 'parent', 300));
  // A header mark that names no entry marks nothing, and without a mark a zero cost is a different call.
  await write(root, '--work--/2026-01-02T09-00-00-000Z_parent/dangling.jsonl', clone('dangling', 'missing', 'parent', 400));
  await write(root, '--work--/2026-01-02T11-00-00-000Z_plain.jsonl', [title, header('plain', day(11), 'parent'),
    said('u1', null, day(10)), reply(day(10), counts(1000, 10, 20, 3, 0), { id: 'a1', parent: 'u1' }),
    said('u2', 'a1', day(12)), reply(day(12), counts(500, 10, 20, 3, 0.25), { id: 'b1', parent: 'u2' })]);
  // The parent of this clone is not in the store, so its inherited call is the only record of it.
  await write(root, '--work--/gone/orphan.jsonl', clone('orphan', 'a1', 'gone', 600));
  const { events } = await scan(root, 'oh-my-pi');
  const names = ['parent', 'marked', 'legacy', 'dangling', 'plain', 'orphan'];
  const sessions = new Map(names.map(name => [hash('oh-my-pi', name), name]));
  assert.deepEqual(events.map(event => [sessions.get(event.sessionId), event.tokens.input, event.recordedUsd])
    .sort(([a, x], [b, y]) => a.localeCompare(b) || x - y), [
    ['dangling', 400, 0.25], ['dangling', 1000, undefined], ['legacy', 300, 0.25], ['marked', 200, 0.25],
    // Kept, but a zero is never a price: it is left to the estimate.
    ['orphan', 600, 0.25], ['orphan', 1000, undefined],
    ['parent', 1000, 0.5], ['plain', 500, 0.25], ['plain', 1000, undefined]]);
  assert.ok(estimateUsd(events.find(event => event.sessionId === hash('oh-my-pi', 'orphan') && event.tokens.input === 1000)) > 0);
});

test('Pi drops nothing when a fork\'s family tree is unclear', async t => {
  const root = await tree(t);
  const copy = reply(day(10), counts(100));
  const outside = await write(root, 'outside/root.jsonl', [header('outside', day(0, '01')), copy]);
  const store = join(root, 'sessions');
  const file = name => join(store, 'p', `${name}.jsonl`);
  const fork = (name, parent, ...rest) => write(store, `p/${name}.jsonl`, [header(name, day(0, '03'), parent), copy, ...rest]);
  await fork('missing-child', file('missing'));
  await fork('outside-child', outside);
  // A parent without a usable header, and so also the forks further down.
  await write(store, 'p/broken.jsonl', ['not json', header('broken', day(0, '01')), copy]);
  await fork('broken-child', file('broken'));
  await fork('broken-grandchild', file('broken-child'));
  await write(store, 'p/undated.jsonl', [header('undated', privateText), copy]);
  await fork('undated-child', file('undated'));
  // A fork that names itself, two that name each other, a parent reference that is not a name.
  await fork('self', file('self'));
  await fork('cycle-a', file('cycle-b'));
  await fork('cycle-b', file('cycle-a'));
  await fork('unnamed', 5);
  await fork('blank', '  ');
  // Two sessions that claim the id a fork names.
  await write(store, 'p/first.jsonl', [header('shared', day(0, '01')), reply(day(10), counts(100), { id: 'a1' })]);
  await write(store, 'q/second.jsonl', [header('shared', day(0, '01')), reply(day(10), counts(100), { id: 'a1' })]);
  await write(store, 'q/shared-child.jsonl', [header('shared-child', day(0, '03'), 'shared'), reply(day(10), counts(100), { id: 'a1' })]);
  // Entries whose links are broken: an entry without an id among linked ones, a parent that does not exist,
  // the same id twice, a loop. A fork from such a file, or such a fork, is left whole.
  const real = await write(store, 'p/real.jsonl', [header('real', day(0, '01')), reply(day(10), counts(100), { id: 'a' })]);
  await fork('half-linked', real, reply(day(1, '03'), counts(1), { id: 'b' }));
  await write(store, 'p/dangling-link.jsonl', [header('dangling-link', day(0, '03'), real), reply(day(10), counts(100), { id: 'a', parent: 'nowhere' })]);
  await write(store, 'p/twice.jsonl', [header('twice', day(0, '03'), real), reply(day(10), counts(100), { id: 'a' }), said('a', null, day(11))]);
  await write(store, 'p/loop.jsonl', [header('loop', day(0, '03'), real), reply(day(10), counts(100), { id: 'a' }),
    said('b', 'c', day(11)), said('c', 'b', day(11))]);
  const names = ['missing-child', 'outside-child', 'broken', 'broken-child', 'broken-grandchild', 'undated', 'undated-child', 'self',
    'cycle-a', 'cycle-b', 'unnamed', 'blank', 'shared', 'shared-child', 'real', 'half-linked', 'dangling-link', 'twice', 'loop'];
  const { events, diagnostics } = await scan(store);
  assert.deepEqual(kept(events, 'pi', names).filter(([, input]) => input === 100).map(([name]) => name), names.toSorted());
  assert.equal(diagnostics.malformedLines, 1);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Pi counts the model calls it keeps beside the conversation', async t => {
  const root = await tree(t);
  const paid = (input, cost) => ({ ...counts(input), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } });
  await write(root, `${project}/2026-01-02T09-00-00-000Z_side.jsonl`, [header('side', day(9)),
    { type: 'model_change', id: 'm1', parentId: null, timestamp: day(9), provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
    // Pi's cache warm-up and oh-my-pi's side channels name their model.
    { type: 'usage', id: 'w1', parentId: 'm1', timestamp: day(10), kind: 'cache_warm', provider: 'anthropic', model: 'claude-haiku-4-5', usage: paid(10, 0.01) },
    { type: 'model_usage', id: 'w2', parentId: 'w1', timestamp: day(11), purpose: 'title', provider: 'openai', model: 'gpt-5-mini', usage: counts(20),
      completion: { prompt: privateText, reply: privateText } },
    // A summary names none, and is billed to the model the session was using; a compaction may be several calls.
    { type: 'compaction', id: 'c1', parentId: 'w2', timestamp: day(12), summary: privateText, firstKeptEntryId: 'm1', tokensBefore: 9, usage: counts(30) },
    reply(day(13), counts(40), { id: 'a1', parent: 'c1', model: 'gpt-5' }),
    { type: 'branch_summary', id: 'b1', parentId: 'a1', timestamp: day(14), fromId: 'a1', summary: privateText, usage: counts(50) },
    // Summaries without usage are no calls.
    { type: 'branch_summary', id: 'b2', parentId: 'b1', timestamp: day(15), fromId: 'a1', summary: privateText }]);
  const { events, diagnostics } = await scan(root);
  assert.deepEqual(events.map(event => [event.tokens.input, event.model, event.timestamp, event.aggregate, event.recordedUsd]), [
    [10, 'claude-haiku-4-5', day(10), undefined, 0.01], [20, 'gpt-5-mini', day(11), undefined, undefined],
    [30, 'claude-sonnet-4-5', day(12), true, undefined], [40, 'gpt-5', day(13), undefined, undefined], [50, 'gpt-5', day(14), undefined, undefined]]);
  assert.equal(new Set(events.map(event => event.id)).size, 5);
  assert.equal(diagnostics.invalidRecords, 0);
});

test('Pi dates a call by its message stamp, and reads a total alone with no call before it as input', async t => {
  const root = await tree(t);
  const at = Date.parse(day(10)) + 1234;
  // The entry's own time is unusable; the message's stamp in milliseconds is the call's time.
  await write(root, 'p/one.jsonl', [header('one', day(9)), stamped(reply(privateText, counts(1), { id: 'a1' }), at)]);
  // A call with only a total and no call before it is all input, whatever its model's calls elsewhere hold:
  // those grow, and the call's split would change with them.
  await write(root, 'p/two.jsonl', [header('two', day(9)), reply(day(11), { totalTokens: 70 }, { model: 'gpt-5-mini' })]);
  await write(root, 'p/other.jsonl', [header('other', day(9)), reply(day(12), { input: 30, output: 10, cacheRead: 30, cacheWrite: 0 }, { model: 'gpt-5-mini' })]);
  // No other call anywhere for this model, and a file whose only time is its header.
  await write(root, 'p/three.jsonl', [header('three', day(9)), reply(null, { totalTokens: 9 }, { model: 'gpt-5-nano' })]);
  const { events, diagnostics } = await scan(root);
  const of = name => events.find(event => event.sessionId === hash('pi', name));
  assert.equal(of('one').timestamp, new Date(at).toISOString());
  assert.deepEqual(of('two').tokens, { input: 70, cacheRead: 0, cacheWrite: 0, output: 0 });
  assert.deepEqual([of('three').tokens, of('three').timestamp], [{ input: 9, cacheRead: 0, cacheWrite: 0, output: 0 }, day(9)]);
  assert.equal(diagnostics.invalidRecords, 0);
});

// A record of a pi-subagents transcript, as its writer lays one out around the message Pi produced.
const transcribed = (time, message) => ({ version: 1, recordType: 'message', source: 'async', runId: 'run1', agent: 'worker', childIndex: 0,
  cwd: `/Users/${privateText}`, ts: Date.parse(time), timestamp: time, sourceEventType: 'message_end', role: message.role, text: privateText,
  ...(message.model ? { model: message.model } : {}), ...(message.usage ? { usage: { ...message.usage, cost: 0 } } : {}), message });
const stamped = (entry, stamp) => ({ ...entry, message: { ...entry.message, timestamp: stamp } });

test('Pi counts the calls of a subagent transcript that no session file holds', async t => {
  const root = await tree(t);
  const stamp = Date.parse(day(12)) - 40;
  // A run that keeps a session file: its transcript repeats the same message, stamped the same.
  const child = stamped(reply(day(12), counts(50), { id: 'a1', parent: 'u1' }), stamp);
  await write(root, 'p/root.jsonl', [header('root', day(9)), reply(day(10), counts(100))]);
  await write(root, 'p/root/run-abc/run-0/session.jsonl', [header('run-zero', day(11)), said('u1', null, day(11), 'thank you for the help'), child]);
  await write(root, 'p/root/subagent-artifacts/run1_worker_0_transcript.jsonl', [
    { ...transcribed(day(11), { role: 'user', content: [{ type: 'text', text: 'thank you' }] }), sourceEventType: 'initial_prompt' },
    { version: 1, recordType: 'tool_start', ts: 0, timestamp: day(12), toolCallId: 'call-1', toolName: 'bash', argsPreview: privateText },
    transcribed('2026-01-02T12:00:00.020Z', child.message)]);
  // A run kept in memory has only its transcript. The same counts at another moment are another call.
  await write(root, 'p/root/subagent-artifacts/run2_scout_0_transcript.jsonl', [
    transcribed(day(13), { ...child.message, usage: counts(999), timestamp: Date.parse(day(13)) - 9 }),
    transcribed(day(14), { ...child.message, timestamp: Date.parse(day(14)) - 9 }),
    transcribed(day(14), { role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', isError: false, content: [{ type: 'text', text: privateText }] })]);
  // A message with no stamp of its own matches a session file call of the same model and counts.
  await write(root, 'p/subagent-artifacts/other_transcript.jsonl', [transcribed(day(15), { ...reply(day(10), counts(100)).message })]);
  const { events, toolEvents, activityEvents, diagnostics } = await scan(root);
  assert.deepEqual(kept(events, 'pi', ['root', 'run-zero', 'subagent-artifacts/run2_scout_0_transcript']),
    [['root', 100], ['run-zero', 50], ['subagent-artifacts/run2_scout_0_transcript', 50], ['subagent-artifacts/run2_scout_0_transcript', 999]]);
  // A transcript's tool calls and messages are left to the session files; a subagent's "user" is the model that started it.
  assert.deepEqual(toolEvents.map(event => event.sessionId).sort(), [hash('pi', 'root'), hash('pi', 'run-zero')].sort());
  assert.deepEqual(activityEvents, []);
  assert.equal(diagnostics.files, 5);
});

test('Pi counts a typed thank-you once, in the session it was typed in', async t => {
  const root = await tree(t);
  const shared = [said('u1', null, day(10), 'thanks, that worked. Now the next one please'), reply(day(10), counts(100), { id: 'a1', parent: 'u1' })];
  await write(root, '--work--/2026-01-02T09-00-00-000Z_parent.jsonl', [header('parent', day(9)), ...shared,
    said('u2', 'a1', day(11)), reply(day(11), counts(200), { id: 'a2', parent: 'u2' }),
    // Typed words can be a list of parts; a tool result and a wrapped message are not typed.
    { type: 'message', id: 'u3', parentId: 'a2', timestamp: day(12), message: { role: 'user', content: [{ type: 'text', text: 'Thank you!' }, { type: 'image', data: privateText }] } },
    { type: 'message', id: 'r1', parentId: 'u3', timestamp: day(12), message: { role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'thanks' }] } },
    said('u4', 'r1', day(12), '<system-reminder>thanks</system-reminder>'),
    { type: 'custom_message', id: 'c1', parentId: 'u4', timestamp: day(12), message: { role: 'user', content: 'thanks' } }]);
  // Without an id of its own a message cannot be told from its copies.
  await write(root, '--work--/2026-01-01T09-00-00-000Z_old.jsonl', [header('old', day(9, '01')),
    { type: 'message', timestamp: day(12, '01'), message: { role: 'user', content: 'thanks again' } }, reply(day(12, '01'), counts(700))]);
  // The fork carries the first thank-you along and adds one of its own.
  await write(root, '--work--/2026-01-02T13-00-00-000Z_fork.jsonl', [header('fork', day(13), 'parent'), ...shared,
    said('u5', 'a1', day(14), 'ty'), reply(day(14), counts(300), { id: 'b1', parent: 'u5' })]);
  const { events, activityEvents, toolEvents } = await scan(root);
  assert.deepEqual(kept(events, 'pi', ['parent', 'fork', 'old']), [['fork', 300], ['old', 700], ['parent', 100], ['parent', 200]]);
  assert.deepEqual(activityEvents.map(event => [event.kind, event.agent, event.sessionId, event.timestamp, event.machineId]).sort(), [
    ['gratitude', 'pi', hash('pi', 'fork'), day(14), 'local-machine'],
    ['gratitude', 'pi', hash('pi', 'parent'), day(10), 'local-machine'],
    // The please typed with the first thank-you is the parent's too, and the fork's copy of it adds nothing.
    ['please', 'pi', hash('pi', 'parent'), day(10), 'local-machine'],
    ['gratitude', 'pi', hash('pi', 'parent'), day(12), 'local-machine']].sort());
  // The fork's copy of the first reply's tool call went with the thank-you before it.
  assert.deepEqual(called(toolEvents, 'pi', ['parent', 'fork', 'old']), [['fork', 'bash', day(14)], ['old', 'bash', day(12, '01')],
    ['parent', 'bash', day(10)], ['parent', 'bash', day(11)]]);
});

// An assistant entry with tool calls, written as [id, name] pairs.
const turn = (id, parent, time, calls, usage = counts(100), extra = {}) => ({ type: 'message', id, parentId: parent, timestamp: time,
  message: { role: 'assistant', content: [{ type: 'thinking', thinking: privateText }, ...calls.map(([call, name]) =>
    ({ type: 'toolCall', ...(call === undefined ? {} : { id: call }), name, arguments: { command: privateText, serverName: privateText } }))],
    provider: 'anthropic', model: 'claude-sonnet-4-5', ...(usage ? { usage } : {}), stopReason: 'toolUse', timestamp: Date.parse(time), ...extra } });
const result = (id, parent, time, call, name, extra = {}) => ({ type: 'message', id, parentId: parent, timestamp: time,
  message: { role: 'toolResult', toolCallId: call, toolName: name, content: [{ type: 'text', text: privateText }], isError: false, ...extra } });
// The tool calls each session was left with: [session, name, time], sorted.
function called(toolEvents, agent, names) {
  const sessions = new Map(names.map(name => [hash(agent, name), name]));
  return toolEvents.map(event => [sessions.get(event.sessionId) ?? '?', event.name, event.timestamp])
    .sort((a, b) => a[0].localeCompare(b[0]) || a[2].localeCompare(b[2]) || a[1].localeCompare(b[1]));
}

test('Pi counts each tool call a model made once, and the calls a tool made for it', async t => {
  const root = await tree(t);
  const lines = [header('tools', day(9)), said('u1', null, day(9)),
    // Two calls in one reply; an MCP tool the model calls itself is named for its server.
    turn('a1', 'u1', day(10), [['toolu_1', 'read'], ['toolu_2', 'mcp__docs__search']]),
    result('r1', 'a1', day(10), 'toolu_1', 'read'),
    result('r2', 'r1', day(10), 'toolu_2', 'mcp__docs__search', { isError: true, details: { server: 'docs', tool: privateText } }),
    // A codemode script: the tools it called are listed on its result, and are found nowhere else.
    turn('a2', 'r2', day(11), [['toolu_3', 'codemode']]),
    result('r3', 'a2', '2026-01-02T11:00:05.000Z', 'toolu_3', 'codemode', { usage: counts(900), nestedCalls: { complete: false, calls: [
      { id: 'toolu_3/1', name: 'mcp__radius__list_devices', arguments: { query: privateText }, status: 'ok', durationMs: 4 },
      { id: 'toolu_3/2', name: 'bash', argumentsBytes: 99999, status: 'error', error: privateText },
      { id: 'toolu_3/2/1', name: 'read', status: 'unfinished' }] } }),
    // An id used twice in one reply, no id at all, and the same id again in the next reply: all separate calls.
    turn('a3', 'r3', day(12), [['functions.bash:0', 'bash'], ['functions.bash:0', 'bash'], [undefined, 'grep'], ['', 'find']]),
    turn('a4', 'a3', day(13), [['functions.bash:0', 'bash']]),
    // A reply cut short carries no usage, and a name that is not a plain one is not kept.
    turn('a5', 'a4', day(14), [['toolu_9', 'edit'], ['toolu_10', `/Users/${privateText}/tool`], ['toolu_11', 7]], null, { stopReason: 'aborted' }),
    // Nothing else is a call: what was run by hand, extension messages and state, summaries, a result without a call.
    { type: 'message', id: 'b1', parentId: 'a5', timestamp: day(15), message: { role: 'bashExecution', command: privateText, output: privateText, exitCode: 0 } },
    { type: 'custom', id: 'c1', parentId: 'b1', timestamp: day(15), customType: 'tool_execution_start', data: { toolCallId: 'toolu_9', toolName: 'edit', args: { path: privateText } } },
    { type: 'custom', id: 'c2', parentId: 'c1', timestamp: day(15), customType: 'tool_approval_requested', data: { toolCallId: 'toolu_9', toolName: 'edit' } },
    { type: 'custom_message', id: 'c3', parentId: 'c2', timestamp: day(15), customType: 'ext', content: [{ type: 'toolCall', id: 'x', name: 'nope' }], display: true },
    { type: 'compaction', id: 'c4', parentId: 'c3', timestamp: day(15), summary: privateText, firstKeptEntryId: 'a1', tokensBefore: 5 },
    { type: 'message', id: 'u2', parentId: 'c4', timestamp: day(15), message: { role: 'user', content: [{ type: 'toolCall', id: 'y', name: 'nope' }] } },
    result('r9', 'u2', day(15), 'gone', 'write'),
    // A call whose entry has no usable time cannot be placed.
    turn('a6', 'r9', privateText, [['toolu_12', 'write']], null)];
  await write(root, `${project}/2026-01-02T09-00-00-000Z_tools.jsonl`, lines);
  const { toolEvents, events, diagnostics } = await scan(root);
  assert.deepEqual(toolEvents.map(event => [event.name, event.mcpServer, event.timestamp]), [
    ['read', null, day(10)], ['mcp__docs__search', 'docs', day(10)], ['codemode', null, day(11)],
    ['mcp__radius__list_devices', 'radius', '2026-01-02T11:00:05.000Z'], ['bash', null, '2026-01-02T11:00:05.000Z'], ['read', null, '2026-01-02T11:00:05.000Z'],
    ['bash', null, day(12)], ['bash', null, day(12)], ['grep', null, day(12)], ['find', null, day(12)], ['bash', null, day(13)],
    ['edit', null, day(14)], ['unknown', null, day(14)], ['unknown', null, day(14)]]);
  assert.equal(new Set(toolEvents.map(event => event.id)).size, 14);
  assert.ok(toolEvents.every(event => event.agent === 'pi' && event.sessionId === hash('pi', 'tools') && event.machineId === 'local-machine'));
  assert.equal(diagnostics.invalidToolRecords, 1);
  // The script's own model calls are on its result, kept out of the replies' usage, and counted as many calls of no named model.
  assert.deepEqual(events.map(event => [event.tokens.input, event.model, event.aggregate]),
    [[100, 'claude-sonnet-4-5', undefined], [100, 'claude-sonnet-4-5', undefined], [900, 'unknown', true],
      [100, 'claude-sonnet-4-5', undefined], [100, 'claude-sonnet-4-5', undefined]]);
  assert.equal(events[2].timestamp, '2026-01-02T11:00:05.000Z');

  // The same file in a second place, under another project and with another reply added, is the same calls plus one.
  const second = await tree(t);
  await write(second, 'elsewhere/2026-01-02T09-00-00-000Z_tools.jsonl', [...lines.slice(0, -1), turn('a7', 'r9', day(16), [['toolu_13', 'ls']])]);
  const again = await scan(second);
  assert.deepEqual(again.toolEvents.slice(0, 14).map(event => event.id), toolEvents.map(event => event.id));
  assert.equal(mergeToolEvents(toolEvents, again.toolEvents, (await scan(root)).toolEvents).length, 15);
});

test('oh-my-pi names an MCP tool\'s server from its result and tells typed words from sent ones', async t => {
  const root = await tree(t);
  const sent = (id, parent, time, extra, role = 'user') => ({ type: 'message', id, parentId: parent, timestamp: time,
    message: { role, content: [{ type: 'text', text: 'thanks' }], timestamp: Date.parse(time), ...extra } });
  await write(root, '-work/2026-01-02T09-00-00-000Z_main.jsonl', [title, header('main', day(9)),
    sent('u1', null, day(10), { attribution: 'user' }),
    // One underscore joins server and tool, so only the result's details say that the server is "my-notes".
    turn('a1', 'u1', day(10), [['toolu_1', 'mcp__my_notes_find_all'], ['toolu_2', 'task']]),
    { type: 'custom', id: 'c1', parentId: 'a1', timestamp: day(10), customType: 'tool_execution_start', data: { toolCallId: 'toolu_1', toolName: 'mcp__my_notes_find_all', startedAt: day(10) } },
    result('r1', 'c1', day(10), 'toolu_1', 'mcp__my_notes_find_all', { details: { serverName: 'my-notes', mcpToolName: 'find_all', rawContent: [{ type: 'text', text: privateText }] } }),
    // Another tool's details are not a server's name.
    result('r2', 'r1', day(10), 'toolu_2', 'task', { details: { serverName: 'not-a-server', results: [{ output: privateText }] } }),
    // Sent in the user's name by the harness or an agent, or typed before attribution existed.
    sent('u2', 'r2', day(11), { attribution: 'agent' }),
    sent('u3', 'u2', day(11), { attribution: 'user', synthetic: true }),
    sent('u4', 'u3', day(11), { attribution: 'agent', synthetic: true }, 'developer'),
    { type: 'custom_message', id: 'u5', parentId: 'u4', timestamp: day(11), customType: 'skill-prompt', content: 'thanks', display: true, attribution: 'user' },
    sent('u6', 'u5', day(12), {}),
    // A call that was cut off before its result is the same tool, so the same server; a search Anthropic ran is a call too.
    turn('a2', 'u6', day(13), [], counts(100), { content: [
      { type: 'toolCall', id: 'toolu_3', name: 'mcp__my_notes_find_all', arguments: { q: privateText } },
      { type: 'anthropicServerTool', block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: privateText } } },
      { type: 'anthropicServerTool', block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: privateText } },
      { type: 'toolCall', id: 'toolu_4', name: 'mcp__other_thing', arguments: {} }] })]);
  // The subagent the task call started: its task is not typed, its tool calls are its own.
  await write(root, '-work/2026-01-02T09-00-00-000Z_main/Scout.jsonl', [title, header('scout', day(10)),
    { type: 'session_init', id: 'i1', parentId: null, timestamp: day(10), systemPrompt: [privateText], task: privateText, tools: ['read'], parentToolCallId: 'toolu_2' },
    sent('u1', 'i1', day(10), { attribution: 'agent' }), sent('u2', 'u1', day(10), { attribution: 'user' }),
    turn('a1', 'u2', day(10), [['toolu_1', 'read']], counts(40))]);
  const { toolEvents, activityEvents, events } = await scan(root, 'oh-my-pi');
  const sessions = new Map(['main', 'scout'].map(name => [hash('oh-my-pi', name), name]));
  assert.deepEqual(toolEvents.map(event => [sessions.get(event.sessionId), event.timestamp, event.name, event.mcpServer]).sort(), [
    ['main', day(10), 'mcp__my_notes_find_all', 'my-notes'], ['main', day(10), 'task', null], ['main', day(13), 'mcp__my_notes_find_all', 'my-notes'],
    ['main', day(13), 'mcp__other_thing', null], ['main', day(13), 'web_search', null], ['scout', day(10), 'read', null]].sort());
  assert.ok(toolEvents.every(event => event.agent === 'oh-my-pi'));
  assert.equal(new Set(toolEvents.map(event => event.id)).size, 6);
  assert.deepEqual(activityEvents.map(event => [event.sessionId, event.timestamp]), [[hash('oh-my-pi', 'main'), day(10)], [hash('oh-my-pi', 'main'), day(12)]]);
  assert.deepEqual(kept(events, 'oh-my-pi', ['main', 'scout']), [['main', 100], ['main', 100], ['scout', 40]]);
});

test('Pi leaves the tool calls a fork copied to its parent', async t => {
  const root = await tree(t);
  const nested = { nestedCalls: { complete: true, calls: [{ id: 'toolu_2/1', name: 'mcp__docs__search', status: 'ok' }] } };
  // The history both files share ends with a script's result and a reply that was cut short before any usage.
  const shared = [said('u1', null, day(10), 'thank you'), turn('a1', 'u1', day(10), [['toolu_1', 'read']], counts(100, 10, 20, 3, 0.5)),
    result('r1', 'a1', day(10), 'toolu_1', 'read'), turn('a2', 'r1', day(11), [['toolu_2', 'codemode']], counts(200, 10, 20, 3, 0.5)),
    result('r2', 'a2', day(11), 'toolu_2', 'codemode', nested), turn('a3', 'r2', day(12), [['toolu_3', 'edit']], null, { stopReason: 'aborted' }),
    said('u2', 'a3', day(12), 'thanks anyway')];
  const parent = await write(root, '--work--/2026-01-02T09-00-00-000Z_parent.jsonl', [header('parent', day(9)), ...shared,
    turn('a4', 'u2', day(13), [['toolu_4', 'write']], counts(300, 10, 20, 3, 0.5))]);
  // Pi names the parent by path and copies its entries as they are.
  await write(root, '--work--/2026-01-02T14-00-00-000Z_fork.jsonl', [header('fork', day(14), parent), ...shared,
    turn('b1', 'u2', day(15), [['toolu_1', 'bash']], counts(400, 10, 20, 3, 0.5)), result('s1', 'b1', day(15), 'toolu_1', 'bash', nested)]);
  // An oh-my-pi /tan clone: the inherited entries cost nothing there, and its own start after the mark.
  const free = entry => entry.message.usage ? { ...entry, message: { ...entry.message, usage: { ...entry.message.usage, cost: { total: 0 } } } } : entry;
  await write(root, '--work--/2026-01-02T09-00-00-000Z_parent/tan.jsonl', [title, header('tan', day(16), 'parent', { inheritedThroughEntryId: 'u2' }),
    ...shared.map(free), turn('t1', 'u2', day(17), [['toolu_5', 'grep']], counts(500, 10, 20, 3, 0.5))]);
  // Were a copy ever written under new ids, what precedes its last copied model call would still be the parent's,
  // the calls listed on that call's result included.
  await write(root, '--work--/2026-01-02T14-00-00-000Z_renamed.jsonl', [header('renamed', day(14), parent), said('x1', null, day(10), 'thank you'),
    turn('x2', 'x1', day(10), [['other_1', 'read']], counts(100, 10, 20, 3, 0.5)), result('x3', 'x2', day(10), 'other_1', 'read'),
    turn('x4', 'x3', day(11), [['other_2', 'codemode']], counts(200, 10, 20, 3, 0.5)),
    result('x5', 'x4', day(11), 'other_2', 'codemode', { nestedCalls: { complete: true, calls: [{ id: 'other_2/1', name: 'mcp__docs__search', status: 'ok' }] } }),
    turn('x6', 'x5', day(19), [['other_3', 'ls']], counts(600, 10, 20, 3, 0.5))]);
  // A fork whose parent is not in the store keeps what it copied: it is the only record of it.
  await write(root, '--work--/2026-01-02T18-00-00-000Z_orphan.jsonl', [header('orphan', day(18), 'gone'), ...shared.slice(0, 2)]);
  for (const agent of ['pi', 'oh-my-pi']) {
    const { events, toolEvents, activityEvents } = await scan(root, agent);
    const names = ['parent', 'fork', 'tan', 'orphan', 'renamed'];
    assert.deepEqual(kept(events, agent, names), [['fork', 400], ['orphan', 100], ['parent', 100], ['parent', 200], ['parent', 300],
      ['renamed', 600], ['tan', 500]]);
    assert.deepEqual(called(toolEvents, agent, names), [['fork', 'bash', day(15)], ['fork', 'mcp__docs__search', day(15)], ['orphan', 'read', day(10)],
      ['parent', 'read', day(10)], ['parent', 'codemode', day(11)], ['parent', 'mcp__docs__search', day(11)], ['parent', 'edit', day(12)],
      ['parent', 'write', day(13)], ['renamed', 'ls', day(19)], ['tan', 'grep', day(17)]]);
    // Both thank-yous were typed in the parent, and the orphan's copy of the first is the only one it has.
    assert.deepEqual(activityEvents.map(event => [event.sessionId, event.timestamp]).sort(),
      [[hash(agent, 'orphan'), day(10)], [hash(agent, 'parent'), day(10)], [hash(agent, 'parent'), day(12)]].sort());
  }
});

test('Pi and oh-my-pi roots', () => {
  const home = join('/home', 'someone');
  assert.deepEqual(piRoots(home, {}), [join(home, '.pi', 'agent', 'sessions')]);
  assert.deepEqual(piRoots(home), [join(home, '.pi', 'agent', 'sessions')]);
  // The variable names sessions folders, not agent folders, and a blank list is no list.
  assert.deepEqual(piRoots(home, { PI_AGENT_DIR: ' /data/pi/sessions , ~/archive/sessions,, /data/pi/sessions, ~ ' }),
    ['/data/pi/sessions', join(home, 'archive', 'sessions'), home]);
  assert.deepEqual(piRoots(home, { PI_AGENT_DIR: ' , ,' }), [join(home, '.pi', 'agent', 'sessions')]);
  assert.deepEqual(ohMyPiRoots(home, { PI_AGENT_DIR: '/data/pi/sessions' }), [join(home, '.omp', 'agent', 'sessions')]);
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

const PINNED_PI = {
  events: [
    '1a131a406be205ef3e694f5a6df3e176a88abfed7982e2b6d4a33d408cb345a7',
    '320ff5a3f05d24e081fc4df2a2c63557093419a58acbafca31ced9070fd91f9d',
    '486ab0ca8c7556b25edf5d1779efd0f3f2c0574f602b87d4292658f97fe87b6b',
    '4ec5079bdb05cf15c1032602585c85a15c9772a4f47c47e362ea3a2275c4c896',
    '566d73a81df640bf1fcb99ff0f04d7d8c726a09be20cdadcb4fe47c516b202d4',
    '5f5a8cd835182a47962336709ee39725666efb75e6276b9789d1cd2afd581e5a',
    '6bff5c314e2a8dca9e721500a7c08d3361626b35a7c431e6e17d6122d392c63e',
    '6e82df05fdb31732e4f51b2a9ec27def717b35a3d9ae8072a30cd28260f449b9',
    '7d541d2c95010a4c69eec1518c5e37ce34a9c67920062c00d3565e81556d3bd4',
    '93a75f95988497075d966851c7098c9a5bdd3dc578bf60e7909d86a2b846fa9e',
    'a7558d7b12112f6bd9c97d1b495f8b05da6659df1ca187cdff4b93970bc5fd91',
    'bc86ba8caa17dae9507f3eeabddc3dbb00e1a4b0a98da1a16c1339770f5cbba7',
    'bdf3c71bb051f8f8fdfbb54d54330f295cd7626f60448d151c1fcb4d5190e53d',
    'd40d65c4631c16e1ba47d286256ffc61dfd9e6a1fd216c8f3a51505f5172f73b',
    'ea1491045761d690493d204cf20a89768b047017d2d775cd4681c1558787e52e'],
  tools: [
    '16725ba5ed45cb5198ff8ebf4e654a8abae1991c8ecb6be8ba1c8d0681e5b063',
    '673bf4d0d6c010eb0e3be6fa3aa4bca08787da981049952a5311aa2599a12773',
    '79a1c615241809201561f0d0ca44938eb41618f0da037e3afddcbc2f97af01f5',
    '9520b8d91c6de1aff693ade8a81f8f938d3429066654e9566f528a7171c01e51',
    '9ca20b62e3b5c5864a99a8743d6f271e423364c11cfc84a9d31075cffc7f427a',
    'abb81bbcd1273d7fa1348b656c39df9aa6f65ce12b3836ad139cf24440150bc1',
    'c0248dcb61940a4bef6c526504df4119168cf1d7959d52ffbd0319925c1e3a8b',
    'dcccc25478653e5bda0c7a6e9327a3908ee0d5a6d71f284a032726d25b846393',
    'eeb29f9fe3034272e1ca05d78c606cd204064107baf429d5a0f71d05b8266507'],
  activities: [
    '4fd5c3cfa0c94298c22c40cbd2c11188ab81f449a38ba9c3bbe4dd2aafd9f738',
    '54d81212d52cefa9f0e74b9d2da509b6a1fbebb1618d47e12f298ad3d0a8d493',
    '8ae6a4b8625ac6b5fce2048db8a0303714fa38a3a696334848bdb567a8c2a5a1',
    'cd95b18bc66fc4b2eccecc02272de3c427668fb9f470cd9f28ac9f2f44baf2d1'],
};

test('Pi gives its rows, tool calls and thank-yous the ids exports from this version on rely on', async t => {
  const root = await tree(t);
  const over = (input, extra) => ({ ...counts(input), totalTokens: counts(input).totalTokens + extra });
  const history = [said('u1', null, day(9), 'thanks, please'), reply(day(10), counts(100), { id: 'a1', parent: 'u1' }),
    { type: 'message', id: 't1', parentId: 'a1', timestamp: day(10), message: { role: 'toolResult', toolCallId: 'call-1', content: privateText, usage: { input: 7, output: 1 } } },
    // A declared total above the four counts, with and without an ID.
    reply(day(11), over(200, 50), { id: 'a2', parent: 't1' })];
  await write(root, `${project}/2026-01-02T09-00-00-000Z_p.jsonl`, [header('p', day(9)), ...history,
    { type: 'compaction', id: 'k1', parentId: 'a2', timestamp: day(12), usage: { input: 30, output: 5 } },
    { ...reply(day(13), over(300, 7)), parentId: 'k1' }, reply(null, counts(400), { id: 'a4', parent: 'a2' }),
    { type: 'usage', id: 'w1', timestamp: day(14), usage: { input: 9, output: 1 }, model: 'gpt-5' },
    // A total alone, and the same line twice.
    reply(day(15), { totalTokens: 90 }), reply(day(16), counts(500)), reply(day(16), counts(500))]);
  // A fork copies the history before its own calls.
  await write(root, `${project}/2026-01-02T17-00-00-000Z_f.jsonl`, [header('f', day(17), 'p'), ...history,
    reply(day(18), counts(600), { id: 'b1', parent: 'a2' }), reply(day(19), over(700, 5))]);
  await write(root, `${project}/subagent-artifacts/run_1.jsonl`, [reply(day(20), counts(800))]);
  const result = await scan(root);
  pinned(result, PINNED_PI);
});

test('Pi rows keep their ids as a session grows, compacts, is forked and its subagent transcript appears', async t => {
  const over = (input, extra) => ({ ...counts(input), totalTokens: counts(input).totalTokens + extra });
  const lines = [header('p', day(9)), said('u1', null, day(9), 'thanks, please'), reply(day(10), counts(100), { id: 'a1', parent: 'u1' }),
    reply(day(11), over(200, 50), { id: 'a2', parent: 'a1' }), reply(null, counts(400)), reply(day(11), { totalTokens: 90 }),
    { type: 'compaction', id: 'k1', parentId: 'a2', timestamp: day(12), usage: { input: 30, output: 5 } },
    { ...reply(day(13), over(300, 7)), parentId: 'k1' }, reply(day(13), counts(5, 1, 0, 0)), reply(day(14), { totalTokens: 40 }),
    said('u2', 'a2', day(15), 'thank you'), reply(day(16), counts(600), { id: 'a3', parent: 'u2' })];
  const scanOf = async (cut, more) => {
    const root = await tree(t);
    await write(root, `${project}/2026-01-02T09-00-00-000Z_p.jsonl`, lines.slice(0, cut));
    if (more) {
      await write(root, `${project}/2026-01-02T17-00-00-000Z_f.jsonl`, [header('f', day(17), 'p'), ...lines.slice(1, 4),
        reply(day(18), counts(700), { id: 'b1', parent: 'a2' })]);
      await write(root, `${project}/subagent-artifacts/run_1.jsonl`, [reply(day(20), counts(800))]);
    }
    return scan(root);
  };
  const full = await scanOf(lines.length, true);
  for (let cut = 2; cut < lines.length; cut++) grows(await scanOf(cut, false), full);
});
