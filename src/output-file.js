import { lstat } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { writePrivate } from './collection.js';

// Saving under a name the person chose, for an export or a share card. A file
// already there is never replaced without being told to, and never ends the
// run by itself: the person is asked, the way unzip asks, as often as it takes.

// A conversation on the terminal, open for as long as there are questions.
// ask() answers the line typed, or null once the person has left: Ctrl+C,
// Ctrl+D, or input that has run out. offer is a ready answer. At a terminal it
// is typed in for them, to edit or to take with Enter; where it could not be,
// an empty line takes it.
export function conversation({ input = process.stdin, output = process.stderr } = {}) {
  const lines = createInterface({ input, output });
  // Answers that are piped in or typed ahead arrive before their questions.
  const early = [];
  let waiting, over = false;
  lines.on('line', line => {
    if (!waiting) return void early.push(line.trim());
    if (!lines.terminal) output.write('\n');
    waiting(line.trim());
  });
  lines.on('SIGINT', () => lines.close());
  lines.on('close', () => {
    over = true;
    if (!waiting) return;
    output.write('\n');
    waiting(null);
  });
  return {
    ask(question, { offer = '' } = {}) {
      if (early.length || over) {
        output.write(`${question}\n`);
        return Promise.resolve(early.length ? early.shift() || offer : null);
      }
      const typed = Boolean(offer) && lines.terminal;
      lines.setPrompt(question);
      lines.prompt();
      if (typed) lines.write(offer);
      return new Promise(done => {
        waiting = line => {
          waiting = undefined;
          done(line === null ? null : line || (typed ? '' : offer));
        };
      });
    },
    close() { lines.close(); },
  };
}

// A link with nothing behind it still holds the name.
const taken = name => lstat(resolve(name)).then(() => true, () => false);
const shown = name => name.replace(/[\x00-\x1f\x7f]/g, ' ');

// The name with _2 before its extension, or the first number after that which is free.
async function spare(name) {
  const extension = extname(name), stem = name.slice(0, name.length - extension.length);
  for (let number = 2; ; number++) {
    const next = `${stem}_${number}${extension}`;
    if (!await taken(next)) return next;
  }
}

// name is as the person typed it. open() starts a conversation with them, and
// valid(name) answers what is wrong with a new name, or nothing.
export function outputFile(name, { open = conversation, valid = () => undefined } = {}) {
  // Offers are numbered from the last name the person typed themselves, so a
  // second one for work.json is work_3.json and not work_2_2.json.
  let replace = false, own = name;

  // Asks about a name that is taken until the person gives a free one, agrees
  // to replace the file, or says no. Run once before the long work, so that
  // nobody sits through a scan to learn the name was no good.
  async function settle() {
    if (replace || !await taken(name)) return;
    const talk = open();
    try {
      do {
        const answer = await talk.ask(`replace ${shown(name)}? [y]es, [n]o, [r]ename: `);
        const choice = answer?.[0]?.toLowerCase();
        if (answer === null || choice === 'n') throw new Error('Nothing was saved.');
        if (choice === 'y') replace = true;
        else if (choice === 'r') {
          for (let problem; ;) {
            const offer = await spare(own);
            const next = await talk.ask(`${problem ? `${problem} ` : ''}new name: `, { offer });
            if (next === null) throw new Error('Nothing was saved.');
            if (!next) break;
            if (problem = valid(next)) continue;
            if (next !== offer) own = next;
            name = next;
            break;
          }
        }
      } while (!replace && await taken(name));
    } finally { talk.close(); }
  }

  // Saves, and answers the name saved under. However the name came to be taken
  // since it was last settled, the person is asked again and the save retried.
  async function save(content) {
    for (;;) {
      try {
        await writePrivate(resolve(name), content, { overwrite: replace });
        return name;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await settle();
      }
    }
  }

  return { settle, save };
}
