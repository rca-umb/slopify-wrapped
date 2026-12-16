import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { conversation, outputFile } from '../src/output-file.js';

async function folder(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'slopify-output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  const read = async () => Object.fromEntries(await Promise.all((await readdir(root)).sort().map(async name => [name, await readFile(join(root, name), 'utf8')])));
  return { root, read };
}

// A person who gives these answers in turn; null is leaving with Ctrl+C. 'take' accepts the name offered.
function person(...answers) {
  const asked = [];
  let open = 0;
  return { asked, left: answers, talking: () => open, open: () => {
    open++;
    return { close: () => { open--; }, ask: async (text, { offer = '' } = {}) => {
      asked.push(text + offer);
      assert.ok(answers.length, `asked more than expected: ${text}`);
      const answer = answers.shift();
      return answer === 'take' ? offer : answer;
    } };
  } };
}

test('a free name is saved without a question', async t => {
  const { root, read } = await folder(t);
  const nobody = person();
  const output = outputFile(join(root, 'new.json'), nobody);
  await output.settle();
  assert.equal(await output.save('new'), join(root, 'new.json'));
  assert.deepEqual(nobody.asked, []);
  assert.deepEqual(await read(), { 'new.json': 'new' });
});

test('rename saves beside the old file, offering the first numbered name that is free', async t => {
  const { root, read } = await folder(t, { 'work.json': 'old', 'work_2.json': 'older' });
  const name = join(root, 'work.json');
  const typist = person('r', 'take');
  const output = outputFile(name, typist);
  await output.settle();
  assert.deepEqual(typist.asked, [`replace ${name}? [y]es, [n]o, [r]ename: `, `new name: ${join(root, 'work_3.json')}`]);
  assert.equal(typist.talking(), 0, 'the terminal is let go between questions and the scan');
  assert.equal(await output.save('new'), join(root, 'work_3.json'));
  assert.deepEqual(await read(), { 'work.json': 'old', 'work_2.json': 'older', 'work_3.json': 'new' });
});

test('yes replaces the file; no, Ctrl+C and input that runs out leave everything as it was', async t => {
  const { root, read } = await folder(t, { 'work.json': 'old' });
  const name = join(root, 'work.json');
  for (const answers of [['n'], ['No'], [null], ['r', null]]) {
    const typist = person(...answers);
    await assert.rejects(outputFile(name, typist).settle(), /^Error: Nothing was saved\.$/);
    assert.deepEqual(typist.left, []);
    assert.equal(typist.talking(), 0);
  }
  assert.deepEqual(await read(), { 'work.json': 'old' });
  const output = outputFile(name, person('Y'));
  await output.settle();
  assert.equal(await output.save('new'), name);
  assert.deepEqual(await read(), { 'work.json': 'new' });
});

test('the question comes back for an unclear answer and for every new name that is taken, the same, empty or the wrong kind', async t => {
  const { root, read } = await folder(t, { 'card.svg': 'old', 'other.svg': 'other' });
  const card = join(root, 'card.svg');
  const typist = person('', 'what', 'r', join(root, 'notes.txt'), '', 'r', card, 'r', join(root, 'other.svg'), 'r', join(root, 'mine.svg'));
  const output = outputFile(card, { open: typist.open, valid: name => name.endsWith('.svg') ? undefined : 'Choose a .svg filename.' });
  await output.settle();
  assert.deepEqual(typist.left, []);
  assert.equal(typist.asked[3], `new name: ${join(root, 'card_2.svg')}`);
  assert.equal(typist.asked[4], `Choose a .svg filename. new name: ${join(root, 'card_2.svg')}`);
  assert.equal(typist.asked[7], `replace ${card}? [y]es, [n]o, [r]ename: `);
  assert.equal(typist.asked[9], `replace ${join(root, 'other.svg')}? [y]es, [n]o, [r]ename: `);
  assert.equal(await output.save('new'), join(root, 'mine.svg'));
  assert.deepEqual(await read(), { 'card.svg': 'old', 'mine.svg': 'new', 'other.svg': 'other' });
});

test('every save that finds a file in the way asks again, however many times', async t => {
  const { root, read } = await folder(t);
  const name = join(root, 'work.json');
  const typist = person('r', 'take', 'r', 'take', 'r', join(root, 'mine.json'), 'y');
  // Someone else takes each name the person settles on, just after they do.
  const races = ['work_2.json', 'work_3.json', 'mine.json'];
  const output = outputFile(name, { open: () => {
    const talk = typist.open();
    return { ask: talk.ask, close: () => { talk.close(); if (races.length) writeFileSync(join(root, races.shift()), 'theirs'); } };
  } });
  await output.settle();
  assert.deepEqual(typist.asked, []);
  // And the first name, during the scan.
  await writeFile(name, 'theirs');
  assert.equal(await output.save('mine'), join(root, 'mine.json'));
  assert.deepEqual(typist.asked, [
    `replace ${name}? [y]es, [n]o, [r]ename: `, `new name: ${join(root, 'work_2.json')}`,
    `replace ${join(root, 'work_2.json')}? [y]es, [n]o, [r]ename: `, `new name: ${join(root, 'work_3.json')}`,
    `replace ${join(root, 'work_3.json')}? [y]es, [n]o, [r]ename: `, `new name: ${join(root, 'work_4.json')}`,
    `replace ${join(root, 'mine.json')}? [y]es, [n]o, [r]ename: `]);
  assert.deepEqual(await read(), { 'mine.json': 'mine', 'work.json': 'theirs', 'work_2.json': 'theirs', 'work_3.json': 'theirs' });
});

test('a conversation takes typed answers, answers piped in ahead of their questions, and null once input ends', async () => {
  const terminal = () => {
    const output = new PassThrough();
    let shown = '';
    output.on('data', chunk => { shown += chunk; });
    return { input: new PassThrough(), output, shown: () => shown };
  };
  const typed = terminal();
  const talk = conversation(typed);
  const first = talk.ask('replace it? ');
  typed.input.write('  yes \n');
  assert.equal(await first, 'yes');
  // With nowhere to type the offer in, an empty line takes it and anything else replaces it.
  const second = talk.ask('new name: ', { offer: 'work_2.json' });
  typed.input.write('\n');
  assert.equal(await second, 'work_2.json');
  const third = talk.ask('new name: ', { offer: 'work_2.json' });
  typed.input.write('mine.json\n');
  assert.equal(await third, 'mine.json');
  talk.close();
  assert.equal(await talk.ask('anyone? '), null);
  assert.equal(typed.shown(), 'replace it? \nnew name: \nnew name: \nanyone? \n');

  const piped = terminal();
  piped.input.end('r\n\ny\n');
  const ahead = conversation(piped);
  await new Promise(done => piped.input.once('close', done));
  assert.deepEqual([await ahead.ask('a? '), await ahead.ask('b? ', { offer: 'work_2.json' }), await ahead.ask('c? '), await ahead.ask('d? ')], ['r', 'work_2.json', 'y', null]);

  const gone = terminal();
  const waiting = conversation(gone).ask('replace it? ');
  gone.input.end();
  assert.equal(await waiting, null);
});
