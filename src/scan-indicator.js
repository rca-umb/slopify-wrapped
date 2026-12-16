import { writeSync } from 'node:fs';
import { WriteStream } from 'node:tty';

// The scan indicator's drawing, shared by the CLI and the worker thread that
// animates it. Nothing here reads logs or knows about agents.

// The two threads share one Int32Array. The CLI writes the step (an index into
// the worker's labels, LOOKING or ADDING), the file count and the terminal size;
// the worker writes the height of the frame on screen. state is a lock: the
// worker holds DRAWING while it writes, and once the CLI sets STOPPED the
// worker writes nothing more.
export const SLOT = { state: 0, step: 1, files: 2, columns: 3, rows: 4, height: 5 };
export const SLOTS = 6;
export const RUNNING = 0, DRAWING = 1, STOPPED = 2;
export const LOOKING = -1, ADDING = -2;
export const FRAME_MS = 100;
// Back to the first column of a frame of this many lines.
export const back = height => height > 1 ? `\x1b[${height - 1}A\r` : '\r';

// The logo badge (share-card.js) as pixel art, two pixels to a character cell:
// a lime disc holding a dark robot head with an antenna, two eyes and a smile.
// '#' is lime, 'o' is dark and '.' is off the disc.
const OPEN = [
  '.........#######.........',
  '......#############......',
  '.....###############.....',
  '....#######ooo#######....',
  '...########ooo########...',
  '..#########ooo#########..',
  '.###########o###########.',
  '.###########o###########.',
  '.#######ooooooooo#######.',
  '#######ooooooooooo#######',
  '######ooooooooooooo######',
  '######oo###ooo###oo######',
  '######oo###ooo###oo######',
  '######oo###ooo###oo######',
  '######ooooooooooooo######',
  '.#####ooooooooooooo#####.',
  '.#####ooo#ooooo#ooo#####.',
  '.#####oooo#####oooo#####.',
  '..#####ooooooooooo#####..',
  '...#####ooooooooo#####...',
  '....#################....',
  '.....###############.....',
  '......#############......',
  '.........#######.........',
];
// The right eye winks by closing to a bar.
const WINK = OPEN.map((row, y) => y === 11 || y === 13 ? row.slice(0, 14) + 'ooo' + row.slice(17) : row);
const BADGE_COLUMNS = OPEN[0].length, BADGE_ROWS = OPEN.length / 2;
const badgePixels = winking => winking ? WINK : OPEN;
const INK = { truecolor: { '#': '2;205;236;116', o: '2;31;31;31' }, 256: { '#': '5;192', o: '5;234' } };

// One line per two rows of pixels. colors is 'truecolor', '256' or null.
// Some terminals leave a gap above each line of text that block characters do
// not reach but the background colour fills. So a cell of one colour is a
// space on that background, and a cell of two is a lower half block with the
// upper pixel as its background; reverse video stands in where the lower
// pixel is the terminal's own background, which has no colour code.
// Without colour, lime pixels are block characters in the default foreground.
function badgeLines(winking, colors) {
  const pixels = badgePixels(winking), ink = INK[colors], lines = [];
  for (let row = 0; row < OPEN.length; row += 2) {
    let line = '', style = '0';
    for (let column = 0; column < BADGE_COLUMNS; column++) {
      const top = pixels[row][column], bottom = pixels[row + 1][column];
      if (!colors) {
        line += top === '#' ? bottom === '#' ? '█' : '▀' : bottom === '#' ? '▄' : ' ';
        continue;
      }
      const want = top === bottom ? top === '.' ? '0' : `0;48;${ink[top]}`
        : top === '.' ? `0;38;${ink[bottom]}`
        : bottom === '.' ? `0;7;38;${ink[top]}` : `0;48;${ink[top]};38;${ink[bottom]}`;
      if (want !== style) line += `\x1b[${style = want}m`;
      line += top === bottom ? ' ' : '▄';
    }
    lines.push(line + (style === '0' ? '' : '\x1b[0m'));
  }
  return lines;
}

const cache = new Map();
function badge(winking, colors) {
  const key = `${winking} ${colors}`;
  if (!cache.has(key)) cache.set(key, badgeLines(winking, colors));
  return cache.get(key);
}

// plain is for a terminal with no fallback font, where braille and the face's
// characters come out as empty boxes: Windows' older console window.
const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏', PLAIN_SPINNER = '|/-\\';
// The robot winks for the last 5 of every 25 frames: 2 s open, then 0.5 s shut.
const BLINK = 25, SHUT = 5;
const fit = (text, width) => text.length > width ? text.slice(0, Math.max(0, width - 1)) + (width > 0 ? '…' : '') : text;
const files = count => `${count.toLocaleString('en-US')} ${count === 1 ? 'file' : 'files'} read`;

// One frame: the badge with three lines of status beside it, or one line when
// the terminal is too narrow or short. No line reaches the last column.
// step is an agent's name, null while results are combined, or undefined before the first agent.
export function scanFrame({ tick = 0, step, count = 0, columns = 80, rows = 24, colors = null, plain = false }) {
  const winking = tick % BLINK >= BLINK - SHUT;
  const paint = (code, text) => colors && text ? `\x1b[${code}m${text}\x1b[0m` : text;
  const spinner = plain ? PLAIN_SPINNER : SPINNER;
  const doing = `${spinner[tick % spinner.length]} ${step ? `Checking ${step}` : step === null ? 'Adding it all up' : 'Looking for agent logs'}`;
  const width = columns - 1;
  if (width < BADGE_COLUMNS + 3 + 24 || rows < BADGE_ROWS + 2) {
    const face = plain ? `[o_${winking ? '-' : 'o'}]` : `[●‿${winking ? '━' : '●'}]`;
    return [paint(`38;${INK[colors]?.['#']}`, fit(face, width))
      + fit(` ${doing} · ${files(count)}`, width - face.length)];
  }
  const middle = Math.floor(BADGE_ROWS / 2);
  const text = { [middle - 1]: paint('1', fit('Reading your coding-agent logs', width - BADGE_COLUMNS - 3)),
    [middle]: fit(doing, width - BADGE_COLUMNS - 3), [middle + 1]: paint('2', fit(files(count), width - BADGE_COLUMNS - 3)) };
  return badge(winking, colors).map((line, i) => text[i] === undefined ? line : `${line}   ${text[i]}`);
}

// Writes text to a file descriptor in full. A non-blocking terminal can refuse
// with EAGAIN: with skip, nothing is written and false is returned; a frame
// already started, or one that must not be skipped, is retried until written.
const pause = new Int32Array(new SharedArrayBuffer(4));
export function writeAll(fd, text, { skip = false } = {}) {
  const bytes = Buffer.from(text);
  let written = 0, tries = 0;
  while (written < bytes.length) {
    try { written += writeSync(fd, bytes, written); }
    catch (error) {
      if (error.code !== 'EAGAIN') throw error;
      if (skip && written === 0) return false;
      if (++tries > 200) throw error;
      Atomics.wait(pause, 0, 0, 5);
    }
  }
  return true;
}

// Returns the function that draws a frame on a terminal's file descriptor; it
// answers false for a frame it skipped. Bytes written to a Windows console's
// descriptor are read in the console's own code page, not as UTF-8, so every
// block character comes out as some other glyph. A tty stream goes through the
// console's Unicode call instead, and like every terminal write in Node it has
// written the text when it returns.
export function frameWriter(fd, { platform = process.platform, Stream = WriteStream } = {}) {
  if (platform === 'win32') {
    try {
      const stream = new Stream(fd);
      stream.on('error', () => {});
      return text => { stream.write(text); return true; };
    } catch { /* Not a console after all: its bytes are read as they are. */ }
  }
  return text => writeAll(fd, text, { skip: true });
}
