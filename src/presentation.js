const integers = new Intl.NumberFormat('en-US');
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export const number = value => integers.format(value);
export const percent = (part, total) => `${total ? Math.round(100 * part / total) : 0}%`;
export const currency = value => value > 0 && value < 0.01 ? '<$0.01' : dollars.format(value);

export function dailyEstimate(summary) {
  const pricing = summary.pricing;
  const day = pricing?.mostExpensiveDay ?? null;
  const priced = pricing?.pricedEvents ?? 0;
  const records = pricing ? priced + pricing.unpricedEvents : summary.events;
  return { day, coverage: `API prices available for ${number(priced)} of ${number(records)} usage records` };
}

export function gratitude(summary) {
  const turns = summary.activity?.gratitudeTurns ?? 0;
  const priced = summary.activity?.pricedGratitudeTurns ?? 0;
  const turnsLabel = `${number(turns)} recorded thank-you ${turns === 1 ? 'turn' : 'turns'}`;
  const estimate = priced
    ? `${currency(summary.activity.gratitudeUsd)} at API prices for ${number(priced)} of ${number(turns)} turns`
    : turns ? 'API-price estimate unavailable' : 'No thank-you turns recorded';
  return { turns: turnsLabel, estimate };
}
