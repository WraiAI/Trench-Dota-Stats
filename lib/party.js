// Party log (games where 2+ roster players were on the same team) and the weekly digest.
// Works from each player's per-match records (`_matches`) produced by analyze.js.

import { METHOD } from './calibrate.js';

const POS = { 1: 'Carry', 2: 'Mid', 3: 'Offlane', 4: 'Soft support', 5: 'Hard support', core: 'Core', support: 'Support' };
const SESSION_GAP_MS = 90 * 60 * 1000;
const pctText = (w, g) => (g ? Math.round((w / g) * 100) + '%' : '–');

export function buildParty(players) {
  const byMatch = new Map();
  for (const p of players) for (const m of p._matches || []) {
    if (!byMatch.has(m.id)) byMatch.set(m.id, []);
    byMatch.get(m.id).push({ pid: p.id, ...m });
  }
  const games = [];
  for (const [id, entries] of byMatch) for (const side of [true, false]) {
    const team = entries.filter((e) => e.radiant === side).sort((x, y) => x.pid - y.pid);
    if (team.length >= 2) games.push({ id, t: team[0].t, dur: team[0].dur, win: team[0].win, members: team.map((e) => ({ id: e.pid, pos: POS[e.role] + (e.sure ? '' : '?'), hero: e.hero, k: e.k, d: e.d, a: e.a })) });
  }
  games.sort((x, y) => y.t - x.t);

  // Record per exact lineup, and per role arrangement inside that lineup.
  const lineups = new Map();
  for (const g of games) {
    const key = g.members.map((m) => m.id).join('-');
    if (!lineups.has(key)) lineups.set(key, { ids: g.members.map((m) => m.id), games: 0, wins: 0, last: 0, combos: new Map() });
    const l = lineups.get(key);
    l.games++; if (g.win) l.wins++; l.last = Math.max(l.last, g.t);
    const combo = g.members.map((m) => m.pos).join('|');
    const c = l.combos.get(combo) || { roles: g.members.map((m) => m.pos), games: 0, wins: 0 };
    c.games++; if (g.win) c.wins++; l.combos.set(combo, c);
  }
  const lineupList = [...lineups.values()].map((l) => ({ ...l, combos: [...l.combos.values()].sort((x, y) => y.games - x.games).slice(0, 3) }))
    .sort((x, y) => y.games - x.games).slice(0, 80);

  // Sessions: back-to-back stack games sharing at least one player.
  const sessions = [];
  for (const g of [...games].reverse()) {
    const ids = g.members.map((m) => m.id);
    let s = sessions.findLast((x) => g.t - x.end <= SESSION_GAP_MS && ids.some((id) => x.players.has(id)));
    if (!s) { s = { start: g.t, end: g.t, games: 0, wins: 0, players: new Set(), matchIds: new Set() }; sessions.push(s); }
    if (!s.matchIds.has(g.id)) { s.games++; if (g.win) s.wins++; s.matchIds.add(g.id); }
    s.end = g.t + g.dur * 1000; ids.forEach((id) => s.players.add(id));
  }
  const sessionList = sessions.reverse().slice(0, 60).map((s) => ({ start: s.start, end: s.end, games: s.games, wins: s.wins, players: [...s.players] }));

  const oldest = Math.min(...players.filter((p) => p._matches?.length).map((p) => p._matches[p._matches.length - 1].t), Date.now());
  return {
    games,
    public: { total: games.length, wins: games.filter((g) => g.win).length, since: oldest, lineups: lineupList, sessions: sessionList },
  };
}

// ---------- Weekly digest ----------
const md = (s) => String(s).replace(/([*_~`|>\\@#])/g, '\\$1');   // keep player names from formatting or pinging
const dayText = (t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

export function buildDigest(players, stackGames, heroMap, days = 7, now = Date.now()) {
  const from = now - days * 864e5;
  const active = players.filter((p) => !p.private);
  const stats = active.map((p) => {
    const week = p._matches.filter((m) => m.t >= from && m.t <= now);
    const prior = p._matches.filter((m) => m.t < from && m.t >= from - 30 * 864e5);
    const sum = (f) => week.reduce((t, m) => t + f(m), 0);
    const games = week.length, wins = week.filter((m) => m.win).length, k = sum((m) => m.k), d = sum((m) => m.d), a = sum((m) => m.a), secs = sum((m) => m.dur);
    const heroes = new Map();
    for (const m of week) { const h = heroes.get(m.hero) || { hero: m.hero, games: 0, wins: 0 }; h.games++; if (m.win) h.wins++; heroes.set(m.hero, h); }
    const base = [...(p.history || [])].reverse().find((h) => h.t <= now - (days - 1) * 864e5);
    return {
      id: p.id, name: p.name, games, wins, wr: games ? wins / games : null, kda: games ? (k + a) / Math.max(1, d) : null,
      deathsPer10: secs ? d / (secs / 600) : null, heroes: [...heroes.values()],
      priorGames: prior.length, priorWr: prior.length ? prior.filter((m) => m.win).length / prior.length : null,
      powerDelta: base && (base.m || 1) === METHOD && base.power != null && p.power != null ? p.power - base.power : null,
    };
  });
  const played = stats.filter((s) => s.games >= 3);
  const top = (list, score) => [...list].sort((x, y) => score(y) - score(x))[0] || null;

  const mvp = top(played, (s) => s.wr * 50 + (Math.min(s.kda, 6) / 6) * 30 + (Math.min(s.games, 15) / 15) * 20);
  const feeder = top(played, (s) => s.deathsPer10);
  const byPower = stats.filter((s) => s.powerDelta != null && s.powerDelta > 0);
  const byForm = played.filter((s) => s.priorGames >= 5 && s.wr - s.priorWr > 0);
  const climber = byPower.length ? { ...top(byPower, (s) => s.powerDelta), basis: 'power' } : byForm.length ? { ...top(byForm, (s) => s.wr - s.priorWr), basis: 'form' } : null;

  const duos = new Map();
  for (const g of stackGames.filter((x) => x.t >= from && x.t <= now)) {
    for (let i = 0; i < g.members.length; i++) for (let j = i + 1; j < g.members.length; j++) {
      const key = `${g.members[i].id}-${g.members[j].id}`;
      const e = duos.get(key) || { a: g.members[i].id, b: g.members[j].id, games: 0, wins: 0 };
      e.games++; if (g.win) e.wins++; duos.set(key, e);
    }
  }
  // Shrunk win rate, so 5-1 beats both 2-0 and 8-8.
  const duo = top([...duos.values()].filter((x) => x.games >= 2), (x) => (x.wins + 1) / (x.games + 3));
  const heroPick = top(stats.flatMap((s) => s.heroes.filter((h) => h.games >= 2).map((h) => ({ ...h, player: s.name }))), (h) => (h.wins + 1) / (h.games + 3));
  const totals = { games: stats.reduce((t, s) => t + s.games, 0), wins: stats.reduce((t, s) => t + s.wins, 0), busiest: top(stats.filter((s) => s.games), (s) => s.games) };
  const name = (id) => active.find((p) => p.id === id)?.name || id;
  const rec = (w, g) => `${w}-${g - w}`;

  const lines = [`**📊 Trench Dota weekly digest** (${dayText(from)} – ${dayText(now)})`];
  if (!totals.games) lines.push('Nobody on the roster played a ranked or unranked game this week.');
  else {
    lines.push(mvp ? `🏆 **MVP:** ${md(mvp.name)} — ${rec(mvp.wins, mvp.games)} (${pctText(mvp.wins, mvp.games)}), ${mvp.kda.toFixed(1)} KDA` : '🏆 **MVP:** nobody played 3+ games');
    if (climber) lines.push(climber.basis === 'power'
      ? `📈 **Biggest climber:** ${md(climber.name)} — power +${climber.powerDelta} this week`
      : `📈 **Most improved:** ${md(climber.name)} — ${pctText(climber.wins, climber.games)} this week vs ${Math.round(climber.priorWr * 100)}% over the month before`);
    if (feeder) lines.push(`💀 **Worst feeder:** ${md(feeder.name)} — ${feeder.deathsPer10.toFixed(1)} deaths per 10 min over ${feeder.games} games`);
    lines.push(duo ? `🤝 **Duo of the week:** ${md(name(duo.a))} + ${md(name(duo.b))} — ${rec(duo.wins, duo.games)} together` : '🤝 **Duo of the week:** no pair played 2+ games together');
    if (heroPick) lines.push(`🎯 **Hero of the week:** ${md(heroPick.player)}'s ${heroMap[heroPick.hero]?.localized_name || 'hero'} — ${rec(heroPick.wins, heroPick.games)}`);
    lines.push(`🧮 **Roster:** ${totals.games} player-games, ${rec(totals.wins, totals.games)} (${pctText(totals.wins, totals.games)}) · most active: ${md(totals.busiest.name)} (${totals.busiest.games})`);
  }
  const table = stats.filter((s) => s.games).sort((x, y) => y.games - x.games)
    .map((s) => ({ id: s.id, name: s.name, games: s.games, wins: s.wins, wr: s.wr, kda: s.kda, deathsPer10: s.deathsPer10, powerDelta: s.powerDelta }));
  return { from, to: now, days, text: lines.join('\n'), table };
}
