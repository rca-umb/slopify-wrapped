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

const sessionsText = sessions => `${number(sessions)} ${sessions === 1 ? 'session' : 'sessions'}`;

export function rudeness(summary) {
  const turns = summary.activity?.swearTurns ?? 0;
  // The model that took the most, or the agent where no usage record names one.
  const favorite = summary.activity?.swearModels?.[0] ?? summary.activity?.swearAgents?.[0] ?? null;
  return { turns, said: `You swore ${number(turns)} ${turns === 1 ? 'time' : 'times'}`, sessions: sessionsText(summary.activity?.swearSessions ?? 0),
    favorite: favorite ? `${favorite.name} · ${number(favorite.turns)}` : null };
}

export function politeness(summary) {
  const thanks = summary.activity?.gratitudeTurns ?? 0;
  const pleases = summary.activity?.pleaseTurns ?? 0;
  const sessions = summary.activity?.politeSessions ?? 0;
  const favorite = summary.activity?.politeModels?.[0] ?? summary.activity?.politeAgents?.[0] ?? null;
  const times = (word, count) => `${word} ${number(count)} ${count === 1 ? 'time' : 'times'}`;
  return { turns: thanks + pleases, thanks, pleases,
    said: `You said ${[pleases && times('please', pleases), (thanks || !pleases) && times('thanks', thanks)].filter(Boolean).join(' and ')}`,
    sessions: sessionsText(sessions),
    favorite: favorite ? `${favorite.name} · ${number(favorite.turns)}` : null };
}
