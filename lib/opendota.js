// Throttled OpenDota client. Free tier allows 60 requests/minute, so calls are
// spaced ~1.1 s apart through a single promise chain.
const BASE = 'https://api.opendota.com/api';
const GAP_MS = 1100;

let chain = Promise.resolve();
let lastCall = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function schedule(fn) {
  const run = chain.then(async () => {
    const wait = lastCall + GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

async function request(path, { method = 'GET', retries = 3 } = {}) {
  const key = process.env.OPENDOTA_API_KEY;
  const url = BASE + path + (key ? (path.includes('?') ? '&' : '?') + 'api_key=' + encodeURIComponent(key) : '');
  for (let attempt = 0; ; attempt++) {
    const res = await schedule(() => fetch(url, { method, headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30000) }));
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await sleep(5000 * (attempt + 1));
      continue;
    }
    throw new Error(`OpenDota ${res.status} on ${path.split('?')[0]}`);
  }
}

const MATCH_FIELDS = ['hero_id', 'kills', 'deaths', 'assists', 'gold_per_min', 'xp_per_min', 'last_hits', 'denies',
  'hero_damage', 'tower_damage', 'hero_healing', 'lane_role', 'duration', 'start_time', 'party_size', 'game_mode',
  'lobby_type', 'leaver_status',
  // Only filled when OpenDota has parsed the replay (version != null):
  'version', 'stuns', 'lane_efficiency_pct', 'actions_per_min', 'purchase_ward_observer', 'purchase_ward_sentry', 'is_roaming'];

export const MATCH_LIMIT = 300;   // ratings use the newest 100; trends, party log and draft pools use all of them
export const META_DAYS = 180;     // window for "current" hero stats

export const getHeroes = () => request('/heroes');
export const getItemConstants = () => request('/constants/items');
export const getPatches = () => request('/constants/patch');

// Item history: a year of games with final inventory (always there) plus purchase counts and
// first-purchase times (parsed replays only). Slimmed on arrival to keep the cache small.
export const ITEM_DAYS = 365;
const ITEM_FIELDS = ['item_0', 'item_1', 'item_2', 'item_3', 'item_4', 'item_5', 'item_neutral', 'purchase', 'purchase_time'];
// The same year of games with only the stat fields: used when a month or patch time frame is selected.
const statRow = (m) => { const r = { match_id: m.match_id, player_slot: m.player_slot, radiant_win: m.radiant_win }; for (const f of MATCH_FIELDS) r[f] = m[f]; return r; };
const dropRecipes = (o) => { const out = {}; for (const k in o || {}) if (!k.startsWith('recipe_')) out[k] = o[k]; return out; };
const slimItemMatch = (m) => ({
  id: m.match_id, t: m.start_time * 1000, dur: m.duration, win: (m.player_slot < 128) === m.radiant_win, hero: m.hero_id,
  inv: [m.item_0, m.item_1, m.item_2, m.item_3, m.item_4, m.item_5].filter(Boolean), neutral: m.item_neutral || 0,
  buy: m.purchase ? dropRecipes(m.purchase) : null, time: m.purchase ? dropRecipes(m.purchase_time) : null,
});

// Ask OpenDota to re-pull this player's match history from Valve.
export const requestRefresh = (id) => request(`/players/${id}/refresh`, { method: 'POST', retries: 1 });

// Everything the analyzer needs for one account. Each part fails independently
// so a private profile still yields a (mostly empty) record.
export async function fetchPlayer(id, onStep = () => {}) {
  const parts = {
    profile: `/players/${id}`,
    wl: `/players/${id}/wl`,
    heroes: `/players/${id}/heroes`,
    heroesRecent: `/players/${id}/heroes?date=${META_DAYS}`,
    matches: `/players/${id}/matches?limit=${MATCH_LIMIT}&` + MATCH_FIELDS.map((f) => 'project=' + f).join('&'),
    peers: `/players/${id}/peers`,
    counts: `/players/${id}/counts`,
    items: `/players/${id}/matches?date=${ITEM_DAYS}&` + [...MATCH_FIELDS, ...ITEM_FIELDS].map((f) => 'project=' + f).join('&'),
  };
  const out = { id, fetchedAt: Date.now(), errors: {} };
  await Promise.all(Object.entries(parts).map(async ([name, path]) => {
    try { out[name] = await request(path); if (name === 'items') { out.year = out.items.map(statRow); out.items = out.items.map(slimItemMatch); } } catch (e) { out.errors[name] = e.message; out[name] = null; }
    onStep(name);
  }));
  return out;
}

export const PARTS_PER_PLAYER = 8;

// Ask OpenDota to parse one replay (only works while Valve still hosts it, ~10 days).
export const requestParse = (matchId) => request(`/request/${matchId}`, { method: 'POST', retries: 0 });

// One whole match: all ten players, plus the gold graph, fights and objectives when the replay has been parsed.
export const getMatch = (matchId) => request(`/matches/${matchId}`, { retries: 1 });
