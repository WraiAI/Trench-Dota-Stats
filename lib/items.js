// Item analysis: how often items are bought, when, and how results differ with and without them.
// Works from the slim per-match records built in opendota.js (`items` part of each player's cache).

const CDN = 'https://cdn.cloudflare.steamstatic.com';
const STANDALONE = new Set(['blink', 'gem', 'ghost', 'aghanims_shard']);   // finished items with no recipe
const MONTH_MS = 30.44 * 864e5;
const MONTH_FRAMES = [[1, 'Last month'], [3, 'Last 3 months'], [6, 'Last 6 months'], [12, 'Last 12 months']];

export function slimItemConstants(items) {
  const out = {};
  for (const [key, it] of Object.entries(items)) {
    if (key.startsWith('recipe_') || it.id == null) continue;
    out[key] = { id: it.id, name: it.dname || key, cost: it.cost || 0, img: it.img ? CDN + it.img.split('?')[0] : null, consumable: String(it.qual || '').includes('consumable'), built: !!it.components?.length };
  }
  return out;
}

function inCategory(it, cat) {
  if (!it || it.consumable || !it.cost || !(it.built || STANDALONE.has(it.key))) return false;
  return cat === 'early' ? it.cost >= 400 && it.cost < 2000 : it.cost >= 2000;
}

const median = (list) => { const s = [...list].sort((a, b) => a - b), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
const rate = (list) => (list.length ? list.filter((m) => m.win).length / list.length : null);

export function frameList(matches, patches, now) {
  const frames = MONTH_FRAMES.map(([n, label]) => ({ key: 'm' + n, group: 'Months', label, from: now - n * MONTH_MS, to: now }));
  const oldest = matches.reduce((t, m) => Math.min(t, m.t), now);
  patches.forEach((p, i) => {
    const to = patches[i + 1]?.t ?? now;
    if (to > oldest) frames.push({ key: 'p:' + p.name, group: 'Patches', label: 'Patch ' + p.name, from: p.t, to, current: i === patches.length - 1 });
  });
  for (const f of frames) f.games = matches.filter((m) => m.t >= f.from && m.t < f.to + 1).length;
  return frames.filter((f) => f.group === 'Months' || f.games).sort((a, b) => (a.group === b.group ? (a.group === 'Patches' ? b.from - a.from : 0) : a.group === 'Months' ? -1 : 1));
}

export function buildItemReport(playerData, constants, heroMap, { player = 'all', frame = 'm3', hero = 0, cat = 'major', min = 5 } = {}, now = Date.now()) {
  const byKey = constants.items || {}, byId = {};
  for (const [key, it] of Object.entries(byKey)) { it.key = key; byId[it.id] = it; }

  const scope = playerData.filter((p) => player === 'all' || p.id === +player).flatMap((p) => p.matches.map((m) => ({ ...m, pid: p.id })));
  const frames = frameList(scope, constants.patches || [], now);
  const fr = frames.find((f) => f.key === frame) || frames[1];
  const inFrame = scope.filter((m) => m.t >= fr.from && m.t <= fr.to);

  const heroCount = new Map();
  for (const m of inFrame) heroCount.set(m.hero, (heroCount.get(m.hero) || 0) + 1);
  const heroes = [...heroCount].map(([id, games]) => ({ id, name: heroMap[id]?.localized_name || `Hero ${id}`, games })).sort((a, b) => b.games - a.games);

  const rows = hero ? inFrame.filter((m) => m.hero === hero) : inFrame;
  const parsed = rows.filter((m) => m.buy).length;

  // Which items did the player have in each game?
  const games = new Map();   // key -> matches
  for (const m of rows) {
    const keys = new Set();
    if (cat === 'neutral') { const it = byId[m.neutral]; if (it) keys.add(it.key); }
    else {
      for (const id of m.inv) if (inCategory(byId[id], cat)) keys.add(byId[id].key);
      for (const k in m.buy || {}) if (inCategory(byKey[k], cat)) keys.add(k);
    }
    m._keys = keys;
    for (const k of keys) { if (!games.has(k)) games.set(k, []); games.get(k).push(m); }
  }

  const items = [];
  for (const [key, withIt] of games) {
    if (withIt.length < min) continue;
    const it = byKey[key], n1 = withIt.length, w1 = withIt.filter((m) => m.win).length;
    // Fair baseline: games without the item that lasted long enough to have bought it.
    const durs = withIt.map((m) => m.dur).sort((a, b) => a - b), floor = durs[Math.floor(durs.length * 0.1)];
    const without = rows.filter((m) => !m._keys.has(key) && m.dur >= floor), n2 = without.length, w2 = without.filter((m) => m.win).length;
    let impact = null, z = null;
    if (n2 >= min) {
      const p = (w1 + w2) / (n1 + n2), se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
      impact = w1 / n1 - w2 / n2; z = se ? impact / se : 0;
    }
    const timed = withIt.filter((m) => m.time && m.time[key] != null), mid = median(timed.map((m) => m.time[key]));
    const fast = timed.filter((m) => m.time[key] <= mid), slow = timed.filter((m) => m.time[key] > mid);
    const bought = withIt.reduce((t, m) => t + (m.buy?.[key] || 0), 0), boughtGames = withIt.filter((m) => m.buy?.[key]).length;
    const group = (field) => { const g = new Map(); for (const m of withIt) { const e = g.get(m[field]) || { id: m[field], games: 0, wins: 0 }; e.games++; if (m.win) e.wins++; g.set(m[field], e); } return [...g.values()].sort((a, b) => b.games - a.games).slice(0, 3); };
    items.push({
      key, name: it.name, img: it.img, cost: it.cost, games: n1, wins: w1, wr: w1 / n1, pick: n1 / rows.length,
      woGames: n2, woWr: n2 ? w2 / n2 : null, impact, z, confidence: z == null ? null : Math.abs(z) >= 1.96 ? 'likely' : Math.abs(z) >= 1.28 ? 'maybe' : 'noise',
      perGame: boughtGames ? bought / boughtGames : null,
      time: mid, timed: timed.length, fastWr: timed.length >= 8 ? rate(fast) : null, slowWr: timed.length >= 8 && slow.length ? rate(slow) : null,
      heroes: group('hero').map((h) => ({ ...h, name: heroMap[h.id]?.localized_name || `Hero ${h.id}` })),
      buyers: player === 'all' ? group('pid') : null,
    });
  }
  items.sort((a, b) => b.games - a.games);
  return {
    frames: frames.map(({ key, group, label, from, to, games, current }) => ({ key, group, label, from, to, games, current })),
    frame: fr.key, heroes, hero, cat, min, player,
    games: rows.length, wins: rows.filter((m) => m.win).length, parsed, items,
  };
}
