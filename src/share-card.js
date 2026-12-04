import { buildStory } from './story.js';

// One 1080×1920 poster per screen, drawn with local type and SVG shapes only.
// The page shows these same posters and turns them into PNGs for sharing, so a
// saved image is exactly what was on screen. Every dynamic string enters a text
// node or an escaped attribute.
const W = 1080;
const H = 1920;
const EDGE = 84;
const WIDE = W - EDGE * 2;
const sans = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const mono = "ui-monospace, 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', monospace";

const ink = '#172323';
const paper = '#f4f2e6';
const lime = '#d7ff77';
const cobalt = '#3328bd';
const coral = '#ff5a3c';
const pink = '#ff7ac3';
// bg and fg carry the poster; label is the accent for small type; pop is for shapes and bars.
const THEMES = {
  ink: { bg: ink, fg: paper, label: lime, pop: lime, shape: 'orbit' },
  cobalt: { bg: cobalt, fg: paper, label: lime, pop: lime, shape: 'rings' },
  lime: { bg: lime, fg: ink, label: cobalt, pop: cobalt, shape: 'burst' },
  pink: { bg: pink, fg: ink, label: cobalt, pop: paper, shape: 'dots' },
  coral: { bg: coral, fg: ink, label: '#3d0f6b', pop: paper, shape: 'blocks' },
  sun: { bg: '#ffd23f', fg: ink, label: cobalt, pop: coral, shape: 'burst' },
  paper: { bg: paper, fg: ink, label: cobalt, pop: coral, shape: 'rings' },
  violet: { bg: '#6b3df5', fg: paper, label: lime, pop: pink, shape: 'orbit' },
};

function escapeText(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const escapeAttribute = value => escapeText(value).replace(/"/g, '&quot;');

function short(value, limit) {
  const chars = Array.from(String(value));
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, Math.max(1, limit - 1)).join('')}…`;
}

// Without a layout engine, size type from its length. The ratios are generous
// for heavy system faces, so a long label shrinks rather than runs off the poster.
const fit = (value, width, max, ratio = 0.64) => Math.min(max, Math.floor(width / (Math.max(1, Array.from(String(value)).length) * ratio)));

function text(x, y, value, { size = 40, weight = 700, fill, font = sans, spacing = 0, anchor = 'start', opacity = 1, extra = '' } = {}) {
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" fill="${fill}" font-family="${font}" font-weight="${weight}" font-size="${size}" letter-spacing="${spacing}"${opacity < 1 ? ` opacity="${opacity}"` : ''}${extra}>${escapeText(value)}</text>`;
}

function wrap(value, limit) {
  const rows = [];
  for (const word of String(value).split(/\s+/).filter(Boolean)) {
    const last = rows.at(-1);
    if (last !== undefined && Array.from(`${last} ${word}`).length <= limit) rows[rows.length - 1] = `${last} ${word}`;
    else rows.push(short(word, limit));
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

// Each motif fits a 300-unit circle, so it can sit clear of the header and the type.
function motif(kind, color) {
  if (kind === 'rings') return `<g transform="rotate(-32)">${Array.from({ length: 11 }, (_, i) => `<ellipse cx="${i * 6 - 30}" cy="${-i * 3 + 15}" rx="118" ry="64"/>`).join('')}</g>`;
  if (kind === 'orbit') return [50, 85, 120, 150].map(r => `<circle r="${r}"/>`).join('') + `<circle cx="85" r="14" fill="${color}"/><circle cx="-85" cy="-85" r="9" fill="${color}"/>`;
  if (kind === 'burst') return Array.from({ length: 18 }, (_, i) => `<path d="M0 -62V-150" transform="rotate(${i * 20})" stroke-linecap="round"/>`).join('') + `<circle r="36" fill="${color}"/>`;
  if (kind === 'dots') {
    const dots = [];
    for (let row = 0; row < 6; row++) for (let column = 0; column < 6; column++) dots.push(`<circle cx="${column * 50 - 125}" cy="${row * 50 - 125}" r="${4 + (row + column) * 1.3}" fill="${color}" stroke="none"/>`);
    return dots.join('');
  }
  return [0, 1, 2, 3].map(i => `<rect x="${-105 + i * 20}" y="${-105 + i * 20}" width="${210 - i * 40}" height="${210 - i * 40}" rx="14" transform="rotate(${12 + i * 9})"/>`).join('');
}

function shapes(kind, color, roomy) {
  const place = (x, y, scale, opacity) => `<g transform="translate(${x} ${y}) scale(${scale})" opacity="${opacity}"><g class="deco" fill="none" stroke="${color}" stroke-width="${5 / scale}">${motif(kind, color)}</g></g>`;
  // A poster with little on it gets a second, larger echo of its motif.
  return place(890, 330, 1, 1) + (roomy ? place(800, 1330, 2.3, 0.4) : '');
}

function frame(slide, theme, year, note) {
  const bars = [[0, 13, 18], [13, 3, 28], [26, 8, 23], [39, 0, 31]].map(([x, y, height]) => `<rect x="${x}" y="${y}" width="9" height="${height}"/>`).join('');
  return `<rect width="${W}" height="${H}" fill="${theme.bg}"/>
  ${shapes(theme.shape, theme.pop, slide.layout === 'hero' && (slide.facts ?? []).length < 2)}
  <g fill="${theme.fg}" transform="translate(${EDGE} 92) skewX(-14) scale(1.25)">${bars}</g>
  ${text(EDGE + 78, 126, 'Slopify Wrapped', { size: 38, weight: 800, fill: theme.fg })}
  ${text(W - EDGE, 126, year, { font: mono, size: 34, anchor: 'end', fill: theme.fg })}
  ${text(EDGE, H - 70, note, { font: mono, size: 26, weight: 500, fill: theme.fg, opacity: 0.7 })}`;
}

function eyebrow(slide, theme, y) {
  const size = fit(slide.eyebrow, WIDE, 40, 0.68);
  return rise(0, text(EDGE, y, slide.eyebrow, { font: mono, size, weight: 700, fill: theme.label, spacing: 3 }));
}

function paragraph(slide, theme, y, index, size = 54) {
  const rows = wrap(slide.lines ?? '', Math.floor(WIDE / (size * 0.54)));
  return { height: rows.length * size * 1.3, svg: rise(index, rows.map((row, i) =>
    text(EDGE, y + i * size * 1.3, row, { size, weight: 600, fill: theme.fg })).join('')) };
}

function facts(slide, theme, index) {
  const rows = (slide.facts ?? []).slice(0, 3);
  const top = H - 150 - rows.length * 190;
  return rows.map((row, i) => {
    const y = top + i * 190;
    const value = short(row.value, 40);
    return rise(index + i, `<path d="M${EDGE} ${y}h${WIDE}" stroke="${theme.fg}" stroke-width="3" opacity=".3"/>`
      + text(EDGE, y + 60, short(row.label, 44), { font: mono, size: fit(short(row.label, 44), WIDE, 30, 0.66), weight: 700, fill: theme.label, spacing: 2 })
      + text(EDGE, y + 138, value, { size: fit(value, WIDE, 64, 0.6), weight: 800, fill: theme.fg }));
  }).join('');
}

function heroPoster(slide, theme) {
  const value = short(slide.hero.text, 16);
  const size = fit(value, WIDE, slide.id === 'intro' ? 400 : 320);
  const baseline = 560 + size * 0.82;
  const body = paragraph(slide, theme, baseline + 110, 2);
  return eyebrow(slide, theme, 500)
    + rise(1, text(EDGE - size * 0.04, baseline, value, { size, weight: 900, fill: theme.fg, spacing: -size * 0.02, extra: counted(slide.hero.count, value) }))
    + body.svg + facts(slide, theme, 3);
}

function bars(rows, theme, top, index) {
  const step = Math.min(176, Math.floor((H - 170 - top) / Math.max(1, rows.length)));
  return rows.map((row, i) => {
    const y = top + i * step;
    const value = short(row.value, 18);
    const room = WIDE - 96 - Array.from(value).length * 26;
    const name = short(row.name, 30);
    const width = Math.max(16, Math.round(WIDE * Math.min(1, Math.max(0, row.share))));
    return rise(index + i, text(EDGE, y, String(i + 1).padStart(2, '0'), { font: mono, size: 34, weight: 700, fill: theme.label })
      + text(EDGE + 80, y, name, { size: fit(name, room, 52, 0.58), weight: 800, fill: theme.fg })
      + text(W - EDGE, y, value, { font: mono, size: 38, weight: 700, fill: theme.fg, anchor: 'end' })
      + `<rect x="${EDGE}" y="${y + 32}" width="${WIDE}" height="16" rx="8" fill="${theme.fg}" opacity=".16"/>`
      + `<rect class="bar" x="${EDGE}" y="${y + 32}" width="${width}" height="16" rx="8" fill="${theme.label}"/>`);
  }).join('');
}

function rankPoster(slide, theme) {
  const headline = short(slide.headline, 28);
  const size = fit(headline, WIDE, 190, 0.6);
  const baseline = 560 + size * 0.86;
  const body = paragraph(slide, theme, baseline + 96, 2, 48);
  return eyebrow(slide, theme, 500)
    + rise(1, text(EDGE - size * 0.03, baseline, headline, { size, weight: 900, fill: theme.fg, spacing: -size * 0.02, extra: counted(slide.count, headline) }))
    + body.svg + bars(slide.ranks ?? [], theme, Math.max(1040, Math.round(baseline + 96 + body.height + 110)), 3);
}

function summaryPoster(slide, theme) {
  const value = slide.hero.text;
  const size = fit(value, WIDE, 240);
  const baseline = 560 + size * 0.82;
  const column = (x, width, { label, rows }, index) => rise(index, text(x, 960, label, { font: mono, size: 30, weight: 700, fill: theme.label, spacing: 2 })
    + (rows.length ? rows.map((row, i) => {
      const name = short(row, 22);
      const y = 1070 + i * 138;
      return text(x, y, String(i + 1).padStart(2, '0'), { font: mono, size: 26, weight: 700, fill: theme.label })
        + text(x, y + 56, name, { size: fit(name, width, 46, 0.58), weight: 800, fill: theme.fg })
        + `<path d="M${x} ${y + 84}h${width}" stroke="${theme.fg}" stroke-width="2" opacity=".3"/>`;
    }).join('') : text(x, 1070, 'No recorded usage', { size: 34, weight: 600, fill: theme.fg })));
  return eyebrow(slide, theme, 500)
    + rise(1, text(EDGE - size * 0.04, baseline, value, { size, weight: 900, fill: theme.fg, spacing: -size * 0.02 })
      + text(EDGE, baseline + 84, slide.lines, { size: 54, weight: 600, fill: theme.fg }))
    + column(EDGE, 400, slide.columns[0], 2) + column(EDGE + 456, 456, slide.columns[1], 3);
}

const layouts = { hero: heroPoster, rank: rankPoster, summary: summaryPoster };

export function renderSlide(slide, { year, note = 'made offline from local logs' } = {}) {
  const theme = THEMES[slide.theme] ?? THEMES.ink;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Slopify Wrapped ${escapeAttribute(year)} / ${escapeAttribute(slide.id)}">
  ${frame(slide, theme, year, note)}
  ${layouts[slide.layout](slide, theme)}
</svg>\n`;
}

export const slideColors = slide => THEMES[slide.theme] ?? THEMES.ink;

// Every screen the story can contain. A year without the data for one has no such card.
export const CARD_KINDS = ['summary', 'tokens', 'agents', 'models', 'cost', 'expensive-day', 'weekend', 'late-night',
  'polite', 'rude', 'early-adopter', 'legacy-model', 'tools', 'mcp', 'permissions', 'intro'];

export function renderShareCard(summary, card = 'summary', options = {}) {
  if (!CARD_KINDS.includes(card)) throw new Error(`Unknown card. Choose ${CARD_KINDS.join(', ')}.`);
  const slide = buildStory(summary).find(({ id }) => id === card);
  if (!slide) throw new Error(`No ${card} card: the logs for ${summary.year} have nothing to put on it.`);
  return renderSlide(slide, { year: summary.year, ...options });
}
