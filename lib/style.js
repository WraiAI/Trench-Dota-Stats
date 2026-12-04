// Play-style summary: Team Player, Solo Player or Griefer, built from the same numbers as the ratings.
// Judged only on what the player does inside games; how they queue (solo or in a party) plays no part.
// Pure functions, no I/O.

const clamp = (x, a = 0, b = 100) => Math.max(a, Math.min(b, x));
const mean = (...v) => { const a = v.filter((x) => x != null && isFinite(x)); return a.length ? a.reduce((t, x) => t + x, 0) / a.length : 50; };
const pct = (x) => Math.round(x * 100) + '%';
const list = (items) => (items.length > 1 ? items.slice(0, -1).join(', ') + ' and ' + items.at(-1) : items[0] || '');

export const GRIEF_LINE = 65;      // grief score at or above this overrides the other two labels
export const STYLE_LABELS = { team: 'Team Player', solo: 'Solo Player', grief: 'Griefer' };

export function playStyle(p) {
  if (p.private || !p.axes) return null;
  const ax = p.axes, r = p.recent;
  const A = (k) => ax[k] ?? 50;
  // Self-reliance: own farm and fighting ahead of setting up others.
  const carry = clamp(50 + mean(ax.Farming, ax.Fighting) - A('Teamplay'));
  // Team play: setting up kills, warding (when there are enough parsed support games) and not feeding.
  const team = Math.round(ax.Vision == null ? 0.75 * A('Teamplay') + 0.25 * A('Survival') : 0.6 * A('Teamplay') + 0.2 * ax.Vision + 0.2 * A('Survival'));
  const solo = Math.round(carry);
  const contribution = mean(ax.Fighting, ax.Teamplay, ax.Impact);
  const grief = Math.round(0.5 * (100 - A('Survival')) + 0.25 * (100 - A('Winning')) + 0.25 * (100 - contribution));   // rounded first, so the label always matches the numbers shown
  const key = grief >= GRIEF_LINE ? 'grief' : team >= solo ? 'team' : 'solo';

  let lead;
  if (key === 'team') {
    const helps = A('Teamplay') >= 50;
    lead = helps ? `Sets up ${r.assistsPer10} assists per 10 minutes (Teamplay ${A('Teamplay')}) and plays around the team.`
      : `Leans on the team more than on their own farm and fights, though assists are on the low side at ${r.assistsPer10} per 10 minutes (Teamplay ${A('Teamplay')}).`;
  } else if (key === 'solo') {
    lead = `Relies on their own farm and fights (Farming ${A('Farming')}, Fighting ${A('Fighting')}) more than on assists (Teamplay ${A('Teamplay')}).`;
  } else {
    const why = [];
    if (A('Survival') <= 40) why.push(`dies ${r.deathsPer10} times per 10 minutes (Survival ${A('Survival')})`);
    if (A('Winning') <= 40) why.push(`has won ${pct(r.winrate ?? 0)} of the last ${r.n} games`);
    if (contribution <= 40) why.push(`adds little in fights (Fighting ${A('Fighting')}, Teamplay ${A('Teamplay')})`);
    if (!why.length) why.push(`dies ${r.deathsPer10} times per 10 minutes and has won ${pct(r.winrate ?? 0)} of the last ${r.n} games`);
    const text = list(why);
    lead = text[0].toUpperCase() + text.slice(1) + '.';
  }
  const more = [];
  const best = (p.topThree || []).map((h) => h.name);
  more.push(`${p.role.label} main${best.length ? `, at their best on ${list(best)}` : ''}.`);
  const ranked = Object.entries(ax).filter(([, v]) => v != null).sort((x, y) => y[1] - x[1]);
  if (ranked.length > 1) more.push(`Best area: ${ranked[0][0]} (${ranked[0][1]}); weakest: ${ranked.at(-1)[0]} (${ranked.at(-1)[1]}).`);

  return {
    key, label: STYLE_LABELS[key], short: lead, summary: [lead, ...more].join(' '),
    scores: { team, solo, grief },
  };
}
