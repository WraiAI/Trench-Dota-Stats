// Prints a text review of every cached player:  npm run review
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildState } from '../lib/analyze.js';

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const read = (f) => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
const heroMap = Object.fromEntries(read('heroes.json').heroes.map((h) => [h.id, h]));
const raws = read('players.json').map((p) => { try { return read(`cache/${p.id}.json`); } catch { return null; } }).filter(Boolean);
const { players, pairs, teams } = buildState(raws, heroMap).public;
const pc = (x) => (x == null ? '–' : Math.round(x * 100) + '%');
const name = (id) => players.find((p) => p.id === id).name;

for (const p of players) {
  if (p.private) { console.log(`\n${p.name} (${p.id}) – NO DATA: ${p.note} errors=[${p.errors}]`); continue; }
  const r = p.recent;
  console.log(`\n${p.name} (${p.id}) | power ${p.power} tier ${p.tier} | ${p.rankLabel} | ${p.role.label} | errors=[${p.errors}]`);
  console.log(`  ${p.totalGames} games ${pc(p.winrate)} | last ${r.n}: ${pc(r.winrate)} KDA ${r.kda} GPM ${r.gpm} XPM ${r.xpm} LH/m ${r.lhpm} HD/m ${r.heroDmgPm} TD/m ${r.towerDmgPm} d/10 ${r.deathsPer10} a/10 ${r.assistsPer10} | last game ${r.lastAt ? new Date(r.lastAt).toISOString().slice(0, 10) : '–'}`);
  console.log(`  axes ${Object.entries(p.axes).map(([k, v]) => `${k} ${v}`).join(', ')} | roles ${JSON.stringify(p.role.affinities)} lane data ${pc(p.role.laneDataShare)}`);
  console.log(`  + ${p.strengths.map((s) => `${s.title}: ${s.detail}`).join('\n  + ')}`);
  console.log(`  - ${p.weaknesses.map((s) => `${s.title}: ${s.detail}`).join('\n  - ')}`);
  console.log(`  top heroes: ${p.topHeroes.slice(0, 5).map((h) => `${h.name} ${h.games}g ${pc(h.wr)}`).join(', ')}`);
}
console.log('\nTOP PAIRS');
for (const x of pairs.slice(0, 10)) console.log(`  ${x.score} ${name(x.a)} + ${name(x.b)} | ${x.history.games}g ${pc(x.history.winrate)} | ${JSON.stringify(x.parts)}`);
console.log('WORST PAIRS');
for (const x of pairs.slice(-5)) console.log(`  ${x.score} ${name(x.a)} + ${name(x.b)} | ${x.history.games}g ${pc(x.history.winrate)} | ${x.reasons[0]}`);
console.log('TEAMS');
for (const t of teams) console.log(`  ${t.score} fit ${t.roleFit} chem ${t.chemistry} pow ${t.avgPower}: ${t.lineup.map((l) => `${l.pos}:${l.name}`).join(', ')}`);
