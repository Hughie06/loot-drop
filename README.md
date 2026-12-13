# Loot Drop

A daily video game trivia game. Every day everyone gets the same seven open
questions ("Name a Sega console", "Name a Koopaling"...). Type any correct
answer within 25 seconds. Rarer answers open rarer chests and score more gold.

Inspired by the rare-answer trivia format, but with its own name, theme
(loot rarity instead of depth), scoring and look.

## Run it

The page in `public/` is static, and a Cloudflare Worker with a D1 (SQLite)
database serves it along with a small API. The answers live only on the server:
it runs each question's 25-second clock, checks guesses, and logs every
answer so real play data can feed rarity. It runs on Cloudflare's free plan
(100,000 requests a day; a full game is about 20 requests).

Needs [Node.js](https://nodejs.org) 20 or newer.

```
npm install
npm run dev          # local server with a local database: http://localhost:8787
npm test             # data checks, then API checks against the dev server (takes about 30 s)
```

### Put it online (first time)

```
npx wrangler login                    # opens the browser; a free Cloudflare account is enough
npx wrangler d1 create lootdrop       # copy the printed database_id into wrangler.jsonc
npm run deploy                        # creates the tables and publishes the game
```

The game is then live at `https://loot-drop.<your-subdomain>.workers.dev`.
After changing answers or code, run `npm run deploy` again.

## Files

| File | What it does |
| --- | --- |
| `public/index.html` | Page structure: intro, question, results, help dialog |
| `public/css/style.css` | All styling, light and dark |
| `public/js/engine.js` | Pure logic: answer matching, daily selection, scoring, share text. Shared by the page, the server and the tests |
| `public/js/app.js` | UI and game flow, talks to the API, local saves and stats |
| `worker/index.js` | The server: API routes, server clock, answer checking, guess logging |
| `worker/bank.json` | **The prompt bank.** Questions and tiered answer lists. Generated; bundled into the server, never served |
| `worker/migrations/` | D1 tables: `rounds`, `turns` (one per question played), `guesses` (every answer typed) |
| `wrangler.jsonc` | Cloudflare config: static files from `public/`, `/api/*` to the Worker, the D1 binding |

Only `public/` is served. Never put answers or anything private there.

### API

All are `POST` with JSON. `pid` is a random id the page stores in localStorage.

| Route | Body | Returns |
| --- | --- | --- |
| `/api/round` | `pid, mode` (`daily`/`practice`), `day` | `round, day, prompts` (no answers), `results` so far. A player's daily round is resumed, not restarted |
| `/api/ask` | `pid, round, idx` | `remainingMs`, or `result` if that question is already over. Calling it again never restarts the clock |
| `/api/guess` | `pid, round, idx, text` | `{hit: false}`, or `{hit: true, result}` |
| `/api/resolve` | `pid, round, idx, reason` (`skip`/`timeout`) | `result` |

A `result` is `{id, answer, tier, outcome, best}`, where `best` is the rare
answer shown after each question. A guess counts for up to 2 seconds after
the 25 to cover network lag. Each question takes at most 40 guesses, so a
script can't brute-force the list.

### Security and privacy

- **Answers stay on the server.** The page never receives the answer bank, and the server times every question.
- **Rate limits per IP** (`ratelimits` in `wrangler.jsonc`): 20 new rounds a minute, 100 API calls per 10 seconds.
  A network gets 60 practice rounds a day, so nobody can slowly scrape the answer bank. Each question also accepts at most 40 guesses.
- **Drop dates:** a daily drop opens only once it is that day somewhere on Earth
  (UTC-12 to UTC+14), so nobody can see tomorrow's questions early.
- **Honest play data:** `plays` counts only daily rounds, and only the first one
  per network per day. Floods and practice rounds can't move tiers, and nothing reaches the game until you run `rarity` and `export`.
- **No IP addresses stored.** `rounds.ip_hash` is a SHA-256 of the IP, the day and a random
  salt created in the database on first use (`settings`). It changes daily and can't be reversed.
- **Typed guesses are deleted after 90 days** by a daily cron job. Counts per answer stay.
- **Headers** (`public/_headers`): a strict Content-Security-Policy (own scripts only, no framing),
  nosniff, Referrer-Policy and Permissions-Policy. API requests over 2 KB are refused.
- **Fonts are self-hosted** in `public/fonts` (SIL Open Font License), so no visitor data goes to a font CDN.
- The help dialog has a short privacy note. Add a contact address there before launch.

Before launch, also turn on two-factor login for your Cloudflare account. Every
`npm run deploy` applies new database migrations first.

## Rules as built

- 7 questions a day, 25 seconds each, timed by the server. Wrong answers can be retried until time runs out. Skip gives 0.
- Tiers: Common 10, Uncommon 25, Rare 45, Epic 70, Legendary 100. Max 700 gold.
- Matching ignores case, accents, punctuation, spaces and a leading "The". Small
  typos are allowed on answers of 5+ letters, but numbers must match exactly
  (so "Halo 2" never counts as "Halo 3").
- Puzzle #1 is 2026-12-12, in the player's local time zone. The bank is shuffled
  once per cycle, so no question repeats until the bank is used up
  (29 prompts = 4 days per cycle right now).
- The server keeps one daily round per player id, so refreshing resumes the
  drop with the clock still running. Results and stats (played, streak, best)
  are also saved in the browser (localStorage).

## Answer database

The source of truth is a SQLite database, `data/lootdrop.db`, managed by
`tools/lootdb.py` (Python standard library only). `worker/bank.json` is
generated from it and bundled into the server. (This is a different database
from the game server's D1 play data.)

```
python3 tools/lootdb.py seed        # first time: load the questions from worker/bank.json
python3 tools/lootdb.py collect     # fetch every valid answer from Wikidata
python3 tools/lootdb.py plays       # pull play data from the live game (add --local for the dev server)
python3 tools/lootdb.py rarity      # tier answers by Wikipedia page views, blended with play data
python3 tools/lootdb.py export      # regenerate worker/bank.json
node tests/check.js                 # sanity checks on the exported file
npm run deploy                      # put the new tiers live
```

Tables: `questions`, `answers` (tier, where it came from, page views,
active/rejected), `aliases` (alternate names from Wikidata and by hand),
`answer_items` (the Wikidata items and Wikipedia articles behind an answer;
a remake and its original share one answer) and `pageviews` (a 30-day cache).

**Where answers come from** is set per question in `tools/sources.py`:

- *wikidata* questions run a query such as "every video game whose developer
  is Valve" and keep only items with an English Wikipedia article (that filters
  out shovelware and spam entries). New answers are added; answers you
  rejected stay rejected.
- *curated* questions (characters, items, Pokémon types...) keep their hand
  lists, because Wikidata doesn't list those reliably.

**Rarity:** for each question, answers are ranked by Wikipedia page views over
the last 12 months. Top 15% are Common, then 20% Uncommon, 25% Rare, 20% Epic
and the last 20% Legendary. Answers without their own article count as zero
views and are Legendary. Questions without a page-view source keep hand tiers.

**Play data:** `plays` copies the totals from the game server: for each
question, how many players finished it and how many gave each answer (one
answer per player, the first correct one). Once a question has 20 players,
`rarity` blends that in. Each answer's place in the ranking mixes its page-view
rank (or hand tier) with its rank by picks, and play data gets weight
`players / (players + 200)`: 50% at 200 players, 83% at 1,000. An answer with
no article stays Legendary until somebody actually gives it. `plays` also
records wrong answers. `misses <id>` lists the most common ones, often valid
answers that are missing from the list.

**Fixing things by hand:**

```
python3 tools/lootdb.py show valve-games                 # every answer, tier, views and picks
python3 tools/lootdb.py misses valve-games               # what players typed that wasn't accepted
python3 tools/lootdb.py reject valve-games "Ricochet"    # hide a wrong answer
python3 tools/lootdb.py add pokemon-types "Stellar"      # add a missing one
python3 tools/lootdb.py tier valve-games "Portal" U      # lock a tier (auto to unlock)
```

The Wikimedia services rate-limit heavily from shared cloud machines, so a
full collect can take 15+ minutes there. It is quicker from a home connection.

## Adding questions

Write them in `data/new-questions.txt` (the file explains the format), then
double-click `Add Questions.bat` or run `python tools/lootdb.py import`. That
adds them to the database and exports `worker/bank.json`. Running it again is
safe: existing questions are updated, and their answers are kept. A running
`npm run dev` picks the change up after a page reload. Use `npm run deploy` to
put it online.

```
sonic-characters | Sonic | Name a playable character from a Sonic game
C: Sonic the Hedgehog|Sonic, Miles "Tails" Prower|Tails, Knuckles the Echidna|Knuckles
U: Shadow the Hedgehog|Shadow, Amy Rose|Amy
L: Mighty the Armadillo|Mighty
```

If a question can be answered from Wikidata or a Wikipedia category, also add
a source in `tools/sources.py` and run collect, rarity and export. Question ids
are permanent, because old rounds refer to them.

**Deploy new questions just after midnight.** The daily schedule is a shuffle
of the whole bank, so any added question changes every drop, today's included.
Rounds already started keep their questions, but players who haven't played
yet would get a different drop that day.

## Known gaps / next steps

- Only 29 prompts: about four days before questions recycle.
- A player is a random id in localStorage. Clearing it (or using another
  browser) allows another try at the daily drop. Real accounts would close that.
- Practice rounds count toward play data too. To use only daily rounds,
  filter on `rounds.mode` in `cmd_plays`.
- No accounts, archive or leaderboard yet. The `rounds` and `turns` tables
  already hold what a daily leaderboard would need.
