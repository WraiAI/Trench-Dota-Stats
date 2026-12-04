// Optional second data source: STRATZ (https://stratz.com/api). Needs a free personal token in
// .env (STRATZ_API_TOKEN). Adds the exact position played and STRATZ's own per-match performance
// score (IMP), and fills in games OpenDota is missing or hiding.
const endpoint = () => process.env.STRATZ_API_URL || 'https://api.stratz.com/graphql';   // read at call time: .env loads after imports
const GAP_MS = 400;          // free tokens allow 20 calls/second and 250/minute
const PAGE = 100;            // STRATZ's maximum page size
const KEEP_DAYS = 370;
const MAX_PAGES = 30;

export const stratzConfigured = () => !!process.env.STRATZ_API_TOKEN;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let chain = Promise.resolve(), lastCall = 0;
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

// Field lists are data so the client can heal itself: if STRATZ renames or removes an optional
// field, the error names it, we drop it and ask again instead of losing the whole source.
const FIELDS = {
  top: ['matchCount', 'winCount'],
  account: ['name', 'isAnonymous', 'seasonRank', 'smurfFlag'],
  match: ['id', 'startDateTime', 'durationSeconds', 'gameMode', 'lobbyType'],
  player: ['isVictory', 'isRadiant', 'heroId', 'position', 'lane', 'role', 'imp', 'award', 'kills', 'deaths', 'assists',
    'goldPerMinute', 'experiencePerMinute', 'numLastHits', 'numDenies', 'heroDamage', 'towerDamage', 'heroHealing', 'networth', 'partyId'],
};
const REQUIRED = new Set(['id', 'startDateTime', 'durationSeconds', 'isVictory', 'isRadiant', 'heroId']);
export const droppedFields = new Set();
const keep = (group) => FIELDS[group].filter((f) => !droppedFields.has(f)).join(' ');
const buildQuery = () => `query ($id: Long!, $take: Int!, $skip: Int!) { player(steamAccountId: $id) { ${keep('top')} ${keep('account') ? `steamAccount { ${keep('account')} }` : ''} matches(request: { take: $take, skip: $skip }) { ${keep('match')} players(steamAccountId: $id) { ${keep('player')} } } } }`;

async function gql(variables) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const res = await schedule(() => fetch(endpoint(), {
      method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'STRATZ_API', authorization: 'Bearer ' + process.env.STRATZ_API_TOKEN },
      body: JSON.stringify({ query: buildQuery(), variables }),
    }));
    if (res.status === 401 || res.status === 403) { const e = new Error(`Stratz rejected the token (HTTP ${res.status}) – check STRATZ_API_TOKEN in .env`); e.auth = true; throw e; }
    if (res.status === 429 || res.status >= 500) { if (attempt >= 3) throw new Error(`Stratz ${res.status}`); await sleep(4000 * (attempt + 1)); continue; }
    const body = await res.json().catch(() => null);
    if (body?.errors?.length) {
      const bad = body.errors.map((e) => String(e.message).match(/Cannot query field ['"\\]*(\w+)/)?.[1]).filter((f) => f && !REQUIRED.has(f) && !droppedFields.has(f));
      if (bad.length) { bad.forEach((f) => droppedFields.add(f)); continue; }   // retry without the fields STRATZ no longer has
      throw new Error('Stratz: ' + String(body.errors[0].message).slice(0, 160));
    }
    if (!res.ok || !body?.data) throw new Error(`Stratz ${res.status}`);
    return body.data;
  }
  throw new Error('Stratz: too many retries');
}

const STANDARD_MODES = new Set(['ALL_PICK', 'ALL_PICK_RANKED', 'CAPTAINS_MODE', 'CAPTAINS_DRAFT', 'RANDOM_DRAFT', 'SINGLE_DRAFT', 'ALL_RANDOM', 'LEAST_PLAYED', 1, 2, 3, 4, 5, 12, 16, 22]);
const LANES = { SAFE_LANE: 1, MID_LANE: 2, OFF_LANE: 3, JUNGLE: 4, 1: 1, 2: 2, 3: 3, 4: 4 };
const posNumber = (v) => { const n = +String(v ?? '').replace('POSITION_', ''); return n >= 1 && n <= 5 ? n : null; };

function slim(m) {
  const p = m.players?.[0];
  if (!p || m.id == null || !m.startDateTime) return null;
  return {
    id: +m.id, t: +m.startDateTime, dur: m.durationSeconds, win: !!p.isVictory, rad: !!p.isRadiant, hero: p.heroId,
    pos: posNumber(p.position), lane: LANES[p.lane] ?? null, imp: typeof p.imp === 'number' ? p.imp : null, award: p.award && p.award !== 'NONE' ? p.award : null,
    k: p.kills, d: p.deaths, a: p.assists, gpm: p.goldPerMinute, xpm: p.experiencePerMinute, lh: p.numLastHits, dn: p.numDenies,
    hd: p.heroDamage, td: p.towerDamage, hh: p.heroHealing, nw: p.networth, party: p.partyId ?? null,
    std: m.gameMode == null ? true : STANDARD_MODES.has(m.gameMode),
  };
}

// Pulls the player's matches newest first and stops at the first page that reaches games already
// cached (or a year back), so a refresh after the first one costs a single call.
export async function fetchStratzPlayer(id, previous = null) {
  const known = new Map((previous?.matches || []).map((m) => [m.id, m]));
  const cutoff = Date.now() / 1000 - KEEP_DAYS * 86400;
  const fresh = [];
  let info = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await gql({ id, take: PAGE, skip: page * PAGE });
    const pl = data.player;
    if (!pl) break;
    info ??= { name: pl.steamAccount?.name ?? null, anonymous: !!pl.steamAccount?.isAnonymous, seasonRank: pl.steamAccount?.seasonRank ?? null, smurfFlag: pl.steamAccount?.smurfFlag ?? null, matchCount: pl.matchCount ?? null, winCount: pl.winCount ?? null };
    const rows = (pl.matches || []).map(slim).filter(Boolean);
    let overlap = false;
    for (const m of rows) { if (known.has(m.id)) overlap = true; fresh.push(m); }
    if (overlap || (pl.matches || []).length < PAGE || rows.some((m) => m.t < cutoff)) break;
  }
  const added = fresh.filter((m) => !known.has(m.id)).length;
  const matches = [...new Map([...known.values(), ...fresh].map((m) => [m.id, m])).values()].filter((m) => m.t >= cutoff).sort((a, b) => b.t - a.t);
  return { fetchedAt: Date.now(), ...(info || {}), matches, added, dropped: [...droppedFields] };
}
