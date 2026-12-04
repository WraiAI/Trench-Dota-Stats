# Trench Dota Stats

A tool for tools.

A small local web app that tracks a group of Dota 2 players: power ratings, strengths and weaknesses, play style
(Team Player / Solo Player / Griefer), best heroes, who plays well together, suggested line-ups, and a full report
for any match ID with an MVP.

It runs on your own PC. Data comes from the free [OpenDota](https://www.opendota.com) API. No account, no install
step, no dependencies.

## Run it

1. Install [Node.js](https://nodejs.org) 20 or newer.
2. Download this repo (green **Code** button, then **Download ZIP**, and unzip) or `git clone` it.
3. Start it:
   - **Windows:** double-click `Start Trench Dota Stats.vbs`. It starts the server and opens the page.
   - **Any OS:** run `npm start` in the folder, then open <http://localhost:5177>.

To stop it, close the minimised "Trench Dota Stats server" window, or press Ctrl+C in the terminal.

## Add players

Paste a Dotabuff or OpenDota profile link (or a Steam account ID) in the box at the top and press Add.
The first load takes about 8 seconds per player.

To start with a ready-made group, put a `roster.json` file next to `server.js` before the first run. It is a plain
list of Steam account IDs (see `roster.example.json`). Someone who already runs the app can send you theirs.

Players need "Expose Public Match Data" switched on in Dota 2 (Settings, Options, Advanced) or OpenDota has nothing
to show.

## Tabs

| Tab | What it shows |
| --- | --- |
| Roster | Every player with rating, tier, play style and best heroes |
| Compatibility | Who plays well together, and suggested line-ups |
| Compare | Two players side by side |
| Heroes | Best heroes per player and role |
| Draft | Hero picks for a chosen line-up |
| Items | Item builds and how they perform |
| Match | Paste a match ID or link: summary, MVP, score for all ten players, each player's recent games |
| Party log | Games the group played together |
| History | How ratings moved over time |
| Digest | Weekly summary, with optional posting to Discord |
| How ratings work | The method behind every number |

## Optional settings

Copy `.env.example` to `.env` and fill in what you want. Everything is optional.

| Key | What it does |
| --- | --- |
| `STRATZ_API_TOKEN` | Second data source: exact positions and STRATZ performance scores |
| `OPENDOTA_API_KEY` | Raises the 2,000 calls a day free limit |
| `DISCORD_WEBHOOK_URL` | Lets the Digest tab post to a Discord channel |
| `DIGEST_AUTO`, `DIGEST_DAY`, `DIGEST_HOUR` | Post the digest automatically once a week |
| `AUTO_REFRESH_HOURS` | Refresh players older than this on start-up (default 12) |
| `PORT` | Port to serve on (default 5177) |

`.env` holds your own keys. It is ignored by git: never commit or share it.

## Where things live

```
server.js            Web server, API routes, download queue
lib/                 Data sources and all the maths
  opendota.js        OpenDota client (rate limited)
  stratz.js          Optional STRATZ client
  sources.js         Merges the two sources
  calibrate.js       Learns per-position benchmarks from the group's games
  analyze.js         Ratings, strengths, weaknesses, pairs, line-ups
  style.js           Team Player / Solo Player / Griefer
  heroes.js          Hero board
  match.js           Single-match report and MVP
  party.js           Games played together
  history.js         Rating history
  items.js           Item data
  discord.js         Discord webhook
public/              The page (plain HTML, CSS and JavaScript)
scripts/review.js    Text review of every player: npm run review
data/                Created on first run. Players, matches, history. Not in git.
```

## Good to know

- Everything the app downloads is stored in `data/` on your PC. Delete that folder to start again from scratch.
- OpenDota allows 60 calls a minute and 2,000 a day for free, so the app queues its requests. A big group takes
  a few minutes the first time.
- Match reports are fullest when OpenDota has parsed the replay. The Match tab has a button to request a parse.
- The page is served on your PC only (`localhost`). It is not built to be put on the public internet.
