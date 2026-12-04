// Trench Dota Stats – zero-dependency local server.
//   node server.js   ->  starts the server and opens http://localhost:5177 in your browser
//   node server.js --no-open   (or OPEN_BROWSER=0 in .env) starts it without opening a browser
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { fetchPlayer, getHeroes, getItemConstants, getPatches, getMatch, requestRefresh, requestParse, PARTS_PER_PLAYER } from './lib/opendota.js';
import { slimMatch, analyzeMatch, matchBrief, MATCH_SCHEMA } from './lib/match.js';
import { slimItemConstants, buildItemReport, frameList } from './lib/items.js';
import { buildState, METHOD } from './lib/analyze.js';
import { fetchStratzPlayer, stratzConfigured } from './lib/stratz.js';
import { buildDigest } from './lib/party.js';
import { loadHistory, recordSnapshots } from './lib/history.js';
import { postToDiscord, webhookConfigured } from './lib/discord.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');
const CACHE = path.join(DATA, 'cache');
const PUBLIC = path.join(ROOT, 'public');
const PLAYERS_FILE = path.join(DATA, 'players.json');
const HEROES_FILE = path.join(DATA, 'heroes.json');
const HISTORY_FILE = path.join(DATA, 'history.json');
const DIGEST_FILE = path.join(DATA, 'digest-state.json');
const ITEMS_FILE = path.join(DATA, 'items.json');
const MATCHES = path.join(DATA, 'matches');   // one slim file per looked-up match

// Minimal .env loader – see .env.example for the keys.
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
const PORT = +process.env.PORT || 5177;
const AUTO_REFRESH_HOURS = process.env.AUTO_REFRESH_HOURS === undefined ? 12 : +process.env.AUTO_REFRESH_HOURS;


fs.mkdirSync(CACHE, { recursive: true });
fs.mkdirSync(MATCHES, { recursive: true });
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const writeJson = (file, value) => { fs.writeFileSync(file + '.tmp', JSON.stringify(value)); fs.renameSync(file + '.tmp', file); };

// First run: start from roster.json (a plain list of Steam account IDs) if someone shared one, else empty.
let tracked = readJson(PLAYERS_FILE, null);
if (!tracked) {
  const seed = readJson(path.join(ROOT, 'roster.json'), []);
  tracked = [...new Set((Array.isArray(seed) ? seed : []).map(Number).filter((id) => Number.isInteger(id) && id > 0))].map((id) => ({ id, addedAt: Date.now() }));
  writeJson(PLAYERS_FILE, tracked);
}
const cacheFile = (id) => path.join(CACHE, `${id}.json`);

// ---------- hero constants ----------
let heroMap = {};
async function loadHeroes() {
  let cached = readJson(HEROES_FILE, null);
  if (!cached || Date.now() - cached.fetchedAt > 7 * 864e5) {
    try { cached = { fetchedAt: Date.now(), heroes: await getHeroes() }; writeJson(HEROES_FILE, cached); }
    catch (e) { console.warn('Hero list fetch failed:', e.message); }
  }
  heroMap = {};
  for (const h of cached?.heroes || []) {
    const short = String(h.name).replace('npc_dota_hero_', '').replace(/[^a-z0-9_]/g, '');
    heroMap[h.id] = { ...h, img: `https://cdn.cloudflare.steamstatic.com/apps/dota2/images/dota_react/heroes/${short}.png` };
  }
}

// ---------- item + patch constants ----------
let itemConst = { items: {}, patches: [] };
async function loadItemConstants() {
  let cached = readJson(ITEMS_FILE, null);
  if (!cached || Date.now() - cached.fetchedAt > 3 * 864e5) {
    try {
      const [items, patches] = [await getItemConstants(), await getPatches()];
      cached = { fetchedAt: Date.now(), items: slimItemConstants(items), patches: patches.map((p) => ({ name: p.name, t: Date.parse(p.date) })) };
      writeJson(ITEMS_FILE, cached);
    } catch (e) { console.warn('Item/patch list fetch failed:', e.message); }
  }
  if (cached) itemConst = cached;
}
const frameCache = new Map();   // analysed state per selected time frame
let itemData = null;   // per-player item matches, read from cache on demand
function getItemData() {
  if (!itemData) itemData = tracked.map((p) => ({ id: p.id, matches: readJson(cacheFile(p.id), null)?.items || [] }));
  return itemData;
}

// ---------- refresh jobs ----------
const status = { busy: false, total: 0, done: 0, current: null, lastError: null, finishedAt: null };
const pending = [];
let stateCache = null; itemData = null; frameCache.clear();

const stratzState = { lastError: null, blocked: false };
const stepsFor = (job) => (job.stratzOnly ? 0 : PARTS_PER_PLAYER) + (stratzConfigured() ? 1 : 0);
function enqueue(ids, { askValve = false, stratzOnly = false } = {}) {
  for (const id of ids) {
    const queued = pending.find((j) => j.id === id);
    if (queued) {
      if (queued.stratzOnly && !stratzOnly) { queued.stratzOnly = false; queued.askValve = askValve; status.total += PARTS_PER_PLAYER; }
      continue;
    }
    const job = { id, askValve, stratzOnly };
    pending.push(job); status.total += stepsFor(job);
  }
  if (!status.busy && pending.length) runQueue();
}

// The parts of a cached record that describe matches (everything except the Steam profile).
const MATCH_PARTS = ['wl', 'heroes', 'heroesRecent', 'matches', 'peers', 'counts', 'items', 'year'];
const hasGames = (r) => !!(r?.matches?.length || (r?.wl?.win || 0) + (r?.wl?.lose || 0));

async function runQueue() {
  status.busy = true; status.lastError = null;
  while (pending.length) {
    const job = pending.shift();
    if (!tracked.some((p) => p.id === job.id)) { status.done += stepsFor(job); continue; }
    status.current = job.id;
    try {
      const old = readJson(cacheFile(job.id), null);
      let raw = old;
      if (!job.stratzOnly || !old) {
        if (job.askValve) await requestRefresh(job.id).catch(() => {});
        raw = await fetchPlayer(job.id, () => { status.done++; });
        // Keep previous good data for any part that failed this time (the year of stat rows travels with the items part).
        const cameBackEmpty = !hasGames(raw);   // judged on what OpenDota actually sent, before old data is put back
        for (const part of Object.keys(raw.errors)) if (old?.[part]) raw[part] = old[part];
        if (raw.errors.items && old?.year) raw.year = old.year;
        // OpenDota sometimes starts hiding an account and answers with empty lists instead of an error.
        // Never let that wipe data we already have: keep every match part from the last good fetch.
        if (hasGames(old) && cameBackEmpty) {
          for (const part of MATCH_PARTS) if (old[part] != null) raw[part] = old[part];
          // Both calls failing is just an outage; an empty answer from either one means the account is hidden.
          const outage = raw.errors.matches && raw.errors.wl;
          raw.hidden = outage ? old.hidden : { since: old.hidden?.since || Date.now(), dataAt: old.hidden?.dataAt || old.fetchedAt };
          if (!raw.hidden) delete raw.hidden;
        }
        if (old?.stratz) raw.stratz = old.stratz;
      }
      if (stratzConfigured()) {
        if (!stratzState.blocked) {
          try { raw.stratz = await fetchStratzPlayer(job.id, raw.stratz); stratzState.lastError = null; }
          catch (e) { stratzState.lastError = e.message; if (e.auth) stratzState.blocked = true; raw.stratz = { ...(raw.stratz || { matches: [] }), error: e.message }; }
        }
        status.done++;
      }
      writeJson(cacheFile(job.id), raw);
      stateCache = null; itemData = null; frameCache.clear();
      // OpenDota throws occasional 500s: give a player with failed parts two more goes at the back of the queue.
      if (!job.stratzOnly && Object.keys(raw.errors).length && (job.attempt || 0) < 2) { const again = { id: job.id, askValve: false, attempt: (job.attempt || 0) + 1 }; pending.push(again); status.total += stepsFor(again); }
    } catch (e) { status.lastError = `${job.id}: ${e.message}`; }
  }
  stratzState.blocked = false;   // try the token again on the next run
  Object.assign(status, { busy: false, current: null, total: 0, done: 0, finishedAt: Date.now() });
  try { build(); backfill(); } catch (e) { console.warn('Rebuild failed:', e.message); }   // records today's rating snapshot, then fetches any new games' match records
}

const history = loadHistory(HISTORY_FILE);

function build() {
  if (!stateCache) {
    const raws = tracked.map((p) => readJson(cacheFile(p.id), null)).filter(Boolean);
    stateCache = buildState(raws, heroMap, history);
    // Save today's rating snapshot; rebuild once so the new point shows up in the history charts.
    if (recordSnapshots(HISTORY_FILE, history, stateCache.internal.players, METHOD)) stateCache = buildState(raws, heroMap, history);
    stateCache.public.waiting = tracked.filter((p) => !fs.existsSync(cacheFile(p.id))).map((p) => p.id);
    const withStratz = stateCache.public.players.filter((p) => p.stratz?.games);
    stateCache.public.sources = { stratz: { configured: stratzConfigured(), players: withStratz.length, games: withStratz.reduce((t, p) => t + p.stratz.games, 0), error: stratzState.lastError } };
  }
  return stateCache;
}
// Month / patch time frames: the same analysis, rebuilt from only the games inside the window.
function frameBuild(frameKey) {
  const now = Date.now();
  const frames = frameList(getItemData().flatMap((p) => p.matches), itemConst.patches || [], now);
  const fr = frames.find((f) => f.key === frameKey);
  const def = build();   // always build the default first so today's snapshot is recorded from it
  let pub = def.public, board = def.internal.heroBoard;
  if (fr) {
    if (!frameCache.has(fr.key)) {
      if (frameCache.size > 12) frameCache.clear();
      const raws = tracked.map((p) => readJson(cacheFile(p.id), null)).filter(Boolean);
      // Current-form scores are the prior a thin window is pulled toward.
      const baseline = Object.fromEntries(pub.players.filter((p) => p.axes).map((p) => [p.id, p.axes]));
      const st = buildState(raws, heroMap, history, { from: fr.from, to: fr.to, label: fr.label }, baseline);
      frameCache.set(fr.key, { pub: { ...st.public, waiting: pub.waiting, sources: pub.sources }, board: st.internal.heroBoard });
    }
    ({ pub, board } = frameCache.get(fr.key));
  }
  return { pub, board, fr, frames, now };
}
function getState(frameKey) {
  const { pub, fr, frames, now } = frameBuild(frameKey);
  return { ...pub, frame: fr ? fr.key : '', frames: frames.map(({ key, group, label, from, to, games, current }) => ({ key, group, label, from, to, games, current })), status, discord: webhookConfigured(), generatedAt: now };
}
const getHeroBoard = (frameKey) => { const { board, fr } = frameBuild(frameKey); return { ...board, frame: fr ? fr.key : '' }; };
const getDigest = (days = 7) => { const { players, stackGames } = build().internal; return buildDigest(players, stackGames, heroMap, days); };

// Optional weekly auto-post (DIGEST_AUTO=1). Only fires while the server is running.
async function maybeAutoPost() {
  if (process.env.DIGEST_AUTO !== '1' || !webhookConfigured() || status.busy) return;
  const now = new Date(), day = +(process.env.DIGEST_DAY ?? 1), hour = +(process.env.DIGEST_HOUR ?? 9);
  const last = readJson(DIGEST_FILE, {}).lastPostedAt || 0;
  if (now.getDay() !== day || now.getHours() < hour || Date.now() - last < 6 * 864e5) return;
  try { await postToDiscord(getDigest().text); writeJson(DIGEST_FILE, { lastPostedAt: Date.now() }); console.log('Weekly digest posted to Discord.'); }
  catch (e) { console.warn('Weekly digest failed:', e.message); }
}

// ---------- match lookup ----------
// A parsed match never changes, so its file is final. An unparsed one is re-fetched after RECHECK_MS
// in case OpenDota has parsed the replay since. Scores are worked out on every request from the stored
// record, so changes to the scoring apply to old lookups too.
const RECHECK_MS = 10 * 60 * 1000;
const matchFile = (id) => path.join(MATCHES, `${id}.json`);
const recCache = new Map();   // match id -> stored record (null = no usable file)
function recOf(id) {
  if (!recCache.has(id)) { const r = readJson(matchFile(id), null); recCache.set(id, r?.v === MATCH_SCHEMA ? r : null); }
  return recCache.get(id);
}
const inflight = new Map();   // match id -> promise, so two requests for the same match share one download
const rosterNames = () => new Map(build().public.players.map((p) => [p.id, p.name]));
async function loadMatch(id, fresh = false) {
  let rec = recOf(id);
  const stale = rec && rec.match.version == null && Date.now() - rec.fetchedAt > RECHECK_MS;
  if (!rec || stale || fresh) {
    if (!inflight.has(id)) inflight.set(id, getMatch(id).finally(() => inflight.delete(id)));
    try {
      const full = await inflight.get(id);
      if (!full?.players?.length) throw new Error('OpenDota has no player data for this match yet');
      rec = { v: MATCH_SCHEMA, id, fetchedAt: Date.now(), match: slimMatch(full) };
      writeJson(matchFile(id), rec); recCache.set(id, rec);
    } catch (e) { if (!rec) throw e; rec = { ...rec, refreshError: e.message }; }   // keep showing the stored copy if the re-check fails
  }
  return rec;
}
// Analysed matches are kept until the benchmarks are re-learned (any refresh or roster change).
const reportCache = new Map(); let reportBench = null;
function cachedReport(rec) {
  const bench = build().internal.bench;
  if (bench !== reportBench) { reportCache.clear(); reportBench = bench; }
  const key = rec.id + ':' + rec.fetchedAt;
  if (!reportCache.has(key)) reportCache.set(key, analyzeMatch(rec.match, { heroMap, items: itemConst.items, roster: rosterNames(), bench }));
  return reportCache.get(key);
}
function matchReport(rec) {
  return { ...cachedReport(rec), fetchedAt: rec.fetchedAt, refreshError: rec.refreshError || null,
    parseable: rec.match.version == null && Date.now() - rec.match.start_time * 1000 < 9 * 864e5 };
}
// Lists for the Match tab: matches already looked up, and the roster's newest games to pick from.
function matchLists() {
  const names = rosterNames();
  // Only matches someone opened, not the ones downloaded in the background for the history.
  const looked = fs.readdirSync(MATCHES).filter((f) => /^\d+\.json$/.test(f)).map((f) => recOf(+f.slice(0, -5))).filter((r) => r?.viewedAt)
    .sort((a, b) => b.viewedAt - a.viewedAt).slice(0, 12).map((r) => ({ ...matchBrief(r.match, names), fetchedAt: r.fetchedAt }));
  const games = new Map();
  for (const p of getItemData()) for (const g of p.matches) {
    if (!games.has(g.id)) games.set(g.id, { id: g.id, startedAt: g.t, duration: g.dur, roster: [] });
    games.get(g.id).roster.push({ id: p.id, name: names.get(p.id) || `Player ${p.id}`, hero: g.hero, win: g.win });
  }
  const recent = [...games.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 20);
  return { looked, recent, board: historyBoard(), fill, historyGames: HISTORY_GAMES };
}

// ---------- match history ----------
// The newest HISTORY_GAMES matches of every roster player are downloaded in the background (one call each,
// through the same one-a-second throttle as everything else) so each game can be scored with all ten players in it.
// Only matches without a file are fetched, so after the first run this costs one call per new game.
const HISTORY_GAMES = 20;
const fill = { busy: false, total: 0, done: 0, lastError: null };
const fillQueue = [], fillFailed = new Map();
const newestGames = (pid, n = HISTORY_GAMES) => [...(getItemData().find((p) => p.id === pid)?.matches || [])].sort((a, b) => b.t - a.t).slice(0, n);
function backfill(ids = tracked.map((p) => p.id), n = HISTORY_GAMES) {
  for (const pid of ids) for (const g of newestGames(pid, n)) {
    if (recOf(g.id) || fillQueue.includes(g.id) || Date.now() - (fillFailed.get(g.id) || 0) < 6 * 36e5) continue;
    fillQueue.push(g.id); fill.total++;
  }
  if (!fill.busy && fillQueue.length) runFill();
  return fillQueue.length;
}
async function runFill() {
  fill.busy = true; fill.lastError = null;
  while (fillQueue.length) {
    const id = fillQueue.shift();
    try { await loadMatch(id); } catch (e) { fillFailed.set(id, Date.now()); fill.lastError = `${id}: ${e.message}`; }
    fill.done++;
  }
  Object.assign(fill, { busy: false, total: 0, done: 0 });
}
const avgOf = (list) => (list.length ? Math.round((list.reduce((t, x) => t + x, 0) / list.length) * 10) / 10 : null);
function playerHistory(pid, n = HISTORY_GAMES) {
  const games = []; let missing = 0;
  for (const g of newestGames(pid, n)) {
    const rec = recOf(g.id);
    if (!rec) { missing++; continue; }
    const rep = cachedReport(rec), me = rep.players.find((p) => p.accountId === pid);
    if (!me || me.score == null) continue;
    const order = rep.players.filter((p) => p.score != null).sort((a, b) => b.score - a.score), mates = order.filter((p) => p.side === me.side);
    games.push({ id: rep.id, startedAt: rep.startedAt, duration: rep.duration, win: me.win, hero: me.hero, pos: me.pos, posSure: me.posSure, role: me.role, k: me.k, d: me.d, a: me.a,
      score: me.score, rank: order.indexOf(me) + 1, of: order.length, teamRank: mates.indexOf(me) + 1, mvp: !!me.mvp, parsed: rep.parsed, turbo: rep.turbo, good: me.good, bad: me.bad });
  }
  const won = games.filter((g) => g.win), lost = games.filter((g) => !g.win);
  const summary = games.length ? { n: games.length, avg: avgOf(games.map((g) => g.score)), wonAvg: avgOf(won.map((g) => g.score)), lostAvg: avgOf(lost.map((g) => g.score)), wins: won.length,
    avgRank: avgOf(games.map((g) => g.rank)), mvps: games.filter((g) => g.mvp).length, top3: games.filter((g) => g.rank <= 3).length, bottom2: games.filter((g) => g.rank >= g.of - 1).length,
    teamBest: games.filter((g) => g.teamRank === 1).length } : null;
  return { id: pid, games, missing, summary };
}
function historyBoard() {
  const names = rosterNames();
  return tracked.map((p) => { const h = playerHistory(p.id); return { id: p.id, name: names.get(p.id) || `Player ${p.id}`, missing: h.missing, ...h.summary }; })
    .filter((r) => r.n || r.missing).sort((a, b) => (b.avg ?? -1) - (a.avg ?? -1));
}

// Accepts a Dotabuff/OpenDota/Stratz URL, a 32-bit account id, or a 64-bit Steam id.
function parseAccountId(input) {
  const text = String(input || '').trim();
  const m = text.match(/players?\/(\d{1,20})/i) || text.match(/profiles\/(\d{17})/i) || text.match(/^(\d{1,20})$/);
  if (!m) return null;
  let id = BigInt(m[1]);
  if (id > 0xffffffffn) id -= 76561197960265728n;
  return id > 0n && id <= 0xffffffffn ? Number(id) : null;
}

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((resolve) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 1e5) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;
  try {
    if (route === 'GET /api/state') return send(res, 200, getState(url.searchParams.get('frame') || ''));
    if (route === 'GET /api/status') return send(res, 200, status);
    if (route === 'GET /api/digest') {
      const days = Math.max(1, Math.min(30, +url.searchParams.get('days') || 7));
      return send(res, 200, { ...getDigest(days), discord: webhookConfigured(), auto: process.env.DIGEST_AUTO === '1', lastPostedAt: readJson(DIGEST_FILE, {}).lastPostedAt || null });
    }
    if (route === 'GET /api/heroes') return send(res, 200, getHeroBoard(url.searchParams.get('frame') || ''));
    if (route === 'GET /api/items') {
      const q = url.searchParams;
      return send(res, 200, buildItemReport(getItemData(), itemConst, heroMap, { player: q.get('player') || 'all', frame: q.get('frame') || 'm3', hero: +q.get('hero') || 0, cat: q.get('cat') || 'major', min: +q.get('min') || 5 }));
    }
    if (route === 'POST /api/digest/post') {
      const { days } = await readBody(req);
      await postToDiscord(getDigest(Math.max(1, Math.min(30, +days || 7))).text);
      writeJson(DIGEST_FILE, { lastPostedAt: Date.now() });
      return send(res, 200, { posted: true });
    }
    if (route === 'GET /api/matches') return send(res, 200, matchLists());
    if (route === 'POST /api/matches/backfill') return send(res, 200, { queued: backfill() });
    const ph = route.match(/^GET \/api\/player\/(\d+)\/matches$/);
    if (ph) return send(res, 200, { ...playerHistory(+ph[1]), fill, historyGames: HISTORY_GAMES });
    const mt = route.match(/^(GET|POST) \/api\/match\/(\d{6,12})(\/parse)?$/);
    if (mt && mt[1] === 'GET' && !mt[3]) {
      try {
        const rec = await loadMatch(+mt[2], url.searchParams.get('fresh') === '1');
        const { refreshError, ...stored } = rec;
        stored.viewedAt = Date.now(); writeJson(matchFile(stored.id), stored); recCache.set(stored.id, stored);   // puts it in "Looked up before"
        return send(res, 200, matchReport(rec));
      }
      catch (e) { return send(res, / 404 /.test(e.message) ? 404 : 502, { error: / 404 /.test(e.message) ? 'OpenDota does not know this match ID. Check the number; very new games can take a few minutes to appear.' : e.message }); }
    }
    if (mt && mt[1] === 'POST' && mt[3]) {
      // Ask OpenDota to parse the replay (only while Valve still hosts it, ~10 days). Parsing takes a few minutes.
      try { await requestParse(+mt[2]); return send(res, 200, { requested: true }); }
      catch (e) { return send(res, 502, { error: e.message }); }
    }
    if (route === 'POST /api/parse') {
      // Ask OpenDota to parse this player's newest unparsed replays (Valve keeps them ~10 days).
      const { id } = await readBody(req);
      if (!tracked.some((p) => p.id === +id)) return send(res, 404, { error: 'Unknown player' });
      const raw = readJson(cacheFile(+id), null);
      const todo = (raw?.matches || []).filter((m) => m.version == null && Date.now() - m.start_time * 1000 < 9 * 864e5).slice(0, 5);
      const results = await Promise.allSettled(todo.map((m) => requestParse(m.match_id)));
      return send(res, 200, { requested: results.filter((r) => r.status === 'fulfilled').length, failed: results.filter((r) => r.status === 'rejected').length });
    }
    if (route === 'POST /api/players') {
      const { input } = await readBody(req);
      const added = [], rejected = [];
      for (const piece of String(input || '').split(/[\s,]+/).filter(Boolean)) {
        const id = parseAccountId(piece);
        if (!id) rejected.push(piece);
        else if (!tracked.some((p) => p.id === id)) { tracked.push({ id, addedAt: Date.now() }); added.push(id); }
      }
      if (added.length) { writeJson(PLAYERS_FILE, tracked); stateCache = null; itemData = null; frameCache.clear(); enqueue(added); }
      return send(res, added.length || !rejected.length ? 200 : 400, { added, rejected });
    }
    if (route === 'POST /api/refresh') {
      const { id } = await readBody(req);
      const ids = id ? tracked.filter((p) => p.id === +id).map((p) => p.id) : tracked.map((p) => p.id);
      enqueue(ids, { askValve: true });
      return send(res, 200, { queued: ids.length });
    }
    const del = route.match(/^DELETE \/api\/players\/(\d+)$/);
    if (del) {
      tracked = tracked.filter((p) => p.id !== +del[1]);
      writeJson(PLAYERS_FILE, tracked); stateCache = null; itemData = null; frameCache.clear();
      // Cached data stays in data/cache so re-adding the player is instant.
      return send(res, 200, { removed: +del[1] });
    }
    if (req.method === 'GET') {
      const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const file = path.resolve(PUBLIC, rel);
      if (file.startsWith(PUBLIC + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
        return fs.createReadStream(file).pipe(res);
      }
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) { send(res, 500, { error: e.message }); }
});

// Opens the page in the default browser. The only program this app ever starts; the address is always this PC.
const URL_HERE = `http://localhost:${PORT}`;
const OPEN = !process.argv.includes('--no-open') && process.env.OPEN_BROWSER !== '0';
function openBrowser() {
  if (!OPEN) return;
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', URL_HERE]]
    : process.platform === 'darwin' ? ['open', [URL_HERE]] : ['xdg-open', [URL_HERE]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref(); } catch {}
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.log(`Already running at ${URL_HERE} (or another program is using port ${PORT}).`); openBrowser(); setTimeout(() => process.exit(0), 500); }
  else { console.error(e.message); process.exit(1); }
});
await loadHeroes();
await loadItemConstants();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Trench Dota Stats running at ${URL_HERE}`);
  console.log('Keep this window open while you use it. Close it (or press Ctrl+C) to stop.');
  openBrowser();
  const stale = tracked.filter((p) => {
    const raw = readJson(cacheFile(p.id), null);
    return !raw || !('heroesRecent' in raw) || !('year' in raw) || Object.keys(raw.errors || {}).length || (AUTO_REFRESH_HOURS > 0 && Date.now() - raw.fetchedAt > AUTO_REFRESH_HOURS * 36e5);
  }).map((p) => p.id);
  if (stale.length) { console.log(`Fetching ${stale.length} player(s) from OpenDota...`); enqueue(stale); }
  if (stratzConfigured()) {
    // A token was added since the last fetch: top up everyone else from STRATZ without re-pulling OpenDota.
    const missing = tracked.filter((p) => !stale.includes(p.id) && !readJson(cacheFile(p.id), null)?.stratz?.fetchedAt).map((p) => p.id);
    if (missing.length) { console.log(`Fetching ${missing.length} player(s) from STRATZ...`); enqueue(missing, { stratzOnly: true }); }
  }
  if (!stale.length) backfill();   // otherwise it runs when the refresh finishes
  setInterval(maybeAutoPost, 30 * 60 * 1000);
  setTimeout(maybeAutoPost, 60 * 1000);
});
