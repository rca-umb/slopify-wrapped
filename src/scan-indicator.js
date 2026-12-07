import { writeSync } from 'node:fs';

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

// The logo badge (share-card.js): a lime disc on a 76-unit square holding a dark
// robot head with an antenna, a round left eye, a right eye that is round or
// winking (a bar), and a smile. Each point is classified as off the disc, lime or dark.
const LIME = [0xcd, 0xec, 0x74], DARK = [0x1f, 0x1f, 0x1f];
const inCircle = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
function inRoundRect(x, y, left, top, width, height, r) {
  if (x < left || x > left + width || y < top || y > top + height) return false;
  const dx = Math.max(left + r - x, 0, x - (left + width - r)), dy = Math.max(top + r - y, 0, y - (top + height - r));
  return dx * dx + dy * dy <= r * r;
}
// The smile is the quadratic M29 49 q9 8 18 0, stroked 3.6 wide with round caps.
const SMILE = Array.from({ length: 33 }, (_, i) => {
  const t = i / 32;
  return [(1 - t) ** 2 * 29 + 2 * t * (1 - t) * 38 + t * t * 47, (1 - t) ** 2 * 49 + 2 * t * (1 - t) * 57 + t * t * 49];
});
function nearSmile(x, y) {
  for (let i = 1; i < SMILE.length; i++) {
    const [ax, ay] = SMILE[i - 1], [bx, by] = SMILE[i];
    const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
    if ((x - ax - t * (bx - ax)) ** 2 + (y - ay - t * (by - ay)) ** 2 <= 1.8 * 1.8) return true;
  }
  return false;
}
function shade(x, y, winking) {
  if (!inCircle(x, y, 38, 38, 38)) return null;
  const eye = inCircle(x, y, 30, 40, 5) || (winking ? inRoundRect(x, y, 40, 38, 11, 4, 2) : inCircle(x, y, 46, 40, 5));
  if (eye || nearSmile(x, y)) return LIME;
  const head = inRoundRect(x, y, 18, 26, 40, 34, 11) || inRoundRect(x, y, 36, 17, 4, 10, 0) || inCircle(x, y, 38, 17, 4);
  return head ? DARK : LIME;
}

// The badge as a size×size grid of pixels, each null (off the disc) or { rgb, lit }.
// Edges inside the disc are anti-aliased by supersampling; the disc's own edge is
// kept sharp, since the terminal's background colour is unknown. lit says whether
// the pixel is mostly lime, which is what a terminal without colour shows.
export function badgePixels(size, winking) {
  const samples = 6, step = 76 / size / samples;
  return Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_, column) => {
    let lime = 0, dark = 0;
    for (let sy = 0; sy < samples; sy++) {
      for (let sx = 0; sx < samples; sx++) {
        const colour = shade((column * samples + sx + 0.5) * step, (row * samples + sy + 0.5) * step, winking);
        if (colour === LIME) lime++; else if (colour === DARK) dark++;
      }
    }
    if (lime + dark < samples * samples / 2) return null;
    const mix = lime / (lime + dark);
    return { rgb: LIME.map((value, i) => Math.round(value * mix + DARK[i] * (1 - mix))), lit: lime >= dark };
  }));
}

// The nearest colour in the xterm 256-colour cube or grey ramp.
const LEVELS = [0, 95, 135, 175, 215, 255];
export function xterm256([r, g, b]) {
  const near = value => LEVELS.reduce((best, level, i) => Math.abs(level - value) < Math.abs(LEVELS[best] - value) ? i : best, 0);
  const [cr, cg, cb] = [r, g, b].map(near);
  const grey = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const distance = ([x, y, z]) => (x - r) ** 2 + (y - g) ** 2 + (z - b) ** 2;
  const cube = distance([LEVELS[cr], LEVELS[cg], LEVELS[cb]]), ramp = distance(Array(3).fill(8 + grey * 10));
  return cube <= ramp ? 16 + 36 * cr + 6 * cg + cb : 232 + grey;
}

// Two pixels per character cell with half blocks. colors is 'truecolor', '256'
// or null; without colour, lit pixels are drawn in the default foreground.
function badgeLines(size, winking, colors) {
  const pixels = badgePixels(size, winking);
  const code = (layer, pixel) => colors === 'truecolor' ? `${layer === 'fg' ? 38 : 48};2;${pixel.rgb.join(';')}`
    : `${layer === 'fg' ? 38 : 48};5;${xterm256(pixel.rgb)}`;
  const lines = [];
  for (let row = 0; row < size; row += 2) {
    let line = '', style = '';
    for (let column = 0; column < size; column++) {
      let top = pixels[row][column], bottom = pixels[row + 1][column];
      if (!colors) {
        top = top?.lit; bottom = bottom?.lit;
        line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
        continue;
      }
      let glyph = ' ', want = '0';
      if (top && bottom) {
        const same = top.rgb.join() === bottom.rgb.join();
        glyph = same ? '█' : '▀';
        want = same ? `0;${code('fg', top)}` : `0;${code('fg', top)};${code('bg', bottom)}`;
      } else if (top || bottom) {
        glyph = top ? '▀' : '▄';
        want = `0;${code('fg', top ?? bottom)}`;
      }
      if (want !== style && !(glyph === ' ' && style === '')) {
        line += `\x1b[${want}m`;
        style = want === '0' ? '' : want;
      }
      line += glyph;
    }
    lines.push(line + (style ? '\x1b[0m' : ''));
  }
  return lines;
}

export const BADGE = 24;
const cache = new Map();
export function badge(winking, colors, size = BADGE) {
  const key = `${size} ${winking} ${colors}`;
  if (!cache.has(key)) cache.set(key, badgeLines(size, winking, colors));
  return cache.get(key);
}

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
// The robot winks for the last 5 of every 25 frames: 2 s open, then 0.5 s shut.
const BLINK = 25, SHUT = 5;
const fit = (text, width) => text.length > width ? text.slice(0, Math.max(0, width - 1)) + (width > 0 ? '…' : '') : text;
const files = count => `${count.toLocaleString('en-US')} ${count === 1 ? 'file' : 'files'} read`;

// One frame: the badge with three lines of status beside it, or one line when
// the terminal is too narrow or short. No line reaches the last column.
// step is an agent's name, null while results are combined, or undefined before the first agent.
export function scanFrame({ tick = 0, step, count = 0, columns = 80, rows = 24, colors = null }) {
  const winking = tick % BLINK >= BLINK - SHUT;
  const paint = (code, text) => colors && text ? `\x1b[${code}m${text}\x1b[0m` : text;
  const doing = `${SPINNER[tick % SPINNER.length]} ${step ? `Checking ${step}` : step === null ? 'Adding it all up' : 'Looking for agent logs'}`;
  const width = columns - 1;
  if (width < BADGE + 3 + 24 || rows < BADGE / 2 + 2) {
    const face = `[●‿${winking ? '━' : '●'}]`;
    return [paint(colors === 'truecolor' ? `38;2;${LIME.join(';')}` : `38;5;${xterm256(LIME)}`, fit(face, width))
      + fit(` ${doing} · ${files(count)}`, width - face.length)];
  }
  const middle = Math.floor(BADGE / 4);
  const text = { [middle - 1]: paint('1', fit('Reading your coding-agent logs', width - BADGE - 3)),
    [middle]: fit(doing, width - BADGE - 3), [middle + 1]: paint('2', fit(files(count), width - BADGE - 3)) };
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
