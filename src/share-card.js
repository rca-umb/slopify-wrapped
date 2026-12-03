import { currency, dailyEstimate, number, percent } from './presentation.js';

// The poster uses only local type and SVG shapes. Every dynamic string enters a text node.
const ink = '#172323';
const paper = '#f4f2e6';
const lime = '#d7ff77';
const cobalt = '#3328bd';
const mono = 'IBM Plex Mono, DejaVu Sans Mono, Consolas, monospace';
const sans = 'Space Grotesk, Barlow, DejaVu Sans, Arial, sans-serif';

function escapeText(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function text(x, y, value, { size = 24, weight = 400, fill = ink, font = sans, spacing = 0, anchor = 'start' } = {}) {
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" fill="${fill}" font-family="${font}" font-weight="${weight}" font-size="${size}" letter-spacing="${spacing}">${escapeText(value)}</text>`;
}

function label(x, y, value, fill = ink) {
  return text(x, y, value, { font: mono, size: 20, weight: 700, fill, spacing: 1.5 });
}

function short(value, limit) {
  const chars = Array.from(String(value));
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, limit - 1).join('')}…`;
}

function wordmark(year) {
  return `<rect width="1000" height="1000" fill="${paper}"/>
    <rect width="1000" height="96" fill="${ink}"/>
    <g fill="${lime}" transform="translate(50 31) skewX(-14)">
      <rect x="0" y="13" width="9" height="18"/><rect x="13" y="3" width="9" height="28"/>
      <rect x="26" y="8" width="9" height="23"/><rect x="39" width="9" height="31"/>
    </g>
    ${text(119, 61, 'Slopify Wrapped', { size: 35, weight: 700, fill: paper })}
    ${text(950, 60, year, { font: mono, size: 29, anchor: 'end', fill: lime })}`;
}

// An offset stack of rings reads as a moving signal without an external illustration.
function rings() {
  const ellipses = Array.from({ length: 11 }, (_, index) =>
    `<ellipse cx="${index * 5}" cy="${-index * 2}" rx="110" ry="60"/>`);
  return `<g clip-path="url(#hero)"><g transform="translate(855 154) rotate(-32)" fill="none" stroke="${lime}" stroke-width="3">${ellipses.join('')}</g></g>`;
}

function hero(title, value, caption) {
  const width = 895;
  const size = Math.min(136, Math.floor(width / (Math.max(1, value.length) * 0.62)));
  return `<rect y="96" width="1000" height="375" fill="${cobalt}"/>
    ${rings()}
    ${label(50, 165, title, lime)}
    ${text(45, 351, value, { font: mono, fill: paper, weight: 700, size })}
    ${text(52, 419, caption, { fill: paper, size: 26 })}`;
}

function rankedColumn(x, width, title, rows, max) {
  const heading = label(x, 555, title);
  if (!rows.length) return `${heading}${text(x, 637, 'No recorded usage', { size: 23 })}`;
  const stripe = (left, top, length) => `<rect x="${left}" y="${top}" width="${length}" height="1" fill="${ink}" opacity=".25"/>`;
  return heading + rows.slice(0, max).map((row, i) => {
    const baseline = 634 + i * 69;
    const available = width - 60;
    // Monospace gives predictable fitting even when a provider uses an unusually long alias.
    const name = short(row.name, Math.floor(available / (18 * 0.62)));
    const size = Math.min(26, Math.floor(available / (Math.max(1, name.length) * 0.62)));
    return text(x, baseline, String(i + 1).padStart(2, '0'), { font: mono, size: 19, fill: cobalt, weight: 700 })
      + text(x + 46, baseline, name, { font: mono, size, weight: 700 }) + stripe(x, baseline + 21, width);
  }).join('');
}

function summaryPoster(s) {
  return hero('TOTAL TOKENS', number(s.totalTokens), '')
    + '<line x1="482" y1="520" x2="482" y2="945" stroke="#a5aaa1"/>'
    + rankedColumn(52, 397, 'TOP AGENTS', s.agents, 3)
    + rankedColumn(518, 428, 'TOP MODELS', s.models, 5);
}

function detailRow(y, title, value) {
  const safeValue = short(value, 58);
  const size = Math.min(40, Math.floor(885 / (Math.max(1, safeValue.length) * 0.62)));
  return label(52, y, title, cobalt) + text(50, y + 63, safeValue, { size, weight: 700, font: mono })
    + `<path d="M52 ${y + 98}h895" fill="none" stroke="${ink}" opacity=".25"/>`;
}

function expensivePoster(s) {
  const { day, coverage } = dailyEstimate(s);
  const known = s.pricing?.pricedEvents > 0;
  return hero('HIGHEST KNOWN DAILY ESTIMATE', day ? currency(day.usd) : 'Unavailable', day ? `${day.date} at API prices` : 'Daily API-price estimate unavailable')
    + detailRow(562, 'YEAR AT API PRICES', known ? currency(s.pricing.knownUsd) : 'Unavailable')
    + detailRow(775, 'PRICING COVERAGE', coverage);
}

function weekendPoster(s) {
  return hero('WEEKEND WARRIOR', s.totalTokens ? percent(s.weekendTokens, s.totalTokens) : 'Unavailable', 'Share of recorded tokens used on Saturday and Sunday')
    + detailRow(562, 'WEEKEND / WEEKDAY TOKENS', `${number(s.weekendTokens)} / ${number(s.weekdayTokens)}`)
    + detailRow(775, 'WEEKEND FAVORITE', s.weekendModel?.name ?? 'No recorded weekend usage');
}

function gratitudePoster(s) {
  const a = s.activity;
  return hero('GRATITUDE TAX', number(a?.gratitudeTurns ?? 0), 'Recorded thank-you turns')
    + detailRow(562, 'KNOWN API-PRICE ESTIMATE', a?.pricedGratitudeTurns ? currency(a.gratitudeUsd) : 'Unavailable')
    + detailRow(775, 'PRICING COVERAGE', `${number(a?.pricedGratitudeTurns ?? 0)} of ${number(a?.gratitudeTurns ?? 0)} recorded turns`);
}

function elapsedDays(days) {
  return `${number(days)} ${days === 1 ? 'day' : 'days'}`;
}

function earlyPoster(s) {
  const first = s.history?.earlyAdopter;
  const week = s.history?.launchWeek;
  return hero('EARLY ADOPTER', first ? elapsedDays(first.days) : 'Unavailable', 'From model launch to first recorded use')
    + detailRow(562, 'FIRST RECORDED USE', first ? `${first.model} / ${first.date}` : 'No eligible model history')
    + detailRow(775, 'LAUNCH WEEK / PREVIOUS WEEK', week ? `${number(week.tokens)} / ${number(week.priorWeekTokens)} tokens` : 'No eligible launch-week comparison')
    + (week ? text(52, 924, `Across all models around the launch of ${short(week.model, 25)}`, { size: 23 }) : '');
}

function legacyPoster(s) {
  const last = s.history?.legacyModel;
  return hero('THE ONE YOU KEPT', last ? elapsedDays(last.days) : 'Unavailable', 'Recorded use after a successor launched')
    + detailRow(562, 'MODEL STILL IN USE', last ? `${last.model} / ${last.date}` : 'No eligible model history')
    + detailRow(775, 'SUCCESSOR', last?.successor ?? 'Unavailable');
}

const templates = new Map([['summary', summaryPoster], ['expensive-day', expensivePoster],
  ['weekend', weekendPoster], ['gratitude', gratitudePoster], ['early-adopter', earlyPoster],
  ['legacy-model', legacyPoster]]);
export const CARD_KINDS = [...templates.keys()];

export function renderShareCard(summary, card = 'summary') {
  const template = templates.get(card);
  if (!template) throw new Error(`Unknown card. Choose ${CARD_KINDS.join(', ')}.`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000" viewBox="0 0 1000 1000" role="img" aria-labelledby="card-title">
  <title id="card-title">Slopify Wrapped ${escapeText(summary.year)} / ${escapeText(card)}</title>
  <defs><clipPath id="hero"><rect y="96" width="1000" height="152"/></clipPath></defs>
  ${wordmark(summary.year)}
  ${template(summary)}
  <rect y="976" width="1000" height="24" fill="${ink}"/>
</svg>\n`;
}
