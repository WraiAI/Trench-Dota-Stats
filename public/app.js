// Trench Dota Stats – front end. All numbers come pre-computed from /api/state.
const $ = (sel, el = document) => el.querySelector(sel);
const view = $('#view'), tip = $('#tip'), statusBar = $('#statusBar');
let state = null, wasBusy = false, matchFresh = false, partySize = 0, digestDays = 7, digestText = '';
const draft = Object.assign({ sel: [], roles: {}, locked: {}, banned: [] }, JSON.parse(localStorage.getItem('draft') || '{}'));
const saveDraft = () => localStorage.setItem('draft', JSON.stringify(draft));

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (x) => (x == null ? '–' : Math.round(x * 100) + '%');
const num = (x) => (x == null ? '–' : x.toLocaleString());
const ago = (t) => { if (!t) return 'never'; const d = (Date.now() - t) / 864e5; return d < 1 ? (d * 24 < 1 ? 'just now' : `${Math.round(d * 24)}h ago`) : d < 60 ? `${Math.round(d)}d ago` : `${Math.round(d / 30)}mo ago`; };
const day = (t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const dayTime = (t) => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const byId = (id) => state.players.find((p) => p.id === +id);
const nameOf = (id) => byId(id)?.name ?? `Player ${id}`;
const pairOf = (a, b) => state.pairs.find((x) => (x.a === +a && x.b === +b) || (x.a === +b && x.b === +a));
const rated = () => state.players.filter((p) => !p.private);
const POS = ['', 'Carry', 'Mid', 'Offlane', 'Soft support', 'Hard support'];
const C1 = '#3987e5', C2 = '#d95926';
const RAMP = ['#0d366b', '#104281', '#184f95', '#1c5cab', '#256abf', '#2a78d6', '#3987e5', '#5598e7', '#6da7ec', '#86b6ef', '#9ec5f4', '#b7d3f6'];
const rampIndex = (score) => Math.max(0, Math.min(RAMP.length - 1, Math.round(((score - 30) / 60) * (RAMP.length - 1))));

async function api(path, method = 'GET', body) {
  const res = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return res.json();
}

const avatar = (p, big) => p.avatar
  ? `<img class="avatar ${big ? 'big' : ''}" src="${esc(p.avatar)}" alt="" referrerpolicy="no-referrer">`
  : `<div class="avatar ${big ? 'big' : ''}">${esc(p.name[0] || '?')}</div>`;
const delta = (d, unit = '') => d == null ? '<span class="muted">–</span>' : d > 0 ? `<span class="delta up">▲ +${d}${unit}</span>` : d < 0 ? `<span class="delta down">▼ ${d}${unit}</span>` : '<span class="muted">● 0</span>';

// ---------- charts ----------
// Axes that need parsed replays (Laning, Vision) are only drawn when every series has them.
function radar(series, size = 260, labels = true) {
  const axes = state.axes.filter((ax) => series.every((s) => s.axes[ax] != null)), n = axes.length, pad = labels ? 62 : 6, r = size / 2 - (labels ? 28 : 4);
  const cx = size / 2 + (labels ? pad - 28 : 0), cy = size / 2, w = size + (labels ? (pad - 28) * 2 : 0);
  const pt = (i, v) => { const ang = -Math.PI / 2 + (i * 2 * Math.PI) / n; return [cx + Math.cos(ang) * r * (v / 100), cy + Math.sin(ang) * r * (v / 100)]; };
  const poly = (v) => axes.map((_, i) => pt(i, typeof v === 'number' ? v : v[axes[i]]).map((x) => x.toFixed(1)).join(',')).join(' ');
  let svg = `<svg viewBox="0 0 ${w} ${size}" width="${w}" height="${size}" role="img" aria-label="Skill radar">`;
  for (const ring of [25, 50, 75, 100]) svg += `<polygon points="${poly(ring)}" fill="none" stroke="${ring === 50 ? '#383835' : '#2c2c2a'}" stroke-width="1"/>`;
  axes.forEach((ax, i) => {
    const [x, y] = pt(i, 100); svg += `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#2c2c2a"/>`;
    if (labels) { const [lx, ly] = pt(i, 116); svg += `<text x="${lx.toFixed(1)}" y="${(ly + 4).toFixed(1)}" text-anchor="${Math.abs(lx - cx) < 8 ? 'middle' : lx > cx ? 'start' : 'end'}">${ax}</text>`; }
  });
  for (const s of series) {
    svg += `<polygon points="${poly(s.axes)}" fill="${s.color}" fill-opacity=".16" stroke="${s.color}" stroke-width="2" stroke-linejoin="round"/>`;
    if (labels) axes.forEach((ax, i) => { const [x, y] = pt(i, s.axes[ax]); svg += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="${s.color}" stroke="#1a1a19" stroke-width="2"/><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="12" fill="transparent" data-tip="${esc(s.name)}\n${ax}: ${s.axes[ax]} / 100"/>`; });
  }
  return svg + '</svg>';
}

// Single-series line chart. points: [{t, v}] oldest first. Hover bands carry the tooltip.
function lineChart(points, { w = 560, h = 190, min, max, fmt = (v) => v, ref = null, name = '' } = {}) {
  if (points.length < 2) return '';
  const L = 40, R = 46, T = 10, B = 22, iw = w - L - R, ih = h - T - B;
  const vs = points.map((p) => p.v);
  min ??= Math.min(...vs); max ??= Math.max(...vs); if (max === min) { max += 1; min -= 1; }
  const x = (i) => L + (i / (points.length - 1)) * iw, y = (v) => T + (1 - (Math.max(min, Math.min(max, v)) - min) / (max - min)) * ih;
  let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px" role="img" aria-label="${esc(name)}">`;
  for (let i = 0; i <= 4; i++) { const v = min + ((max - min) * i) / 4; svg += `<line x1="${L}" x2="${w - R}" y1="${y(v)}" y2="${y(v)}" stroke="#2c2c2a"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${fmt(v)}</text>`; }
  if (ref != null) svg += `<line x1="${L}" x2="${w - R}" y1="${y(ref)}" y2="${y(ref)}" stroke="#898781" stroke-dasharray="3 3"/>`;
  svg += `<text x="${L}" y="${h - 5}">${day(points[0].t)}</text><text x="${w - R}" y="${h - 5}" text-anchor="end">${day(points.at(-1).t)}</text>`;
  svg += `<polyline points="${points.map((p, i) => `${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')}" fill="none" stroke="${C1}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  const last = points.at(-1);
  svg += `<circle cx="${x(points.length - 1)}" cy="${y(last.v)}" r="4" fill="${C1}" stroke="#1a1a19" stroke-width="2"/><text x="${w - R + 8}" y="${y(last.v) + 4}" style="fill:#f0efec;font-weight:600">${fmt(last.v)}</text>`;
  const band = iw / (points.length - 1);
  points.forEach((p, i) => { svg += `<rect x="${(x(i) - band / 2).toFixed(1)}" y="${T}" width="${band.toFixed(1)}" height="${ih}" fill="transparent" data-tip="${day(p.t)}\n${esc(name)}: ${fmt(p.v)}"/>`; });
  return svg + '</svg>';
}
function spark(points, w = 150, h = 30) {
  if (points.length < 2) return '<span class="muted">–</span>';
  const y = (v) => 2 + (1 - (Math.max(0.2, Math.min(0.8, v)) - 0.2) / 0.6) * (h - 4);
  return `<svg width="${w}" height="${h}" role="img" aria-label="Rolling win rate"><line x1="0" x2="${w}" y1="${y(0.5)}" y2="${y(0.5)}" stroke="#383835"/><polyline points="${points.map((p, i) => `${((i / (points.length - 1)) * w).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')}" fill="none" stroke="${C1}" stroke-width="1.5"/></svg>`;
}
const formDots = (form) => `<div class="form" data-tip="Last ${form.length} games, newest first. Tall = win.">${form.map((w) => `<i class="${w ? 'w' : 'l'}"></i>`).join('')}<span>${form.filter(Boolean).length}W ${form.length - form.filter(Boolean).length}L</span></div>`;
const wrBar = (wr, games) => `<div class="wrbar" data-tip="${pct(wr)} win rate over ${games} games (line marks 50%)"><div class="track mid"><i style="width:${Math.round(wr * 100)}%"></i></div><span>${pct(wr)}</span></div>`;
const shareBar = (v) => `<div class="wrbar"><div class="track"><i style="width:${Math.round(v * 100)}%"></i></div><span>${pct(v)}</span></div>`;
const heroCell = (h) => `<div class="hero">${h.img ? `<img src="${esc(h.img)}" alt="" loading="lazy">` : ''}${esc(h.name)}</div>`;
const heroTable = (list, empty = 'No hero data.') => list?.length ? `<table><tr><th>Hero</th><th class="right">Games</th><th>Win rate</th></tr>${list.map((h) => `<tr><td>${heroCell(h)}</td><td class="right">${h.games}</td><td>${wrBar(h.wr, h.games)}</td></tr>`).join('')}</table>` : `<p class="muted">${empty}</p>`;

// ---------- roster / player ----------
const sampleChip = (p) => p.sample?.level === 'low' ? ` <span class="chip warn" data-tip="Only ${p.sample.games} game${p.sample.games === 1 ? '' : 's'} here (worth ${p.sample.effective} after weekly weighting).\nScores are pulled toward ${state.frame ? 'the current-form rating' : 'average'} until there is more to go on.">low sample</span>` : '';
const hiddenChip = (p) => p.hidden ? ` <span class="chip warn" data-tip="OpenDota stopped returning this account's matches on ${day(p.hidden.since)}.\nShowing the data saved on ${day(p.hidden.dataAt)}. Turn on Expose Public Match Data in Dota 2, play a game, then Refresh.">frozen ${day(p.hidden.dataAt)}</span>` : '';
const styleChip = (p) => p.style ? ` <span class="chip ${p.style.key}" data-tip="Play style\nTeam player ${p.style.scores.team} · Solo player ${p.style.scores.solo} · Griefer ${p.style.scores.grief}\nGriefer wins at 65+, otherwise the higher of the other two.">${p.style.label}</span>` : '';
const rateBare = (r) => { const i = rampIndex(r.rating); return `<span class="rate" style="background:${RAMP[i]};color:${i >= 7 ? '#0d0d0d' : '#fff'}">${r.rating}</span>`; };
const heroTip = (h) => `${h.name}\nRating ${h.rating} = 60% play (${h.perf}) + 40% results (${h.winScore})\n${h.wins}-${h.games - h.wins} over ${h.games} games · ${pct(h.wr)}${h.thin ? '\nFew games – treat with care' : ''}`;
const bestThree = (p) => p.topThree?.length ? `<div class="best3"><span class="lbl">Best heroes</span>${p.topThree.map((h) => `<span class="b3" data-tip="${esc(heroTip(h))}">${h.img ? `<img src="${esc(h.img)}" alt="${esc(h.name)}" loading="lazy">` : esc(h.name)}${rateBare(h)}</span>`).join('')}</div>` : '';
const sourceLine = (p) => {
  const sz = p.stratz, st = state.sources?.stratz;
  const stratz = sz?.games ? `STRATZ: ${sz.covered + sz.only} games matched${sz.only ? ` (${sz.only} only STRATZ has)` : ''}${sz.error ? ' · last STRATZ update failed' : ''}` : st?.configured ? `STRATZ: ${sz?.error ? 'last update failed' : 'no games returned'}` : 'STRATZ not connected';
  return `OpenDota ${ago(p.fetchedAt)} · ${stratz}`;
};
function roster() {
  if (!state.players.length) return `<div class="empty"><h2>${state.waiting.length ? 'Fetching players from OpenDota…' : 'No players yet'}</h2><p>${state.waiting.length ? 'First load takes about 8 seconds per player.' : 'Paste a Dotabuff link above to add one.'}</p></div>`;
  const cards = state.players.map((p) => p.private
    ? `<div class="card private"><div class="who">${avatar(p)}<div><div class="name">${esc(p.name)}</div><span class="chip">${esc(p.rankLabel)}</span></div><div class="power"${p.lastKnown && !p.noGames ? ` data-tip="Last rating saved before the data disappeared (${day(p.lastKnown.t)})"` : ''}><b>${p.lastKnown && !p.noGames ? p.lastKnown.power : '–'}</b><span>${p.lastKnown && !p.noGames ? `last known · ${day(p.lastKnown.t)}` : 'no data'}</span></div></div><p class="small muted">${esc(p.note)}</p><p class="small"><a href="${p.links.dotabuff}" target="_blank" rel="noopener">Dotabuff</a> · <a href="#" data-remove="${p.id}">Remove</a></p></div>`
    : `<div class="card" data-go="#player/${p.id}">
        <div class="who">${avatar(p)}<div style="min-width:0"><div class="name">${esc(p.name)}</div><span class="chip">${esc(p.rankLabel)}</span> <span class="chip">${esc(p.role.label)}</span>${styleChip(p)}${sampleChip(p)}${hiddenChip(p)}</div>
          <div class="power" data-tip="Power rating 0–100\n${esc(p.powerBasis)}"><b>${p.power}</b><span>Tier ${p.tier}${p.delta7 ? ` · ${p.delta7 > 0 ? '▲ +' : '▼ '}${p.delta7} wk` : ''}</span></div></div>
        <div class="mid">${radar([{ name: p.name, color: C1, axes: p.axes }], 96, false)}
          <div class="facts"><div>${pct(p.winrate)} win rate · ${num(p.totalGames)} games</div><div>Last ${p.recent.n}: ${pct(p.recent.winrate)} · ${p.recent.kda ?? '–'} KDA</div><div class="muted small">${p.stale ? '⚠ inactive – ' : ''}last game ${ago(p.recent.lastAt)}</div></div></div>
        ${formDots(p.recent.form)}${bestThree(p)}${p.style ? `<p class="small summ">${esc(p.style.short)}</p>` : ''}</div>`).join('');
  const st = state.sources?.stratz, cal = state.calibration;
  const foot = `<p class="small muted">Benchmarks learned from ${num(cal?.games)} roster games${cal?.learned?.length ? '' : ' (still on built-in defaults – too few games)'} · ${st?.configured ? (st.error ? `STRATZ error: ${esc(st.error)}` : `STRATZ connected · ${num(st.games)} games across ${st.players} players`) : 'STRATZ not connected – add a token to .env to unlock exact positions and the Impact score (see How ratings work)'}</p>`;
  return `<div class="cards">${cards}</div>${state.waiting.length ? `<p class="muted">Still fetching ${state.waiting.length} player(s)…</p>` : ''}${foot}`;
}

function player(id) {
  const p = byId(id);
  if (!p || p.private) return `<div class="empty"><h2>No data for this player</h2><a href="#roster">Back to roster</a></div>`;
  const r = p.recent, d = p.deep;
  const tile = ([v, l, t]) => `<div class="tile"${t ? ` data-tip="${esc(t)}"` : ''}><b>${v ?? '–'}</b><span>${l}</span></div>`;
  const tiles = [[p.power, `Power · tier ${p.tier}`], [pct(p.winrate), `Win rate (${num(p.totalGames)})`], [pct(r.winrate), `Last ${r.n} games`], [r.kda, `KDA ${r.kills}/${r.deaths}/${r.assists}`], [r.gpm, 'GPM'], [r.xpm, 'XPM'], [r.lhpm, 'Last hits / min'], [num(r.heroDmgPm), 'Hero dmg / min'], [num(r.towerDmgPm), 'Tower dmg / min'], [p.mmrEstimate ? num(p.mmrEstimate) : '–', 'OpenDota MMR est.'], ...(p.impAvg == null ? [] : [[(p.impAvg > 0 ? '+' : '') + p.impAvg, 'STRATZ IMP (avg)', 'STRATZ scores every game against what is normal for that hero, position and bracket. 0 = normal.']])].map(tile).join('');
  const deepTiles = d.n ? [[d.laneEff == null ? '–' : d.laneEff + '%', 'Lane efficiency @10', 'Share of the gold available in lane that the player collected in the first 10 minutes. Cores 60–90%, supports 20–45%.'],
    [d.wardsPer10, 'Wards / 10 min', `${d.obsPer10} observer + ${d.senPer10} sentry per 10 minutes`], [d.stunsPerMin, 'Stun seconds / min'], [d.apm, 'Actions / min'], [pct(d.roamShare), 'Games roaming']].map(tile).join('') : '';
  const mates = state.pairs.filter((x) => x.a === p.id || x.b === p.id).slice(0, 12).map((x) => {
    const o = byId(x.a === p.id ? x.b : x.a);
    return `<tr class="click" data-go="#compare/${p.id}/${o.id}"><td>${esc(o.name)}</td><td>${esc(o.role.label)}</td><td class="right">${x.history.games || '–'}</td><td class="right">${x.history.games ? pct(x.history.winrate) : '–'}</td><td class="right"><b>${x.score}</b></td><td>${x.verdict}</td></tr>`;
  }).join('');
  const roles = Object.entries(p.role.affinities).map(([k, v]) => `<tr><td>Pos ${k} · ${POS[k]}</td><td>${shareBar(v)}</td></tr>`).join('');
  const sw = (list, cls) => `<ul class="sw ${cls}">${list.map((x) => `<li><b>${esc(x.title)}</b><span>${esc(x.detail)}</span></li>`).join('')}</ul>`;
  const hist = p.history.map((h) => ({ t: h.t, v: h.power }));
  const st = p.style, meter = (label, v, cls) => `<tr><td>${label}</td><td><div class="wrbar"><div class="track"><i class="${cls}" style="width:${v}%"></i></div><span>${v}</span></div></td></tr>`;
  const summaryPanel = st ? `<div class="panel grow"><h3>Player summary</h3><p style="margin:0 0 8px"><span class="chip ${st.key}" style="font-size:14px;padding:3px 12px">${st.label}</span></p><p style="margin:0 0 12px">${esc(st.summary)}</p>
      <table class="meters">${meter('Team player', st.scores.team, 'team')}${meter('Solo player', st.scores.solo, '')}${meter('Griefer', st.scores.grief, 'grief')}</table>
      <p class="small muted" style="margin-bottom:0">Team = assists, warding and staying alive. Solo = leaning on own farm and fights more than on assists. Griefer = dying a lot, losing and adding little in fights; it takes over at 65+. Only what happens inside games counts – queueing solo or in a party makes no difference.</p></div>` : '';
  const topPanel = `<div class="panel grow"><h3>Top 3 heroes · last 6 months</h3>${p.topThree?.length ? `<table><tr><th>Hero</th><th class="right">Rating</th><th class="right">Games</th><th>Win rate</th><th class="right">KDA</th><th class="right">GPM</th></tr>${p.topThree.map((h) => `<tr class="click" data-go="#heroes/hero/${h.id}"><td>${heroCell(h)}${h.thin ? ' <span class="small muted">few games</span>' : ''}</td><td class="right">${rateChip(h)}</td><td class="right">${h.games}<div class="small muted">${h.wins}-${h.games - h.wins}</div></td><td>${wrBar(h.wr, h.games)}</td><td class="right">${h.kda.toFixed(2)}<div class="small muted">${h.k} / ${h.d} / ${h.a}</div></td><td class="right">${num(h.gpm)}</td></tr>`).join('')}</table>` : '<p class="muted">No hero has 3+ games in this window.</p>'}
      <p class="small muted" style="margin-bottom:0">Ranked by how well the hero is played (60% stats against the norm for the position, 40% win rate), not by how often. Needs 5+ games on the hero. <a href="#heroes/player/${p.id}">All heroes →</a></p></div>`;
  return `<p><a href="#roster">← Roster</a></p>
  <div class="panel"><div class="who">${avatar(p, true)}<div style="min-width:0"><h1 class="name" style="font-size:24px">${esc(p.name)}</h1>
    <p style="margin:6px 0"><span class="chip">${esc(p.rankLabel)}</span> <span class="chip">${esc(p.role.label)}</span>${styleChip(p)}${sampleChip(p)}${hiddenChip(p)} ${p.stale ? '<span class="chip">⚠ inactive 60+ days</span>' : ''}</p>
    <p class="small muted" style="margin:0">ID ${p.id} · <a href="${p.links.dotabuff}" target="_blank" rel="noopener">Dotabuff</a> · <a href="${p.links.opendota}" target="_blank" rel="noopener">OpenDota</a> · ${sourceLine(p)} · last game ${ago(r.lastAt)}</p></div>
    <div class="power" style="display:flex;gap:8px"><button class="ghost" data-refresh="${p.id}">↻ Refresh</button><button class="ghost" data-remove="${p.id}">Remove</button></div></div></div>
  <div class="panel"><div class="tiles">${tiles}</div>${formDots(r.form)}</div>
  <div class="row">${summaryPanel}${topPanel}</div>
  <div class="panel" id="mhist" data-pid="${p.id}"><h3>Match history</h3><p class="muted">Loading…</p></div>
  <div class="row">
    <div class="panel"><h3>Skill profile (last ${r.n} games)</h3>${radar([{ name: p.name, color: C1, axes: p.axes }], 300)}<p class="small muted" style="max-width:360px">50 = a normal game for the position played, learned from the roster's own matches. Each game is judged against its own position, so support games are compared with support games. ${p.sample.quietGames ? `${p.sample.quietGames} of these ${r.n} games came from weeks with fewer than 5 games and count for less. ` : ''}${p.axes.Laning == null || (p.role.supportShare >= 0.25 && p.axes.Vision == null) ? 'Laning and Vision appear once 8+ replays are parsed. ' : ''}${p.axes.Impact == null && state.sources?.stratz?.configured ? 'Impact appears once STRATZ has 10+ of these games.' : ''}</p></div>
    <div class="panel grow"><h3>Strengths</h3>${sw(p.strengths, 's')}</div>
    <div class="panel grow"><h3>Weaknesses</h3>${sw(p.weaknesses, 'w')}</div>
  </div>
  <div class="row">
    <div class="panel grow"><h3>Form trend · rolling 20-game win rate</h3>${lineChart(p.trend, { min: 0.2, max: 0.8, ref: 0.5, fmt: pct, name: 'Win rate, last 20 games' }) || '<p class="muted">Needs 21+ games.</p>'}<p class="small muted">Across the last ${p.trend.length + 19} non-turbo games. Dashed line = 50%.</p></div>
    <div class="panel grow"><h3>Power rating history</h3>${hist.length >= 2 ? lineChart(hist, { min: Math.min(...hist.map((x) => x.v)) - 5, max: Math.max(...hist.map((x) => x.v)) + 5, fmt: (v) => Math.round(v), name: 'Power' }) : `<p class="muted">History starts ${hist.length ? day(hist[0].t) : 'today'}. A snapshot is saved each day the data is refreshed, so this chart fills in over time.</p>`}</div>
  </div>
  <div class="panel"><h3>Deep stats · parsed replays (${d.n} of last ${r.n})</h3>
    ${d.n ? `<div class="tiles">${deepTiles}</div>` : '<p class="muted">None of this player\'s recent replays have been parsed by OpenDota yet.</p>'}
    <p class="small muted" style="margin-bottom:0">OpenDota only parses a replay when someone requests it, and Valve deletes replays after about 10 days.
    ${d.parseable ? `<button class="ghost" data-parse="${p.id}" style="margin-left:8px">Request parsing of ${Math.min(5, d.parseable)} recent game${d.parseable > 1 ? 's' : ''}</button>` : 'No unparsed games young enough to request.'}</p></div>
  <div class="row">
    <div class="panel grow"><h3>Current pool · last 6 months</h3>${heroTable(p.metaHeroes, 'No games in the last 6 months.')}
      <p class="small muted">${p.pool.inRotation} heroes in real rotation over the last ${r.n} games · ${p.pool.sixMonth} played 3+ times in 6 months${p.pool.topShare ? ` · top pick is ${pct(p.pool.topShare)} of games` : ''}. Pool size is shown for context only – it isn't scored.</p></div>
    <div class="panel grow"><h3>Recent picks (last ${r.n})</h3>${heroTable(p.recentHeroes)}</div>
  </div>
  <div class="row">
    <div class="panel grow"><h3>Lifetime most played</h3>${heroTable(p.topHeroes)}<p class="small muted">Includes games from old patches – useful for comfort picks, not for judging current form.</p></div>
    <div class="grow"><div class="panel"><h3>Role split (estimated)</h3><table>${roles}</table><p class="small muted">Lane data exists for ${pct(p.role.laneDataShare)} of recent games; the rest is inferred from farm.</p></div>
      <div class="panel"><h3>Best partners in your roster</h3>${mates ? `<table><tr><th>Player</th><th>Role</th><th class="right">Together</th><th class="right">Win rate</th><th class="right">Score</th><th></th></tr>${mates}</table>` : '<p class="muted">Add more players to see pairings.</p>'}</div></div>
  </div>`;
}

// ---------- compatibility / compare ----------
function compat() {
  const ps = rated();
  if (ps.length < 2) return `<div class="empty"><h2>Need at least two players with public data</h2></div>`;
  const head = `<tr><th></th>${ps.map((p) => `<th class="col"><div>${esc(p.name)}</div></th>`).join('')}</tr>`;
  const rows = ps.map((a) => `<tr><th>${esc(a.name)}</th>${ps.map((b) => {
    if (a.id === b.id) return '<td class="cell self"></td>';
    const x = pairOf(a.id, b.id), i = rampIndex(x.score);
    return `<td class="cell" style="background:${RAMP[i]};color:${i >= 7 ? '#0b0b0b' : '#fff'}" data-go="#compare/${a.id}/${b.id}" data-tip="${esc(a.name)} + ${esc(b.name)}: ${x.score} (${x.verdict})\n${esc(x.reasons.join('\n'))}">${x.score}</td>`;
  }).join('')}</tr>`).join('');
  const top = (list) => list.map((x) => { const a = byId(x.a), b = byId(x.b); return `<tr class="click" data-go="#compare/${a.id}/${b.id}"><td><b>${x.score}</b></td><td>${esc(a.name)} + ${esc(b.name)}</td><td class="muted">${esc(x.reasons[0])}</td></tr>`; }).join('');
  const teams = state.teams.map((t, i) => `<div class="panel"><h3>${i ? `Alternative ${i}` : 'Best 5-stack'} · score ${t.score}</h3>
    <div class="team">${t.lineup.map((l) => `<div data-go="#player/${l.id}" style="cursor:pointer"><span>Pos ${l.pos} · ${l.role}</span><b>${esc(l.name)}</b><span>${l.comfort >= 0.8 ? 'main role' : l.comfort >= 0.4 ? 'plays it sometimes' : 'off-role'}</span></div>`).join('')}</div>
    <p class="small muted">Role fit ${t.roleFit} · chemistry ${t.chemistry} · average power ${t.avgPower} · power spread ${t.spread}</p></div>`).join('');
  return `<div class="panel"><h3>Compatibility matrix</h3><div style="overflow-x:auto"><table class="heat">${head}${rows}</table></div>
    <div class="legend"><span>Poor fit</span><span class="ramp">${RAMP.map((c) => `<i style="background:${c}"></i>`).join('')}</span><span>Great duo</span><span class="muted">Score 0–100 · hover for reasons · click to compare</span></div></div>
  <div class="row"><div class="panel grow"><h3>Top duos</h3><table>${top(state.pairs.slice(0, 8))}</table></div>
    <div class="panel grow"><h3>Duos to avoid</h3><table>${top(state.pairs.slice(-5).reverse())}</table></div></div>
  ${teams || '<p class="muted">Need five players with public data to suggest a 5-stack.</p>'}`;
}

function compare(aId, bId) {
  const ps = rated();
  if (ps.length < 2) return `<div class="empty"><h2>Need at least two players with public data</h2></div>`;
  const a = byId(aId) && !byId(aId).private ? byId(aId) : ps[0];
  const b = byId(bId) && !byId(bId).private && +bId !== a.id ? byId(bId) : ps.find((p) => p.id !== a.id);
  const x = pairOf(a.id, b.id);
  const opts = (sel) => ps.map((p) => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  const rows = [['Power', a.power, b.power], ['Medal', a.rankLabel, b.rankLabel], ['Main role', a.role.label, b.role.label], ['Lifetime win rate', pct(a.winrate), pct(b.winrate)], ['Recent win rate', pct(a.recent.winrate), pct(b.recent.winrate)], ['KDA', a.recent.kda, b.recent.kda], ['GPM', a.recent.gpm, b.recent.gpm], ['XPM', a.recent.xpm, b.recent.xpm], ['Hero dmg / min', a.recent.heroDmgPm, b.recent.heroDmgPm], ['Tower dmg / min', a.recent.towerDmgPm, b.recent.towerDmgPm], ['Deaths / 10 min', a.recent.deathsPer10, b.recent.deathsPer10], ['Lane efficiency', a.deep.laneEff, b.deep.laneEff], ['Wards / 10 min', a.deep.wardsPer10, b.deep.wardsPer10], ...state.axes.map((ax) => [ax, a.axes[ax], b.axes[ax]])]
    .map(([l, va, vb]) => `<tr><td class="muted">${l}</td><td class="right">${esc(va ?? '–')}</td><td class="right">${esc(vb ?? '–')}</td></tr>`).join('');
  const parts = Object.entries({ roles: 'Role fit', skill: 'Skill match', complement: 'Cover each other', heroes: 'Hero pool separation', history: 'Track record together' })
    .map(([k, l]) => `<div class="tile"><b>${x.parts[k] ?? '–'}</b><span>${l}</span></div>`).join('');
  return `<div class="panel"><div class="row" style="align-items:center"><select id="cmpA" aria-label="First player">${opts(a.id)}</select><span class="muted">vs</span><select id="cmpB" aria-label="Second player">${opts(b.id)}</select>
      <div class="power"><b>${x.score}</b><span>${x.verdict}</span></div></div></div>
  <div class="row">
    <div class="panel"><h3>Skill overlay</h3>${radar([{ name: a.name, color: C1, axes: a.axes }, { name: b.name, color: C2, axes: b.axes }], 300)}
      <div class="legend"><span class="key"><i style="background:${C1}"></i>${esc(a.name)}</span><span class="key"><i style="background:${C2}"></i>${esc(b.name)}</span></div></div>
    <div class="panel grow"><h3>Why ${x.score}</h3><div class="tiles">${parts}</div><ul class="reasons">${x.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>
  </div>
  <div class="panel"><h3>Side by side</h3><table><tr><th></th><th class="right"><a href="#player/${a.id}">${esc(a.name)}</a></th><th class="right"><a href="#player/${b.id}">${esc(b.name)}</a></th></tr>${rows}</table></div>`;
}

// ---------- draft helper ----------
// Best role assignment for the selected players: manual picks are fixed, the rest maximise comfort.
function assignRoles(players) {
  const fixed = {}, free = [];
  for (const p of players) { const r = +draft.roles[p.id]; if (r && !Object.values(fixed).includes(r)) fixed[p.id] = r; else free.push(p); }
  const open = [1, 2, 3, 4, 5].filter((r) => !Object.values(fixed).includes(r));
  let best = { score: -1, map: {} };
  (function walk(i, left, score, map) {
    if (i === free.length) { if (score > best.score) best = { score, map: { ...map } }; return; }
    for (const r of left) { map[free[i].id] = r; walk(i + 1, left.filter((x) => x !== r), score + free[i].role.comfort[r] + (r === free[i].role.primary ? 0.01 : 0), map); }
  })(0, open, 0, {});
  return { ...fixed, ...best.map };
}

function draftView() {
  const ps = rated();
  draft.sel = draft.sel.filter((id) => ps.some((p) => p.id === id));
  const sel = draft.sel.map(byId), roles = assignRoles(sel);
  const lockedBy = (hid) => Object.entries(draft.locked).find(([pid, h]) => h === hid && draft.sel.includes(+pid))?.[0];
  const options = (p) => p.draft[roles[p.id]].filter((h) => !draft.banned.includes(h.id) && (!lockedBy(h.id) || +lockedBy(h.id) === p.id)).slice(0, 6);
  const lists = Object.fromEntries(sel.map((p) => [p.id, options(p)]));
  // A hero in two players' top three is contested: flag it on the player with the weaker record.
  const contested = (p, h) => sel.filter((o) => o.id !== p.id && lists[o.id].slice(0, 3).some((x) => x.id === h.id && x.score > h.score)).map((o) => o.name);
  const chips = ps.map((p) => `<button class="pchip ${draft.sel.includes(p.id) ? 'on' : ''}" data-draft-toggle="${p.id}" aria-pressed="${draft.sel.includes(p.id)}">${esc(p.name)}</button>`).join('');
  const rows = [...sel].sort((a, b) => roles[a.id] - roles[b.id]).map((p) => {
    const pos = roles[p.id], comfort = p.role.comfort[pos];
    const heroes = lists[p.id].map((h, i) => {
      const c = i < 3 ? contested(p, h) : [], locked = draft.locked[p.id] === h.id;
      return `<button class="hchip ${locked ? 'locked' : ''}" data-lock="${p.id}:${h.id}" data-tip="${esc(h.name)} at ${POS[pos]}: ${h.games} games, ${pct(h.wr)} win rate${h.inferred ? '\nNo games in this role – suggested from 6-month record and hero type' : ''}${c.length ? `\n⚔ ${esc(c.join(', '))} has a better record on this hero` : ''}\nClick to ${locked ? 'unlock' : 'lock in'}">
        ${h.img ? `<img src="${esc(h.img)}" alt="">` : ''}<span><b>${esc(h.name)}${locked ? ' ✓' : ''}</b><small>${h.inferred ? 'untested here' : `${h.games}g · ${pct(h.wr)}`}${c.length ? ' · ⚔ contested' : ''}</small></span></button>`;
    }).join('') || '<span class="muted">No suggestions left – unban or unlock a hero.</span>';
    const avoid = p.draft.avoid.slice(0, 4).map((h) => `${esc(h.name)} ${pct(h.wr)}`).join(' · ');
    return `<tr><td style="white-space:nowrap"><select data-role-for="${p.id}" aria-label="Role for ${esc(p.name)}"><option value="">Auto</option>${[1, 2, 3, 4, 5].map((r) => `<option value="${r}" ${+draft.roles[p.id] === r ? 'selected' : ''}>Pos ${r}</option>`).join('')}</select></td>
      <td><b>${esc(p.name)}</b><div class="small ${comfort < 0.4 ? 'warn' : 'muted'}">${POS[pos]} · ${comfort >= 0.8 ? 'main role' : comfort >= 0.4 ? 'plays it sometimes' : '⚠ off-role'}</div></td>
      <td><div class="hchips">${heroes}</div>${avoid ? `<div class="small muted" style="margin-top:6px">Avoid (losing in last 6 months): ${avoid}</div>` : ''}</td></tr>`;
  }).join('');
  const bans = draft.banned.map((id) => { const h = state.heroes.find((x) => x.id === id); return h ? `<button class="pchip on" data-unban="${id}" title="Remove">${esc(h.name)} ✕</button>` : ''; }).join('');
  return `<div class="panel"><h3>Who's playing? (up to 5)</h3><div class="hchips">${chips}</div></div>
  <div class="panel"><h3>Banned or already picked</h3><div class="hchips"><input id="banInput" list="heroList" placeholder="Type a hero name…" aria-label="Hero to exclude"><datalist id="heroList">${state.heroes.map((h) => `<option value="${esc(h.name)}">`).join('')}</datalist>${bans}
    ${draft.banned.length || Object.keys(draft.locked).length ? '<button class="ghost" data-draft-reset>Reset bans and locks</button>' : ''}</div></div>
  ${sel.length ? `<div class="panel"><h3>Suggested lineup and picks</h3><table><tr><th>Role</th><th>Player</th><th>Best picks for that role</th></tr>${rows}</table>
    <p class="small muted">Picks are ranked on each player's record in that role over their last 300 games, blended with their 6-month record on the hero. Click a hero to lock it in – it disappears from everyone else's list. Roles are estimated, so sanity-check them.</p></div>` : '<div class="empty">Pick the players queueing tonight to get roles and hero suggestions.</div>'}`;
}

// ---------- party log ----------
function party() {
  const pt = state.party;
  if (!pt.total) return `<div class="empty"><h2>No games found with two or more roster players on the same team</h2></div>`;
  const lineups = pt.lineups.filter((l) => !partySize || l.ids.length === partySize);
  const rows = lineups.slice(0, 40).map((l) => `<tr><td>${l.ids.map((id) => esc(nameOf(id))).join(' + ')}</td><td class="right">${l.games}</td><td class="right">${l.wins}-${l.games - l.wins}</td><td>${wrBar(l.wins / l.games, l.games)}</td><td class="muted">${ago(l.last)}</td>
    <td class="small">${l.combos.map((c) => `<div data-tip="${esc(l.ids.map((id, i) => `${nameOf(id)}: ${c.roles[i]}`).join('\n'))}">${c.roles.join(' / ')} <span class="muted">${c.wins}-${c.games - c.wins}</span></div>`).join('')}</td></tr>`).join('');
  const sessions = pt.sessions.slice(0, 30).map((s) => `<tr><td>${dayTime(s.start)}</td><td class="right">${Math.max(1, Math.round((s.end - s.start) / 36e5 * 10) / 10)}h</td><td>${s.players.map((id) => esc(nameOf(id))).join(', ')}</td><td class="right">${s.games}</td><td class="right"><b>${s.wins}-${s.games - s.wins}</b></td><td>${s.wins > s.games - s.wins ? '<span class="delta up">▲ won the night</span>' : s.wins < s.games - s.wins ? '<span class="delta down">▼ lost the night</span>' : '<span class="muted">● even</span>'}</td></tr>`).join('');
  return `<div class="panel"><div class="tiles"><div class="tile"><b>${pt.total}</b><span>Stack games found</span></div><div class="tile"><b>${pt.wins}-${pt.total - pt.wins}</b><span>Record together</span></div><div class="tile"><b>${pct(pt.wins / pt.total)}</b><span>Win rate together</span></div><div class="tile"><b>${pt.sessions.length}</b><span>Sessions</span></div></div>
    <p class="small muted" style="margin-bottom:0">Built from each player's last 300 non-turbo games (back to about ${day(pt.since)} for the most active player), so older stacks drop off. A game counts when 2+ roster players were on the same team.</p></div>
  <div class="panel"><div class="row" style="align-items:center;margin-bottom:10px"><h3 style="margin:0">Record by lineup</h3>
    <select id="partySize" aria-label="Stack size"><option value="0">All sizes</option>${[2, 3, 4, 5].map((n) => `<option value="${n}" ${partySize === n ? 'selected' : ''}>${n}-stacks</option>`).join('')}</select></div>
    ${rows ? `<div style="overflow-x:auto"><table><tr><th>Lineup</th><th class="right">Games</th><th class="right">W-L</th><th>Win rate</th><th>Last played</th><th>Roles played (in lineup order) · record · ? = guessed from usual role</th></tr>${rows}</table></div>` : '<p class="muted">No lineups of that size.</p>'}</div>
  <div class="panel"><h3>Recent sessions</h3><table><tr><th>Started</th><th class="right">Length</th><th>Players</th><th class="right">Games</th><th class="right">W-L</th><th></th></tr>${sessions}</table></div>`;
}

// ---------- history ----------
function historyView() {
  const rows = rated().map((p) => {
    const h = p.history.filter((x) => (x.m || 1) === state.method), first = h[0], now = p.trend.at(-1)?.v, before = p.trend.at(-21)?.v;   // only snapshots made with the current rating maths
    return `<tr class="click" data-go="#player/${p.id}"><td><b>${esc(p.name)}</b></td><td>${esc(p.rankLabel)}</td><td class="right"><b>${p.power}</b></td><td>${delta(p.delta7)}</td>
      <td>${first && h.length > 1 ? delta(p.power - first.power) + ` <span class="muted small">since ${day(first.t)}</span>` : '<span class="muted small">tracking from ' + (first ? day(first.t) : 'today') + '</span>'}</td>
      <td>${spark(p.trend)}</td><td class="right">${pct(now)}</td><td>${now != null && before != null ? delta(Math.round((now - before) * 100), ' pts') : '<span class="muted">–</span>'}</td></tr>`;
  }).join('');
  return `<div class="panel"><h3>Rating history</h3><div style="overflow-x:auto"><table><tr><th>Player</th><th>Medal</th><th class="right">Power</th><th>7-day change</th><th>Since tracking began</th><th>Rolling 20-game win rate</th><th class="right">Now</th><th>vs 20 games ago</th></tr>${rows}</table></div>
    <p class="small muted">Power, medal and win rate are saved once per day whenever data is refreshed (data/history.json), so power changes appear after the first week. The win-rate line is rebuilt from match history and is available immediately. Click a player for full charts.</p></div>`;
}

// ---------- global time frame ----------
let curFrame = localStorage.getItem('frame') || '';
const frameInfo = () => state?.frames?.find((f) => f.key === state.frame);
function fillFrameSel() {
  const o = (f) => `<option value="${esc(f.key)}" ${f.key === state.frame ? 'selected' : ''}>${esc(f.label)}${f.group === 'Patches' ? ` · ${day(f.from)} – ${f.current ? 'now' : day(f.to)}` : ''} (${f.games})</option>`;
  $('#frameSel').innerHTML = `<option value="">Current form (newest 100 games)</option>${['Months', 'Patches'].map((g) => `<optgroup label="${g}">${state.frames.filter((f) => f.group === g).map(o).join('')}</optgroup>`).join('')}`;
}
function frameBanner() {
  const f = frameInfo(); if (!f) return '';
  return `<div class="framebar"><b>${esc(f.label)}</b> · ${day(f.from)} – ${f.current || f.group === 'Months' ? 'now' : day(f.to)} · ratings, strengths, hero stats, draft pools and the party log below use only the ${f.games} player-games in this window. Players with few games here are pulled toward their current-form rating and marked low sample. <button class="ghost" id="frameReset">Back to current form</button></div>`;
}
const frameWords = (html) => !state.frame ? html : html.replaceAll('last 6 months', 'this time frame').replaceAll('Last 6 months', 'This time frame').replaceAll('6-month', 'time-frame').replaceAll('in 6 months', 'in this time frame').replaceAll("last 300 non-turbo games", 'games in this time frame').replaceAll('last 300 games', 'games in this time frame');

// ---------- items ----------
const itemOpts = Object.assign({ cat: 'major', min: 5, sort: 'games' }, JSON.parse(localStorage.getItem('itemOpts') || '{}'));
const clock = (s) => (s == null ? '–' : s <= 0 ? 'start' : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`);
const pts = (x) => (x > 0 ? '+' : '') + Math.round(x * 100);
function impactCell(it) {
  if (it.impact == null) return '<span class="muted small">too few games without it</span>';
  const w = Math.min(50, Math.abs(it.impact) * 100 / 30 * 50), up = it.impact >= 0;
  const label = { likely: 'likely real', maybe: 'possible', noise: 'could be chance' }[it.confidence];
  return `<div class="impbar ${it.confidence}" data-tip="${pct(it.wr)} with it over ${it.games} games\n${pct(it.woWr)} without it over ${it.woGames} comparable games\nDifference: ${pts(it.impact)} points – ${label}"><div class="track"><i class="${up ? 'up' : 'down'}" style="${up ? 'left:50%' : 'right:50%'};width:${w}%"></i></div><span class="delta ${it.confidence === 'noise' ? 'muted' : up ? 'up' : 'down'}">${up ? '▲' : '▼'} ${pts(it.impact)}</span><span class="small muted">${label}</span></div>`;
}
async function itemsView(pl = 'all', frame = 'm3', hero = 0) {
  if (!view.querySelector('#itFrame')) view.innerHTML = '<div class="empty">Crunching items…</div>';
  const d = await api(`/api/items?player=${encodeURIComponent(pl)}&frame=${encodeURIComponent(decodeURIComponent(frame))}&hero=${+hero || 0}&cat=${itemOpts.cat}&min=${itemOpts.min}`);
  if ((location.hash.slice(1) || 'roster').split('/')[0] !== 'items') return;
  const all = d.player === 'all';
  const sorters = { games: (a, b) => b.games - a.games, up: (a, b) => (b.impact ?? -9) - (a.impact ?? -9), down: (a, b) => (a.impact ?? 9) - (b.impact ?? 9), wr: (a, b) => b.wr - a.wr, time: (a, b) => (a.time ?? 1e9) - (b.time ?? 1e9) };
  const list = [...d.items].sort(sorters[itemOpts.sort] || sorters.games);
  const solid = d.items.filter((i) => i.impact != null && i.confidence !== 'noise');
  const best = [...solid].sort(sorters.up)[0], worst = [...solid].sort(sorters.down)[0];
  const fr = d.frames.find((f) => f.key === d.frame);
  const opt = (v, text, cur) => `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(text)}</option>`;
  const frameOpts = ['Months', 'Patches'].map((g) => `<optgroup label="${g}">${d.frames.filter((f) => f.group === g).map((f) => opt(f.key, `${f.label}${f.group === 'Patches' ? ` · ${day(f.from)} – ${f.current ? 'now' : day(f.to)}` : ''} (${f.games} games)`, d.frame)).join('')}</optgroup>`).join('');
  const rows = list.map((it) => `<tr><td><div class="hero">${it.img ? `<img src="${esc(it.img)}" alt="" loading="lazy">` : ''}<div>${esc(it.name)}${it.cost ? `<div class="small muted">${num(it.cost)} gold</div>` : ''}</div></div></td>
    <td class="right">${it.games}<div class="small muted">${pct(it.pick)} of games</div></td>
    <td>${wrBar(it.wr, it.games)}</td><td class="right">${pct(it.woWr)}<div class="small muted">${it.woGames} games</div></td><td>${impactCell(it)}</td>
    <td class="right" data-tip="Middle (median) first-purchase time over ${it.timed} parsed games">${it.timed ? clock(it.time) : '<span class="muted">–</span>'}${it.perGame > 1.15 ? `<div class="small muted">×${it.perGame.toFixed(1)} per game</div>` : ''}</td>
    <td class="small">${it.fastWr != null && it.slowWr != null ? `<span data-tip="Win rate when bought at or before ${clock(it.time)} vs after, over ${it.timed} parsed games">early ${pct(it.fastWr)} · late ${pct(it.slowWr)}</span>` : '<span class="muted">–</span>'}</td>
    <td class="small">${(all ? it.buyers.map((b) => `${esc(nameOf(b.id))} <span class="muted">${b.wins}-${b.games - b.wins}</span>`) : it.heroes.map((h) => `${esc(h.name)} <span class="muted">${h.wins}-${h.games - h.wins}</span>`)).join('<br>')}</td></tr>`).join('');
  view.innerHTML = `<div class="panel"><div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
      <select id="itPlayer" aria-label="Player">${opt('all', 'Whole roster', d.player)}${rated().map((p) => opt(p.id, p.name, d.player)).join('')}</select>
      <select id="itFrame" aria-label="Time frame">${frameOpts}</select>
      <select id="itHero" aria-label="Hero">${opt(0, 'All heroes', d.hero)}${d.heroes.map((h) => opt(h.id, `${h.name} (${h.games})`, d.hero)).join('')}</select>
      <select id="itCat" aria-label="Item type">${opt('major', 'Major items (2,000+ gold)', d.cat)}${opt('early', 'Early items (under 2,000)', d.cat)}${opt('neutral', 'Neutral items', d.cat)}</select>
      <select id="itMin" aria-label="Minimum games">${[3, 5, 10, 20].map((n) => opt(n, `${n}+ games`, d.min)).join('')}</select>
      <select id="itSort" aria-label="Sort">${opt('games', 'Sort: most bought', itemOpts.sort)}${opt('up', 'Sort: biggest boost', itemOpts.sort)}${opt('down', 'Sort: biggest drag', itemOpts.sort)}${opt('wr', 'Sort: win rate', itemOpts.sort)}${opt('time', 'Sort: earliest timing', itemOpts.sort)}</select></div>
    <div class="tiles" style="margin-top:14px"><div class="tile"><b>${d.games}</b><span>${all ? 'Player-games' : 'Games'} · ${esc(fr?.label || '')}</span></div><div class="tile"><b>${d.games ? pct(d.wins / d.games) : '–'}</b><span>Win rate in this slice</span></div>
      <div class="tile"><b>${d.games ? pct(d.parsed / d.games) : '–'}</b><span>Replays parsed (timings)</span></div>
      <div class="tile"><b>${best && best.impact > 0 ? esc(best.name) : '–'}</b><span>${best && best.impact > 0 ? `Biggest boost · ${pts(best.impact)} pts` : 'No clear boost'}</span></div>
      <div class="tile"><b>${worst && worst.impact < 0 ? esc(worst.name) : '–'}</b><span>${worst && worst.impact < 0 ? `Biggest drag · ${pts(worst.impact)} pts` : 'No clear drag'}</span></div></div></div>
  <div class="panel"><h3>Items bought and what happened</h3>${rows ? `<div style="overflow-x:auto"><table><tr><th>Item</th><th class="right">Games with it</th><th>Win rate with</th><th class="right">Without</th><th>Impact (win-rate points)</th><th class="right">Usual timing</th><th>Early vs late buy</th><th>${all ? 'Top buyers' : 'Mostly on'}</th></tr>${rows}</table></div>` : '<p class="muted">No item reaches the minimum game count in this slice – widen the time frame or lower the minimum.</p>'}
    <p class="small muted">Impact compares win rate in games with the item against games without it that lasted long enough to buy it. It shows what goes with winning, not proof of cause: luxury items get bought when already ahead, and defensive ones when behind. "Likely real" means the gap is bigger than chance usually produces at this sample size. Timings and repeat buys need parsed replays; other games count the final inventory only, so sold items are missed. History covers the last 12 months.</p></div>`;
}

// ---------- heroes ----------
const heroOpts = Object.assign({ min: 5, role: 0, sort: 'rating', asc: false }, JSON.parse(localStorage.getItem('heroOpts') || '{}'));
const saveHeroOpts = () => localStorage.setItem('heroOpts', JSON.stringify(heroOpts));
let heroBoard = null;
const rateChip = (r) => { const i = rampIndex(r.rating); return `<span class="rate" style="background:${RAMP[i]};color:${i >= 7 ? '#0d0d0d' : '#fff'}" data-tip="Rating ${r.rating} = 60% play (${r.perf}) + 40% results (${r.winScore})\n${r.wins}-${r.games - r.wins} over ${r.games} games${r.eff < r.games - 0.05 ? ` (worth ${r.eff} after weekly weighting)` : ''}\n50 = an average game for the position">${r.rating}</span>`; };
const HCOLS = [['games', 'Games'], ['wr', 'Win rate'], ['rating', 'Rating'], ['kda', 'KDA'], ['gpm', 'GPM'], ['lhpm', 'LH/min'], ['hdpm', 'Hero dmg/min'], ['tdpm', 'Tower dmg/min'], ['dp10', 'Deaths/10'], ['ap10', 'Assists/10'], ['imp', 'IMP']];
// Full stat table for comparing rows. `first` renders the leading cell; the best value in each column is highlighted.
function heroStatTable(rows, firstHead, first, go) {
  const cols = HCOLS.filter(([k]) => k !== 'imp' || rows.some((r) => r.imp != null));
  const dir = heroOpts.asc ? 1 : -1, key = cols.some(([k]) => k === heroOpts.sort) ? heroOpts.sort : 'rating';
  const sorted = [...rows].sort((a, b) => dir * ((a[key] ?? -1e9) - (b[key] ?? -1e9)) || b.games - a.games);
  const best = {};
  if (rows.length > 1) for (const [k] of cols) { const v = rows.map((r) => r[k]).filter((x) => x != null); if (v.length) best[k] = k === 'dp10' ? Math.min(...v) : Math.max(...v); }
  const cell = (r, k) => {
    const cls = best[k] != null && r[k] === best[k] ? 'best' : '';
    if (k === 'wr') return `<td>${wrBar(r.wr, r.games)}</td>`;
    if (k === 'rating') return `<td class="right">${rateChip(r)}</td>`;
    if (k === 'games') return `<td class="right ${cls}">${r.games}<div class="small muted">${r.wins}-${r.games - r.wins}</div></td>`;
    if (k === 'kda') return `<td class="right ${cls}">${r.kda.toFixed(2)}<div class="small muted">${r.k} / ${r.d} / ${r.a}</div></td>`;
    if (k === 'imp') return `<td class="right ${cls}">${r.imp == null ? '<span class="muted">–</span>' : (r.imp > 0 ? '+' : '') + r.imp}</td>`;
    return `<td class="right ${cls}">${r[k] == null ? '–' : num(r[k])}</td>`;
  };
  const roleCell = (r) => r.r ? `${POS[r.r]}${r.est > r.games / 2 ? ` <span class="muted" data-tip="Position estimated from farm in ${r.est} of ${r.games} games (lane data needs a parsed replay or STRATZ).">≈</span>` : ''}` : '<span class="muted">All roles</span>';
  return `<div style="overflow-x:auto"><table><tr><th>#</th><th>${firstHead}</th><th>Role</th>${cols.map(([k, label]) => `<th class="${k === 'wr' ? '' : 'right'}" data-hsort="${k}">${label}${k === key ? (heroOpts.asc ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr>
    ${sorted.map((r, i) => `<tr class="click" data-go="${go(r)}"><td class="muted">${i + 1}</td><td>${first(r)}</td><td>${roleCell(r)}</td>${cols.map(([k]) => cell(r, k)).join('')}</tr>`).join('')}</table></div>`;
}
async function heroesView() {
  if (!heroBoard || heroBoard.frame !== state.frame) {
    if (!view.querySelector('#hrMin')) view.innerHTML = '<div class="empty">Crunching heroes…</div>';
    const d = await api('/api/heroes?frame=' + encodeURIComponent(curFrame));
    if ((location.hash.slice(1) || 'roster').split('/')[0] !== 'heroes') return;
    heroBoard = d;
  }
  const [, mode, arg] = location.hash.slice(1).split('/');   // read after the wait, in case the route moved on
  const hero = Object.fromEntries(state.heroes.map((h) => [h.id, h]));
  const heroOf = (id) => hero[id] || { id, name: `Hero ${id}`, img: null };
  const known = new Set(state.players.map((p) => p.id));
  const all = heroBoard.rows.filter((r) => r.games >= heroOpts.min && known.has(r.p));
  // Role filter: 0 = all roles combined, -1 = each role on its own row, 1-5 = that role only.
  const inRole = (r) => (heroOpts.role === 0 ? r.r === 0 : heroOpts.role === -1 ? r.r > 0 : r.r === heroOpts.role);
  const opt = (v, text, cur) => `<option value="${v}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(text)}</option>`;
  const detail = mode === 'hero' || mode === 'player';
  const tab = (href, text, on) => `<a class="pchip ${on ? 'on' : ''}" href="${href}">${text}</a>`;
  const controls = `<div class="panel"><div class="row" style="align-items:center;gap:10px">
      ${tab('#heroes', 'Best player per hero', !mode || mode === 'hero')}${tab('#heroes/players', 'Best heroes per player', mode === 'players' || mode === 'player')}
      <select id="hrMin" aria-label="Minimum games">${[3, 5, 10, 20].map((n) => opt(n, `${n}+ games`, heroOpts.min)).join('')}</select>
      ${mode ? `<select id="hrRole" aria-label="Role">${opt(0, 'All roles combined', heroOpts.role)}${opt(-1, 'Each role separately', heroOpts.role)}${[1, 2, 3, 4, 5].map((n) => opt(n, POS[n], heroOpts.role)).join('')}</select>` : '<input id="hrQ" placeholder="Find a hero" autocomplete="off" aria-label="Find a hero" style="width:170px">'}
      <span class="small muted">${esc(heroBoard.window)} · ${num(heroBoard.games)} player-games</span></div></div>`;
  const note = `<p class="small muted">Rating (0–100, 50 = average) is 60% how well the games were played – farm, fighting, pushing, assists and deaths${state.sources?.stratz?.games ? ', plus STRATZ impact,' : ''} against what is normal for that position – and 40% win rate. Both are pulled toward 50 when games are few, and games from weeks with under 5 games count for less. Stats are measured against the position, not the hero, so comparing players on the same hero is fair, while comparing different heroes for one player is a rough guide (high-damage and pushing heroes read a little high). ${state.sources?.stratz?.games ? '' : 'Positions come from lane data on parsed replays and are otherwise estimated from farm (≈) until STRATZ is connected. '}Hover a rating for its parts.</p>`;
  let body;
  if (mode === 'hero') {
    const h = heroOf(+arg), rows = all.filter((r) => r.h === +arg && inRole(r));
    body = `<div class="panel"><div class="row" style="align-items:center;margin-bottom:12px"><div class="hero" style="font-size:17px;font-weight:650">${h.img ? `<img src="${esc(h.img)}" alt="" style="width:71px;height:40px">` : ''}${esc(h.name)}</div><a href="#heroes" class="small">← all heroes</a></div>
      ${rows.length ? heroStatTable(rows, 'Player', (r) => `<b>${esc(nameOf(r.p))}</b>`, (r) => `#heroes/player/${r.p}`) : `<p class="muted">Nobody has ${heroOpts.min}+ games on ${esc(h.name)} with this role filter – lower the minimum or change the role.</p>`}${note}</div>`;
  } else if (mode === 'player') {
    const p = byId(arg), rows = all.filter((r) => r.p === +arg && inRole(r));
    body = `<div class="panel"><div class="row" style="align-items:center;margin-bottom:12px"><div class="who">${p ? avatar(p) : ''}<div class="name">${esc(nameOf(arg))}</div></div><a href="#heroes/players" class="small">← all players</a>${p ? `<a href="#player/${p.id}" class="small">player profile →</a>` : ''}</div>
      ${rows.length ? heroStatTable(rows, 'Hero', (r) => heroCell(heroOf(r.h)), (r) => `#heroes/hero/${r.h}`) : `<p class="muted">No hero reaches ${heroOpts.min}+ games with this role filter – lower the minimum or change the role.</p>`}${note}</div>`;
  } else if (mode === 'players') {
    const pick = (r) => { const h = heroOf(r.h); return `<td><div class="hpick">${h.img ? `<img src="${esc(h.img)}" alt="" loading="lazy">` : ''}<div>${rateChip(r)} <b>${esc(h.name)}</b><div class="small muted">${heroOpts.role === -1 ? POS[r.r] + ' · ' : ''}${r.games} games · ${pct(r.wr)}</div></div></div></td>`; };
    const rows = rated().map((p) => {
      const top = all.filter((r) => r.p === p.id && inRole(r)).sort((a, b) => b.rating - a.rating || b.games - a.games).slice(0, 5);
      return `<tr class="click" data-go="#heroes/player/${p.id}"><td><b>${esc(p.name)}</b><div class="small muted">${esc(p.role?.label || '')}</div></td>${top.map(pick).join('')}${'<td class="muted">–</td>'.repeat(5 - top.length)}</tr>`;
    }).join('');
    body = `<div class="panel"><h3>Each player's best heroes</h3><div style="overflow-x:auto"><table><tr><th>Player</th><th>Best</th><th>2nd</th><th>3rd</th><th>4th</th><th>5th</th></tr>${rows}</table></div>
      <p class="small muted">Click a player for every hero they play with full stats.</p>${note}</div>`;
  } else {
    const byHero = new Map();
    for (const r of all) { if (!byHero.has(r.h)) byHero.set(r.h, []); byHero.get(r.h).push(r); }
    const total = (list) => list.filter((r) => r.r === 0).reduce((t, r) => t + r.games, 0);
    const bestCell = (list, role) => {
      const c = list.filter((r) => r.r === role).sort((a, b) => b.rating - a.rating || b.games - a.games), r = c[0];
      return r ? `<td class="hbest">${rateChip(r)} <b>${esc(nameOf(r.p))}</b><div class="small muted">${r.games} games · ${pct(r.wr)}${c.length > 1 ? ` · beats ${c.length - 1}` : ''}</div></td>` : '<td class="muted">–</td>';
    };
    const rows = [...byHero].sort((a, b) => total(b[1]) - total(a[1])).map(([hid, list]) => { const h = heroOf(hid); return `<tr class="click" data-go="#heroes/hero/${hid}" data-hname="${esc(h.name.toLowerCase())}"><td>${heroCell(h)}<div class="small muted">${total(list)} games · ${new Set(list.map((r) => r.p)).size} player${new Set(list.map((r) => r.p)).size === 1 ? '' : 's'}</div></td>${[1, 2, 3, 4, 5, 0].map((role) => bestCell(list, role)).join('')}</tr>`; }).join('');
    body = `<div class="panel"><h3>Best player on each hero, by role</h3>${rows ? `<div style="overflow-x:auto"><table id="hrTable"><tr><th>Hero</th>${[1, 2, 3, 4, 5].map((n) => `<th>${POS[n]}</th>`).join('')}<th>Any role</th></tr>${rows}</table></div>` : `<p class="muted">No player has ${heroOpts.min}+ games on any hero in this window – lower the minimum.</p>`}
      <p class="small muted">Each cell is the highest-rated player with ${heroOpts.min}+ games on that hero in that role; "beats 2" means two other players also qualify. Click a hero to compare everyone who plays it.</p>${note}</div>`;
  }
  view.innerHTML = frameBanner() + controls + body;
}

// ---------- digest ----------
async function digestView() {
  view.innerHTML = '<div class="empty">Building digest…</div>';
  const d = await api(`/api/digest?days=${digestDays}`);
  if ((location.hash.slice(1) || 'roster').split('/')[0] !== 'digest') return;
  digestText = d.text;
  const rows = d.table.map((s) => `<tr><td><b>${esc(s.name)}</b></td><td class="right">${s.games}</td><td class="right">${s.wins}-${s.games - s.wins}</td><td>${wrBar(s.wr, s.games)}</td><td class="right">${s.kda.toFixed(2)}</td><td class="right">${s.deathsPer10.toFixed(2)}</td><td>${delta(s.powerDelta)}</td></tr>`).join('');
  view.innerHTML = `<div class="row"><div class="panel grow"><div class="row" style="align-items:center;margin-bottom:10px"><h3 style="margin:0">Digest preview</h3>
      <select id="digestDays" aria-label="Period">${[7, 14, 30].map((n) => `<option value="${n}" ${digestDays === n ? 'selected' : ''}>Last ${n} days</option>`).join('')}</select></div>
    <pre class="digest">${esc(d.text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\\(.)/g, '$1')}</pre>
    <div class="row" style="align-items:center"><button class="ghost" id="copyDigest">Copy text</button><button id="postDigest" ${d.discord ? '' : 'disabled'}>Post to Discord</button>
      <span class="small muted">${d.lastPostedAt ? `Last posted ${ago(d.lastPostedAt)}. ` : ''}${d.auto ? 'Auto-post is on.' : 'Auto-post is off.'}</span></div></div>
  <div class="panel grow"><h3>Discord setup</h3>${d.discord ? '<p>✓ Webhook configured. Nothing is sent until you press Post, unless auto-post is on.</p>' : '<p>No webhook configured yet.</p>'}
    <ol class="reasons"><li>In Discord: channel settings → Integrations → Webhooks → New Webhook → Copy URL.</li><li>Copy <code>.env.example</code> to <code>.env</code> and paste the URL after <code>DISCORD_WEBHOOK_URL=</code>.</li><li>Optional: set <code>DIGEST_AUTO=1</code> to post every week (day and hour are in the same file). It only fires while the server is running.</li><li>Restart the server.</li></ol></div></div>
  <div class="panel"><h3>This period by player</h3>${rows ? `<table><tr><th>Player</th><th class="right">Games</th><th class="right">W-L</th><th>Win rate</th><th class="right">KDA</th><th class="right">Deaths / 10 min</th><th>Power change</th></tr>${rows}</table>` : '<p class="muted">No games in this period.</p>'}</div>`;
}

// ---------- match lookup ----------
const mclock = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const kfmt = (x) => (x == null ? '–' : Math.abs(x) >= 1000 ? (x / 1000).toFixed(1) + 'k' : String(Math.round(x)));
const matchIdOf = (text) => (String(text).match(/match(?:es)?\/(\d{6,12})/i) || String(text).trim().match(/^(\d{6,12})$/))?.[1] || null;
const heroById = (id) => state.heroes.find((h) => h.id === id) || { name: `Hero ${id}`, img: null };
const matchForm = (id = '') => `<form id="matchForm" class="add" style="margin-bottom:16px"><input id="matchInput" value="${esc(id)}" placeholder="Match ID, or a Dotabuff / OpenDota / STRATZ match link" autocomplete="off" aria-label="Match ID or link" style="width:420px"><button type="submit">Analyse match</button></form>`;
const scoreChip = (p) => { if (p.score == null) return '<span class="muted">–</span>'; const i = rampIndex(p.score); if (p.noTip) return `<span class="rate" style="background:${RAMP[i]};color:${i >= 7 ? '#0d0d0d' : '#fff'}">${p.score}</span>`; return `<span class="rate" style="background:${RAMP[i]};color:${i >= 7 ? '#0d0d0d' : '#fff'}" data-tip="Match score ${p.score} / 100\nAgainst the norm for ${esc(p.role)}: ${p.parts.norm ?? '–'}\nShare of the team's work: ${p.parts.team ?? '–'}\nAgainst all ${esc(p.hero.name)} players: ${p.parts.hero ?? '–'}\n${p.win ? '+4 for the win' : '−4 for the loss'}">${p.score}</span>`; };
const rosterLine = (list) => list.map((r) => { const h = heroById(r.hero); return `<span class="mwho ${r.win ? 'w' : 'l'}" data-tip="${esc(r.name)} · ${esc(h.name)} · ${r.win ? 'won' : 'lost'}">${h.img ? `<img src="${esc(h.img)}" alt="${esc(h.name)}" loading="lazy">` : ''}${esc(r.name)}</span>`; }).join('');

// Gold lead by minute: Radiant above the line, Dire below. Dots mark team fights (3+ deaths) and Roshan kills.
function advChart(m, w = 760, h = 210) {
  const adv = m.goldAdv; if (!adv || adv.length < 3) return '';
  const L = 46, R = 12, T = 12, B = 22, iw = w - L - R, ih = h - T - B;
  const top = Math.max(2000, ...adv.map(Math.abs)), x = (i) => L + (i / (adv.length - 1)) * iw, y = (v) => T + (1 - (v + top) / (2 * top)) * ih;
  const pts = adv.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px" role="img" aria-label="Gold lead by minute"><defs><clipPath id="advUp"><rect x="${L}" y="${T}" width="${iw}" height="${ih / 2}"/></clipPath><clipPath id="advDown"><rect x="${L}" y="${T + ih / 2}" width="${iw}" height="${ih / 2}"/></clipPath></defs>`;
  for (const v of [top, top / 2, 0, -top / 2, -top]) svg += `<line x1="${L}" x2="${w - R}" y1="${y(v)}" y2="${y(v)}" stroke="${v ? '#2c2c2a' : '#898781'}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v ? kfmt(Math.abs(v)) : '0'}</text>`;
  const area = `${x(0)},${y(0)} ${pts} ${x(adv.length - 1)},${y(0)}`;
  svg += `<polygon points="${area}" fill="${C1}" fill-opacity=".28" clip-path="url(#advUp)"/><polygon points="${area}" fill="${C2}" fill-opacity=".28" clip-path="url(#advDown)"/>`;
  svg += `<polyline points="${pts}" fill="none" stroke="${C1}" stroke-width="2" stroke-linejoin="round" clip-path="url(#advUp)"/><polyline points="${pts}" fill="none" stroke="${C2}" stroke-width="2" stroke-linejoin="round" clip-path="url(#advDown)"/>`;
  svg += `<text x="${L + 6}" y="${T + 12}" style="fill:${C1};font-weight:600">Radiant ahead</text><text x="${L + 6}" y="${T + ih - 5}" style="fill:${C2};font-weight:600">Dire ahead</text>`;
  for (let i = 0; i < adv.length; i += adv.length > 50 ? 10 : 5) svg += `<text x="${x(i)}" y="${h - 5}" text-anchor="middle">${i}m</text>`;
  const at = (sec) => { const i = Math.max(0, Math.min(adv.length - 1, sec / 60)), lo = Math.floor(i), hi = Math.min(adv.length - 1, lo + 1); return [x(i), y(adv[lo] + (adv[hi] - adv[lo]) * (i - lo))]; };
  for (const f of m.fights.filter((f) => f.deaths >= 3)) { const [fx, fy] = at(f.at); svg += `<circle cx="${fx.toFixed(1)}" cy="${fy.toFixed(1)}" r="${Math.min(8, 2 + f.deaths)}" fill="#f0efec" fill-opacity=".85" stroke="#1a1a19" stroke-width="1.5" data-tip="Team fight at ${mclock(f.at)}\n${f.deaths} deaths · ${f.swing >= 0 ? 'Radiant' : 'Dire'} +${kfmt(Math.abs(f.swing))} gold"/>`; }
  for (const r of m.rosh) { const [rx] = at(r.at); svg += `<rect x="${(rx - 4).toFixed(1)}" y="${r.side === 'radiant' ? T : T + ih - 8}" width="8" height="8" rx="2" fill="${r.side === 'radiant' ? C1 : C2}" data-tip="Roshan killed by ${r.side === 'radiant' ? 'Radiant' : 'Dire'} at ${mclock(r.at)}"/>`; }
  const band = iw / (adv.length - 1);
  adv.forEach((v, i) => { svg += `<rect x="${(x(i) - band / 2).toFixed(1)}" y="${T + ih / 2 - 30}" width="${band.toFixed(1)}" height="60" fill="transparent" data-tip="${i}:00\n${v === 0 ? 'Even' : `${v > 0 ? 'Radiant' : 'Dire'} +${kfmt(Math.abs(v))} gold`}"/>`; });
  return svg + '</svg>';
}

function matchTeam(m, side) {
  const won = (side === 'radiant') === m.radiantWin, t = m.teams[side], color = side === 'radiant' ? C1 : C2;
  const rows = m.players.filter((p) => p.side === side).sort((a, b) => a.pos - b.pos).map((p) => {
    const chips = `${p.mvp ? ' <span class="chip mvp">MVP</span>' : p.teamBest ? ' <span class="chip" data-tip="Best score on this team">team best</span>' : ''}${p.roster ? ' <span class="chip solo" data-tip="On your roster">roster</span>' : ''}${p.party ? ` <span class="chip" data-tip="Queued together: party ${p.party}">party ${p.party}</span>` : ''}${p.leaver ? ' <span class="chip warn">abandoned</span>' : ''}`;
    const items = p.items.map((it) => it.img ? `<img src="${esc(it.img)}" alt="${esc(it.name)}" data-tip="${esc(it.name)}" loading="lazy">` : '').join('') + (p.neutral?.img ? `<img class="neutral" src="${esc(p.neutral.img)}" alt="${esc(p.neutral.name)}" data-tip="${esc(p.neutral.name)} (neutral)" loading="lazy">` : '');
    const notes = [...p.good.map((x) => `<span class="note up">▲ ${esc(x)}</span>`), ...p.bad.map((x) => `<span class="note down">▼ ${esc(x)}</span>`)].join('');
    const name = p.roster ? `<a href="#player/${p.accountId}">${esc(p.name)}</a>` : esc(p.name);
    const extra = m.parsed ? `\nFight participation ${pct(p.tf)} · wards ${p.wards ? `${p.wards.obs} obs + ${p.wards.sen} sentry` : '–'} · stuns ${p.stuns ?? '–'}s · stacks ${p.stacks ?? '–'}${p.laneEff == null ? '' : ` · lane efficiency ${p.laneEff}%`}` : '';
    return `<tr${p.mvp ? ' class="mvprow"' : ''}><td><div class="hero">${p.hero.img ? `<img src="${esc(p.hero.img)}" alt="" loading="lazy">` : ''}<div><b>${name}</b>${chips}<div class="small muted">${esc(p.hero.name)} · ${p.posSure ? '' : '≈ '}${esc(p.role)}${p.rank ? ` · ${esc(p.rank)}` : ''}</div></div></div></td>
      <td class="right">${scoreChip(p)}</td><td class="right" data-tip="In on ${pct(p.kp)} of the team's kills · ${pct(p.deathShare)} of its deaths${extra}"><b>${p.k}</b> / ${p.d} / ${p.a}</td>
      <td class="right">${kfmt(p.nw)}<div class="small muted">${num(p.gpm)} gpm</div></td><td class="right">${p.lh ?? '–'}<div class="small muted">${p.dn ?? '–'} dn</div></td>
      <td class="right" data-tip="${pct(p.dmgShare)} of the team's hero damage">${kfmt(p.hd)}</td><td class="right">${kfmt(p.td)}</td><td class="right">${p.heal ? kfmt(p.heal) : '–'}</td>
      <td><div class="mitems">${items}</div></td><td class="mnotes">${notes || '<span class="muted small">–</span>'}</td></tr>`;
  }).join('');
  return `<div class="panel"><div class="row" style="align-items:center;margin-bottom:10px"><h3 style="margin:0;color:${color}">${side === 'radiant' ? 'Radiant' : 'Dire'} · ${won ? 'won' : 'lost'}</h3><span class="small muted">${t.kills} kills · ${kfmt(t.nw)} net worth · ${kfmt(t.hd)} hero damage · average score ${t.avgScore}</span></div>
    <div class="scrollx"><table class="mtable"><tr><th>Player</th><th class="right" data-tip="0–100. 50 = a normal game for the position.">Score</th><th class="right">K / D / A</th><th class="right">Net worth</th><th class="right">Last hits</th><th class="right">Hero dmg</th><th class="right">Tower dmg</th><th class="right">Healing</th><th>Items</th><th>Stood out</th></tr>${rows}</table></div></div>`;
}

async function matchView(id) {
  if (!id) {
    view.innerHTML = matchForm() + '<div class="empty">Loading recent games…</div>';
    const d = await api('/api/matches');
    if (location.hash.slice(1) !== 'match') return;
    const row = (g, looked) => `<tr class="click" data-go="#match/${g.id}"><td>${dayTime(g.startedAt)}</td><td class="right">${mclock(g.duration)}</td>${looked ? `<td class="right">${g.score[0] ?? '–'}–${g.score[1] ?? '–'}</td>` : ''}<td><div class="mwhos">${rosterLine(g.roster) || '<span class="muted">no roster players</span>'}</div></td><td class="right muted small">${g.id}</td></tr>`;
    if (d.fill?.busy) setTimeout(() => { if (location.hash.slice(1) === 'match') render(); }, 6000);
    view.innerHTML = matchForm() + historyBoard(d) + `<div class="row">
      <div class="panel grow"><h3>Roster's latest games</h3>${d.recent?.length ? `<table><tr><th>Played</th><th class="right">Length</th><th>Who played</th><th class="right">Match ID</th></tr>${d.recent.map((g) => row(g, false)).join('')}</table>` : '<p class="muted">No games cached yet.</p>'}</div>
      <div class="panel grow"><h3>Looked up before</h3>${d.looked?.length ? `<table><tr><th>Played</th><th class="right">Length</th><th class="right">Score</th><th>Who played</th><th class="right">Match ID</th></tr>${d.looked.map((g) => row(g, true)).join('')}</table>` : '<p class="muted">Nothing yet. Paste a match ID above, or click one of the roster\'s games.</p>'}</div></div>`;
    return;
  }
  view.innerHTML = matchForm(id) + '<div class="empty">Fetching match from OpenDota…</div>';
  const m = await api('/api/match/' + id + (matchFresh ? '?fresh=1' : '')); matchFresh = false;
  if (location.hash.slice(1) !== 'match/' + id) return;
  if (m.error) { view.innerHTML = matchForm(id) + `<div class="empty"><h2>Couldn't load match ${esc(id)}</h2><p>${esc(m.error)}</p><a href="#match">← Back to matches</a></div>`; return; }
  const mvp = m.players.find((p) => p.mvp), win = m.radiantWin ? 'Radiant' : 'Dire';
  const meter = (label, v, cls = '') => `<tr><td>${label}</td><td><div class="wrbar"><div class="track"><i class="${cls}" style="width:${v ?? 0}%"></i></div><span>${v ?? '–'}</span></div></td></tr>`;
  const mvpPanel = mvp ? `<div class="panel mvpcard"><h3>Most valuable player</h3><div class="hero" style="margin-bottom:10px">${mvp.hero.img ? `<img src="${esc(mvp.hero.img)}" alt="" style="width:88px;height:50px">` : ''}<div><div style="font-size:17px;font-weight:650">${mvp.roster ? `<a href="#player/${mvp.accountId}">${esc(mvp.name)}</a>` : esc(mvp.name)}</div><div class="small muted">${esc(mvp.hero.name)} · ${esc(mvp.role)} · ${mvp.side === 'radiant' ? 'Radiant' : 'Dire'}${mvp.win ? '' : ' (lost)'}</div></div><div class="power"><b>${mvp.score}</b><span>match score</span></div></div>
      <p style="margin:0 0 10px"><b>${mvp.k} / ${mvp.d} / ${mvp.a}</b> · ${kfmt(mvp.nw)} net worth · ${kfmt(mvp.hd)} hero damage</p>
      ${mvp.good.length ? `<ul class="sw s" style="margin-bottom:12px">${mvp.good.map((g) => `<li><span>${esc(g[0].toUpperCase() + g.slice(1))}</span></li>`).join('')}</ul>` : ''}
      <table class="meters">${meter(`Vs ${esc(mvp.role)} norm`, mvp.parts.norm)}${meter('Share of team', mvp.parts.team, 'team')}${meter(`Vs all ${esc(mvp.hero.name)}s`, mvp.parts.hero)}</table></div>` : '';
  const awards = m.awards.map((a) => `<div class="tile" data-tip="${esc(a.name)} · ${esc(a.hero.name)}"><span>${a.title}</span><b style="font-size:15px">${esc(a.name)}</b><span>${esc(a.value)}</span></div>`).join('');
  const chart = advChart(m);
  view.innerHTML = matchForm(id) + `<p><a href="#match">← Matches</a></p>
    <div class="panel"><div class="row" style="align-items:center"><div class="mscore"><b style="color:${C1}">${m.score.radiant}</b><span>${m.radiantWin ? '◀ won' : ''}</span><i>–</i><span>${m.radiantWin ? '' : 'won ▶'}</span><b style="color:${C2}">${m.score.dire}</b></div>
      <div class="grow"><h2>${win} victory · ${mclock(m.duration)}</h2><div class="small muted">${dayTime(m.startedAt)} · ${esc(m.lobby)} ${esc(m.mode)} · match ${m.id} · <a href="https://www.opendota.com/matches/${m.id}" target="_blank" rel="noopener">OpenDota</a> · <a href="https://www.dotabuff.com/matches/${m.id}" target="_blank" rel="noopener">Dotabuff</a></div>
        <div style="margin-top:6px">${m.parsed ? '<span class="chip team">replay parsed</span>' : '<span class="chip warn" data-tip="Without the parsed replay there is no gold graph, team fights, wards, stuns or lane data, and positions are estimated from farm.">replay not parsed</span>'}${m.turbo ? ' <span class="chip warn" data-tip="Position norms are learned from normal games, so Turbo scores run high.">Turbo</span>' : ''}${m.refreshError ? ` <span class="chip warn" data-tip="${esc(m.refreshError)}">showing saved copy</span>` : ''}</div></div>
      <div>${m.parseable ? `<button data-match-parse="${m.id}">Request parse</button> ` : ''}<button class="ghost" data-match-fresh="${m.id}" title="Download this match from OpenDota again">↻ Re-check</button></div></div></div>
    <div class="row"><div class="panel grow" style="flex:2"><h3>What happened</h3><ul class="story">${m.story.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>${mvpPanel}</div>
    ${chart ? `<div class="panel"><h3>Gold lead</h3>${chart}<div class="legend"><span>● team fight (bigger = more deaths)</span><span>■ Roshan kill</span></div></div>` : ''}
    ${matchTeam(m, 'radiant')}${matchTeam(m, 'dire')}
    <div class="panel"><h3>Awards</h3><div class="tiles">${awards}</div></div>
    <p class="small muted">Match score: ${Math.round(m.weights.norm * 100)}% against the norm for the position (learned from your roster's games), ${Math.round(m.weights.team * 100)}% share of the team's work in this game, ${Math.round(m.weights.hero * 100)}% against everyone who plays the hero (OpenDota percentiles), then ±${m.weights.win} for the result. The MVP is the highest score in the game, whichever side they were on.</p>`;
}

// ---------- match history (player page + roster board) ----------
let histTimer = null;
const fillLine = (f) => f?.busy ? `<span class="small muted">Downloading match records from OpenDota: ${f.done} of ${f.total}…</span>` : f?.lastError ? `<span class="small warn">Last download failed: ${esc(f.lastError)}</span>` : '';
const rankChip = (g) => `<span class="chip${g.mvp ? ' mvp' : g.rank >= g.of - 1 ? ' grief' : ''}" data-tip="${g.mvp ? 'MVP of the game' : `Ranked ${g.rank} of ${g.of} in the game`} · ${g.teamRank} of 5 on the team">${g.mvp ? 'MVP' : `#${g.rank}`}</span>`;
// One bar per game, oldest on the left. Blue = win, grey = loss, gold cap = MVP. Dashed line = 50, a normal game.
function scoreBars(games, w = 760, h = 170) {
  const g = [...games].reverse(), L = 30, R = 8, T = 14, B = 20, iw = w - L - R, ih = h - T - B, step = iw / g.length, bw = Math.min(30, step * 0.72);
  const y = (v) => T + (1 - v / 100) * ih;
  let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px" role="img" aria-label="Match score per game">`;
  for (const v of [0, 25, 50, 75, 100]) svg += `<line x1="${L}" x2="${w - R}" y1="${y(v)}" y2="${y(v)}" stroke="${v === 50 ? '#898781' : '#2c2c2a'}"${v === 50 ? ' stroke-dasharray="3 3"' : ''}/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  g.forEach((m, i) => {
    const x = L + i * step + (step - bw) / 2;
    svg += `<rect x="${x.toFixed(1)}" y="${y(m.score).toFixed(1)}" width="${bw.toFixed(1)}" height="${(y(0) - y(m.score)).toFixed(1)}" rx="2" fill="${m.win ? C1 : '#6b6a65'}"/>`;
    if (m.mvp) svg += `<rect x="${x.toFixed(1)}" y="${(y(m.score) - 4).toFixed(1)}" width="${bw.toFixed(1)}" height="3" rx="1.5" fill="#fab219"/>`;
    svg += `<rect class="hit" x="${(L + i * step).toFixed(1)}" y="${T}" width="${step.toFixed(1)}" height="${ih}" fill="transparent" data-go="#match/${m.id}" style="cursor:pointer" data-tip="${day(m.startedAt)} · ${esc(m.hero.name)} · ${m.win ? 'won' : 'lost'}\nScore ${m.score} · ${m.mvp ? 'MVP' : `#${m.rank} of ${m.of}`} · ${m.k}/${m.d}/${m.a}\nClick for the full match"/>`;
  });
  svg += `<text x="${L}" y="${h - 5}">${day(g[0].startedAt)}</text><text x="${w - R}" y="${h - 5}" text-anchor="end">${day(g.at(-1).startedAt)}</text>`;
  return svg + '</svg>';
}
async function fillHistory(id) {
  clearTimeout(histTimer);
  const d = await api(`/api/player/${id}/matches`);
  const el = $('#mhist');
  if (!el || el.dataset.pid !== String(id)) return;
  if (d.fill?.busy) histTimer = setTimeout(() => fillHistory(id), 5000);
  const s = d.summary;
  if (!s) { el.innerHTML = `<h3>Match history</h3><p class="muted">${d.missing ? `Match records for this player's last ${d.missing} games are not downloaded yet.` : 'No games to score.'} ${d.fill?.busy ? '' : d.missing ? '<button class="ghost" data-match-backfill>Download now</button>' : ''}</p>${fillLine(d.fill)}`; return; }
  const tile = (v, l, t) => `<div class="tile"${t ? ` data-tip="${esc(t)}"` : ''}><b>${v ?? '–'}</b><span>${l}</span></div>`;
  const tiles = tile(s.avg, `Average score · ${s.n} games`, '50 = a normal game for the position') + tile(`${s.wonAvg ?? '–'} / ${s.lostAvg ?? '–'}`, 'In wins / in losses', 'A small gap means the player performs the same whether the team wins or not')
    + tile(s.avgRank, 'Average rank of 10', '1 = best player in the game') + tile(s.mvps, 'MVPs') + tile(s.top3, 'Top-3 finishes') + tile(s.teamBest, 'Best on own team') + tile(s.bottom2, 'Bottom-2 finishes', 'Games ranked 9th or 10th of the ten players');
  const rows = d.games.map((g) => `<tr class="click" data-go="#match/${g.id}"><td>${day(g.startedAt)}</td><td><div class="hero">${g.hero.img ? `<img src="${esc(g.hero.img)}" alt="" loading="lazy">` : ''}<div>${esc(g.hero.name)}<div class="small muted">${g.posSure ? '' : '≈ '}${esc(g.role)}${g.turbo ? ' · Turbo' : ''}</div></div></div></td>
    <td><span class="${g.win ? 'delta up' : 'delta down'}">${g.win ? 'Won' : 'Lost'}</span></td><td class="right">${scoreChip({ ...g, parts: {} , noTip: true })}</td><td>${rankChip(g)}</td><td class="right"><b>${g.k}</b> / ${g.d} / ${g.a}</td><td class="right">${mclock(g.duration)}</td>
    <td class="mnotes">${[...g.good.slice(0, 2).map((x) => `<span class="note up">▲ ${esc(x)}</span>`), ...g.bad.slice(0, 1).map((x) => `<span class="note down">▼ ${esc(x)}</span>`)].join('') || '<span class="muted small">–</span>'}</td></tr>`).join('');
  el.innerHTML = `<div class="row" style="align-items:center;margin-bottom:12px"><h3 style="margin:0">Match history · last ${d.games.length} scored games</h3>${fillLine(d.fill)}${d.missing && !d.fill?.busy ? `<span class="small muted">${d.missing} game${d.missing > 1 ? 's' : ''} not downloaded</span> <button class="ghost" data-match-backfill>Download</button>` : ''}</div>
    <div class="tiles" style="margin-bottom:14px">${tiles}</div>${d.games.length > 1 ? scoreBars(d.games) : ''}
    <div class="legend" style="margin-bottom:10px"><span class="key"><i style="background:${C1}"></i>win</span><span class="key"><i style="background:#6b6a65"></i>loss</span><span class="key"><i style="background:#fab219"></i>MVP</span><span>dashed line = 50, a normal game for the position</span></div>
    <div class="scrollx"><table><tr><th>Date</th><th>Hero</th><th>Result</th><th class="right">Score</th><th>Rank in game</th><th class="right">K / D / A</th><th class="right">Length</th><th>Stood out</th></tr>${rows}</table></div>
    <p class="small muted" style="margin-bottom:0">Every game is scored with all ten players in it (see the Match tab). Rank is the player's place among the ten by match score.</p>`;
}
function historyBoard(d) {
  if (!d.board?.length) return '';
  const rows = d.board.map((r) => `<tr class="click" data-go="#player/${r.id}"><td><b>${esc(r.name)}</b></td><td class="right">${r.n ?? 0}${r.missing ? `<span class="small muted"> +${r.missing} missing</span>` : ''}</td><td class="right">${r.avg == null ? '–' : rateBare({ rating: Math.round(r.avg) })}</td><td class="right">${r.wonAvg ?? '–'}</td><td class="right">${r.lostAvg ?? '–'}</td><td class="right">${r.avgRank ?? '–'}</td><td class="right">${r.mvps ?? '–'}</td><td class="right">${r.top3 ?? '–'}</td><td class="right">${r.teamBest ?? '–'}</td><td class="right">${r.bottom2 ?? '–'}</td></tr>`).join('');
  return `<div class="panel"><div class="row" style="align-items:center;margin-bottom:12px"><h3 style="margin:0">Match form · each player's last ${d.historyGames} games</h3>${fillLine(d.fill)}${!d.fill?.busy && d.board.some((r) => r.missing) ? '<button class="ghost" data-match-backfill>Download missing games</button>' : ''}</div>
    <div class="scrollx"><table><tr><th>Player</th><th class="right">Games</th><th class="right">Avg score</th><th class="right">In wins</th><th class="right">In losses</th><th class="right" data-tip="Average place among the ten players. 1 = best in the game.">Avg rank</th><th class="right">MVPs</th><th class="right">Top 3</th><th class="right">Team best</th><th class="right" data-tip="Games ranked 9th or 10th of ten">Bottom 2</th></tr>${rows}</table></div></div>`;
}

function method() {
  return `<div class="panel" style="max-width:860px"><h2>How the numbers are made</h2>
  <p><b>Data.</b> Match data comes from OpenDota's public API (the same Valve match data Dotabuff shows). A player only shows data if "Expose Public Match Data" is on in their Dota settings. Turbo games are excluded. If OpenDota suddenly returns nothing for an account that had games, the last good data is kept and the card is marked "frozen" instead of going blank.</p>
  <p><b>STRATZ (optional second source).</b> ${state.sources?.stratz?.configured ? '✓ Token found.' : 'Not connected yet.'} Sign in with Steam at stratz.com/api, copy "My Token", put it in <code>.env</code> as <code>STRATZ_API_TOKEN=…</code> (copy <code>.env.example</code> if there is no <code>.env</code> yet) and restart. STRATZ adds the exact position played in every game (replacing the farm-based guess), its own per-game performance score (IMP, shown as the Impact axis and counted in performance), and whole games OpenDota is missing or hiding.</p>
  <p><b>Recency first.</b> Dota changes every patch, so ratings use only the newest 100 games, hero verdicts use the last 6 months, and lifetime numbers are shown as context only. Hero-pool size is displayed but never scored – a huge lifetime pool says nothing about current form.</p>
  <p><b>Skill axes (0–100).</b> Farming = GPM and last hits/min. Fighting = KDA and hero damage/min. Pushing = tower damage/min. Teamplay = assists per 10 min. Survival = deaths per 10 min. Winning = 80% recent win rate, 20% lifetime. Laning = lane efficiency at 10 minutes and Vision = wards bought per 10 minutes in support games only; both need 8+ parsed replays, otherwise they're left off. Impact = STRATZ IMP (10+ games).</p>
  <p><b>Self-adjusting benchmarks.</b> The app learns what a normal game looks like in each of the five positions from the roster's own matches over the last year (up to 250 per player, extremes trimmed). Every game is then scored against the norm for the position it was played in and the scores are averaged, so a hard support is measured against hard-support games and a player who swaps roles is judged fairly in each. 50 = normal for the position; roughly 18 points = one step among this group. Because the norms are re-learned on every refresh they follow patches by themselves, and adding or removing a player shifts everyone's numbers slightly.</p>
  <p><b>Small samples.</b> A game counts fully only if it sits in a 7-day stretch with 5+ of that player's games; quieter weeks count for less (4 games 80%, 3 games 60%, down to 30% for a lone game). Every score is then pulled toward a prior in proportion to how little evidence there is (10 full-weight games = halfway): the prior is 50 in the normal view and the player's current-form score inside a time frame. Under 15 weighted games the card says "low sample". Hero verdicts need 8 games (5 in short time frames).</p>
  <p><b>Power rating.</b> Medal 50%, performance 25%, results 15%, experience 10%. Performance weights the axes by the role actually played: cores lean on Farming and Fighting, supports on Teamplay and Vision, and Farming or Pushing barely count for a support. Tiers: S 85+, A 72+, B 58+, C 44+, D below.</p>
  <p><b>Role.</b> Taken from STRATZ when connected; otherwise estimated per match from lane (when the replay was parsed) and farm.</p>
  <p><b>Compatibility.</b> Role fit 40%, skill match 25%, covering each other's weak axes 20%, hero-pool separation 15%. With 5+ games together, the real win rate takes up to 45% of the score.</p>
  <p><b>Draft helper.</b> Roles are assigned to maximise comfort; hero picks are ranked by the player's record in that role over 300 games (60%) and their 6-month record on the hero (40%), both discounted for small samples. It does not know about enemy counters.</p>
  <p><b>Time frames.</b> The selector in the header rebuilds ratings, strengths and weaknesses, hero verdicts, draft pools, compatibility and the party log from only the games inside a rolling month window or a Dota patch (a year of history is kept). Medal, lifetime totals and games-together history stay as they are. "Current form" is the default: newest 100 games for ratings, last 6 months for heroes. Rating history is only recorded from the default view.</p>
  <p><b>Heroes.</b> Every player's games on each hero in each position over the last 6 months (or the chosen time frame). Each game gets a play score against the norm for the position it was played in, using the same role weights as the power rating. Rating = 60% play + 40% win rate, each mixed with 5 games' worth of "average" so a short hot run can't top the table, and with quiet-week games counting for less. The best player on a hero is the highest rating among players with enough games (3, 5, 10 or 20 – your choice).</p>
  <p><b>Top three heroes.</b> On every roster card and player page: the three heroes with the highest hero rating (see Heroes) among those with 5+ games in the window, so a hero played well beats a hero played often. If fewer than three reach 5 games, heroes with 3–4 games fill the gap and are marked "few games".</p>
  <p><b>Player summary.</b> Three scores, 0–100. Judged only on play inside games; queueing solo or in a party makes no difference. Team player = Teamplay 75%, Survival 25% (Teamplay 60%, Vision 20%, Survival 20% once Vision is scored). Solo player = how far Farming and Fighting run ahead of Teamplay. Griefer = dying (inverse of Survival) 50%, losing 25%, low Fighting/Teamplay 25%. A Griefer score of 65+ takes the label; otherwise the higher of Team and Solo wins.</p>
  <p><b>Match.</b> Paste a match ID or link to get a written summary, a 0–100 score for all ten players and the MVP. Score = 45% the same position norms the ratings use (one typical spread = 20 points), 30% share of the team's work in that game (kill or fight participation, share of hero damage and deaths, tower damage for cores; wards, stuns and stacks for supports), 25% OpenDota's worldwide percentiles for the hero, then ±4 for the result. The MVP is the highest score on either side. Matches are saved in <code>data/matches</code>; the newest 20 games of every roster player are downloaded in the background (one OpenDota call per new game) to build the Match history on each player page and the Match form table; an unparsed match is re-checked after 10 minutes, and Request parse asks OpenDota for the replay (possible for about 10 days).</p>
  <p><b>Items.</b> A year of games per player. An item counts if it was bought (parsed replays) or sat in the final inventory. Impact = win rate with it minus win rate in games without it that ran at least as long as the item's shorter games; the label says whether the gap beats chance (two-proportion test). Time frames are rolling months or the dates between Dota patches.</p>
  <p><b>Party log.</b> Any match appearing in two or more roster players' last 300 games on the same team. Sessions are stack games less than 90 minutes apart.</p>
  <p><b>Digest.</b> MVP = win rate, KDA and volume (3+ games). Worst feeder = most deaths per 10 minutes (3+ games). Climber = power change from snapshots, or win rate vs the previous month until a week of snapshots exists. Duo = best record together (2+ games, small samples discounted).</p>
  <p class="muted">The benchmarks are learned from your games, but the weights are set by hand – use the numbers to start arguments, not end them. The rating maths changed on 2 Dec 2026, so power history shows a small step that day.</p></div>`;
}

// ---------- routing / events ----------
function render() {
  if (!state) return;
  const [name, a, b, c] = (location.hash.slice(1) || 'roster').split('/');
  document.querySelectorAll('#tabs button').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === (name === 'player' ? 'roster' : name)));
  if (name === 'digest') return void digestView();
  if (name === 'items') return void itemsView(a, b || state.frame || undefined, c);
  if (name === 'heroes') return void heroesView();
  if (name === 'match') return void matchView(a);
  const html = { roster, compat, method, party, draft: draftView, history: historyView, player: () => player(a), compare: () => compare(a, b) }[name]?.() ?? roster();
  view.innerHTML = name === 'method' ? html : frameBanner() + frameWords(html);
  if (name === 'player' && $('#mhist')) fillHistory(a);
}

function showStatus(s, message) {
  if (message) { statusBar.hidden = false; statusBar.className = 'status ' + (message.err ? 'err' : ''); statusBar.textContent = message.text; return; }
  if (s.busy) {
    const p = s.total ? Math.min(100, Math.round((s.done / s.total) * 100)) : 0;
    statusBar.hidden = false; statusBar.className = 'status';
    statusBar.innerHTML = `Updating from OpenDota${state?.sources?.stratz?.configured ? ' and STRATZ' : ''} <span class="bar"><i style="width:${p}%"></i></span> ${p}% <span class="muted">· rate-limited to one request a second</span>`;
  } else if (s.lastError) { statusBar.hidden = false; statusBar.className = 'status err'; statusBar.textContent = 'Last update had an error: ' + s.lastError; }
  else statusBar.hidden = true;
  $('#refreshAll').disabled = s.busy;
}

async function load() { heroBoard = null; state = await api('/api/state?frame=' + encodeURIComponent(curFrame)); fillFrameSel(); showStatus(state.status); wasBusy = state.status.busy; render(); }
async function poll() {
  try {
    const s = await api('/api/status');
    if (s.busy || wasBusy) { const scroll = scrollY; await load(); scrollTo(0, scroll); } else if (!statusBar.dataset.sticky) showStatus(s);
  } catch { showStatus({}, { err: true, text: 'Server not reachable – is `node server.js` still running?' }); }
  setTimeout(poll, 3000);
}
const flash = (text, err) => { statusBar.dataset.sticky = '1'; showStatus({}, { text, err }); setTimeout(() => { delete statusBar.dataset.sticky; }, 8000); };

addEventListener('hashchange', () => { render(); scrollTo(0, 0); });
$('#tabs').addEventListener('click', (e) => { if (e.target.dataset.view) location.hash = e.target.dataset.view; });
$('#addForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#addInput').value.trim(); if (!input) return;
  const r = await api('/api/players', 'POST', { input });
  if (r.rejected?.length) flash(`Couldn't read an account ID from: ${r.rejected.join(', ')}`, true);
  else if (!r.added?.length) flash('Already in your roster.');
  else { $('#addInput').value = ''; location.hash = 'roster'; await load(); }
});
$('#refreshAll').addEventListener('click', async () => { await api('/api/refresh', 'POST', {}); await load(); });
document.addEventListener('click', async (e) => {
  const t = (attr) => e.target.closest(`[${attr}]`);
  let el;
  if ((el = t('data-remove'))) { e.preventDefault(); const p = byId(el.dataset.remove); if (confirm(`Remove ${p?.name || el.dataset.remove} from your roster?`)) { await api('/api/players/' + el.dataset.remove, 'DELETE'); location.hash = 'roster'; await load(); } }
  else if (e.target.id === 'frameReset') { curFrame = ''; localStorage.removeItem('frame'); await load(); }
  else if ((el = t('data-refresh'))) { await api('/api/refresh', 'POST', { id: +el.dataset.refresh }); await load(); }
  else if ((el = t('data-parse'))) {
    el.disabled = true; el.textContent = 'Requesting…';
    const r = await api('/api/parse', 'POST', { id: +el.dataset.parse });
    flash(r.requested ? `Asked OpenDota to parse ${r.requested} game(s). Parsing takes a few minutes – press Refresh on this player afterwards.` : `OpenDota didn't accept the parse requests${r.failed ? ` (${r.failed} failed)` : ''}.`, !r.requested);
  }
  else if ((el = t('data-match-parse'))) {
    el.disabled = true; el.textContent = 'Requesting…';
    const r = await api('/api/match/' + el.dataset.matchParse + '/parse', 'POST');
    flash(r.requested ? 'Asked OpenDota to parse this replay. It takes a few minutes – press Re-check afterwards.' : `OpenDota didn't accept the parse request: ${r.error}`, !r.requested);
    el.textContent = r.requested ? 'Parse requested' : 'Request parse'; el.disabled = !!r.requested;
  }
  else if (t('data-match-fresh')) { matchFresh = true; render(); }
  else if ((el = t('data-match-backfill'))) { el.disabled = true; const r = await api('/api/matches/backfill', 'POST'); flash(r.queued ? `Downloading ${r.queued} match record(s) – about a second each.` : 'Nothing to download.'); setTimeout(render, 1500); }
  else if ((el = t('data-draft-toggle'))) { const id = +el.dataset.draftToggle; if (draft.sel.includes(id)) draft.sel = draft.sel.filter((x) => x !== id); else if (draft.sel.length < 5) draft.sel.push(id); else return flash('A team is five players – deselect someone first.'); saveDraft(); render(); }
  else if ((el = t('data-lock'))) { const [pid, hid] = el.dataset.lock.split(':').map(Number); if (draft.locked[pid] === hid) delete draft.locked[pid]; else draft.locked[pid] = hid; saveDraft(); render(); }
  else if ((el = t('data-unban'))) { draft.banned = draft.banned.filter((x) => x !== +el.dataset.unban); saveDraft(); render(); }
  else if (t('data-draft-reset')) { draft.banned = []; draft.locked = {}; saveDraft(); render(); }
  else if (e.target.id === 'copyDigest') { await navigator.clipboard.writeText(digestText); flash('Digest copied to clipboard.'); }
  else if (e.target.id === 'postDigest') {
    if (!confirm('Post this digest to your Discord channel now?')) return;
    const r = await api('/api/digest/post', 'POST', { days: digestDays });
    flash(r.posted ? 'Digest posted to Discord.' : `Discord post failed: ${r.error}`, !r.posted); if (r.posted) render();
  }
  else if ((el = t('data-hsort'))) { const k = el.dataset.hsort; if (heroOpts.sort === k) heroOpts.asc = !heroOpts.asc; else { heroOpts.sort = k; heroOpts.asc = k === 'dp10'; } saveHeroOpts(); render(); }
  else if ((el = t('data-go')) && !e.target.closest('a, button, select')) location.hash = el.dataset.go;
});
document.addEventListener('submit', (e) => {
  if (e.target.id !== 'matchForm') return;
  e.preventDefault();
  const id = matchIdOf($('#matchInput').value);
  if (!id) return flash("Couldn't read a match ID from that. Paste the number or a match link.", true);
  if (location.hash === '#match/' + id) render(); else location.hash = 'match/' + id;
});
document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.id === 'cmpA' || el.id === 'cmpB') location.hash = `compare/${$('#cmpA').value}/${$('#cmpB').value}`;
  else if (el.id === 'itPlayer' || el.id === 'itFrame' || el.id === 'itHero') location.hash = `items/${$('#itPlayer').value}/${encodeURIComponent($('#itFrame').value)}/${el.id === 'itHero' ? el.value : el.id === 'itFrame' ? $('#itHero').value : 0}`;
  else if (el.id === 'itCat' || el.id === 'itMin' || el.id === 'itSort') { itemOpts[el.id.slice(2).toLowerCase()] = el.id === 'itMin' ? +el.value : el.value; localStorage.setItem('itemOpts', JSON.stringify(itemOpts)); render(); }
  else if (el.id === 'hrMin' || el.id === 'hrRole') { heroOpts[el.id === 'hrMin' ? 'min' : 'role'] = +el.value; saveHeroOpts(); render(); }
  else if (el.id === 'frameSel') { curFrame = el.value; localStorage.setItem('frame', curFrame); load(); }
  else if (el.id === 'partySize') { partySize = +el.value; render(); }
  else if (el.id === 'digestDays') { digestDays = +el.value; render(); }
  else if (el.dataset.roleFor) { if (el.value) draft.roles[el.dataset.roleFor] = +el.value; else delete draft.roles[el.dataset.roleFor]; saveDraft(); render(); }
  else if (el.id === 'banInput') { const h = state.heroes.find((x) => x.name.toLowerCase() === el.value.trim().toLowerCase()); if (h && !draft.banned.includes(h.id)) { draft.banned.push(h.id); saveDraft(); render(); $('#banInput')?.focus(); } }
});
document.addEventListener('input', (e) => {
  if (e.target.id !== 'hrQ') return;
  const q = e.target.value.trim().toLowerCase();
  document.querySelectorAll('#hrTable tr[data-hname]').forEach((tr) => { tr.hidden = !!q && !tr.dataset.hname.includes(q); });
});
document.addEventListener('mousemove', (e) => {
  const t = e.target.closest?.('[data-tip]');
  if (!t) { tip.hidden = true; return; }
  tip.textContent = t.dataset.tip; tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = Math.min(innerWidth - w - 8, e.clientX + 14) + 'px';
  tip.style.top = (e.clientY + 18 + h > innerHeight ? e.clientY - h - 10 : e.clientY + 18) + 'px';
});

load().then(poll);
