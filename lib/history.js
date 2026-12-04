// Rating history: one snapshot per player per day, kept in data/history.json.
import fs from 'node:fs';

export function loadHistory(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

// Adds or replaces today's snapshot for every rated player. Returns true if anything changed.
export function recordSnapshots(file, history, players, method = 1, now = Date.now()) {
  const d = new Date(now), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  let changed = false;
  for (const p of players) {
    if (p.private || p.power == null) continue;
    const snap = { d: day, t: now, m: method, power: p.power, perf: p.perf, rankTier: p.rankTier, rankLabel: p.rankLabel, mmr: p.mmrEstimate,
      recentWr: p.recent.winrate == null ? null : Math.round(p.recent.winrate * 1000) / 1000, totalGames: p.totalGames, axes: p.axes };
    const list = (history[p.id] ||= []);
    const last = list[list.length - 1];
    const same = last && last.d === day && (last.m || 1) === method && last.power === snap.power && last.totalGames === snap.totalGames && last.rankTier === snap.rankTier;
    if (same) continue;
    if (last && last.d === day) list[list.length - 1] = snap; else list.push(snap);
    changed = true;
  }
  if (changed) { fs.writeFileSync(file + '.tmp', JSON.stringify(history)); fs.renameSync(file + '.tmp', file); }
  return changed;
}
