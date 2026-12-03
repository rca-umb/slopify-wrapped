import { applyPrivacy, dateParts, SECRET_MODEL, total } from './core.js';
import { findModel, MODELS } from './model-catalog.js';

const dayNumber = date => Date.parse(date + 'T00:00:00Z') / 86_400_000;
const releases = MODELS.filter(model => model.released).sort((a, b) =>
  a.released.localeCompare(b.released) || a.id.localeCompare(b.id));
const nextRelease = new Map(releases.map(model => [model.id, releases.find(other =>
  other.family === model.family && other.released > model.released)]));

function weekTotal(days, start) {
  let sum = 0;
  for (let day = start; day < start + 7; day++) sum += days.get(day) ?? 0;
  return sum;
}

export function summarizeModelHistory(events, { timezone = 'UTC', year, privacy = {} } = {}) {
  const first = new Map();
  const lastInYear = new Map();
  const usedInLaunchWeek = new Set();
  const days = new Map();
  const hidden = new Set(applyPrivacy(MODELS.map(({ id }) => ({ id, model: id })), privacy)
    .filter(item => item.model === SECRET_MODEL).map(item => item.id));

  for (const event of events) {
    const size = total(event.tokens);
    if (!size) continue;
    const { date, year: eventYear } = dateParts(event.timestamp, timezone);
    const ordinal = dayNumber(date);
    days.set(ordinal, (days.get(ordinal) ?? 0) + size);
    const model = findModel(event.model);
    if (!model?.released || hidden.has(model.id) || (model.redirected && date >= model.redirected)) continue;
    if (!first.has(model.id) || date < first.get(model.id)) first.set(model.id, date);
    if (year === undefined || eventYear === year) {
      if (!lastInYear.has(model.id) || date > lastInYear.get(model.id)) lastInYear.set(model.id, date);
    }
    const age = ordinal - dayNumber(model.released);
    if (age >= 0 && age < 7) usedInLaunchWeek.add(model.id);
  }

  let earlyAdopter = null, legacyModel = null, launchWeek = null;
  const inYear = date => year === undefined || Number(date.slice(0, 4)) === year;
  for (const model of releases) {
    const date = first.get(model.id);
    if (!date) continue;
    const sinceLaunch = dayNumber(date) - dayNumber(model.released);
    if (inYear(date) && sinceLaunch >= 0 && (!earlyAdopter || sinceLaunch < earlyAdopter.days)) {
      earlyAdopter = { model: model.id, days: sinceLaunch, date };
    }

    const lastDate = lastInYear.get(model.id);
    const next = nextRelease.get(model.id);
    if (lastDate && next) {
      const elapsed = dayNumber(lastDate) - dayNumber(next.released);
      if (elapsed >= 60 && (!legacyModel || elapsed > legacyModel.days)) {
        legacyModel = { model: model.id, successor: hidden.has(next.id) ? SECRET_MODEL : next.id, days: elapsed, date: lastDate };
      }
    }

    if (!inYear(model.released) || !usedInLaunchWeek.has(model.id)) continue;
    const launch = dayNumber(model.released);
    const priorWeekTokens = weekTotal(days, launch - 7);
    const tokens = weekTotal(days, launch);
    if (priorWeekTokens > 0 && tokens > priorWeekTokens &&
        (!launchWeek || tokens - priorWeekTokens > launchWeek.tokens - launchWeek.priorWeekTokens)) {
      launchWeek = { model: model.id, tokens, priorWeekTokens };
    }
  }
  return { earlyAdopter, legacyModel, launchWeek };
}
