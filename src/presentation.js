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
  const recorded = pricing?.recordedUsd ?? 0;
  return { day, coverage: `API prices available for ${number(priced)} of ${number(records)} usage records`,
    recorded: recorded > 0 ? `${currency(recorded)} of it from your agents’ own cost records` : null };
}

export function politeness(summary) {
  const turns = summary.activity?.gratitudeTurns ?? 0;
  const sessions = summary.activity?.gratitudeSessions ?? 0;
  const favorite = summary.activity?.gratitudeAgents?.[0] ?? null;
  return { turns, said: `You said thanks ${number(turns)} ${turns === 1 ? 'time' : 'times'}`,
    sessions: `${number(sessions)} ${sessions === 1 ? 'session' : 'sessions'}`,
    favorite: favorite ? `${favorite.name} · ${number(favorite.turns)}` : null };
}
