// Turns raw OpenDota data into ratings, strengths/weaknesses, pair compatibility,
// draft pools and suggested 5-stacks. Pure functions, no I/O.
import { buildParty } from './party.js';
import { matchPosition, learnBenchmarks, expected, zScore, activityWeights, METRICS, FULL_WEEK, METHOD } from './calibrate.js';
import { mergeSources } from './sources.js';
import { buildHeroBoard } from './heroes.js';
import { playStyle } from './style.js';

const clamp = (x, a = 0, b = 100) => Math.max(a, Math.min(b, x));
const scale = (x, lo, hi) => (x == null || !isFinite(x) ? null : clamp(((x - lo) / (hi - lo)) * 100));
const lerp = (a, b, t) => a + (b - a) * t;
const mean = (arr) => { const v = arr.filter((x) => x != null && isFinite(x)); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
const round = (x, d = 0) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);
const pct = (x) => Math.round(x * 100) + '%';

const MEDALS = ['', 'Herald', 'Guardian', 'Crusader', 'Archon', 'Legend', 'Ancient', 'Divine', 'Immortal'];
export const POSITIONS = { 1: 'Carry', 2: 'Mid', 3: 'Offlane', 4: 'Soft support', 5: 'Hard support' };
// Laning and Vision need parsed replays, so they can be null. Hero-pool breadth is deliberately NOT an axis:
// it rewards lifetime volume across dead patches and says nothing about current form.
export const AXES = ['Farming', 'Fighting', 'Pushing', 'Teamplay', 'Survival', 'Laning', 'Vision', 'Winning', 'Impact'];
export { METHOD };
// How far one "typical game-to-game spread" above the position's norm moves an axis from 50.
// Averages over many games vary far less than single games, hence the large factors.
const GAIN = { Farming: 55, Fighting: 75, Pushing: 55, Teamplay: 75, Survival: 58, Laning: 65, Vision: 60, Impact: 70 };
const SHRINK_GAMES = 10;   // a rating built on this many full-weight games sits halfway between the evidence and the prior
// What matters for each kind of player when axes are rolled into one performance number.
export const W_CORE = { Farming: 1.2, Fighting: 1.2, Pushing: 0.8, Teamplay: 0.8, Survival: 1, Laning: 0.8, Vision: 0, Impact: 1.5 };
export const W_SUPPORT = { Farming: 0.3, Fighting: 0.9, Pushing: 0.3, Teamplay: 1.2, Survival: 1, Laning: 0.5, Vision: 1.1, Impact: 1.5 };
const PERF_AXES = ['Farming', 'Fighting', 'Pushing', 'Teamplay', 'Survival'];
const TOP_HERO_GAMES = 5;    // games on a hero before it can be one of a player's top three
const RATING_GAMES = 100;   // newest games used for ratings
const MIN_PARSED = 8;       // parsed replays needed before Laning/Vision are scored
const META_MIN_GAMES = 8;   // games in the 6-month window before a hero counts as in-form/losing

export function rankInfo(tier, leaderboard) {
  if (!tier) return { label: 'Unranked / hidden', score: null };
  const medal = Math.floor(tier / 10), star = tier % 10;
  if (medal >= 8) return { label: leaderboard ? `Immortal #${leaderboard}` : 'Immortal', score: 100 };
  const v = (medal - 1) * 5 + Math.max(1, Math.min(5, star));
  return { label: `${MEDALS[medal] || 'Unknown'} ${star || ''}`.trim(), score: (v / 36) * 100 };
}

// Wilson lower bound: ranks "62% over 200 games" above "100% over 3 games".
function wilson(wins, n) {
  if (!n) return 0;
  const z = 1.64, p = wins / n;
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / (1 + (z * z) / n);
}

function safeAvatar(url) {
  return typeof url === 'string' && /^https:\/\/avatars\.[a-z.]*steamstatic\.com\/[\w./-]+$/.test(url) ? url : null;
}

function roleProfile(matches, counts) {
  const c = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let unknownCore = 0, known = 0;
  for (const m of matches) {
    const p = matchPosition(m);
    if (p === 'support') { c[4] += 0.5; c[5] += 0.5; }
    else if (p === 'core') unknownCore++;
    else { c[p]++; known++; }
  }
  // Spread cores with no lane data using known recent lanes plus lifetime lane counts as a prior.
  const life = counts?.lane_role || {};
  const lifeCore = [1, 2, 3].map((k) => life[k]?.games || 0);
  const lifeTotal = lifeCore.reduce((s, x) => s + x, 0);
  const prior = [1, 2, 3].map((k, i) => c[k] + (lifeTotal ? (lifeCore[i] / lifeTotal) * 10 : 10 / 3));
  const priorTotal = prior.reduce((s, x) => s + x, 0);
  [1, 2, 3].forEach((k, i) => { c[k] += unknownCore * (prior[i] / priorTotal); });
  const total = Object.values(c).reduce((s, x) => s + x, 0) || 1;
  const affinities = {};
  for (const k of [1, 2, 3, 4, 5]) affinities[k] = round(c[k] / total, 3);
  // Decide core vs support first, so a 4/5 split doesn't lose to a single core role.
  const candidates = affinities[4] + affinities[5] >= 0.5 ? [4, 5] : [1, 2, 3];
  const primary = candidates.sort((x, y) => affinities[y] - affinities[x])[0];
  const top = affinities[primary] || 1;
  const comfort = {};
  for (const k of [1, 2, 3, 4, 5]) comfort[k] = Math.min(1, round(affinities[k] / top, 3));
  return {
    primary, label: POSITIONS[primary], affinities, comfort,
    supportShare: round(affinities[4] + affinities[5], 3),
    laneDataShare: matches.length ? round(known / matches.length, 2) : 0,
  };
}

const tierOf = (power) => (power == null ? '–' : power >= 85 ? 'S' : power >= 72 ? 'A' : power >= 58 ? 'B' : power >= 44 ? 'C' : 'D');

export function analyzePlayer(raw, heroMap, snapshots = [], frame = null, ctx = {}) {
  const id = raw.id;
  const p = raw.profile?.profile;
  const src = mergeSources(raw);
  let wins = raw.wl?.win || 0, losses = raw.wl?.lose || 0;
  if (!wins && !losses && raw.stratz?.matchCount) { wins = raw.stratz.winCount || 0; losses = raw.stratz.matchCount - wins; }   // OpenDota hidden: lifetime totals from STRATZ
  const totalGames = wins + losses;
  const allMatches = (frame ? src.year.filter((m) => m.start_time * 1000 >= frame.from && m.start_time * 1000 <= frame.to) : src.matches).filter((m) => m.duration >= 600 && m.radiant_win != null).sort((x, y) => y.start_time - x.start_time);
  const matches = frame ? allMatches : allMatches.slice(0, RATING_GAMES);   // a chosen time frame uses every game inside it
  const base = {
    id, name: p?.personaname || `Player ${id}`, avatar: safeAvatar(p?.avatarfull), country: p?.loccountrycode || null,
    plus: !!p?.plus, fetchedAt: raw.fetchedAt, errors: Object.keys(raw.errors || {}), history: snapshots,
    hidden: raw.hidden || null, stratz: src.stratz,
    links: { dotabuff: `https://www.dotabuff.com/players/${id}`, opendota: `https://www.opendota.com/players/${id}` },
  };
  const rank = rankInfo(raw.profile?.rank_tier, raw.profile?.leaderboard_rank);
  // A player with nothing to analyse still shows their last saved rating instead of a blank card.
  const last = [...snapshots].reverse().find((h) => h.power != null);
  const lastKnown = last ? { power: last.power, t: last.t, tier: tierOf(last.power) } : null;
  if (!totalGames && !matches.length) {
    return { ...base, private: true, _matches: [], rankLabel: rank.label, power: null, tier: '–', axes: null, lastKnown,
      note: p?.fh_unavailable ? 'OpenDota is hiding this account: Valve reports its match history as unavailable. In Dota 2 open Settings → Options → Advanced Options, tick "Expose Public Match Data", play one game, then press Refresh here.'
        : p ? 'Match data is private (player has "Expose Public Match Data" off) or the account has no public games.'
        : 'No profile data returned by OpenDota for this account.' };
  }

  if (frame && !matches.length) return { ...base, private: true, noGames: true, _matches: [], rankLabel: rank.label, power: null, tier: '–', axes: null, note: `No games played in this time frame (${frame.label}).` };

  if (!matches.length) return { ...base, private: true, _matches: [], rankLabel: rank.label, power: null, tier: '–', axes: null, lastKnown, note: `No recent ranked or unranked games came back for this account (${totalGames} lifetime games on record). Press Refresh to try again.` };

  const won = (m) => (m.player_slot < 128) === m.radiant_win;
  const n = matches.length;
  const per = (f) => mean(matches.map(f));
  const perMin = (key) => per((m) => (m[key] == null ? null : m[key] / (m.duration / 60)));
  const recentWins = matches.filter(won).length;
  const k = per((m) => m.kills), d = per((m) => m.deaths), a = per((m) => m.assists);
  const recent = {
    n, wins: recentWins, winrate: n ? recentWins / n : null,
    kills: round(k, 1), deaths: round(d, 1), assists: round(a, 1),
    kda: n ? round((k + a) / Math.max(1, d), 2) : null,
    gpm: round(per((m) => m.gold_per_min)), xpm: round(per((m) => m.xp_per_min)),
    lhpm: round(perMin('last_hits'), 1), heroDmgPm: round(perMin('hero_damage')),
    towerDmgPm: round(perMin('tower_damage')), healPm: round(perMin('hero_healing')),
    deathsPer10: round(per((m) => m.deaths / (m.duration / 600)), 2),
    assistsPer10: round(per((m) => m.assists / (m.duration / 600)), 2),
    avgMinutes: round(per((m) => m.duration / 60)),
    form: matches.slice(0, 20).map((m) => (won(m) ? 1 : 0)),
    firstAt: n ? matches[n - 1].start_time * 1000 : null,
    lastAt: n ? matches[0].start_time * 1000 : null,
  };

  const role = roleProfile(matches, raw.counts);
  const s = role.supportShare; // 0 = pure core, 1 = pure support

  // How much each game counts: one-off games in quiet weeks say little about form.
  const activity = activityWeights([...src.year, ...src.matches]);
  const wOf = (m) => activity.get(m.match_id)?.w ?? 1;
  const nEff = matches.reduce((t, m) => t + wOf(m), 0);
  const quiet = matches.filter((m) => (activity.get(m.match_id)?.c ?? FULL_WEEK) < FULL_WEEK).length;
  const sample = { games: n, effective: round(nEff, 1), quietGames: quiet, level: nEff >= 40 ? 'high' : nEff >= 15 ? 'medium' : 'low' };
  const posOf = new Map(matches.map((m) => [m, matchPosition(m)]));
  const isSupport = (m) => { const pos = posOf.get(m); return pos === 'support' || pos >= 4; };

  // Deep stats: only from replays OpenDota has parsed.
  const parsed = matches.filter((m) => m.version != null);
  const perParsed = (f) => mean(parsed.map(f));
  const deep = {
    n: parsed.length, share: n ? round(parsed.length / n, 2) : 0, scored: parsed.length >= MIN_PARSED,
    laneEff: round(perParsed((m) => m.lane_efficiency_pct)),
    obsPer10: round(perParsed((m) => (m.purchase_ward_observer || 0) / (m.duration / 600)), 2),
    senPer10: round(perParsed((m) => (m.purchase_ward_sentry || 0) / (m.duration / 600)), 2),
    stunsPerMin: round(perParsed((m) => (m.stuns == null ? null : m.stuns / (m.duration / 60))), 2),
    apm: round(perParsed((m) => m.actions_per_min)),
    roamShare: round(perParsed((m) => (m.is_roaming == null ? null : +m.is_roaming)), 2),
    parseable: allMatches.filter((m) => m.version == null && Date.now() - m.start_time * 1000 < 9 * 864e5).length,
  };
  deep.wardsPer10 = deep.n ? round(deep.obsPer10 + deep.senPer10, 2) : null;

  // Hero pool
  const heroName = (hid) => heroMap[hid]?.localized_name || `Hero ${hid}`;
  const heroImg = (hid) => heroMap[hid]?.img || null;
  const toHero = (h) => ({ id: +h.hero_id, name: heroName(h.hero_id), img: heroImg(h.hero_id), games: h.games, wins: h.win, wr: h.win / h.games });
  const life = (raw.heroes || []).filter((h) => h.games > 0).map(toHero);
  const lifeGames = life.reduce((t, h) => t + h.games, 0) || 1;
  const topHeroes = [...life].sort((x, y) => y.games - x.games).slice(0, 10);
  // "Current" hero stats: the last ~6 months only, so results from long-dead patches don't define the player.
  const frameHeroes = () => { const g = new Map(); for (const m of allMatches) { const e = g.get(m.hero_id) || { hero_id: m.hero_id, games: 0, win: 0 }; e.games++; if (won(m)) e.win++; g.set(m.hero_id, e); } return [...g.values()]; };
  const tally = (rows) => { const g = new Map(); for (const m of rows) { const e = g.get(m.hero_id) || { hero_id: m.hero_id, games: 0, win: 0 }; e.games++; if (won(m)) e.win++; g.set(m.hero_id, e); } return [...g.values()]; };
  const sixMonths = Date.now() / 1000 - 180 * 86400;
  const recentTable = (raw.heroesRecent || []).some((h) => h.games > 0) ? raw.heroesRecent : tally(src.year.filter((m) => m.duration >= 600 && m.start_time >= sixMonths));
  const meta = (frame ? frameHeroes() : recentTable).filter((h) => h.games > 0).map(toHero);
  const window = frame ? frame.label : 'last 6 months';
  const metaMin = frame ? Math.max(5, Math.min(META_MIN_GAMES, Math.round(n / 12))) : META_MIN_GAMES;   // short windows need a lower bar
  const metaById = new Map(meta.map((h) => [h.id, h]));
  const metaHeroes = [...meta].sort((x, y) => y.games - x.games).slice(0, 10);
  const byWilson = (x, y) => wilson(y.wins, y.games) - wilson(x.wins, x.games);
  const bestHeroes = meta.filter((h) => h.games >= metaMin && h.wr >= 0.5).sort(byWilson).slice(0, 5);
  const worstHeroes = meta.filter((h) => h.games >= metaMin && h.wr < 0.45).sort((x, y) => y.games - x.games).slice(0, 4);
  const recentByHero = new Map();
  for (const m of matches) {
    const e = recentByHero.get(m.hero_id) || { id: m.hero_id, name: heroName(m.hero_id), img: heroImg(m.hero_id), games: 0, wins: 0 };
    e.games++; if (won(m)) e.wins++; recentByHero.set(m.hero_id, e);
  }
  const recentHeroes = [...recentByHero.values()].map((h) => ({ ...h, wr: h.wins / h.games })).sort((x, y) => y.games - x.games);
  const effectiveHeroes = n ? Math.exp(-recentHeroes.reduce((t, h) => t + (h.games / n) * Math.log(h.games / n), 0)) : 0;
  // Descriptive only – shown as a fact, never scored as a strength.
  const pool = { inRotation: Math.round(effectiveHeroes), sixMonth: meta.filter((h) => h.games >= 3).length, topShare: n && recentHeroes[0] ? round(recentHeroes[0].games / n, 2) : null };

  // Axis scores (0-100). Every game is compared with what is normal for the position it was played in
  // (learned from the roster's own games), weighted by activity, then averaged. 50 = normal for that position.
  const bench = ctx.bench;
  const zAxis = (metric, only = () => true) => {
    let sw = 0, sz = 0, cnt = 0;
    for (const m of matches) {
      if (!only(m)) continue;
      const x = METRICS[metric](m);
      if (x == null || !isFinite(x)) continue;
      const w = wOf(m);
      sz += w * zScore(x, expected(bench, posOf.get(m), role.affinities, metric)); sw += w; cnt++;
    }
    return cnt ? { z: sz / sw, n: cnt, w: sw } : null;
  };
  const blend = (...parts) => { const v = parts.filter(Boolean); return v.length ? { z: mean(v.map((x) => x.z)), n: Math.max(...v.map((x) => x.n)), w: Math.max(...v.map((x) => x.w)) } : null; };
  // Thin evidence is pulled toward a prior: the player's current-form score in a time frame, otherwise 50.
  const prior = (axis) => ctx.baseline?.[id]?.[axis] ?? 50;
  const score = (axis, r, sign = 1) => (r == null ? null : (r.w * clamp(50 + sign * GAIN[axis] * r.z) + SHRINK_GAMES * prior(axis)) / (r.w + SHRINK_GAMES));
  const laneZ = zAxis('lane'), wardZ = zAxis('wards', isSupport), impZ = zAxis('imp');
  const wWins = matches.reduce((t, m) => t + (won(m) ? wOf(m) : 0), 0);
  const shrunkRecentWr = (wWins + 10) / (nEff + 20);
  const lifeWr = totalGames ? wins / totalGames : shrunkRecentWr;
  deep.supportParsed = wardZ?.n || 0;
  deep.supportWardsPer10 = round(mean(parsed.filter(isSupport).map(METRICS.wards)), 2);
  const impAvg = round(mean(matches.map((m) => m.imp)), 1);
  const axes = n ? {
    Farming: score('Farming', blend(zAxis('gpm'), zAxis('lhpm'))),
    Fighting: score('Fighting', blend(zAxis('hdpm'), zAxis('kda'))),
    Pushing: score('Pushing', zAxis('push')),
    Teamplay: score('Teamplay', zAxis('ap10')),
    Survival: score('Survival', zAxis('dp10'), -1),
    Laning: laneZ && laneZ.n >= MIN_PARSED ? score('Laning', laneZ) : null,
    // Warding is a support job: judged only on the player's support games, against other supports.
    Vision: wardZ && wardZ.n >= MIN_PARSED && s >= 0.25 ? score('Vision', wardZ) : null,
    // Results lean on current form; lifetime win rate is a small anchor only.
    Winning: (nEff * (0.8 * scale(shrunkRecentWr, 0.42, 0.6) + 0.2 * scale(lifeWr, 0.46, 0.56)) + SHRINK_GAMES * prior('Winning')) / (nEff + SHRINK_GAMES),
    // STRATZ's own per-match performance score, already adjusted for hero, position and bracket.
    Impact: impZ && impZ.n >= 10 ? score('Impact', impZ) : null,
  } : null;
  if (axes) for (const key of AXES) axes[key] = axes[key] == null ? null : Math.round(axes[key]);

  // Performance: the axes rolled together with weights that follow the role the player actually plays.
  let perf = null;
  if (axes) {
    let tw = 0, tv = 0;
    for (const ax in W_CORE) { if (axes[ax] == null) continue; const w = lerp(W_CORE[ax], W_SUPPORT[ax], s); tw += w; tv += w * axes[ax]; }
    perf = tw ? tv / tw : null;
  }
  // Power rating: medal is the best single skill signal; recent performance and results adjust it.
  const experience = scale(Math.log10(Math.max(1, totalGames || n)), 2, 4);
  let power = null, powerBasis = '';
  if (rank.score != null && perf != null) { power = 0.5 * rank.score + 0.25 * perf + 0.15 * axes.Winning + 0.1 * experience; powerBasis = 'medal 50% · role-weighted performance 25% · results 15% · experience 10%'; }
  else if (perf != null) { power = 0.55 * perf + 0.3 * axes.Winning + 0.15 * experience; powerBasis = 'no visible medal: performance 55% · results 30% · experience 15%'; }
  else if (rank.score != null) { power = rank.score; powerBasis = 'medal only (no recent matches)'; }
  if (sample.level === 'low') powerBasis += `\nLow sample: only ${n} game${n === 1 ? '' : 's'} (worth ${sample.effective}) – pulled toward ${ctx.baseline?.[id] ? 'the current-form rating' : 'average'}`;
  power = power == null ? null : Math.round(power);
  const tier = tierOf(power);

  // Strengths and weaknesses
  const strengths = [], weaknesses = [];
  const axisNote = {
    Farming: `${recent.gpm} GPM, ${recent.lhpm} last hits/min`,
    Fighting: `${recent.kda} KDA, ${recent.heroDmgPm} hero dmg/min`,
    Pushing: `${recent.towerDmgPm} tower dmg/min`,
    Teamplay: `${recent.assistsPer10} assists per 10 min`,
    Survival: `${recent.deathsPer10} deaths per 10 min`,
    Laning: `${deep.laneEff}% lane efficiency at 10 min (${deep.n} parsed games)`,
    Vision: `${deep.supportWardsPer10} wards bought per 10 min in ${deep.supportParsed} parsed support games`,
    Winning: `${pct(recent.winrate ?? 0)} last ${n}, ${pct(lifeWr)} lifetime`,
    Impact: `${impAvg > 0 ? '+' : ''}${impAvg} average STRATZ IMP over ${impZ?.n || 0} games (0 = normal for the hero and bracket)`,
  };
  if (axes) {
    const sorted = AXES.filter((x) => axes[x] != null).map((x) => [x, axes[x]]).sort((x, y) => y[1] - x[1]);
    sorted.filter(([, v]) => v >= 65).slice(0, 3).forEach(([x, v]) => strengths.push({ title: `${x} (${v})`, detail: axisNote[x] }));
    if (!strengths.length) strengths.push({ title: `${sorted[0][0]} (${sorted[0][1]}) – best area`, detail: axisNote[sorted[0][0]] });
    sorted.reverse().filter(([, v]) => v <= 38).slice(0, 3).forEach(([x, v]) => weaknesses.push({ title: `${x} (${v})`, detail: axisNote[x] }));
    if (!weaknesses.length) weaknesses.push({ title: `${sorted[0][0]} (${sorted[0][1]}) – weakest area`, detail: axisNote[sorted[0][0]] });
  }
  if (bestHeroes.length) strengths.push({ title: `In-form heroes (${window})`, detail: bestHeroes.slice(0, 3).map((h) => `${h.name} ${pct(h.wr)} over ${h.games}`).join(' · ') });
  if (worstHeroes.length) weaknesses.push({ title: `Losing heroes they keep picking (${window})`, detail: worstHeroes.slice(0, 3).map((h) => `${h.name} ${pct(h.wr)} over ${h.games}`).join(' · ') });
  if (n >= 20 && (!frame || frame.to > Date.now() - 864e5)) {   // streaks only mean something for a window that reaches today
    const last20 = mean(recent.form);
    if (last20 >= 0.6) strengths.push({ title: 'Hot streak', detail: `${pct(last20)} over the last 20 games` });
    if (last20 <= 0.4) weaknesses.push({ title: 'Cold streak', detail: `${pct(last20)} over the last 20 games` });
  }
  const split = (test) => { const g = matches.filter(test); return { n: g.length, wr: g.length ? g.filter(won).length / g.length : null }; };
  const short = split((m) => m.duration < 1800), long = split((m) => m.duration > 2700);
  if (short.n >= 8 && long.n >= 8 && Math.abs(short.wr - long.wr) >= 0.15) {
    const lateBetter = long.wr > short.wr;
    (lateBetter ? strengths : weaknesses).push({ title: lateBetter ? 'Closes long games' : 'Fades in long games', detail: `${pct(long.wr)} in 45+ min games (${long.n}) vs ${pct(short.wr)} under 30 min (${short.n})` });
  }
  if (recentHeroes[0] && n >= 20 && recentHeroes[0].games / n >= 0.4) {
    const h = recentHeroes[0];
    (h.wr >= 0.55 ? strengths : weaknesses).push({ title: h.wr >= 0.55 ? `${h.name} specialist` : `Leans too hard on ${h.name}`, detail: `${pct(h.games / n)} of recent games on one hero at ${pct(h.wr)} – easy to ban or counter` });
  }

  // Per-match records reused by the party log, digest, trend and draft pools.
  // `role` resolves games with no lane data to the player's usual core or support position (`sure` = false).
  const usual = (list) => [...list].sort((x, y) => role.affinities[y] - role.affinities[x])[0];
  const usualCore = usual([1, 2, 3]), usualSupport = usual([4, 5]);
  const proc = allMatches.map((m) => {
    const pos = matchPosition(m);
    return { id: m.match_id, t: m.start_time * 1000, dur: m.duration, win: won(m), radiant: m.player_slot < 128, hero: m.hero_id, pos,
      role: pos === 'core' ? usualCore : pos === 'support' ? usualSupport : pos, sure: typeof pos === 'number', imp: m.imp ?? null, k: m.kills || 0, d: m.deaths || 0, a: m.assists || 0 };
  });

  // Per-game records for the Heroes tab: the chosen time frame, otherwise the last 6 months.
  // `perf` scores one game against what is normal for the position it was played in (50 = normal),
  // using the same role weights as the power rating.
  const heroGames = frame ? allMatches : [...new Map([...src.year, ...src.matches].map((m) => [m.match_id, m])).values()].filter((m) => m.duration >= 600 && m.radiant_win != null && m.start_time >= sixMonths);
  const heroRows = heroGames.map((m) => {
    const pos = matchPosition(m), W = pos === 'support' || pos >= 4 ? W_SUPPORT : W_CORE;
    const z = (metric) => { const x = METRICS[metric](m); return x == null || !isFinite(x) ? null : zScore(x, expected(bench, pos, role.affinities, metric)); };
    const dz = z('dp10');
    const parts = { Farming: mean([z('gpm'), z('lhpm')]), Fighting: mean([z('hdpm'), z('kda')]), Pushing: z('push'), Teamplay: z('ap10'), Survival: dz == null ? null : -dz, Impact: z('imp') };
    let tw = 0, tv = 0;
    for (const ax in parts) if (parts[ax] != null) { tw += W[ax]; tv += W[ax] * (50 + GAIN[ax] * parts[ax]); }
    return { hero: m.hero_id, role: pos === 'core' ? usualCore : pos === 'support' ? usualSupport : pos, sure: typeof pos === 'number', win: won(m), w: wOf(m), perf: tw ? tv / tw : null,
      dur: m.duration, k: m.kills || 0, d: m.deaths || 0, a: m.assists || 0, gpm: m.gold_per_min, lh: m.last_hits, hd: m.hero_damage, td: m.tower_damage, imp: m.imp ?? null };
  });

  // Rolling 20-game win rate, oldest to newest.
  const chrono = [...proc].reverse(), trend = [];
  for (let i = 19, w = chrono.slice(0, 19).filter((m) => m.win).length; i < chrono.length; i++) {
    w += chrono[i].win ? 1 : 0;
    trend.push({ t: chrono[i].t, v: w / 20 });
    w -= chrono[i - 19].win ? 1 : 0;
  }

  // Draft pools: hero records per estimated position, blended with the 6-month record.
  const posHeroes = { 1: new Map(), 2: new Map(), 3: new Map(), 4: new Map(), 5: new Map() };
  for (const m of proc) {
    for (const pos of m.pos === 'core' ? [1, 2, 3] : m.pos === 'support' ? [4, 5] : [m.pos]) {
      const e = posHeroes[pos].get(m.hero) || { games: 0, wins: 0 };
      e.games++; if (m.win) e.wins++; posHeroes[pos].set(m.hero, e);
    }
  }
  const TAGS = { 1: ['Carry'], 2: ['Carry', 'Nuker'], 3: ['Initiator', 'Durable'], 4: ['Support'], 5: ['Support'] };
  const slim = (h, extra = {}) => ({ id: h.id, name: h.name, img: h.img, games: h.games, wr: round(h.wr, 3), ...extra });
  const draft = { avoid: meta.filter((h) => h.games >= 6 && h.wr < 0.42).sort((x, y) => y.games - x.games).slice(0, 6).map((h) => slim(h)) };
  for (const pos of [1, 2, 3, 4, 5]) {
    const list = [...posHeroes[pos]].filter(([, e]) => e.games >= 2).map(([hid, e]) => {
      const m6 = metaById.get(+hid);
      return { id: +hid, name: heroName(hid), img: heroImg(hid), games: e.games, wr: e.wins / e.games,
        score: 0.6 * wilson(e.wins, e.games) + 0.4 * (m6 ? wilson(m6.wins, m6.games) : wilson(e.wins, e.games)) };
    }).sort((x, y) => y.score - x.score).slice(0, 10);
    if (list.length < 4) {
      // Rarely plays this role: fall back to in-form heroes whose tags suit it.
      for (const h of [...meta].filter((x) => x.games >= 3).sort(byWilson)) {
        if (list.length >= 6) break;
        if (!list.some((x) => x.id === h.id) && TAGS[pos].some((tag) => heroMap[h.id]?.roles?.includes(tag))) list.push({ ...h, score: wilson(h.wins, h.games) * 0.8, inferred: true });
      }
    }
    draft[pos] = list.map((h) => slim(h, { score: round(h.score, 3), inferred: !!h.inferred }));
  }

  const peers = {};
  for (const x of raw.peers || []) peers[x.account_id] = { games: x.with_games, wins: x.with_win, against: x.against_games, againstWins: x.against_win };

  return {
    ...base, private: false, rankTier: raw.profile?.rank_tier || null, rankLabel: rank.label, rankScore: round(rank.score),
    mmrEstimate: raw.profile?.computed_mmr ? Math.round(raw.profile.computed_mmr) : null,
    totalGames, wins, losses, winrate: totalGames ? wins / totalGames : null,
    recent, role, axes, perf: round(perf), experience: round(experience), power, powerBasis, tier, sample, impAvg: impZ ? impAvg : null,
    strengths, weaknesses, topHeroes, metaHeroes, bestHeroes, worstHeroes, recentHeroes: recentHeroes.slice(0, 8),
    deep, pool, trend, draft, _matches: proc, _heroRows: heroRows,
    heroShares: Object.fromEntries(life.map((h) => [h.id, h.games / lifeGames])), peers,
    stale: recent.lastAt ? Date.now() - recent.lastAt > 60 * 864e5 : true,
  };
}

// ---------- Pair compatibility ----------
function bestRoleSplit(a, b) {
  let best = { fit: 0, a: 1, b: 5 };
  for (let i = 1; i <= 5; i++) for (let j = 1; j <= 5; j++) {
    if (i === j) continue;
    // Tiny bonus breaks ties in favour of each player's main role.
    const fit = (a.role.comfort[i] + b.role.comfort[j]) / 2 + (i === a.role.primary ? 0.001 : 0) + (j === b.role.primary ? 0.001 : 0);
    if (fit > best.fit) best = { fit, a: i, b: j };
  }
  return best;
}

export function pairCompatibility(a, b) {
  const h = a.peers?.[b.id] || b.peers?.[a.id] || { games: 0, wins: 0 };
  const reasons = [];
  const split = bestRoleSplit(a, b);
  const roleScore = Math.min(100, split.fit * 100);
  reasons.push(a.role.primary === b.role.primary && roleScore < 80
    ? `Both main ${POSITIONS[a.role.primary]} – one has to move (best split: ${a.name} ${POSITIONS[split.a]}, ${b.name} ${POSITIONS[split.b]})`
    : `Roles fit: ${a.name} ${POSITIONS[split.a]} + ${b.name} ${POSITIONS[split.b]}`);

  const gap = Math.abs((a.power ?? 50) - (b.power ?? 50));
  const skillScore = clamp(100 - gap * 3.2);
  reasons.push(gap <= 8 ? `Similar level (power ${a.power} vs ${b.power})` : `Skill gap of ${gap} power – matchmaking will stretch for the lower player`);

  const ids = new Set([...Object.keys(a.heroShares), ...Object.keys(b.heroShares)]);
  let overlap = 0;
  for (const id of ids) overlap += Math.min(a.heroShares[id] || 0, b.heroShares[id] || 0);
  const heroScore = clamp((1 - overlap * 1.6) * 100);
  if (overlap > 0.3) reasons.push(`Hero pools overlap ${pct(overlap)} – expect to fight over picks`);

  const complement = scale(mean(PERF_AXES.map((x) => Math.max(a.axes[x], b.axes[x]))), 45, 80);
  const covered = PERF_AXES.filter((x) => Math.min(a.axes[x], b.axes[x]) <= 40 && Math.max(a.axes[x], b.axes[x]) >= 60);
  if (covered.length) reasons.push(`Cover each other on ${covered.join(', ').toLowerCase()}`);
  const shared = PERF_AXES.filter((x) => a.axes[x] <= 40 && b.axes[x] <= 40);
  if (shared.length) reasons.push(`Shared weakness: ${shared.join(', ').toLowerCase()}`);

  let histScore = null, histWeight = 0;
  if (h.games >= 5) {
    const wr = (h.wins + 5) / (h.games + 10);
    histScore = scale(wr, 0.42, 0.62);
    histWeight = 0.45 * Math.min(1, h.games / 40);
    reasons.unshift(`Played ${h.games} games together: ${pct(h.wins / h.games)} win rate`);
  } else reasons.push(h.games ? `Only ${h.games} games together – too few to judge` : 'No recorded games together');

  const model = 0.4 * roleScore + 0.25 * skillScore + 0.2 * complement + 0.15 * heroScore;
  const score = Math.round(histWeight * (histScore ?? 0) + (1 - histWeight) * model);
  return {
    a: a.id, b: b.id, score, reasons,
    history: { games: h.games, wins: h.wins, winrate: h.games ? h.wins / h.games : null },
    parts: { roles: Math.round(roleScore), skill: Math.round(skillScore), complement: Math.round(complement), heroes: Math.round(heroScore), history: histScore == null ? null : Math.round(histScore) },
    verdict: score >= 75 ? 'Great duo' : score >= 62 ? 'Good fit' : score >= 48 ? 'Workable' : 'Poor fit',
  };
}

// ---------- 5-stack builder ----------
function permutations(arr) {
  if (arr.length <= 1) return [arr];
  return arr.flatMap((x, i) => permutations([...arr.slice(0, i), ...arr.slice(i + 1)]).map((r) => [x, ...r]));
}
function combinations(arr, k, start = 0, cur = [], out = []) {
  if (cur.length === k) { out.push([...cur]); return out; }
  for (let i = start; i < arr.length; i++) { cur.push(arr[i]); combinations(arr, k, i + 1, cur, out); cur.pop(); }
  return out;
}

export function buildTeams(players, pairs, limit = 3) {
  const pool = players.filter((p) => !p.private && p.axes);
  if (pool.length < 5) return [];
  const pairScore = new Map(pairs.map((x) => [`${Math.min(x.a, x.b)}-${Math.max(x.a, x.b)}`, x.score]));
  const perms = permutations([0, 1, 2, 3, 4]);
  const teams = combinations(pool, 5).map((five) => {
    let best = null;
    for (const perm of perms) {
      const fit = perm.reduce((t, pi, pos) => t + five[pi].role.comfort[pos + 1], 0) / 5;
      if (!best || fit > best.fit) best = { fit, perm };
    }
    const chem = mean(combinations(five, 2).map(([x, y]) => pairScore.get(`${Math.min(x.id, y.id)}-${Math.max(x.id, y.id)}`) ?? 50));
    const power = mean(five.map((p) => p.power));
    const spread = Math.max(...five.map((p) => p.power)) - Math.min(...five.map((p) => p.power));
    return {
      score: Math.round(0.4 * best.fit * 100 + 0.3 * chem + 0.3 * power - Math.max(0, spread - 25) * 0.4),
      roleFit: Math.round(best.fit * 100), chemistry: Math.round(chem), avgPower: Math.round(power), spread,
      lineup: best.perm.map((pi, pos) => ({ pos: pos + 1, role: POSITIONS[pos + 1], id: five[pi].id, name: five[pi].name, comfort: five[pi].role.comfort[pos + 1] })),
    };
  });
  return teams.sort((x, y) => y.score - x.score).slice(0, limit);
}

// baseline: {playerId: axes} from the current-form view, used as the prior inside a time frame.
export function buildState(rawPlayers, heroMap, history = {}, frame = null, baseline = null) {
  // Learn what is normal per position from the roster's own games over the rolling year, so the
  // benchmarks follow the patches without any one short window being too thin to trust.
  const yearRows = rawPlayers.map((r) => { const src = mergeSources(r); return (src.year.length ? src.year : src.matches).filter((m) => m.duration >= 600 && m.radiant_win != null).sort((x, y) => y.start_time - x.start_time); });
  const bench = learnBenchmarks(yearRows);
  const players = rawPlayers.map((r) => analyzePlayer(r, heroMap, history[r.id] || [], frame, { bench, baseline })).sort((x, y) => (y.power ?? -1) - (x.power ?? -1));
  const rated = players.filter((p) => !p.private && p.axes);
  const pairs = combinations(rated, 2).map(([a, b]) => pairCompatibility(a, b)).sort((x, y) => y.score - x.score);
  const party = buildParty(players);
  const weekAgo = Date.now() - 6 * 864e5;
  for (const p of players) {
    const base = [...(p.history || [])].reverse().find((h) => h.t <= weekAgo);
    p.delta7 = !frame && base && (base.m || 1) === METHOD && p.power != null && base.power != null ? p.power - base.power : null;
  }
  // Top three heroes by hero rating (how well they are played, not how often), then the play-style summary.
  const heroBoard = buildHeroBoard(players, frame);
  for (const p of players) {
    if (p.private) continue;
    const mine = heroBoard.rows.filter((r) => r.p === p.id && r.r === 0).sort((x, y) => y.rating - x.rating || y.games - x.games);
    const solid = mine.filter((r) => r.games >= TOP_HERO_GAMES);
    p.topThree = [...solid, ...mine.filter((r) => r.games < TOP_HERO_GAMES)].slice(0, 3)
      .map((r) => ({ ...r, id: r.h, name: heroMap[r.h]?.localized_name || `Hero ${r.h}`, img: heroMap[r.h]?.img || null, thin: r.games < TOP_HERO_GAMES }));
    p.style = playStyle(p);
  }
  // The browser gets everything except the bulky per-match records.
  const strip = ({ heroShares, peers, _matches, _heroRows, ...rest }) => rest;
  const heroes = Object.values(heroMap).map((h) => ({ id: h.id, name: h.localized_name, img: h.img })).sort((x, y) => x.name.localeCompare(y.name));
  return {
    public: { players: players.map(strip), pairs, teams: buildTeams(rated, pairs), axes: AXES, heroes, party: party.public,
      calibration: { games: bench.games, learned: bench.learned.map(String) }, method: METHOD },
    internal: { players, stackGames: party.games, heroBoard, bench },
  };
}
