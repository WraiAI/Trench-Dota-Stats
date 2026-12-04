// Joins the two data sources into one list of match rows per player.
// OpenDota rows are the base; STRATZ adds position / IMP to rows it also has, and supplies whole
// rows for games OpenDota is missing or hiding.
import { MATCH_LIMIT } from './opendota.js';

const YEAR_S = 365 * 86400;

// A STRATZ match in the shape of an OpenDota row. No lane role, wards or lane efficiency.
const toRow = (s) => ({
  match_id: s.id, player_slot: s.rad ? 0 : 128, radiant_win: s.win === s.rad, hero_id: s.hero,
  kills: s.k, deaths: s.d, assists: s.a, gold_per_min: s.gpm, xp_per_min: s.xpm, last_hits: s.lh, denies: s.dn,
  hero_damage: s.hd, tower_damage: s.td, hero_healing: s.hh, lane_role: null, duration: s.dur, start_time: s.t,
  party_size: null, version: null, src: 'stratz',
});
const annotate = (m, s) => (s ? { ...m, sz_pos: s.pos, imp: s.imp, award: s.award } : m);

export function mergeSources(raw) {
  const sz = new Map((raw.stratz?.matches || []).map((m) => [m.id, m]));
  let matches = (raw.matches || []).map((m) => annotate(m, sz.get(m.match_id)));
  let year = (raw.year || []).map((m) => annotate(m, sz.get(m.match_id)));
  let covered = 0, stratzOnly = 0;
  if (sz.size) {
    const have = new Set();
    for (const m of matches) have.add(m.match_id);
    for (const m of year) have.add(m.match_id);
    covered = [...have].filter((id) => sz.has(id)).length;
    const extra = [...sz.values()].filter((s) => s.std && !have.has(s.id) && s.dur >= 600).map((s) => annotate(toRow(s), s));
    stratzOnly = extra.length;
    if (extra.length) {
      const newest = (list) => list.sort((a, b) => b.start_time - a.start_time);
      const since = Date.now() / 1000 - YEAR_S;
      year = newest([...year, ...extra.filter((m) => m.start_time >= since)]);
      // The "recent" list is the newest 300 games OpenDota returned; only add games that belong in that span.
      const floor = matches.length >= MATCH_LIMIT ? Math.min(...matches.map((m) => m.start_time)) : 0;
      matches = newest([...matches, ...extra.filter((m) => m.start_time >= floor)]).slice(0, MATCH_LIMIT);
    }
  }
  return { matches, year, stratz: raw.stratz ? { games: sz.size, covered, only: stratzOnly, fetchedAt: raw.stratz.fetchedAt || null, error: raw.stratz.error || null } : null };
}
