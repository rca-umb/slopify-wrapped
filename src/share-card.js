import { buildStory } from './story.js';

// One 1080×1920 poster per screen, drawn with local type and SVG shapes only.
// The page shows these same posters and turns them into PNGs for sharing, so a
// saved image is exactly what was on screen. Every dynamic string enters a text
// node or an escaped attribute.
const W = 1080;
const H = 1920;
const EDGE = 84;
const WIDE = W - EDGE * 2;
const MID = W / 2;
const FLOOR = 1700;
const sans = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

export const ground = '#1f1f1f';
const white = '#ffffff';
// Display type is a heavy system face pulled wide, standing in for an extended grotesque.
const DISPLAY = 1.2;
const LABEL = 1.12;

// A heat field is a blurred brightness map coloured through one of these ramps,
// darkest first. Each starts on the card's ground, so a field fades into the card.
const RAMPS = {
  green: [ground, '#23261d', '#2f3a20', '#4f5f28', '#787331', '#d9705c', '#e57a92', '#a586f0', '#a3b1ff', '#c9ecff', '#7fdbe3', '#47c2c6'],
  red: [ground, '#261e1e', '#3d2827', '#6e3b3a', '#a84c4a', '#c8604f', '#24c489', '#3aa9c9', '#4f8af4', '#74affb', '#b9f4ff', '#bcc6ff'],
  purple: [ground, '#211f2d', '#2c2850', '#40348e', '#5745c4', '#7f9cf2', '#8ab8f6', '#5f8426', '#7fa650', '#b4dccf', '#d7f6f4', '#f6c96f'],
};
// One accent carries all the type on a poster; ramp and scene pick its heat.
export const THEMES = {
  lime: { accent: '#cdec74', ramp: 'green', scene: 'corner' },
  teal: { accent: '#4dc4c9', ramp: 'green', scene: 'swirl' },
  coral: { accent: '#f8918a', ramp: 'red', scene: 'sweep' },
  mint: { accent: '#aef2f5', ramp: 'red', scene: 'corner' },
  periwinkle: { accent: '#a1a0f6', ramp: 'purple', scene: 'swirl' },
  amber: { accent: '#fcc569', ramp: 'purple', scene: 'sweep' },
};

// Where the heat sits. Each blob is [falloff, cx, cy, rx, ry, turn, strength].
const SCENES = {
  corner: [['soft', 40, 30, 600, 350, 22, 1], ['soft', 470, -30, 340, 220, -14, 0.85], ['soft', 130, 330, 250, 130, 38, 0.7]],
  sweep: [['soft', 560, 40, 980, 190, -17, 1], ['soft', 860, 300, 620, 80, -17, 0.8], ['soft', 150, -20, 520, 140, -17, 0.85]],
  swirl: [['ripple', 800, 150, 620, 360, -20, 1], ['soft', 770, 170, 190, 100, -20, 0.7]],
  echo: [['soft', 1010, 1500, 430, 74, -32, 0.95], ['soft', 1100, 1610, 400, 64, -32, 0.9], ['soft', 930, 1400, 300, 56, -32, 0.7]],
  band: [['ripple', 540, 300, 920, 540, -10, 0.78], ['soft', 170, 110, 540, 330, 18, 0.5], ['soft', 930, 560, 520, 290, -24, 0.45]],
};
const DRIFT = [[70, 44, 1.14, 17], [-56, 62, 1.2, 23], [48, -52, 1.1, 19], [-64, -34, 1.16, 29]];

function escapeText(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const escapeAttribute = value => escapeText(value).replace(/"/g, '&quot;');

function short(value, limit) {
  const chars = Array.from(String(value));
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, Math.max(1, limit - 1)).join('')}…`;
}

// Without a layout engine, size type from a guess at its width in ems. The guesses are
// generous for heavy system faces, so a long label shrinks rather than runs off the poster.
const span = value => Array.from(String(value)).reduce((ems, char) => ems
  + (/[WM@%—]/.test(char) ? 1.04 : /[mw]/.test(char) ? 0.92 : /[A-Z#&$]/.test(char) ? 0.76 : /[\d–]/.test(char) ? 0.68
    : /[ .,:;'’!|ijl·]/.test(char) ? 0.32 : /[ -~]/.test(char) ? 0.6 : 1.04), 0);
const fit = (value, width, max, stretch = 1) => Math.min(max, Math.floor(width / (Math.max(0.6, span(value)) * stretch)));

// wide stretches the face sideways, lean slants it, and soft rounds its corners with a matching outline.
function text(x, y, value, { size = 40, weight = 700, fill, spacing = 0, anchor = 'start', opacity = 1, wide = 1, lean = 0, soft = 0, extra = '' } = {}) {
  const at = `${Math.round(x)} ${Math.round(y)}`;
  const place = wide === 1 && !lean ? `x="${Math.round(x)}" y="${Math.round(y)}"` : `transform="translate(${at})${lean ? ` skewX(${-lean})` : ''} scale(${wide} 1)"`;
  const outline = soft ? ` stroke="${fill}" stroke-width="${(size * soft).toFixed(1)}" stroke-linejoin="round"` : '';
  return `<text ${place} text-anchor="${anchor}" fill="${fill}"${outline} font-family="${sans}" font-weight="${weight}" font-size="${size}" letter-spacing="${Math.round(spacing * 10) / 10}"${opacity < 1 ? ` opacity="${opacity}"` : ''}${extra}>${escapeText(value)}</text>`;
}
const display = (x, y, value, options) => text(x, y, value, { weight: 900, wide: DISPLAY, soft: 0.03, ...options });
const label = (x, y, value, options) => text(x, y, value, { weight: 800, wide: LABEL, ...options });

function wrap(value, limit, cut = limit) {
  const rows = [];
  for (const word of String(value).split(/\s+/).filter(Boolean)) {
    const last = rows.at(-1);
    if (last !== undefined && Array.from(`${last} ${word}`).length <= limit) rows[rows.length - 1] = `${last} ${word}`;
    else rows.push(short(word, cut));
  }
  return rows;
}

// Centred type reads best in rows of similar length: narrow the measure while the row count holds.
function balance(value, limit) {
  let rows = wrap(value, limit);
  for (let narrow = limit - 1; narrow > 8; narrow--) {
    const next = wrap(value, narrow, limit);
    if (next.length > rows.length) break;
    rows = next;
  }
  return rows;
}

// The page animates a number up to its final value; the poster already holds it.
function counted(count, final) {
  if (!count) return '';
  const { value, prefix = '', suffix = '', decimals = 0, compact = false } = count;
  return ` data-count="${Number(value)}" data-prefix="${escapeAttribute(prefix)}" data-suffix="${escapeAttribute(suffix)}" data-decimals="${Number(decimals)}"${compact ? ' data-compact="1"' : ''} data-final="${escapeAttribute(final)}"`;
}

const rise = (index, body) => `<g class="rise" style="--i:${index}">${body}</g>`;
const rule = (y, color, opacity = 0.5) => `<path d="M${EDGE} ${y}h${WIDE}" stroke="${color}" stroke-width="2" opacity="${opacity}"/>`;

export function artDefs(id) {
  const stops = values => values.map(([offset, opacity]) => `<stop offset="${offset}" stop-color="#fff" stop-opacity="${opacity}"/>`).join('');
  return `<defs>
    <radialGradient id="soft-${id}">${stops([[0, 1], [0.4, 0.7], [0.72, 0.3], [1, 0]])}</radialGradient>
    <radialGradient id="ripple-${id}">${stops([[0, 0.5], [0.16, 1], [0.32, 0.45], [0.5, 0.92], [0.68, 0.34], [0.84, 0.5], [1, 0]])}</radialGradient>
    <filter id="grain-${id}" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
      <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="26"/>
      <feColorMatrix values="1 0 0 0 0  1 0 0 0 0  1 0 0 0 0  1 0 0 0 0"/>
      <feComponentTransfer><feFuncR type="discrete" tableValues="0 1"/><feFuncG type="discrete" tableValues="0 1"/><feFuncB type="discrete" tableValues="0 1"/><feFuncA type="table" tableValues="0.26 0 0.26"/></feComponentTransfer>
    </filter>
  </defs>`;
}

// The box a field's blobs can cover, at rest and at the far end of their drift, as [left, top, right, bottom].
// A blob moves and grows in its own turned frame, so it sweeps between its two end boxes.
export function reach(blobs) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  blobs.forEach(([, cx, cy, rx, ry, turn], i) => {
    const [dx, dy, grow] = DRIFT[i % DRIFT.length];
    const cos = Math.cos(turn * Math.PI / 180);
    const sin = Math.sin(turn * Math.PI / 180);
    for (const [x, y, size] of [[cx, cy, 1], [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos, grow]]) {
      const across = Math.hypot(rx * size * cos, ry * size * sin);
      const down = Math.hypot(rx * size * sin, ry * size * cos);
      box[0] = Math.min(box[0], x - across);
      box[1] = Math.min(box[1], y - down);
      box[2] = Math.max(box[2], x + across);
      box[3] = Math.max(box[3], y + down);
    }
  });
  return box;
}

// Brightness in, colour out: the blur merges the blobs, the table bands them like contour lines.
// The filter is the costliest thing a page draws, and it is redrawn on every frame the blobs move,
// so it is worked out only over the blobs' reach and the box they are seen in, never the default
// tenth beyond. Four deviations of slack keep the blur's fade at the edge out of sight.
// The blobs drift on the page; a saved poster holds them where they are drawn here.
const BLUR = 22;
const SLACK = 4 * BLUR;
export function heatField(id, ramp, blobs, { inside = '', within = [-Infinity, -Infinity, Infinity, Infinity] } = {}) {
  const table = channel => RAMPS[ramp].map(hex => (parseInt(hex.slice(1 + channel * 2, 3 + channel * 2), 16) / 255).toFixed(3)).join(' ');
  const box = reach(blobs);
  const left = Math.floor(Math.max(box[0], within[0]) - SLACK);
  const top = Math.floor(Math.max(box[1], within[1]) - SLACK);
  const right = Math.ceil(Math.min(box[2], within[2]) + SLACK);
  const bottom = Math.ceil(Math.min(box[3], within[3]) + SLACK);
  const drawn = blobs.map(([falloff, cx, cy, rx, ry, turn, strength], i) => {
    const [dx, dy, grow, seconds] = DRIFT[i % DRIFT.length];
    return `<g transform="rotate(${turn} ${cx} ${cy})"><ellipse class="blob" style="--dx:${dx}px;--dy:${dy}px;--grow:${grow};--time:${seconds}s" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="url(#${falloff}-${id})" opacity="${strength}"/></g>`;
  }).join('');
  return `<filter id="heat-${id}" filterUnits="userSpaceOnUse" x="${left}" y="${top}" width="${right - left}" height="${bottom - top}" color-interpolation-filters="sRGB">
      <feGaussianBlur stdDeviation="${BLUR}"/>
      <feColorMatrix values="0 0 0 1 0  0 0 0 1 0  0 0 0 1 0  0 0 0 0 1"/>
      <feComponentTransfer><feFuncR type="table" tableValues="${table(0)}"/><feFuncG type="table" tableValues="${table(1)}"/><feFuncB type="table" tableValues="${table(2)}"/></feComponentTransfer>
    </filter>
  <g filter="url(#heat-${id})">${drawn}${inside}</g>`;
}
// A poster's heat shows only on the poster, and any glow drawn inside it stays within the blobs' reach.
const heat = (id, theme, scenes, inside) => heatField(id, theme.ramp, scenes.flatMap(scene => SCENES[scene]), { inside, within: [0, 0, W, H] });

// The mark: a winking robot on a disc of the accent, drawn on a 76-unit square.
export function badge(accent) {
  return `<circle cx="38" cy="38" r="38" fill="${accent}"/>`
    + `<path d="M36 17h4v10h-4z" fill="${ground}"/><circle cx="38" cy="17" r="4" fill="${ground}"/><rect x="18" y="26" width="40" height="34" rx="11" fill="${ground}"/>`
    + `<circle cx="30" cy="40" r="5" fill="${accent}"/><rect x="40" y="38" width="11" height="4" rx="2" fill="${accent}"/>`
    + `<path d="M29 49q9 8 18 0" fill="none" stroke="${accent}" stroke-width="3.6" stroke-linecap="round"/>`;
}

function frame(slide, theme, year, note, art) {
  const cy = H - 100;
  return `${artDefs(slide.id)}
  <rect width="${W}" height="${H}" fill="${ground}"/>
  ${art}
  <rect width="${W}" height="${H}" filter="url(#grain-${slide.id})"/>
  <g transform="translate(${EDGE} ${cy - 38})">${badge(theme.accent)}</g>
  ${label(W - EDGE, cy - 2, `SLOPIFY WRAPPED ${year}`, { size: 31, fill: theme.accent, anchor: 'end', spacing: 1 })}
  ${text(W - EDGE, cy + 36, note, { size: 25, weight: 500, fill: theme.accent, anchor: 'end', opacity: 0.7 })}`;
}

function paragraph(value, theme, y, size = 46) {
  const rows = balance(value ?? '', Math.floor(WIDE * 0.94 / (size * 0.6 * LABEL)));
  return { height: rows.length * size * 1.28, svg: rows.map((row, i) =>
    label(MID, y + i * size * 1.28, row, { size, weight: 700, fill: theme.accent, anchor: 'middle' })).join('') };
}

// A stat as the summary card sets it: a quiet caption over a loud value.
function stat(x, y, width, row, theme, { size = 54, anchor = 'start' } = {}) {
  const caption = short(row.label, 44);
  const value = short(row.value, 40);
  return text(x, y, caption, { size: fit(caption, width, 32, 0.9), weight: 500, fill: theme.accent, anchor, opacity: 0.8 })
    + label(x, y + size * 1.14, value, { size: fit(value, width, size, LABEL), fill: theme.accent, anchor });
}

function facts(rows, theme, index) {
  const step = 150;
  const top = FLOOR - rows.length * step;
  return rows.map((row, i) => rise(index + i, rule(top + i * step, theme.accent) + stat(EDGE, top + i * step + 54, WIDE, row, theme))).join('')
    + (rows.length ? rise(index + rows.length - 1, rule(FLOOR, theme.accent)) : '');
}

function heroPoster(slide, theme) {
  const rows = (slide.facts ?? []).slice(0, 3);
  const value = short(slide.hero.text, 16);
  const size = fit(value, WIDE * 0.92, 236, DISPLAY);
  const { height } = paragraph(slide.lines, theme, 0);
  // Eyebrow, number and sentence sit as one block, centred in the room left under the heat.
  const room = (rows.length ? FLOOR - rows.length * 150 : FLOOR + 40) - 470;
  const top = 470 + Math.max(40, (room - (120 + size * 0.74 + 96 + height)) / 2);
  const baseline = top + 120 + size * 0.74;
  const eyebrow = short(slide.eyebrow, 40);
  return {
    art: heat(slide.id, theme, [theme.scene, ...(rows.length < 2 ? ['echo'] : [])]),
    body: rise(0, label(MID, top + 40, eyebrow, { size: fit(eyebrow, WIDE, 46, LABEL), weight: 700, fill: theme.accent, anchor: 'middle' }))
      + rise(1, display(MID, baseline, value, { size, fill: theme.accent, anchor: 'middle', spacing: -size * 0.015, extra: counted(slide.hero.count, value) }))
      + rise(2, paragraph(slide.lines, theme, baseline + 96).svg) + facts(rows, theme, 3),
  };
}

function ranks(rows, theme, top, index) {
  const step = Math.min(140, Math.floor((FLOOR - top) / Math.max(1, rows.length)));
  return rise(index, rule(top, theme.accent)) + rows.map((row, i) => {
    const y = top + i * step;
    const value = short(row.value, 18);
    const name = short(row.name, 30);
    const room = WIDE - 100 - span(value) * 30;
    const width = Math.max(14, Math.round(WIDE * Math.min(1, Math.max(0, row.share))));
    return rise(index + i, text(EDGE, y + step * 0.62, String(i + 1), { size: 34, weight: 500, fill: theme.accent })
      + label(EDGE + 58, y + step * 0.64, name, { size: fit(name, room, 48, LABEL), fill: i ? theme.accent : white })
      + text(W - EDGE, y + step * 0.62, value, { size: 34, weight: 500, fill: theme.accent, anchor: 'end' })
      + rule(y + step, theme.accent, 0.4)
      + `<rect class="bar" x="${EDGE}" y="${y + step - 4}" width="${width}" height="8" rx="4" fill="${i ? theme.accent : white}"/>`);
  }).join('');
}

function rankPoster(slide, theme) {
  const headline = short(slide.headline, 28);
  const size = fit(headline, WIDE * 0.96, 150, DISPLAY);
  const baseline = 610 + size * 0.74;
  const body = paragraph(slide.lines, theme, baseline + 80, 40);
  const eyebrow = short(slide.eyebrow, 40);
  return {
    art: heat(slide.id, theme, [theme.scene]),
    body: rise(0, label(MID, 540, eyebrow, { size: fit(eyebrow, WIDE, 46, LABEL), weight: 700, fill: theme.accent, anchor: 'middle' }))
      + rise(1, display(MID, baseline, headline, { size, fill: theme.accent, anchor: 'middle', spacing: -size * 0.015, extra: counted(slide.count, headline) }))
      + rise(2, body.svg) + ranks(slide.ranks ?? [], theme, Math.max(980, Math.round(baseline + 80 + body.height + 30)), 3),
  };
}

// The year as the campaign sets it: dark, heavy and leaning, with the contours hugging its letters.
export function stamp(value, y, size, x = MID) {
  const shape = fill => display(x, y, value, { size, fill, anchor: 'middle', lean: 12, spacing: -size * 0.03 });
  return { glow: shape(white), mark: shape(ground) };
}

function titlePoster(slide, theme) {
  const year = stamp(slide.hero.text, 550, 290);
  const body = paragraph(slide.lines, theme, 1130);
  const rows = (slide.facts ?? []).slice(0, 3);
  const column = WIDE / Math.max(1, rows.length);
  return {
    art: heat(slide.id, theme, ['band'], year.glow),
    body: rise(0, year.mark)
      + rise(1, display(MID, 1010, slide.eyebrow, { size: fit(slide.eyebrow, WIDE, 78, DISPLAY), fill: theme.accent, anchor: 'middle' }))
      + rise(2, body.svg)
      + (rows.length ? rise(3, rule(1440, theme.accent) + rule(FLOOR, theme.accent)) : '')
      + rows.map((row, i) => rise(3 + i, stat(EDGE + column * (i + 0.5), 1520, column - 24, row, theme, { size: 84, anchor: 'middle' }))).join(''),
  };
}

function summaryPoster(slide, theme, year) {
  const stamped = stamp(year, 490, 290);
  const column = (x, width, { label: caption, rows }, index) => rise(index, text(x, 960, caption, { size: 30, weight: 500, fill: theme.accent, opacity: 0.8 })
    + (rows.length ? rows.map((row, i) => {
      const name = short(row, 22);
      return text(x, 1036 + i * 66, String(i + 1), { size: 34, weight: 500, fill: theme.accent })
        + label(x + 42, 1036 + i * 66, name, { size: fit(name, width - 42, 40, LABEL), fill: theme.accent });
    }).join('') : label(x, 1036, 'No recorded usage', { size: 30, fill: theme.accent })));
  const total = slide.hero.text;
  return {
    art: heat(slide.id, theme, ['band'], stamped.glow),
    body: rise(0, stamped.mark)
      + column(EDGE, 420, slide.columns[0], 1) + column(EDGE + 456, 456, slide.columns[1], 2)
      + rise(3, rule(1430, theme.accent)
        + text(EDGE, 1500, slide.lines, { size: 30, weight: 500, fill: theme.accent, opacity: 0.8 })
        + display(EDGE, 1622, total, { size: fit(total, WIDE, 120, DISPLAY), fill: theme.accent })),
  };
}

const layouts = { title: titlePoster, hero: heroPoster, rank: rankPoster, summary: summaryPoster };

export function renderSlide(slide, { year, note = 'slopifywrapped.dev' } = {}) {
  const theme = THEMES[slide.theme] ?? THEMES.lime;
  const { art, body } = layouts[slide.layout](slide, theme, year);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Slopify Wrapped ${escapeAttribute(year)} / ${escapeAttribute(slide.id)}">
  ${frame(slide, theme, year, note, art)}
  ${body}
</svg>\n`;
}

export const slideAccent = slide => (THEMES[slide.theme] ?? THEMES.lime).accent;

// Every screen the story can contain. A year without the data for one has no such card.
export const CARD_KINDS = ['summary', 'tokens', 'agents', 'models', 'cost', 'weekend', 'late-night',
  'polite', 'rude', 'early-adopter', 'legacy-model', 'tools', 'mcp', 'permissions', 'intro'];

export function renderShareCard(summary, card = 'summary', options = {}) {
  if (!CARD_KINDS.includes(card)) throw new Error(`Unknown card. Choose ${CARD_KINDS.join(', ')}.`);
  const slide = buildStory(summary).find(({ id }) => id === card);
  if (!slide) throw new Error(`No ${card} card: the logs for ${summary.year} have nothing to put on it.`);
  return renderSlide(slide, { year: summary.year, ...options });
}
