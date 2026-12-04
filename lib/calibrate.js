// Calibration: what a normal game looks like in each position, learned from the roster's own
// matches, plus how much each game should count. Pure functions, no I/O.

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const WEEK_MS = 7 * 864e5;
export const METHOD = 2;           // bumped when the rating maths changes, so old snapshots aren't compared with new ones
export const FULL_WEEK = 5;        // games in a 7-day stretch before each one counts fully
export const MIN_BUCKET = 120;     // games needed in a position before its learned benchmark is trusted

// Which position a match was played in. Stratz knows it outright; otherwise lane comes from parsed
// replays (often missing) and last hits per minute separates cores from supports.
export function matchPosition(m) {
  if (m.sz_pos >= 1 && m.sz_pos <= 5) return m.sz_pos;
  const lhpm = (m.last_hits ?? 0) / (m.duration / 60);
  switch (m.lane_role) {
    case 1: return lhpm >= 3.2 ? 1 : 5;
    case 2: return lhpm >= 3 ? 2 : 4;
    case 3: return lhpm >= 3.2 ? 3 : 4;
    case 4: return 4;
    default: return lhpm < 2.6 ? 'support' : 'core';
  }
}
const groupOf = (pos) => (pos === 'core' || pos <= 3 ? 'core' : 'support');

// Per-game measurements. Skewed ones are transformed so one freak game can't dominate.
const mins = (m) => m.duration / 60;
export const METRICS = {
  gpm: (m) => m.gold_per_min,
  lhpm: (m) => (m.last_hits == null ? null : m.last_hits / mins(m)),
  hdpm: (m) => (m.hero_damage == null ? null : m.hero_damage / mins(m)),
  kda: (m) => Math.log(((m.kills || 0) + (m.assists || 0) + 1) / ((m.deaths || 0) + 1)),
  push: (m) => (m.tower_damage == null ? null : Math.sqrt(Math.max(0, m.tower_damage) / mins(m))),
  ap10: (m) => (m.assists == null ? null : m.assists / (m.duration / 600)),
  dp10: (m) => (m.deaths == null ? null : m.deaths / (m.duration / 600)),
  lane: (m) => (m.version == null ? null : m.lane_efficiency_pct),
  wards: (m) => (m.version == null ? null : ((m.purchase_ward_observer || 0) + (m.purchase_ward_sentry || 0)) / (m.duration / 600)),
  imp: (m) => m.imp,
};

// Hand-set fallbacks [typical, spread], used only while a position has too few games to learn from.
const DEFAULTS = {
  core: { gpm: [520, 110], lhpm: [5.8, 1.8], hdpm: [720, 260], kda: [0.75, 0.75], push: [8.4, 4.5], ap10: [3.2, 1.3], dp10: [1.9, 0.8], lane: [70, 14], wards: [0.6, 0.6], imp: [0, 20] },
  support: { gpm: [330, 70], lhpm: [1.6, 0.9], hdpm: [480, 200], kda: [0.7, 0.75], push: [4.5, 3], ap10: [4.8, 1.5], dp10: [2.3, 0.8], lane: [32, 11], wards: [3.6, 1.4], imp: [0, 20] },
};
const FLOOR = { gpm: 30, lhpm: 0.3, hdpm: 60, kda: 0.3, push: 1, ap10: 0.4, dp10: 0.3, lane: 4, wards: 0.3, imp: 5 };

const quantile = (sorted, q) => { const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i); return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); };

// rowsByPlayer: one array of match rows per player, newest first. Each player contributes at most
// `cap` games so the most active account doesn't define what normal is.
export function learnBenchmarks(rowsByPlayer, { cap = 250 } = {}) {
  const pools = {};
  const add = (key, metric, x) => { ((pools[key] ||= {})[metric] ||= []).push(x); };
  let games = 0;
  for (const rows of rowsByPlayer) for (const m of rows.slice(0, cap)) {
    if (!(m.duration >= 600)) continue;
    games++;
    const pos = matchPosition(m), keys = typeof pos === 'number' ? [pos, groupOf(pos)] : [pos];
    for (const metric in METRICS) {
      const x = METRICS[metric](m);
      if (x == null || !isFinite(x)) continue;
      for (const key of keys) add(key, metric, x);
    }
  }
  const buckets = {};
  for (const key in pools) {
    buckets[key] = {};
    for (const metric in pools[key]) {
      const s = pools[key][metric].sort((a, b) => a - b);
      // Average and spread with the top and bottom 5% pulled in, so stomps and 80-minute games don't set the norm.
      const lo = quantile(s, 0.05), hi = quantile(s, 0.95), w = s.map((x) => Math.max(lo, Math.min(hi, x)));
      const avg = w.reduce((t, x) => t + x, 0) / w.length, sd = Math.sqrt(w.reduce((t, x) => t + (x - avg) ** 2, 0) / w.length);
      // STRATZ IMP is already centred on 0 = normal for the hero and bracket, so only its spread is learned.
      buckets[key][metric] = { c: metric === 'imp' ? 0 : avg, s: Math.max(sd, FLOOR[metric]), n: s.length };
    }
  }
  return { buckets, games, learned: Object.keys(buckets).filter((k) => (buckets[k].gpm?.n || 0) >= MIN_BUCKET) };
}

function benchFor(bench, pos, metric) {
  const group = groupOf(pos);
  for (const key of [pos, group]) {
    const b = bench?.buckets?.[key]?.[metric];
    if (b && b.n >= MIN_BUCKET) return b;
  }
  const [c, s] = DEFAULTS[group][metric];
  return { c, s, n: 0 };
}

// What to expect from this game. When the lane is unknown, blend the player's usual positions.
export function expected(bench, pos, affinities, metric) {
  if (typeof pos === 'number') return benchFor(bench, pos, metric);
  const ks = pos === 'core' ? [1, 2, 3] : [4, 5];
  const total = ks.reduce((t, k) => t + (affinities?.[k] || 0), 0);
  if (!total) return benchFor(bench, pos, metric);
  let c = 0, s = 0;
  for (const k of ks) { const b = benchFor(bench, k, metric), w = affinities[k] / total; c += w * b.c; s += w * b.s; }
  return { c, s };
}

export const zScore = (x, b) => clamp((x - b.c) / b.s, -3, 3);

// A game counts fully when it sits in some 7-day stretch holding FULL_WEEK+ of the player's games.
// One-off games in quiet weeks say little about form, so they count for less (floor 30%).
export function activityWeights(rows) {
  const list = [...new Map(rows.map((m) => [m.match_id, m.start_time * 1000])).entries()].sort((a, b) => a[1] - b[1]);
  const best = new Array(list.length).fill(1);
  for (let j = 0, e = 0; j < list.length; j++) {
    while (e + 1 < list.length && list[e + 1][1] <= list[j][1] + WEEK_MS) e++;
    const c = e - j + 1;
    for (let i = j; i <= e; i++) if (c > best[i]) best[i] = c;
  }
  const out = new Map();
  list.forEach(([id], i) => out.set(id, { c: best[i], w: best[i] >= FULL_WEEK ? 1 : Math.max(0.3, best[i] / FULL_WEEK) }));
  return out;
}
