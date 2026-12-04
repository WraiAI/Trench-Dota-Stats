// Heroes tab: how each roster player does on each hero in each position.
// Works from the per-game records analyzePlayer builds (`_heroRows`). Pure functions, no I/O.

const PRIOR_GAMES = 5;    // games' worth of "average" mixed into every rating, so 3 lucky games can't top the table
export const HERO_MIN_GAMES = 3;

const clamp = (x, a = 0, b = 100) => Math.max(a, Math.min(b, x));
const round = (x, d = 0) => (x == null || !isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const avg = (list, f) => { const v = list.map(f).filter((x) => x != null && isFinite(x)); return v.length ? v.reduce((t, x) => t + x, 0) / v.length : null; };

function summarise(pid, hero, role, list) {
  const n = list.length, wins = list.filter((g) => g.win).length;
  const eff = list.reduce((t, g) => t + g.w, 0);
  // Play: each game's score against the norm for its position, weighted by how active the week was.
  const scored = list.filter((g) => g.perf != null), sw = scored.reduce((t, g) => t + g.w, 0);
  const raw = sw ? clamp(scored.reduce((t, g) => t + g.w * g.perf, 0) / sw) : 50;   // capped before the prior, so a few freak games can't carry it
  const perf = (sw * raw + PRIOR_GAMES * 50) / (sw + PRIOR_GAMES);
  // Results: win rate with the same pull toward 50%, then 25% -> 0 and 75% -> 100.
  const wr = (list.reduce((t, g) => t + (g.win ? g.w : 0), 0) + PRIOR_GAMES * 0.5) / (eff + PRIOR_GAMES);
  const winScore = clamp(((wr - 0.25) / 0.5) * 100);
  const k = avg(list, (g) => g.k), d = avg(list, (g) => g.d), a = avg(list, (g) => g.a);
  const perMin = (key) => avg(list, (g) => (g[key] == null ? null : g[key] / (g.dur / 60)));
  const imps = list.filter((g) => g.imp != null);
  return {
    p: pid, h: hero, r: role, games: n, wins, wr: round(wins / n, 3), eff: round(eff, 1),
    rating: Math.round(0.6 * perf + 0.4 * winScore), perf: Math.round(perf), winScore: Math.round(winScore),
    k: round(k, 1), d: round(d, 1), a: round(a, 1), kda: round((k + a) / Math.max(1, d), 2),
    gpm: round(avg(list, (g) => g.gpm)), lhpm: round(perMin('lh'), 1), hdpm: round(perMin('hd')), tdpm: round(perMin('td')),
    dp10: round(avg(list, (g) => g.d / (g.dur / 600)), 2), ap10: round(avg(list, (g) => g.a / (g.dur / 600)), 2),
    imp: imps.length >= 3 ? round(avg(imps, (g) => g.imp), 1) : null, mins: round(avg(list, (g) => g.dur / 60)),
    est: list.filter((g) => !g.sure).length,   // games whose position was estimated rather than known
  };
}

// One row per player + hero + role (role 0 = all roles together), for every combination with enough games.
export function buildHeroBoard(players, frame = null) {
  const rows = [];
  let games = 0;
  for (const p of players) {
    if (p.private || !p._heroRows?.length) continue;
    games += p._heroRows.length;
    const groups = new Map();
    for (const g of p._heroRows) for (const r of [0, g.role]) {
      const key = g.hero + ':' + r;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(g);
    }
    for (const [key, list] of groups) {
      if (list.length < HERO_MIN_GAMES) continue;
      const [hero, role] = key.split(':').map(Number);
      rows.push(summarise(p.id, hero, role, list));
    }
  }
  return { window: frame ? frame.label : 'Last 6 months', games, minGames: HERO_MIN_GAMES, rows };
}
