// Match lookup: one game, all ten players – a written summary, a performance score each and the MVP.
// `slimMatch` cuts OpenDota's ~1 MB match record down to what is stored; `analyzeMatch` is re-run on
// every request, so the scoring can change without re-downloading anything. Pure functions, no I/O.
import { METRICS, expected, zScore } from './calibrate.js';
import { W_CORE, W_SUPPORT, POSITIONS, rankInfo } from './analyze.js';

export const MATCH_SCHEMA = 1;      // bump when slimMatch keeps different fields, so old files are re-fetched
const GAME_GAIN = 20;               // one "typical spread" above the position's norm = +20 points in a single game
const WIN_BONUS = 4;                // winners +4, losers -4: the result counts, but a great game in a loss can still be MVP
const PARTS = { norm: 0.45, team: 0.3, hero: 0.25 };

const clamp = (x, a = 0, b = 100) => Math.max(a, Math.min(b, x));
const scale = (x, lo, hi) => (x == null || !isFinite(x) ? null : clamp(((x - lo) / (hi - lo)) * 100));
const round = (x, d = 0) => (x == null || !isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const sum = (list, f) => list.reduce((t, x) => t + (f(x) || 0), 0);
const wmean = (pairs) => { let tw = 0, tv = 0; for (const [v, w] of pairs) if (v != null && isFinite(v) && w > 0) { tw += w; tv += w * v; } return tw ? tv / tw : null; };
const clock = (sec) => `${sec < 0 ? '-' : ''}${Math.floor(Math.abs(sec) / 60)}:${String(Math.floor(Math.abs(sec) % 60)).padStart(2, '0')}`;
const k1 = (x) => (Math.abs(x) >= 1000 ? (x / 1000).toFixed(1) + 'k' : String(Math.round(x)));
const pctText = (x) => Math.round(x * 100) + '%';
const list = (items) => (items.length > 1 ? items.slice(0, -1).join(', ') + ' and ' + items.at(-1) : items[0] || '');

const MODES = { 1: 'All Pick', 2: "Captains Mode", 3: 'Random Draft', 4: 'Single Draft', 5: 'All Random', 12: 'Least Played', 16: 'Captains Draft', 18: 'Ability Draft', 22: 'All Pick', 23: 'Turbo' };
const LOBBIES = { 0: 'Unranked', 1: 'Practice', 2: 'Tournament', 5: 'Team', 6: 'Solo queue', 7: 'Ranked', 9: 'Battle Cup' };

// ---------- storage shape ----------
const PLAYER_FIELDS = ['player_slot', 'account_id', 'personaname', 'hero_id', 'kills', 'deaths', 'assists', 'last_hits', 'denies',
  'gold_per_min', 'xp_per_min', 'level', 'net_worth', 'hero_damage', 'tower_damage', 'hero_healing',
  'item_0', 'item_1', 'item_2', 'item_3', 'item_4', 'item_5', 'item_neutral', 'aghanims_scepter', 'aghanims_shard',
  'rank_tier', 'party_id', 'party_size', 'leaver_status',
  // Parsed replays only:
  'lane', 'lane_role', 'is_roaming', 'position_est', 'lane_efficiency_pct', 'teamfight_participation', 'stuns',
  'obs_placed', 'sen_placed', 'camps_stacked', 'observer_kills', 'sentry_kills', 'buyback_count', 'actions_per_min'];

export function slimMatch(m) {
  const players = (m.players || []).map((p) => {
    const out = {};
    for (const f of PLAYER_FIELDS) if (p[f] != null) out[f] = p[f];
    if (p.benchmarks) { out.bench = {}; for (const k in p.benchmarks) if (p.benchmarks[k]?.pct != null) out.bench[k] = { raw: round(p.benchmarks[k].raw, 3), pct: round(p.benchmarks[k].pct, 3) }; }
    if (p.purchase) { out.purchase_ward_observer = p.purchase.ward_observer || 0; out.purchase_ward_sentry = p.purchase.ward_sentry || 0; }
    const at10 = (arr) => (Array.isArray(arr) && arr.length > 10 ? arr[10] : null);
    out.nw10 = at10(p.gold_t); out.lh10 = at10(p.lh_t); out.xp10 = at10(p.xp_t);
    if (p.damage_taken) out.damage_taken = sum(Object.values(p.damage_taken), (x) => x);
    if (p.multi_kills) out.best_multi = Math.max(0, ...Object.keys(p.multi_kills).map(Number));
    if (p.kill_streaks) out.best_streak = Math.max(0, ...Object.keys(p.kill_streaks).map(Number));
    return out;
  });
  return {
    match_id: m.match_id, start_time: m.start_time, duration: m.duration, radiant_win: m.radiant_win,
    radiant_score: m.radiant_score, dire_score: m.dire_score, game_mode: m.game_mode, lobby_type: m.lobby_type,
    patch: m.patch, region: m.region, version: m.version ?? null, first_blood_time: m.first_blood_time,
    radiant_gold_adv: m.radiant_gold_adv || null, radiant_xp_adv: m.radiant_xp_adv || null,
    objectives: (m.objectives || []).filter((o) => /ROSHAN_KILL|FIRSTBLOOD|building_kill/.test(o.type)).map(({ time, type, key, team, player_slot }) => ({ time, type, key, team, player_slot })),
    teamfights: (m.teamfights || []).map((t) => ({ start: t.start, end: t.end, deaths: t.deaths, players: (t.players || []).map((p) => ({ deaths: p.deaths, gold_delta: p.gold_delta, damage: p.damage, buybacks: p.buybacks })) })),
    players,
  };
}

// ---------- positions ----------
// OpenDota's own estimate when it gives five different positions; otherwise lane (parsed replays) and farm.
function teamPositions(team, parsed) {
  const est = team.map((p) => p.position_est);
  if (est.every((x) => x >= 1 && x <= 5) && new Set(est).size === 5) return team.map((p) => ({ pos: p.position_est, sure: true }));
  const order = [...team].sort((a, b) => (b.net_worth ?? b.gold_per_min ?? 0) - (a.net_worth ?? a.gold_per_min ?? 0));
  const rank = new Map(order.map((p, i) => [p, i]));
  const ideal = { 1: 0.5, 2: 0.5, 3: 2, 4: 3, 5: 4 }, laneOf = { 1: 1, 2: 2, 3: 3, 4: 3, 5: 1 };
  const fit = (p, pos) => -Math.abs(rank.get(p) - ideal[pos]) + (parsed && p.lane_role === laneOf[pos] ? 2.5 : 0) + (parsed && pos === 4 && (p.is_roaming || p.lane_role === 4) ? 2.5 : 0);
  let best = null, bestScore = -Infinity;
  const walk = (i, used, acc, total) => {
    if (i === team.length) { if (total > bestScore) { bestScore = total; best = [...acc]; } return; }
    for (let pos = 1; pos <= 5; pos++) if (!used.has(pos)) { used.add(pos); acc.push(pos); walk(i + 1, used, acc, total + fit(team[i], pos)); acc.pop(); used.delete(pos); }
  };
  walk(0, new Set(), [], 0);
  return team.map((p, i) => ({ pos: best?.[i] ?? 3, sure: !!parsed }));
}

// ---------- scoring ----------
function scorePlayer(p, pos, match, team, bench) {
  const support = pos >= 4, W = support ? W_SUPPORT : W_CORE;
  const row = { ...p, duration: match.duration, version: match.version };
  const z = (metric) => { const x = METRICS[metric](row); return x == null || !isFinite(x) ? null : zScore(x, expected(bench, pos, null, metric)); };
  const pts = (zv, sign = 1) => (zv == null ? null : 50 + sign * GAME_GAIN * zv);
  const both = (a, b) => (a == null ? b : b == null ? a : (a + b) / 2);
  // 1. Against the norm for this position (learned from the roster's games), same role weights as the power rating.
  const norm = wmean([
    [pts(both(z('gpm'), z('lhpm'))), W.Farming], [pts(both(z('hdpm'), z('kda'))), W.Fighting], [pts(z('push')), W.Pushing],
    [pts(z('ap10')), W.Teamplay], [pts(z('dp10'), -1), W.Survival], [pts(z('lane')), W.Laning], [support ? pts(z('wards')) : null, W.Vision],
  ]);
  // 2. Share of the team's work in this game.
  const tKills = sum(team, (x) => x.kills), tDeaths = sum(team, (x) => x.deaths), tDmg = sum(team, (x) => x.hero_damage), tTower = sum(team, (x) => x.tower_damage);
  const kp = tKills ? ((p.kills || 0) + (p.assists || 0)) / tKills : null;
  const dmgShare = tDmg ? (p.hero_damage || 0) / tDmg : null;
  const deathShare = tDeaths ? (p.deaths || 0) / tDeaths : 0;
  const towerShare = tTower ? (p.tower_damage || 0) / tTower : null;
  const mins = match.duration / 60;
  const wardsPlaced = p.obs_placed == null ? null : ((p.obs_placed || 0) + (p.sen_placed || 0)) / (mins / 10);
  const teamPart = wmean(support ? [
    [scale(p.teamfight_participation ?? kp, 0.3, 0.8), 1.3], [scale(dmgShare, 0.04, 0.22), 0.6], [scale(deathShare, 0.36, 0.08), 1],
    [scale(wardsPlaced, 1, 6), 1], [p.stuns == null ? null : scale(p.stuns / mins, 0, 2.5), 0.3], [p.camps_stacked == null ? null : scale(p.camps_stacked, 0, 6), 0.2],
  ] : [
    [scale(p.teamfight_participation ?? kp, 0.3, 0.8), 1], [scale(dmgShare, 0.1, 0.36), 1.2], [scale(deathShare, 0.36, 0.06), 1], [scale(towerShare, 0.05, 0.45), 0.6],
  ]);
  // 3. Against everyone who plays this hero (OpenDota's worldwide percentiles for the hero).
  const b = (k) => p.bench?.[k]?.pct == null ? null : p.bench[k].pct * 100;
  const hero = wmean(support
    ? [[b('assists_per_min'), 1.2], [b('hero_damage_per_min'), 0.7], [p.bench?.hero_healing_per_min?.raw > 0 ? b('hero_healing_per_min') : null, 0.4], [b('xp_per_min'), 0.5], [b('gold_per_min'), 0.4], [b('kills_per_min'), 0.4]]
    : [[b('gold_per_min'), 1], [b('xp_per_min'), 0.6], [b('kills_per_min'), 0.8], [b('last_hits_per_min'), 0.8], [b('hero_damage_per_min'), 1], [b('tower_damage'), 0.6], [b('assists_per_min'), 0.5]]);
  const base = wmean([[norm == null ? null : clamp(norm), PARTS.norm], [teamPart, PARTS.team], [hero, PARTS.hero]]);
  return { norm: round(norm == null ? null : clamp(norm)), team: round(teamPart), hero: round(hero), base, kp, dmgShare, deathShare, towerShare, wardsPlaced };
}

// What stood out, good and bad, in plain words. Each note carries a weight so the strongest are shown first.
function notesFor(p, all, heroName) {
  const good = [], bad = [];
  const top = (f, among = all) => among.every((o) => o === p || (f(o) ?? -Infinity) < (f(p) ?? -Infinity));
  const mine = all.filter((o) => o.side === p.side);
  if (top((o) => o.hd) && p.hd) good.push([3, `most hero damage in the game (${k1(p.hd)})`]);
  else if (top((o) => o.hd, mine) && p.dmgShare >= 0.3) good.push([2, `${pctText(p.dmgShare)} of the team's hero damage`]);
  if (top((o) => o.nw) && p.nw) good.push([2, `highest net worth (${k1(p.nw)})`]);
  if (p.kp != null && p.kp >= 0.7) good.push([2.5, `in on ${pctText(p.kp)} of the team's kills`]);
  if (p.d <= 2 && all.every((o) => o.d >= p.d)) good.push([2.5, p.d ? `died only ${p.d === 1 ? 'once' : p.d + ' times'}` : 'never died']);
  if (top((o) => o.td) && p.td >= 3000) good.push([2, `most tower damage (${k1(p.td)})`]);
  if (top((o) => o.heal) && p.heal >= 3000) good.push([2, `most healing (${k1(p.heal)})`]);
  if (p.pos >= 4 && p.wards && top((o) => (o.wards ? o.wards.obs + o.wards.sen : null)) && p.wards.obs + p.wards.sen >= 10) good.push([2, `placed ${p.wards.obs + p.wards.sen} wards`]);
  if (p.stuns != null && top((o) => o.stuns) && p.stuns >= 40) good.push([1.5, `${Math.round(p.stuns)}s of stuns landed`]);
  if (p.stacks >= 4) good.push([1.2, `stacked ${p.stacks} camps`]);
  if (p.laneEff != null && p.pos <= 3 && p.laneEff >= 85) good.push([1.5, `${p.laneEff}% lane efficiency`]);
  if (p.bestMulti >= 3) good.push([1.8, p.bestMulti >= 5 ? 'a rampage' : p.bestMulti === 4 ? 'an ultra kill' : 'a triple kill']);
  const key = p.pos >= 4 ? 'assists_per_min' : 'gold_per_min', bp = p.bench?.[key]?.pct;
  if (bp >= 0.88) good.push([1.6, `top ${Math.max(1, Math.round((1 - bp) * 100))}% ${p.pos >= 4 ? 'assists' : 'GPM'} for ${heroName} worldwide`]);

  if (p.leaver) bad.push([5, 'abandoned the game']);
  if (p.deathShare >= 0.3 && p.d >= 8) bad.push([3, `${p.d} deaths – ${pctText(p.deathShare)} of the team's`]);
  else if (p.d >= 10 && all.every((o) => o.d <= p.d)) bad.push([2.5, `most deaths in the game (${p.d})`]);
  if (p.kp != null && p.kp < 0.35 && all.length > 2) bad.push([2, `in on only ${pctText(p.kp)} of the team's kills`]);
  if (p.pos <= 3 && p.dmgShare != null && p.dmgShare < 0.12) bad.push([2, `only ${pctText(p.dmgShare)} of the team's hero damage as a core`]);
  if (p.pos <= 3 && p.laneEff != null && p.laneEff < 50) bad.push([1.5, `${p.laneEff}% lane efficiency`]);
  if (p.pos >= 4 && p.wards && p.wards.obs + p.wards.sen <= 3) bad.push([1.5, `placed only ${p.wards.obs + p.wards.sen} wards as a support`]);
  if (p.pos <= 3 && p.bench?.gold_per_min?.pct != null && p.bench.gold_per_min.pct < 0.15) bad.push([1.5, `bottom ${Math.max(1, Math.round(p.bench.gold_per_min.pct * 100))}% GPM for ${heroName} worldwide`]);
  const pick = (l) => l.sort((x, y) => y[0] - x[0]).slice(0, 3).map((x) => x[1]);
  return { good: pick(good), bad: pick(bad) };
}

// ---------- the story of the game ----------
function story(match, players, mvp, flop) {
  const out = [];
  const win = match.radiant_win ? 'Radiant' : 'Dire', lose = match.radiant_win ? 'Dire' : 'Radiant', sign = match.radiant_win ? 1 : -1;
  const ws = match.radiant_win ? match.radiant_score : match.dire_score, ls = match.radiant_win ? match.dire_score : match.radiant_score;
  out.push(`${win} won ${ws}–${ls} in ${clock(match.duration)}.`);
  const adv = match.radiant_gold_adv;
  if (adv?.length > 5) {
    const mine = adv.map((x) => x * sign);                       // gold lead from the winner's side
    const low = Math.min(...mine), lowAt = mine.indexOf(low), peak = Math.max(...mine), peakAt = mine.indexOf(peak), at10 = mine[Math.min(10, mine.length - 1)];
    let flips = 0, side = 0, lastBehind = -1;
    mine.forEach((x, i) => { const s = x > 1000 ? 1 : x < -1000 ? -1 : 0; if (s && side && s !== side) flips++; if (s) side = s; if (x < 0) lastBehind = i; });
    if (low <= -5000) out.push(`A comeback: ${win} were ${k1(-low)} gold behind at ${lowAt}:00 and turned it around${lastBehind >= 0 && lastBehind + 1 < mine.length ? `, taking the lead for good at ${lastBehind + 1}:00` : ''}.`);
    else if (low > -1500 && at10 >= 1500) out.push(`One-sided: ${win} were ${k1(at10)} gold up after 10 minutes, never fell behind and peaked at +${k1(peak)} (${peakAt}:00).`);
    else if (flips >= 2) out.push(`A close game: the gold lead changed hands ${flips} times before ${win} pulled away${lastBehind >= 0 && lastBehind + 1 < mine.length ? ` at ${lastBehind + 1}:00` : ''}, finishing ${k1(mine.at(-1))} ahead.`);
    else out.push(`${at10 >= 0 ? win : lose} led by ${k1(Math.abs(at10))} gold at 10 minutes; ${win} ${low < -1500 ? `trailed by as much as ${k1(-low)} (${lowAt}:00) but` : ''} finished ${k1(mine.at(-1))} ahead.`.replace(/\s+/g, ' '));
  }
  const fights = (match.teamfights || []).map((t) => {
    const swing = sum(t.players.slice(0, 5), (p) => p.gold_delta) - sum(t.players.slice(5), (p) => p.gold_delta);
    return { at: t.start, deaths: t.deaths, swing };
  }).sort((a, b) => b.deaths - a.deaths || Math.abs(b.swing) - Math.abs(a.swing));
  if (fights[0]?.deaths >= 3) { const f = fights[0]; out.push(`Biggest fight at ${clock(f.at)}: ${f.deaths} deaths, ${f.swing >= 0 ? 'Radiant' : 'Dire'} came out ${k1(Math.abs(f.swing))} gold ahead.`); }
  const obj = match.objectives || [];
  const rosh = obj.filter((o) => o.type === 'CHAT_MESSAGE_ROSHAN_KILL'), rR = rosh.filter((o) => o.team === 2).length, rD = rosh.filter((o) => o.team === 3).length;
  const tower = obj.find((o) => o.type === 'building_kill' && /tower/.test(o.key || ''));
  const bits = [];
  if (tower) bits.push(`first tower fell to ${/goodguys/.test(tower.key) ? 'Dire' : 'Radiant'} at ${clock(tower.time)}`);
  if (rosh.length) bits.push(`Roshan kills: Radiant ${rR}, Dire ${rD}`);
  if (match.first_blood_time != null && match.version != null) bits.unshift(`first blood at ${clock(match.first_blood_time)}`);
  if (bits.length) { const t = bits.join('; '); out.push(t[0].toUpperCase() + t.slice(1) + '.'); }
  const who = (p, extra) => (p.name === p.hero.name ? `${p.name}${extra ? ` (${extra})` : ''}` : `${p.name} (${p.hero.name}${extra ? ', ' + extra : ''})`);
  if (mvp) out.push(`MVP: ${who(mvp, mvp.role)} with ${mvp.score}${mvp.win ? '' : ' in a losing game'} – ${mvp.k}/${mvp.d}/${mvp.a}${mvp.good.length ? ', ' + list(mvp.good) : ''}.`);
  if (flop && flop !== mvp && flop.score <= 40) out.push(`Hardest game: ${who(flop)} with ${flop.score}${flop.bad.length ? ' – ' + list(flop.bad) : ''}.`);
  const ours = players.filter((p) => p.roster);
  if (ours.length) {
    const ranked = [...players].sort((a, b) => b.score - a.score);
    out.push(`From your roster: ${list(ours.sort((a, b) => b.score - a.score).map((p) => `${p.name} ${p.score} (#${ranked.indexOf(p) + 1} of ${players.length}, ${p.win ? 'won' : 'lost'})`))}.`);
  }
  if (match.version == null) out.push('The replay has not been parsed, so the gold graph, team fights, wards, stuns and lanes are missing and positions are estimated from farm.');
  return out;
}

// roster: Map(account id -> display name). items: slim item constants keyed by name.
export function analyzeMatch(match, { heroMap = {}, items = {}, roster = new Map(), bench = null } = {}) {
  const parsed = match.version != null;
  const itemById = new Map(Object.values(items).map((it) => [it.id, it]));
  const raw = [...(match.players || [])].sort((a, b) => a.player_slot - b.player_slot);
  const sides = { radiant: raw.filter((p) => p.player_slot < 128), dire: raw.filter((p) => p.player_slot >= 128) };
  const parties = new Map();   // party id -> letter, only for groups of 2+
  const partyCount = {}; for (const p of raw) if (p.party_id != null) partyCount[p.party_id] = (partyCount[p.party_id] || 0) + 1;
  const players = [];
  for (const side of ['radiant', 'dire']) {
    const team = sides[side], pos = teamPositions(team, parsed);
    team.forEach((p, i) => {
      const s = scorePlayer(p, pos[i].pos, match, team, bench);
      const h = heroMap[p.hero_id], win = (side === 'radiant') === !!match.radiant_win;
      const leaver = (p.leaver_status || 0) > 1;
      let score = s.base == null ? null : clamp(s.base + (win ? WIN_BONUS : -WIN_BONUS));
      if (leaver && score != null) score = Math.min(score, 25);
      if (partyCount[p.party_id] > 1 && !parties.has(p.party_id)) parties.set(p.party_id, String.fromCharCode(65 + parties.size));
      const onRoster = roster.has(p.account_id);
      players.push({
        slot: p.player_slot, side, win, accountId: p.account_id ?? null, roster: onRoster,
        name: onRoster ? roster.get(p.account_id) : p.personaname || (h?.localized_name ?? 'Anonymous'), anon: p.account_id == null,
        hero: { id: p.hero_id, name: h?.localized_name || `Hero ${p.hero_id}`, img: h?.img || null },
        pos: pos[i].pos, posSure: pos[i].sure, role: POSITIONS[pos[i].pos],
        rank: p.rank_tier ? rankInfo(p.rank_tier).label : null, party: parties.get(p.party_id) || null, leaver,
        k: p.kills || 0, d: p.deaths || 0, a: p.assists || 0, level: p.level, nw: p.net_worth ?? null, gpm: p.gold_per_min, xpm: p.xp_per_min,
        lh: p.last_hits, dn: p.denies, hd: p.hero_damage ?? null, td: p.tower_damage ?? null, heal: p.hero_healing ?? null, taken: p.damage_taken ?? null,
        items: [p.item_0, p.item_1, p.item_2, p.item_3, p.item_4, p.item_5].filter(Boolean).map((id) => { const it = itemById.get(id); return { id, name: it?.name || `Item ${id}`, img: it?.img || null }; }),
        neutral: p.item_neutral ? { id: p.item_neutral, name: itemById.get(p.item_neutral)?.name || 'Neutral item', img: itemById.get(p.item_neutral)?.img || null } : null,
        scepter: !!p.aghanims_scepter, shard: !!p.aghanims_shard,
        kp: round(s.kp, 3), dmgShare: round(s.dmgShare, 3), deathShare: round(s.deathShare, 3),
        tf: p.teamfight_participation == null ? null : round(p.teamfight_participation, 3),
        wards: p.obs_placed == null ? null : { obs: p.obs_placed || 0, sen: p.sen_placed || 0 }, dewards: p.observer_kills == null ? null : (p.observer_kills || 0) + (p.sentry_kills || 0),
        stuns: p.stuns == null ? null : round(p.stuns, 1), stacks: p.camps_stacked ?? null, laneEff: p.lane_efficiency_pct ?? null, nw10: p.nw10 ?? null, lh10: p.lh10 ?? null,
        buybacks: p.buyback_count ?? null, bestMulti: p.best_multi ?? 0, bench: p.bench || null,
        score: score == null ? null : Math.round(score), parts: { norm: s.norm, team: s.team, hero: s.hero },
      });
    });
  }
  for (const p of players) { Object.assign(p, notesFor(p, players, p.hero.name)); delete p.bench; }
  const ranked = players.filter((p) => p.score != null).sort((a, b) => b.score - a.score || b.kp - a.kp);
  const mvp = ranked[0] || null, flop = ranked.at(-1) || null;
  const bestOf = (side) => ranked.find((p) => p.side === side) || null;
  if (mvp) mvp.mvp = true;
  for (const side of ['radiant', 'dire']) { const b = bestOf(side); if (b && b !== mvp) b.teamBest = true; }
  const award = (title, f, fmt, among = players) => { const c = among.filter((p) => f(p) != null && f(p) > 0).sort((a, b) => f(b) - f(a))[0]; return c ? { title, slot: c.slot, name: c.name, hero: c.hero, value: fmt(f(c)) } : null; };
  const supports = players.filter((p) => p.pos >= 4);
  const awards = [
    award('Top damage', (p) => p.hd, k1), award('Richest', (p) => p.nw, k1), award('Tower wrecker', (p) => p.td, k1),
    award('Best support', (p) => p.score, (v) => `${v} / 100`, supports), award('Most involved', (p) => p.tf ?? p.kp, pctText),
    award('Vision', (p) => (p.wards ? p.wards.obs + p.wards.sen : null), (v) => `${v} wards`), award('Tank', (p) => p.taken, k1), award('Healer', (p) => (p.heal >= 1500 ? p.heal : null), k1),
    award('Most deaths', (p) => p.d, (v) => `${v} deaths`),
  ].filter(Boolean);
  const team = (side) => { const l = players.filter((p) => p.side === side); return { kills: sum(l, (p) => p.k), deaths: sum(l, (p) => p.d), nw: sum(l, (p) => p.nw), hd: sum(l, (p) => p.hd), td: sum(l, (p) => p.td), avgScore: round(sum(l, (p) => p.score) / (l.length || 1)) }; };
  const fights = (match.teamfights || []).map((t) => ({ at: t.start, end: t.end, deaths: t.deaths, swing: sum(t.players.slice(0, 5), (p) => p.gold_delta) - sum(t.players.slice(5), (p) => p.gold_delta) })).filter((f) => f.deaths >= 2);
  const rosh = (match.objectives || []).filter((o) => o.type === 'CHAT_MESSAGE_ROSHAN_KILL').map((o) => ({ at: o.time, side: o.team === 2 ? 'radiant' : 'dire' }));
  return {
    id: match.match_id, startedAt: match.start_time * 1000, duration: match.duration, radiantWin: !!match.radiant_win,
    score: { radiant: match.radiant_score ?? team('radiant').kills, dire: match.dire_score ?? team('dire').kills },
    mode: MODES[match.game_mode] || 'Other mode', lobby: LOBBIES[match.lobby_type] || 'Other lobby', turbo: match.game_mode === 23, parsed,
    story: story(match, players, mvp, flop), mvp: mvp ? mvp.slot : null, players, awards,
    teams: { radiant: team('radiant'), dire: team('dire') },
    goldAdv: match.radiant_gold_adv || null, xpAdv: match.radiant_xp_adv || null, fights, rosh,
    weights: { ...PARTS, win: WIN_BONUS },
  };
}

// Short line for the "recent lookups" list.
export const matchBrief = (match, roster = new Map()) => ({
  id: match.match_id, startedAt: match.start_time * 1000, duration: match.duration, radiantWin: !!match.radiant_win,
  score: [match.radiant_score, match.dire_score], parsed: match.version != null,
  roster: (match.players || []).filter((p) => roster.has(p.account_id)).map((p) => ({ id: p.account_id, name: roster.get(p.account_id), hero: p.hero_id, win: (p.player_slot < 128) === !!match.radiant_win })),
});
