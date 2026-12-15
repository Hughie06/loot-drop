#!/usr/bin/env python3
"""
Loot Drop answer database and collector.

  python3 tools/lootdb.py import [file]      add or update questions from a text file (default data/new-questions.txt), then export
  python3 tools/lootdb.py seed               import worker/bank.json into the database
  python3 tools/lootdb.py collect [ids...]   pull every valid answer from Wikidata (see sources.py)
  python3 tools/lootdb.py plays [--local]    pull play data (who answered what) from the game's D1 database
  python3 tools/lootdb.py rarity [ids...]    assign tiers from Wikipedia page views, blended with play data
  python3 tools/lootdb.py export             write worker/bank.json for the server
  python3 tools/lootdb.py report [ids...]    answers per question and tier
  python3 tools/lootdb.py show <id>          every answer of one question, with views and picks
  python3 tools/lootdb.py misses <id>        wrong answers players typed most (candidates for `add`)
  python3 tools/lootdb.py add <id> <name> [alias...]
  python3 tools/lootdb.py reject <id> <name>     hide an answer (stays hidden after re-collecting)
  python3 tools/lootdb.py restore <id> <name>
  python3 tools/lootdb.py tier <id> <name> <C|U|R|E|L|auto>   lock a tier by hand, or unlock
  python3 tools/lootdb.py unalias <id> <name> <alias...>  stop accepting an alias (stays off after re-collecting)
  python3 tools/lootdb.py clean-aliases [--dry]  drop collected aliases that fail the alias rules (see alias_ok)

Standard library only (Python 3.9+). `plays` runs wrangler through npx, so it needs Node.
"""
import datetime as dt
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
import unicodedata
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sources import source_for  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get("LOOTDB", os.path.join(ROOT, "data", "lootdrop.db"))
BANK_JSON = os.path.join(ROOT, "worker", "bank.json")
NEW_QUESTIONS = os.path.join(ROOT, "data", "new-questions.txt")
D1_NAME = "lootdrop"  # database_name in wrangler.jsonc
UA = "LootDropCollector/0.1 (daily trivia dataset builder; python-urllib)"
TIERS = ["C", "U", "R", "E", "L"]
# Share of a question's answers in each tier, most-viewed first.
TIER_CUTS = [("C", 0.15), ("U", 0.35), ("R", 0.60), ("E", 0.80), ("L", 1.01)]
PAGEVIEW_CACHE_DAYS = 30
# Play data: a question needs this many finished turns before picks count at all,
# and play data weighs as much as page views / hand tiers at PLAYS_HALF_WEIGHT.
MIN_PLAYERS = 20
PLAYS_HALF_WEIGHT = 200
# Where a hand tier sits in the popularity ranking (0 most popular, 1 rarest).
HAND_POS = {"C": 0.075, "U": 0.25, "R": 0.475, "E": 0.70, "L": 0.90}

SCHEMA = """
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY, category TEXT NOT NULL, text TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, collected_at TEXT, rated_at TEXT);
CREATE TABLE IF NOT EXISTS answers (
  id INTEGER PRIMARY KEY, question_id TEXT NOT NULL REFERENCES questions(id),
  name TEXT NOT NULL, norm TEXT NOT NULL,
  origin TEXT NOT NULL,                 -- seed | wikidata | manual
  status TEXT NOT NULL DEFAULT 'active',-- active | rejected
  tier TEXT, tier_source TEXT NOT NULL DEFAULT 'hand',  -- hand | pageviews | locked
  views INTEGER,
  UNIQUE(question_id, norm));
CREATE TABLE IF NOT EXISTS aliases (
  answer_id INTEGER NOT NULL REFERENCES answers(id) ON DELETE CASCADE,
  alias TEXT NOT NULL, norm TEXT NOT NULL, origin TEXT NOT NULL,
  PRIMARY KEY(answer_id, norm));
-- Wikidata items / Wikipedia articles behind an answer (remakes share one answer).
CREATE TABLE IF NOT EXISTS answer_items (
  answer_id INTEGER NOT NULL REFERENCES answers(id) ON DELETE CASCADE,
  qid TEXT, wiki_title TEXT,
  UNIQUE(answer_id, qid, wiki_title));
CREATE TABLE IF NOT EXISTS pageviews (
  title TEXT PRIMARY KEY, resolved TEXT, views INTEGER NOT NULL, fetched_at TEXT NOT NULL);
-- Play data pulled from the game server (`plays`): finished turns per question,
-- and the wrong answers players typed most.
CREATE TABLE IF NOT EXISTS plays (
  question_id TEXT PRIMARY KEY, players INTEGER NOT NULL, fetched_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS misses (
  question_id TEXT NOT NULL, norm TEXT NOT NULL, input TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY(question_id, norm));
"""
# Columns added after the first release (sqlite can't ADD COLUMN IF NOT EXISTS).
NEW_COLUMNS = [
    ("answers", "hand_tier", "TEXT"),            # the hand-picked tier, kept when play data re-tiers
    ("answers", "picks", "INTEGER NOT NULL DEFAULT 0"),  # players whose answer this was
    ("questions", "source", "TEXT"),             # JSON source spec found by `import` (overrides sources.py)
    ("aliases", "status", "TEXT NOT NULL DEFAULT 'active'"),  # active | rejected (`unalias`, `clean-aliases`)
]
MENTIONS_SCHEMA = """
CREATE TABLE IF NOT EXISTS mentions (
  query TEXT PRIMARY KEY, hits INTEGER NOT NULL, fetched_at TEXT NOT NULL);
"""


# ---------------------------------------------------------------- helpers

def norm(s):
    """Same rules as normalize() in js/engine.js."""
    s = unicodedata.normalize("NFD", str(s))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn").lower()
    s = s.replace("&", " and ")
    s = re.sub(r"^\s*the\s+", "", s)
    return re.sub(r"[^a-z0-9]", "", s)


def db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    con = sqlite3.connect(DB_PATH, timeout=60)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    con.executescript(SCHEMA + MENTIONS_SCHEMA)
    for table, col, decl in NEW_COLUMNS:
        if col not in {r[1] for r in con.execute(f"PRAGMA table_info({table})")}:
            con.execute(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")
            if col == "hand_tier":
                con.execute("UPDATE answers SET hand_tier=tier WHERE tier_source='hand'")
            con.commit()
    return con


def now():
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def http_json(url, params=None, accept="application/json", tries=8):
    if params:
        url += "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept})
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=90) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if e.code in (429, 500, 502, 503, 504) and attempt < tries - 1:
                wait = int(e.headers.get("Retry-After") or 0) or 2 ** (attempt + 1)
                if e.code == 429 and "query.wikidata.org" in url:  # can throttle to 1 request a minute
                    wait = max(wait, 65)
                time.sleep(min(wait, 120))
                continue
            raise
        except (urllib.error.URLError, TimeoutError):
            if attempt < tries - 1:
                time.sleep(2 ** (attempt + 1))
                continue
            raise


def sparql(query):
    data = http_json("https://query.wikidata.org/sparql", {"query": query, "format": "json"},
                     accept="application/sparql-results+json")
    return data["results"]["bindings"]


def wiki_query(titles, **extra):
    """MediaWiki query for up to 50 titles at a time, following redirects."""
    out = {"pages": [], "redirects": [], "normalized": []}
    for i in range(0, len(titles), 50):
        params = {"action": "query", "format": "json", "formatversion": "2", "redirects": "1",
                  "titles": "|".join(titles[i:i + 50]), **extra}
        q = http_json("https://en.wikipedia.org/w/api.php", params).get("query", {})
        for k in out:
            out[k] += q.get(k, [])
    return out


def spec_for(con, qid):
    """Where a question's answers come from: what `import` found, else tools/sources.py."""
    row = con.execute("SELECT source FROM questions WHERE id=?", (qid,)).fetchone()
    if row and row[0]:
        return json.loads(row[0])
    return source_for(qid)


def find(con, qid, name):
    row = con.execute("SELECT * FROM answers WHERE question_id=? AND norm=?", (qid, norm(name))).fetchone()
    if not row:
        row = con.execute("""SELECT a.* FROM answers a JOIN aliases s ON s.answer_id=a.id
                             WHERE a.question_id=? AND s.norm=? AND s.status='active'""", (qid, norm(name))).fetchone()
    if not row:
        sys.exit(f"No answer '{name}' on {qid}")
    return row


ROMAN = {"ii": 2, "iii": 3, "iv": 4, "v": 5, "vi": 6, "vii": 7, "viii": 8, "ix": 9, "x": 10, "xi": 11,
         "xii": 12, "xiii": 13, "xiv": 14, "xv": 15, "xvi": 16}
NUMBER_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
                "nine": 9, "ten": 10, "eleven": 11, "twelve": 12}


def words(s):
    s = unicodedata.normalize("NFD", str(s))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn").lower()
    return re.findall(r"[a-z]+|[0-9]+", s)


def numbers(s):
    """The numbers a title carries: digits, Roman numerals (II-XVI, V, X) and number words."""
    s = re.sub(r"\([^)]*\)", " ", str(s))  # "(2006 video game)" disambiguators don't count
    out = set()
    for w in words(s):
        if w.isdigit():
            out.add(int(w))
        elif w in ROMAN:
            out.add(ROMAN[w])
        elif w in NUMBER_WORDS:
            out.add(NUMBER_WORDS[w])
    return out


# Words that mark a redirect to something about a game rather than the game itself.
JUNK_ALIAS_WORDS = set("""soundtrack soundtracks music ost album radio fm controversy controversies criticism marketing
    promotion development characters character weapons weapon engine zone season mission missions trailer""".split())


def _initials(name):
    return "".join(w[0] for w in words(re.sub(r"\([^)]*\)", " ", name)) if not w.isdigit() and w not in ROMAN)


def alias_ok(name, alias):
    """Is a collected alias (a Wikipedia redirect or Wikidata label) safe to accept for `name`?
    Redirects often point at a series, a sequel or a character article, so:
    - no "List of ..." / "... characters in ..." pages;
    - an alias may not carry a number the name doesn't ("Two Worlds 3" for Two Worlds II, "Halo 6"
      for Halo Infinite). Allowed: a year, and "1" when the name has no number ("Portal 1");
    - no "Music of ...", "... FM", "... controversies" pages (JUNK_ALIAS_WORDS);
    - a one-word alias must be a word of the name, the start of it, or its initials plus the
      name's number ("Scout", "Kitchen", "Tofu", "ElectroChoc" are dropped; "HL2", "FFVII", "MWII" stay).
      This also drops one-word regional titles ("Rockman"): add those by hand."""
    n = norm(alias)
    if n.startswith("listof") or "charactersin" in n or "weaponsin" in n or "characterof" in n:
        return False
    if JUNK_ALIAS_WORDS & set(words(alias)) - set(words(name)):  # "Music of ...", "... FM", "... controversies"
        return False
    have = numbers(name)
    extra = {x for x in numbers(alias) - have if not 1950 <= x <= 2039 and not (x == 1 and not have)}
    if extra:
        return False
    aw = words(re.sub(r"\([^)]*\)", " ", alias))
    if len(aw) == 1:
        w, nw = aw[0], words(name)
        if w in nw or norm(name).startswith(w):
            return True
        ini = _initials(name)
        m = re.match(r"^([a-z]+?)(\d+|xvi|xiv|xv|xiii|xii|xi|x|ix|viii|vii|vi|v|iv|iii|ii)?$", w)
        if m and len(m.group(1)) >= 2 and m.group(1) in ini:
            num = m.group(2)
            if not num:
                return True
            val = int(num) if num.isdigit() else ROMAN[num]
            return val in have or (val == 1 and not have)
        return False
    return True


def add_alias(con, answer_id, alias, origin):
    """Hand-typed aliases (manual, seed) are always kept. Collected ones go through alias_ok(),
    and an alias removed with `unalias` stays removed (its row is kept with status 'rejected')."""
    n = norm(alias)
    if origin not in ("manual", "seed"):
        row = con.execute("SELECT name FROM answers WHERE id=?", (answer_id,)).fetchone()
        if row and not alias_ok(row[0], alias):
            return
    if len(n) >= 1:
        con.execute("INSERT OR IGNORE INTO aliases(answer_id, alias, norm, origin) VALUES (?,?,?,?)",
                    (answer_id, alias.replace("|", "/"), n, origin))
        if origin == "manual":  # typing an alias by hand brings back one that was unaliased
            con.execute("UPDATE aliases SET status='active' WHERE answer_id=? AND norm=?", (answer_id, n))


# ---------------------------------------------------------------- seed

def cmd_seed(args):
    with open(BANK_JSON, encoding="utf-8") as f:
        prompts = json.load(f)
    con = db()
    added = 0
    for p in prompts:
        con.execute("""INSERT INTO questions(id, category, text) VALUES (?,?,?)
                       ON CONFLICT(id) DO UPDATE SET category=excluded.category, text=excluded.text""",
                    (p["id"], p["category"], p["text"]))
        for tier in TIERS:
            for raw in p["answers"].get(tier, []):
                name, *aliases = raw.split("|")
                cur = con.execute("""INSERT OR IGNORE INTO answers(question_id, name, norm, origin, tier, hand_tier, tier_source)
                                     VALUES (?,?,?,?,?,?,'hand')""", (p["id"], name, norm(name), "seed", tier, tier))
                if cur.rowcount:
                    added += 1
                aid = con.execute("SELECT id FROM answers WHERE question_id=? AND norm=?",
                                  (p["id"], norm(name))).fetchone()[0]
                for a in aliases:
                    add_alias(con, aid, a, "seed")
    con.commit()
    print(f"Seeded {len(prompts)} questions, {added} new answers -> {DB_PATH}")


# ---------------------------------------------------------------- auto sources (questions without answers)

STOPWORDS = set("name a an any one the from of in on for to by with that which who is are was were its their".split())
GENERIC = set("game games video playable main main-series series official every".split())
SPLIT_AT = r"\s+(?:from|in|of|by|developed|published|made|that|which|who|you|on|for|featured|released|appearing|available)\s+"
# Categories that are never a list of answers.
JUNK_CATEGORY = re.compile(r"covers|screenshots|userbox|media files|lead images|sockpuppet|cancelled|unreleased|images|"
                           r"templates|stubs|articles|wikipedia|navbox|logos|soundtrack|-only|emulators|peripherals|"
                           r"people|employees|albums|songs|novels|films|television|comics|manga|anime|toys|"
                           r"\bmods\b|fan games|clones|by year|by decade|by genre|by platform|by country|by developer", re.I)
JUNK_TITLES = [r"\((?:series|franchise|film|TV series|comics|album|manga|anime|novel|soundtrack|band|song)\)$",
               r"^(?:Characters|Universe|Development|Gameplay|Music|Media|Setting) of ", r" in popular culture$",
               r"^(?:Outline|Timeline|Index|Glossary) of ", r"\bseries\)?$", r"\bfranchise\b"]
GENERIC_HEADINGS = {"see also", "references", "notes", "external links", "further reading", "reception", "overview",
                    "history", "development", "creation", "legacy", "sources", "bibliography", "footnotes",
                    "citations", "other", "others", "miscellaneous", "gallery", "contents", "introduction",
                    "background", "concept", "design", "cultural impact", "in other media", "merchandise", "appearances"}


def pluralize(word):
    w = word.lower()
    if re.search(r"[^su]s$", w):  # already plural: koopalings, ghosts
        return w
    if re.search(r"[^aeiou]y$", w):
        return w[:-1] + "ies"
    if re.search(r"(s|x|z|ch|sh)$", w):
        return w + "es"
    return w + "s"


def read_question(text):
    """'Name a playable character from a Sonic game' -> ('character', ['Sonic'])."""
    m = re.match(r"^\s*name\s+(?:(?:an|a|any|one of the|one|some)\s+)?(.+?)\s*[?.!]*$", text, re.I)
    body = m.group(1) if m else text
    lead, *rest = re.split(SPLIT_AT, body, maxsplit=1, flags=re.I)
    words = lead.split()
    head = re.sub(r"[^\w-]", "", words[-1]).lower() if words else "thing"
    topic = [w.strip(".,?!") for w in words[:-1] + (rest[0].split() if rest else [])]
    topic = [w for w in topic if w and w.lower() not in STOPWORDS and w.lower() not in GENERIC]
    return head, topic


def wiki_search(query, namespace, limit=10):
    r = http_json("https://en.wikipedia.org/w/api.php", {
        "action": "query", "format": "json", "formatversion": "2", "list": "search", "srsearch": query,
        "srnamespace": str(namespace), "srlimit": str(limit), "srprop": ""})
    return [x["title"] for x in (r or {}).get("query", {}).get("search", [])]


def category_size(titles):
    """Category title -> number of articles in it (missing categories are left out)."""
    q = wiki_query(list(titles), prop="categoryinfo")
    return {p["title"]: p.get("categoryinfo", {}).get("pages", 0) for p in q["pages"] if not p.get("missing")}


def subcategories(cat):
    r = http_json("https://en.wikipedia.org/w/api.php", {
        "action": "query", "format": "json", "formatversion": "2", "list": "categorymembers",
        "cmtitle": cat, "cmtype": "subcat", "cmlimit": "100"})
    return [m["title"] for m in (r or {}).get("query", {}).get("categorymembers", [])]


def find_source(text):
    """
    Guess where the answers to a question are listed on English Wikipedia.
    Returns (spec, note); spec is None when nothing fits.
    """
    head, topic = read_question(text)
    plural = pluralize(head)
    topic_s = " ".join(topic)
    tnorm = [norm(w) for w in topic if norm(w)]
    want = re.compile(rf"\b{re.escape(plural)}\b|\b{re.escape(head)} redirects\b", re.I)

    def topical(title):
        t = norm(title)
        return sum(1 for w in tnorm if w in t)

    # 1. A category such as "Category:Kirby (series) games" or "Category:Street Fighter characters".
    found = wiki_search(f"{topic_s} {plural}", 14) + wiki_search(topic_s, 14, 5)
    for c in [c for c in found if topical(c) and not want.search(c)][:3]:
        found += subcategories(c)  # e.g. Category:Kirby (series) -> Category:Kirby (series) games
    cands = []
    for rank, c in enumerate(dict.fromkeys(found)):
        name = c.split(":", 1)[1]
        if not want.search(name) or JUNK_CATEGORY.search(name) or not topical(name):
            continue
        cands.append((-topical(name), "redirects" in name.lower(), not name.lower().endswith(plural), rank, c))
    if cands:
        sizes = category_size([c[-1] for c in cands])
        good = [c for c in sorted(cands) if sizes.get(c[-1], 0) >= 5]
        articles = [c[-1] for c in good if "redirects" not in c[-1].lower()]
        if articles:
            cats = [articles[0]]
            # Characters without their own article are often only in "X character redirects".
            prefix = articles[0].rsplit(" ", 1)[0]
            sib = f"{prefix} {head} redirects"
            if category_size([sib]).get(sib, 0) >= 3:
                cats.append(sib)
            spec = {"kind": "category", "categories": [c.split(":", 1)[1] for c in cats], "depth": 0,
                    "skip": JUNK_TITLES, "rarity": "mentions" if len(cats) > 1 else "pageviews", "topic": topic_s}
            others = [c[-1] for c in good if c[-1] not in cats][:3]
            return spec, ("other candidates: " + ", ".join(others)) if others else ""

    # 2. A list article such as "List of Sonic the Hedgehog characters".
    pages = wiki_search(f"intitle:list {topic_s} {plural}", 0, 8) + wiki_search(f"intitle:{plural} {topic_s}", 0, 8)
    for p in dict.fromkeys(pages):
        if re.match(r"^(List of|Characters of)\b", p) and want.search(p) and topical(p) \
                and not re.search(r"unofficial|cancelled|unreleased|episodes|media|voice|cast|actors", p, re.I):
            return {"kind": "list", "page": p, "rarity": "mentions", "topic": topic_s}, ""
    return None, f"looked for Wikipedia categories or lists of '{plural}' about '{topic_s}'"


def source_from_line(value, topic):
    """`source:` line: 'Category:A, Category:B' or a list article title."""
    parts = [p.strip() for p in value.split(",") if p.strip()]
    if parts and all(p.lower().startswith("category:") for p in parts):
        cats = [p.split(":", 1)[1].strip() for p in parts]
        return {"kind": "category", "categories": cats, "depth": 0, "skip": JUNK_TITLES,
                "rarity": "mentions" if any("redirects" in c.lower() for c in cats) else "pageviews", "topic": topic}
    return {"kind": "list", "page": value.strip(), "rarity": "mentions", "topic": topic}


def clean_wiki(text):
    text = re.sub(r"<ref[^>]*/>|<ref.*?</ref>|<[^>]+>|\{\{[^{}]*\}\}|'''?", "", text)
    text = re.sub(r"\[\[(?:[^|\]]*\|)?([^\]]*)\]\]", r"\1", text)
    return re.sub(r"\s+", " ", text).strip(" :;,-–")


def collect_list(spec):
    """Answers from a list article: table rows, the most common heading level, or bullet points."""
    r = http_json("https://en.wikipedia.org/w/api.php", {
        "action": "parse", "format": "json", "formatversion": "2", "page": spec["page"],
        "prop": "wikitext|sections", "redirects": "1"})
    if not r or "parse" not in r:
        sys.exit(f"Wikipedia has no page called '{spec['page']}'")
    wt, sections = r["parse"]["wikitext"], r["parse"]["sections"]
    link = re.compile(r"\[\[([^|\]#]+)(?:#[^|\]]*)?(?:\|([^\]]+))?\]\]")

    def from_link(m):
        target = m.group(1).strip()
        label = clean_wiki(m.group(2)) if m.group(2) else strip_disambig(target)
        return label, target

    table, bullets = [], []
    for row in re.split(r"\n\|-", wt)[1:]:  # first linked cell of each table row
        cells = [c for c in re.split(r"\n[|!]|\|\||!!", row) if c.strip() and not re.match(r"^\s*[a-z-]+=\S*\s*$", c)]
        for c in cells[:2]:
            m = link.search(c)
            if m:
                table.append(from_link(m))
                break
    for line in wt.splitlines():
        if re.match(r"^\*+\s*", line):
            m = link.search(line)
            if m and m.start() < len(line.split("–")[0].split(" - ")[0]) + 1:
                bullets.append(from_link(m))
    levels = {}
    for s in sections:
        label = clean_wiki(s["line"])
        if label.lower() not in GENERIC_HEADINGS and len(label) < 60:
            levels.setdefault(s["level"], []).append((label, None))
    headings = max((v for v in levels.values() if len(v) >= 5), key=len, default=[])
    if headings and max(levels) != min(levels):  # several levels: the deepest one with 5+ is usually the entries
        headings = levels[max(k for k, v in levels.items() if len(v) >= 5)]
    best = max([table, headings, bullets], key=len)
    skip = [re.compile(x, re.I) for x in JUNK_TITLES]
    groups = {}
    for label, target in best:
        if not label or any(x.search(label) for x in skip) or (target and ":" in target):
            continue
        g = groups.setdefault(norm(label), {"label": label, "items": set(), "alts": set()})
        if target:
            g["items"].add((None, target))
            if strip_disambig(target) != label:
                g["alts"].add(strip_disambig(target))
    return {k: v for k, v in groups.items() if k}


def mention_counts(con, answers, topic):
    """answer id -> how many English Wikipedia pages mention it together with the topic (cached 30 days)."""
    fresh_after = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=PAGEVIEW_CACHE_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    out, todo = {}, []
    for a in answers:
        q = f'"{a["name"]}" {topic}'.strip()
        row = con.execute("SELECT hits FROM mentions WHERE query=? AND fetched_at>?", (q, fresh_after)).fetchone()
        if row:
            out[a["id"]] = row[0]
        else:
            todo.append((a, q))
    for i, (a, q) in enumerate(todo, 1):
        if i % 25 == 0:
            print(f"    counting Wikipedia mentions {i}/{len(todo)}...")
        r = http_json("https://en.wikipedia.org/w/api.php", {
            "action": "query", "format": "json", "formatversion": "2", "list": "search", "srsearch": q,
            "srlimit": "1", "srinfo": "totalhits", "srprop": ""})
        hits = (r or {}).get("query", {}).get("searchinfo", {}).get("totalhits", 0)
        con.execute("INSERT OR REPLACE INTO mentions(query, hits, fetched_at) VALUES (?,?,?)", (q, hits, now()))
        out[a["id"]] = hits
    con.commit()
    return out


def describe(spec):
    return ("Category:" + " + Category:".join(spec["categories"]) + (f" (+{spec['depth']} level)" if spec.get("depth") else "")
            if spec["kind"] == "category" else spec.get("page", spec["kind"]))


def merge_spec(con, qid, source=None):
    """Source spec for adding scraped answers to an existing question, keeping how it is tiered now."""
    old = spec_for(con, qid)
    text = con.execute("SELECT text FROM questions WHERE id=?", (qid,)).fetchone()[0]
    topic = " ".join(read_question(text)[1])
    if source:
        found, note = source_from_line(source, topic), ""
    elif old["kind"] in ("category", "list"):
        return old, ""
    else:
        found, note = find_source(text)
    if not found:
        return None, note
    keep = {k: v for k, v in old.items() if k in ("title", "titles")}
    return {**found, **keep, "depth": found.get("depth", 0), "rarity": old["rarity"]}, note


def cmd_find(args):
    """Dry run: which Wikipedia source each question would use, and which answers it would add."""
    con = db()
    source = None
    if "--source" in args:
        i = args.index("--source")
        source, args = args[i + 1], args[:i] + args[i + 2:]
    for qid in question_ids(con, args):
        spec, note = merge_spec(con, qid, source)
        text = con.execute("SELECT text FROM questions WHERE id=?", (qid,)).fetchone()[0]
        print(f"\n== {qid}: {text}")
        if not spec:
            print(f"   no source found ({note})")
            continue
        found, new, linked, fresh = collect_one(con, qid, spec, dry=True)
        print(f"   source: {describe(spec)}" + (f"   ({note})" if note else ""))
        print(f"   {found} answers on Wikipedia: {linked} already in the list, {new} new")
        if fresh:
            print("   new: " + ", ".join(fresh[:60]) + (f", ... (+{len(fresh) - 60})" if len(fresh) > 60 else ""))
        sys.stdout.flush()


def cmd_merge(args):
    """Add every answer from a Wikipedia source to existing questions; current answers and tiers stay."""
    con = db()
    source = None
    if "--source" in args:
        i = args.index("--source")
        source, args = args[i + 1], args[:i] + args[i + 2:]
    if not args:
        sys.exit("Name the questions to merge, e.g. `merge sf2-fighters` (try `find` first to preview).")
    for qid in question_ids(con, args):
        spec, note = merge_spec(con, qid, source)
        if not spec:
            print(f"{qid}: no source found ({note})")
            continue
        con.execute("UPDATE questions SET source=? WHERE id=?", (json.dumps(spec), qid))
        con.commit()
        found, new, linked, fresh = collect_one(con, qid, spec)
        print(f"{qid:28} {describe(spec)}: {new} new answers, {linked} already there")
        if spec["rarity"] != "hand":
            cmd_rarity([qid])
    print("Run `export` to put them in the game.")


# ---------------------------------------------------------------- import

def parse_questions(path):
    """Read the simple question format described in data/new-questions.txt."""
    out, cur, seen = [], None, set()
    with open(path, encoding="utf-8-sig") as f:
        for n, raw in enumerate(f, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            where = f"{os.path.basename(path)} line {n}"
            tier = re.match(r"^([CUREL])\s*:\s*(.*)$", line)
            head = re.match(r"^([a-z0-9][a-z0-9-]*)\s*\|\s*([^|]+?)\s*\|\s*(.+)$", line)
            source = re.match(r"^source\s*:\s*(.+)$", line, re.I)
            if source:
                if not cur:
                    sys.exit(f"{where}: 'source:' goes under a question line")
                cur["source"] = source.group(1).strip()
            elif tier:
                if not cur:
                    sys.exit(f"{where}: answers come after a question line (id | category | question)")
                for raw_answer in tier.group(2).split(","):
                    parts = [p.strip() for p in raw_answer.split("|") if p.strip()]
                    if not parts:
                        continue
                    key = norm(parts[0])
                    if key in seen:
                        sys.exit(f"{where}: '{parts[0]}' is listed twice in {cur['id']}")
                    seen.add(key)
                    cur["answers"].append((tier.group(1), parts[0], parts[1:]))
            elif head:
                if any(q["id"] == head.group(1) for q in out):
                    sys.exit(f"{where}: question id '{head.group(1)}' is used twice")
                cur = {"id": head.group(1), "category": head.group(2), "text": head.group(3), "answers": [], "source": None}
                seen = set()
                out.append(cur)
            else:
                sys.exit(f"{where}: can't read this line:\n  {line}\n"
                         "Expected 'id | category | question' or a tier line like 'C: answer, answer'.")
    return out


def auto_question(con, q):
    """Find answers on Wikipedia for a question with no answer lines, and tier them. Returns True if it worked."""
    old = spec_for(con, q["id"])
    old = old if old["kind"] in ("category", "list", "wikidata") else None
    topic = " ".join(read_question(q["text"])[1])
    if q["source"]:
        spec, note = source_from_line(q["source"], topic), ""
    elif old:
        spec, note = old, ""  # keep what was found last time (add a source: line to change it)
    else:
        print(f"  searching Wikipedia for '{q['text']}'...")
        spec, note = find_source(q["text"])
    if not spec:
        print(f"  Couldn't find a list of answers on Wikipedia ({note}).\n"
              f"  Add a line under the question such as\n"
              f"    source: Category:<a Wikipedia category>     or     source: List of <...>\n"
              f"  or write the answers yourself with C:/U:/R:/E:/L: lines.")
        return False
    if old and old != spec:  # the source changed: drop answers the old one found (typed and manual ones stay)
        con.execute("DELETE FROM answers WHERE question_id=? AND origin IN ('category','list','wikidata')", (q["id"],))
    con.execute("UPDATE questions SET source=? WHERE id=?", (json.dumps(spec), q["id"]))
    con.commit()
    where = ("Category:" + " + Category:".join(spec["categories"])) if spec["kind"] == "category" else spec["page"]
    print(f"  source: {where}" + (f"   ({note})" if note else ""))
    found, new, _, _ = collect_one(con, q["id"], spec)
    if found < 5 and spec["kind"] == "category" and spec.get("depth", 0) == 0:
        spec["depth"] = 1  # small category: take one level of subcategories too
        con.execute("UPDATE questions SET source=? WHERE id=?", (json.dumps(spec), q["id"]))
        found, new, _, _ = collect_one(con, q["id"], spec)
    print(f"  found {found} answers ({new} new). Rating rarity...")
    cmd_rarity([q["id"]])
    for t in TIERS:
        names = [r[0] for r in con.execute("""SELECT name FROM answers WHERE question_id=? AND status='active' AND tier=?
                                              ORDER BY COALESCE(views,0) DESC, name LIMIT 6""", (q["id"], t))]
        count = con.execute("SELECT COUNT(*) FROM answers WHERE question_id=? AND status='active' AND tier=?",
                            (q["id"], t)).fetchone()[0]
        if count:
            print(f"    {t} ({count:3}): " + ", ".join(names) + (", ..." if count > len(names) else ""))
    return found > 0


def cmd_import(args):
    path = args[0] if args else NEW_QUESTIONS
    questions = parse_questions(path)
    if not questions:
        sys.exit(f"No questions in {path} (lines starting with # are ignored).")
    con = db()
    failed = []
    for q in questions:
        new_q = not con.execute("SELECT 1 FROM questions WHERE id=?", (q["id"],)).fetchone()
        con.execute("""INSERT INTO questions(id, category, text) VALUES (?,?,?)
                       ON CONFLICT(id) DO UPDATE SET category=excluded.category, text=excluded.text, active=1""",
                    (q["id"], q["category"], q["text"]))
        con.commit()
        if not q["answers"]:
            print(f"{'New' if new_q else 'Updated'} {q['id']}")
            if not auto_question(con, q):
                failed.append(q["id"])
                if new_q:  # don't leave an empty question in the game
                    con.execute("DELETE FROM questions WHERE id=?", (q["id"],))
                    con.commit()
            continue
        added = updated = 0
        for tier, name, aliases in q["answers"]:
            row = con.execute("SELECT * FROM answers WHERE question_id=? AND norm=?", (q["id"], norm(name))).fetchone()
            if row:
                # The file's tier is the hand tier. It shows directly unless page views,
                # play data or a `tier` lock decide this answer's tier.
                con.execute("""UPDATE answers SET status='active', hand_tier=?,
                               tier=CASE WHEN tier_source='hand' THEN ? ELSE tier END WHERE id=?""", (tier, tier, row["id"]))
                aid = row["id"]
                updated += 1
            else:
                aid = con.execute("""INSERT INTO answers(question_id, name, norm, origin, tier, hand_tier, tier_source)
                                     VALUES (?,?,?,?,?,?,'hand')""", (q["id"], name, norm(name), "manual", tier, tier)).lastrowid
                added += 1
            for a in aliases:
                add_alias(con, aid, a, "manual")
        con.commit()
        total = con.execute("SELECT COUNT(*) FROM answers WHERE question_id=? AND status='active'", (q["id"],)).fetchone()[0]
        print(f"{'New' if new_q else 'Updated'} {q['id']:28} {added} answers added, {updated} updated, {total} in total")
    print()
    cmd_export([])
    if failed:
        print(f"Not added (no answers found): {', '.join(failed)}")
    print("Check the answers with `show <id>`; hide a wrong one with `reject <id> \"<name>\"`, "
          "or fix a tier with `tier <id> \"<name>\" <C|U|R|E|L>`.")


# ---------------------------------------------------------------- collect

def resolve_qids(titles):
    """English Wikipedia article titles -> Wikidata ids."""
    q = wiki_query(list(titles), prop="pageprops", ppprop="wikibase_item")
    alias = {r["from"]: r["to"] for r in q["normalized"] + q["redirects"]}
    by_title = {p["title"]: p.get("pageprops", {}).get("wikibase_item") for p in q["pages"]}
    out = {}
    for t in titles:
        final = t
        while final in alias:
            final = alias[final]
        if not by_title.get(final):
            sys.exit(f"Could not find a Wikidata item for the Wikipedia article '{t}' (check sources.py)")
        out[t] = by_title[final]
    return out


def build_query(spec, ids):
    vals = lambda titles: " ".join("wd:" + ids[t] for t in titles)
    parts = []
    for i, (prop, titles) in enumerate(spec["where"]):
        path = "|".join("wdt:" + p for p in prop.split("|"))
        parts.append(f"VALUES ?v{i} {{ {vals(titles)} }} ?item {path} ?v{i} .")
    # Hardware models are often classes ("subclass of video game console"), not instances.
    isa = "(wdt:P31|wdt:P279)/wdt:P279*" if spec.get("classes") else "wdt:P31/wdt:P279*"
    parts.append(f"VALUES ?type {{ {vals(spec['types'])} }} ?item {isa} ?type .")
    if spec.get("exclude"):
        parts.append(f"FILTER NOT EXISTS {{ VALUES ?ex {{ {vals(spec['exclude'])} }} ?item wdt:P31/wdt:P279* ?ex . }}")
    if spec.get("released"):
        parts.append("FILTER EXISTS { ?item (wdt:P577|wdt:P571) ?date . FILTER(?date <= NOW()) }")
    return f"""
SELECT ?item ?label ?article (GROUP_CONCAT(DISTINCT ?alt; separator="\\u001f") AS ?alts) WHERE {{
  {chr(10).join(parts)}
  ?item rdfs:label ?label . FILTER(LANG(?label) = "en")
  {"OPTIONAL" if spec.get("require_article") is False else ""} {{ ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> . }}
  OPTIONAL {{ ?item skos:altLabel ?alt . FILTER(LANG(?alt) = "en") }}
}} GROUP BY ?item ?label ?article"""


def article_title(url):
    return urllib.parse.unquote(url.rsplit("/wiki/", 1)[1]).replace("_", " ") if url else None


def collect_wikidata(spec):
    titles = {t for _, ts in spec["where"] for t in ts} | set(spec["types"]) | set(spec.get("exclude", []))
    ids = resolve_qids(sorted(titles))
    rows = sparql(build_query(spec, ids))
    # Group Wikidata items by their normalised English label: a remake and its
    # original ("Resident Evil 2", 1998 and 2019) are one answer.
    groups = {}
    for r in rows:
        label = r["label"]["value"]
        if re.fullmatch(r"Q\d+", label):
            continue
        g = groups.setdefault(norm(label), {"label": label, "items": set(), "alts": set()})
        g["items"].add((r["item"]["value"].rsplit("/", 1)[1], article_title(r.get("article", {}).get("value"))))
        g["alts"].update(a for a in r.get("alts", {}).get("value", "").split("\x1f") if a)
    return groups


def collect_one(con, qid, spec, dry=False):
    """Add every answer the source lists. With dry=True nothing is saved; returns (found, new, linked, new names)."""
    if spec["kind"] == "category":
        groups = collect_category(con, qid, spec)
    elif spec["kind"] == "list":
        groups = collect_list(spec)
    else:
        groups = collect_wikidata(spec)
    new = linked = 0
    fresh = []
    for key, g in groups.items():
        # Drop redirects that name something else (a sequel, a character, a list page...).
        g["alts"] = {a for a in g["alts"] if alias_ok(g["label"], a)}
        row = con.execute("SELECT id FROM answers WHERE question_id=? AND norm=?", (qid, key)).fetchone()
        if not row:  # the label is a known alias ("Tails" typed by hand, "Miles Prower" collected)?
            row = con.execute("""SELECT a.id FROM answers a JOIN aliases s ON s.answer_id=a.id AND s.status='active'
                                 WHERE a.question_id=? AND s.norm=? LIMIT 1""", (qid, key)).fetchone()
        if not row:  # one of its redirects is an existing answer's name? Matching other answers'
            # aliases here used to chain unrelated games together (Sonic Adventure 2 into Sonic 2).
            for k in {norm(a) for a in g["alts"]}:
                row = con.execute("SELECT id FROM answers WHERE question_id=? AND norm=?", (qid, k)).fetchone()
                if row:
                    break
        if dry:
            linked += bool(row)
            if not row:
                new += 1
                fresh.append(g["label"])
            continue
        if row:
            aid = row[0]
            linked += 1
            add_alias(con, aid, g["label"], spec["kind"])
        elif spec.get("rarity") == "hand":
            # Added to a hand-tiered list: whoever typed the list didn't think of it, so it
            # starts Legendary. Play data moves it once enough people have played.
            aid = con.execute("""INSERT INTO answers(question_id, name, norm, origin, tier, hand_tier, tier_source)
                                 VALUES (?,?,?,?, 'L', 'L', 'hand')""", (qid, g["label"], key, spec["kind"])).lastrowid
            new += 1
        else:
            aid = con.execute("""INSERT INTO answers(question_id, name, norm, origin, tier_source)
                                 VALUES (?,?,?,?, 'pageviews')""", (qid, g["label"], key, spec["kind"])).lastrowid
            new += 1
        for a in g["alts"]:
            add_alias(con, aid, a, spec["kind"])
        for item, title in g["items"]:
            con.execute("INSERT OR IGNORE INTO answer_items(answer_id, qid, wiki_title) VALUES (?,?,?)", (aid, item, title))
    if dry:
        return len(groups), new, linked, sorted(fresh)
    con.execute("UPDATE questions SET collected_at=? WHERE id=?", (now(), qid))
    con.commit()
    return len(groups), new, linked, sorted(fresh)


def strip_disambig(title):
    return re.sub(r"\s*\([^)]*\)$", "", title).strip()


def category_pages(cat, depth, junk=None):
    """Articles (and redirects) in a category, `depth` levels of subcategories down, skipping subcategories matching `junk`."""
    pages, seen_cats, todo = set(), set(), [(cat, 0)]
    while todo:
        c, d = todo.pop()
        if c in seen_cats:
            continue
        seen_cats.add(c)
        cont = {}
        while True:
            r = http_json("https://en.wikipedia.org/w/api.php", {
                "action": "query", "format": "json", "formatversion": "2", "list": "categorymembers",
                "cmtitle": "Category:" + c, "cmlimit": "500", "cmtype": "page|subcat", **cont})
            for m in r["query"]["categorymembers"]:
                if m["ns"] == 14 and d < depth:
                    sub = m["title"].split(":", 1)[1]
                    if not (junk and junk.search(sub)):
                        todo.append((sub, d + 1))
                elif m["ns"] == 0:
                    pages.add(m["title"])
            if "continue" not in r:
                break
            cont = r["continue"]
    return pages


def redirects_to(titles):
    """Article title -> titles of redirects pointing at it (used as aliases)."""
    out = {t: [] for t in titles}
    titles = sorted(titles)
    for i in range(0, len(titles), 50):
        cont = {}
        while True:
            r = http_json("https://en.wikipedia.org/w/api.php", {
                "action": "query", "format": "json", "formatversion": "2", "prop": "redirects",
                "rdnamespace": "0", "rdlimit": "max", "titles": "|".join(titles[i:i + 50]), **cont})
            for pg in r["query"]["pages"]:
                out.setdefault(pg["title"], []).extend(x["title"] for x in pg.get("redirects", []))
            if "continue" not in r:
                break
            cont = r["continue"]
    return out


def wikidata_claims(titles):
    """English Wikipedia titles -> {property: set of values} from Wikidata (entity API, not the query service)."""
    out = {}
    titles = sorted(titles)
    for i in range(0, len(titles), 50):
        r = http_json("https://www.wikidata.org/w/api.php", {
            "action": "wbgetentities", "format": "json", "sites": "enwiki", "props": "claims|sitelinks",
            "sitefilter": "enwiki", "titles": "|".join(titles[i:i + 50])})
        for e in r.get("entities", {}).values():
            title = e.get("sitelinks", {}).get("enwiki", {}).get("title")
            if not title:
                continue
            claims = {}
            for prop, cs in e.get("claims", {}).items():
                for c in cs:
                    v = c["mainsnak"].get("datavalue", {}).get("value")
                    claims.setdefault(prop, set()).add(v.get("id") or v.get("time") if isinstance(v, dict) else v)
            out[title] = claims
    return out


def verify(pages, spec):
    """Keep only pages whose Wikidata item fits the spec: right type, released, and every `where`."""
    need = {t for _, ts in spec.get("where", []) for t in ts} | set(spec.get("types", []))
    ids = resolve_qids(sorted(need)) if need else {}
    claims = wikidata_claims(pages)
    today = dt.date.today().isoformat()
    keep = set()
    for p in pages:
        c = claims.get(p)
        if c is None:
            continue
        if spec.get("types") and not (c.get("P31", set()) & {ids[t] for t in spec["types"]}):
            continue
        if spec.get("released"):
            dates = [d for d in c.get("P577", set()) | c.get("P571", set()) if isinstance(d, str)]
            if not any(d.lstrip("+")[:10].replace("-00", "-01") <= today for d in dates):
                continue
        if all(any(c.get(pr, set()) & {ids[t] for t in ts} for pr in prop.split("|"))
               for prop, ts in spec.get("where", [])):
            keep.add(p)
    return keep


def collect_category(con, qid, spec):
    """
    Every article in the given Wikipedia categories; redirects to them become aliases.
    Redirect pages in the categories ("Rouge" -> "List of Sonic characters#Rouge the Bat")
    become their own answer only when they point somewhere no article covers, and
    redirects to the same place are one answer.
    """
    pages = set()
    junk = JUNK_CATEGORY if spec.get("skip") else None  # auto-found sources: skip "Cancelled ..." etc.
    for cat in spec["categories"]:
        pages |= category_pages(cat, spec.get("depth", 0), junk)
    skip = [re.compile(x, re.I) for x in spec.get("skip", [])] + [re.compile(r"^(List|Lists|Comparison|History) of ", re.I)]
    pages = {p for p in pages if not any(x.search(p) for x in skip)}
    if spec.get("types") or spec.get("where"):
        pages = verify(pages, spec)

    q = wiki_query(sorted(pages))
    hop = {r["from"]: r for r in q["normalized"] + q["redirects"]}

    def target(t):
        frag = None
        while t in hop:
            frag = hop[t].get("tofragment") or frag
            t = hop[t]["to"]
        return t, frag

    articles = {p for p in pages if p not in hop}
    places = {}  # where an answer lives -> names that lead there
    for p in sorted(pages):
        to, frag = target(p)
        if p in articles:
            key = (p, None)
        elif to in articles or to in pages:
            key = (to, None)  # a redirect to an article we already have: an alias
        elif frag:
            key = (to, frag)  # a section of a list article
        else:
            key = (p, "redirect")
        places.setdefault(key, []).append(p)

    latin = lambda s: not re.search(r"[^\x00-ɏ‐-‧]", s)
    reds = redirects_to(articles)
    groups = {}
    for (title, frag), names in places.items():
        names = [strip_disambig(n) for n in names]
        if frag is None:
            label = strip_disambig(title)
        else:
            fit = [n for n in names if latin(n) and frag not in ("redirect",) and norm(n) == norm(frag)]
            label = fit[0] if fit else min((n for n in names if latin(n)), key=lambda n: (-len(n.split()), len(n)), default=None)
        if not label or not latin(label):
            continue
        g = groups.setdefault(norm(label), {"label": label, "items": set(), "alts": set()})
        g["items"].add((None, title if frag is None else [n for n in places[(title, frag)]][0]))
        g["alts"].update(n for n in names if n != label)
        if frag is None:
            g["alts"].update(strip_disambig(r) for r in reds.get(title, []))
    return groups


def question_ids(con, args):
    ids = args or [r[0] for r in con.execute("SELECT id FROM questions WHERE active=1 ORDER BY id")]
    for i in ids:
        if not con.execute("SELECT 1 FROM questions WHERE id=?", (i,)).fetchone():
            sys.exit(f"Unknown question id: {i}")
    return ids


def cmd_collect(args):
    con = db()
    for qid in question_ids(con, args):
        spec = spec_for(con, qid)
        if spec["kind"] not in ("wikidata", "category", "list"):
            continue
        found, new, linked, _ = collect_one(con, qid, spec)
        print(f"{qid:28} {found:4} found ({spec['kind']}), {new:4} new, {linked:3} matched existing answers")
        time.sleep(1)


# ---------------------------------------------------------------- rarity

def resolve_articles(titles):
    """title -> canonical article title, or None if missing or only a redirect into a list/section."""
    q = wiki_query(list(titles))
    hop = {r["from"]: r for r in q["normalized"] + q["redirects"]}
    missing = {p["title"] for p in q["pages"] if p.get("missing") or p.get("invalid")}
    out = {}
    for t in titles:
        cur, frag = t, False
        while cur in hop:
            frag = frag or bool(hop[cur].get("tofragment"))
            cur = hop[cur]["to"]
        out[t] = None if (cur in missing or frag or cur.startswith("List of")) else cur
    return out


def views_for(con, titles):
    """Page views over the last 60 days (MediaWiki pageviews prop: 50 articles per request), cached 30 days."""
    fresh_after = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=PAGEVIEW_CACHE_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    result, todo = {}, []
    for t in titles:
        row = con.execute("SELECT resolved, views FROM pageviews WHERE title=? AND fetched_at>?", (t, fresh_after)).fetchone()
        if row:
            result[t] = row["views"]
        else:
            todo.append(t)
    if todo:
        resolved = resolve_articles(todo)
        targets = sorted({v for v in resolved.values() if v})
        counts = {}
        for i in range(0, len(targets), 50):
            cont = {}
            while True:  # the API returns views for part of the batch at a time
                r = http_json("https://en.wikipedia.org/w/api.php", {
                    "action": "query", "format": "json", "formatversion": "2", "prop": "pageviews",
                    "titles": "|".join(targets[i:i + 50]), **cont})
                for pg in r.get("query", {}).get("pages", []):
                    if pg.get("pageviews"):
                        counts[pg["title"]] = sum(v or 0 for v in pg["pageviews"].values())
                if "continue" not in r:
                    break
                cont = r["continue"]
        for t in todo:
            target = resolved[t]
            views = counts.get(target, 0) if target else 0
            con.execute("INSERT OR REPLACE INTO pageviews(title, resolved, views, fetched_at) VALUES (?,?,?,?)",
                        (t, target, views, now()))
            result[t] = views
        con.commit()
    return result


def tier_by_rank(rank, n):
    pos = (rank + 0.5) / n
    return next(t for t, cut in TIER_CUTS if pos <= cut)


def play_positions(answers):
    """Popularity from play data: most-picked near 0, never picked near 1. Ties share a position."""
    n = len(answers)
    order = sorted(answers, key=lambda a: -a["picks"])
    pos, i = {}, 0
    while i < n:
        j = i
        while j < n and order[j]["picks"] == order[i]["picks"]:
            j += 1
        for a in order[i:j]:
            pos[a["id"]] = ((i + j - 1) / 2 + 0.5) / n
        i = j
    return pos


def answer_views(con, qid, spec, answers):
    """answer id -> Wikipedia page views of its article(s)."""
    # Curated questions: derive each answer's article from its name.
    if spec["kind"] == "curated" and spec.get("title"):
        for a in answers:
            title = spec.get("titles", {}).get(a["name"]) or spec["title"].format(name=a["name"])
            con.execute("DELETE FROM answer_items WHERE answer_id=? AND qid IS NULL", (a["id"],))
            con.execute("INSERT OR IGNORE INTO answer_items(answer_id, qid, wiki_title) VALUES (?,?,?)", (a["id"], None, title))
    items = {}
    for a in answers:
        items[a["id"]] = [r[0] for r in con.execute(
            "SELECT wiki_title FROM answer_items WHERE answer_id=? AND wiki_title IS NOT NULL", (a["id"],))]
    # Answers with no known article (typed by hand): try "<name> (video game)", then "<name>".
    loose = [a for a in answers if not items[a["id"]]]
    if loose:
        guesses = {a["id"]: [a["name"] + " (video game)", a["name"]] for a in loose}
        views_for(con, sorted({t for g in guesses.values() for t in g}))
        for a in loose:
            for t in guesses[a["id"]]:
                row = con.execute("SELECT resolved FROM pageviews WHERE title=?", (t,)).fetchone()
                if row and row[0]:
                    items[a["id"]] = [t]
                    con.execute("INSERT OR IGNORE INTO answer_items(answer_id, qid, wiki_title) VALUES (?,?,?)", (a["id"], None, t))
                    break
    views = views_for(con, sorted({t for ts in items.values() for t in ts}))
    return {a["id"]: sum(views[t] for t in items[a["id"]]) for a in answers}


def cmd_rarity(args):
    """
    Each answer gets a popularity position from 0 (most popular) to 1 (rarest):
    from page-view rank, or from its hand tier on hand-tiered questions. Once a
    question has MIN_PLAYERS finished turns, that is blended with how often
    players actually gave the answer, weighted players / (players + PLAYS_HALF_WEIGHT).
    Answers are then ranked by position and cut into tiers by TIER_CUTS.
    """
    con = db()
    for qid in question_ids(con, args):
        spec = spec_for(con, qid)
        by_views = spec["rarity"] in ("pageviews", "mentions")
        row = con.execute("SELECT players FROM plays WHERE question_id=?", (qid,)).fetchone()
        players = row["players"] if row else 0
        weight = players / (players + PLAYS_HALF_WEIGHT) if players >= MIN_PLAYERS else 0.0
        if not by_views and not weight:
            continue  # hand tiers, no play data yet
        answers = con.execute("SELECT * FROM answers WHERE question_id=? AND status='active' ORDER BY id", (qid,)).fetchall()
        if not answers:
            continue
        n = len(answers)
        if by_views:
            if spec["rarity"] == "mentions":
                views = mention_counts(con, answers, spec.get("topic", ""))
            else:
                views = answer_views(con, qid, spec, answers)
            ranked = sorted(answers, key=lambda a: -views[a["id"]])
            prior = {a["id"]: 1.0 if views[a["id"]] == 0 else (rank + 0.5) / n for rank, a in enumerate(ranked)}
        else:
            views = {a["id"]: a["views"] for a in answers}
            prior = {a["id"]: HAND_POS.get(a["hand_tier"] or a["tier"] or "R", 0.5) for a in answers}
        play = play_positions(answers) if weight else {}
        pos = {i: weight * play.get(i, 0) + (1 - weight) * p for i, p in prior.items()}
        source = "plays" if weight else "pageviews"
        for rank, a in enumerate(sorted(answers, key=lambda a: pos[a["id"]])):
            if a["tier_source"] == "locked":
                con.execute("UPDATE answers SET views=? WHERE id=?", (views[a["id"]], a["id"]))
                continue
            # No article (zero views) stays Legendary until some player actually gives it.
            unknown = by_views and views[a["id"]] == 0 and a["picks"] == 0
            tier = "L" if unknown else tier_by_rank(rank, n)
            con.execute("UPDATE answers SET views=?, tier=?, tier_source=? WHERE id=?", (views[a["id"]], tier, source, a["id"]))
        con.execute("UPDATE questions SET rated_at=? WHERE id=?", (now(), qid))
        con.commit()
        how = {"pageviews": "page views", "mentions": "Wikipedia mentions"}.get(spec["rarity"], "hand tiers") + (f" + {players} players ({weight:.0%} weight)" if weight else "")
        print(f"{qid:28} rated {n} answers from {how}")


# ---------------------------------------------------------------- play data

def d1_query(sql, local):
    """Run one read query on the game's D1 database through wrangler and return its rows."""
    cli = os.path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js")
    if os.path.exists(cli) and shutil.which("node"):
        cmd = [shutil.which("node"), cli]
    elif shutil.which("npx"):
        cmd = [shutil.which("npx"), "--yes", "wrangler"]
    else:
        sys.exit("`plays` needs Node.js: install it, then run `npm install` in the project folder.")
    cmd += ["d1", "execute", D1_NAME, "--local" if local else "--remote", "--json", "--command", sql]
    out = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8")
    if out.returncode:
        sys.exit("wrangler failed:\n" + (out.stderr or out.stdout))
    return json.loads(out.stdout)[0]["results"]


def answer_id_for(con, qid, name):
    n = norm(name)
    row = con.execute("""SELECT a.id FROM answers a LEFT JOIN aliases s ON s.answer_id=a.id AND s.status='active'
                         WHERE a.question_id=? AND (a.norm=? OR s.norm=?)
                         ORDER BY a.norm=? DESC LIMIT 1""", (qid, n, n, n)).fetchone()
    return row[0] if row else None


def cmd_plays(args):
    """Replace the local play counts with the totals stored by the game server."""
    local = "--local" in args
    # Only daily rounds count, and only the first one per network per day, so practice
    # rounds and scripted floods can't push an answer's tier around.
    honest = """WITH honest AS (SELECT id FROM (
                  SELECT id, ROW_NUMBER() OVER (PARTITION BY COALESCE(ip_hash, id), day ORDER BY created_at) AS rn
                  FROM rounds WHERE mode = 'daily') WHERE rn = 1) """
    players = d1_query(honest + """SELECT prompt_id, COUNT(*) AS n FROM turns
                                    WHERE ended_at IS NOT NULL AND round_id IN (SELECT id FROM honest) GROUP BY prompt_id""", local)
    picks = d1_query(honest + """SELECT prompt_id, answer, COUNT(*) AS n FROM turns
                                  WHERE outcome = 'hit' AND round_id IN (SELECT id FROM honest) GROUP BY prompt_id, answer""", local)
    misses = d1_query("""SELECT prompt_id, norm, MIN(input) AS input, COUNT(DISTINCT round_id) AS n FROM guesses
                         WHERE answer IS NULL AND norm <> '' GROUP BY prompt_id, norm
                         ORDER BY n DESC LIMIT 20000""", local)
    con = db()
    known = {r[0] for r in con.execute("SELECT id FROM questions")}
    con.execute("DELETE FROM plays")
    con.execute("UPDATE answers SET picks=0")
    con.execute("DELETE FROM misses")
    stamp = now()
    for r in players:
        if r["prompt_id"] in known:
            con.execute("INSERT INTO plays(question_id, players, fetched_at) VALUES (?,?,?)", (r["prompt_id"], r["n"], stamp))
    lost = 0
    for r in picks:
        aid = answer_id_for(con, r["prompt_id"], r["answer"]) if r["prompt_id"] in known else None
        if aid:
            con.execute("UPDATE answers SET picks=picks+? WHERE id=?", (r["n"], aid))
        else:
            lost += r["n"]
    for r in misses:
        if r["prompt_id"] in known:
            con.execute("INSERT OR REPLACE INTO misses(question_id, norm, input, count) VALUES (?,?,?,?)",
                        (r["prompt_id"], r["norm"], r["input"], r["n"]))
    con.commit()
    print(f"Pulled {sum(r['n'] for r in players)} finished turns over {len(players)} questions, "
          f"{sum(r['n'] for r in picks)} correct answers, {len(misses)} distinct wrong answers"
          + (f" ({lost} picks of answers no longer in the database were skipped)" if lost else ""))
    print("Run `rarity` and `export` to use them; `misses <id>` lists wrong answers worth adding.")


def cmd_misses(args):
    con = db()
    qid = args[0]
    taken = {r[0] for r in con.execute("""SELECT norm FROM answers WHERE question_id=?
                                          UNION SELECT s.norm FROM aliases s JOIN answers a ON a.id=s.answer_id
                                          WHERE a.question_id=? AND s.status='active'""", (qid, qid))}
    rows = [r for r in con.execute("SELECT * FROM misses WHERE question_id=? ORDER BY count DESC, input", (qid,))
            if r["norm"] not in taken]
    for r in rows[:int(args[1]) if len(args) > 1 else 40]:
        print(f"{r['count']:6}  {r['input']}")
    if not rows:
        print("No wrong answers recorded (run `plays` first).")


# ---------------------------------------------------------------- export

def cmd_export(args):
    con = db()
    qs = con.execute("SELECT * FROM questions WHERE active=1 ORDER BY rowid").fetchall()
    out = []
    for q in qs:
        answers = con.execute("""SELECT * FROM answers WHERE question_id=? AND status='active' AND tier IS NOT NULL
                                 ORDER BY COALESCE(views, -1) DESC, name""", (q["id"],)).fetchall()
        # An alias that two answers share is ambiguous: drop it from both.
        owners = {}
        for a in answers:
            owners.setdefault(a["norm"], set()).add(a["id"])
            for s in con.execute("SELECT norm FROM aliases WHERE answer_id=? AND status='active'", (a["id"],)):
                owners.setdefault(s["norm"], set()).add(a["id"])
        names = {a["norm"] for a in answers}
        by_tier = {t: [] for t in TIERS}
        for a in answers:
            seen, parts = {a["norm"]}, [a["name"]]
            for s in con.execute("SELECT alias, norm FROM aliases WHERE answer_id=? AND status='active' ORDER BY origin DESC, alias",
                                 (a["id"],)):
                if s["norm"] in seen or len(owners[s["norm"]]) > 1 or (s["norm"] in names and s["norm"] != a["norm"]):
                    continue
                seen.add(s["norm"])
                parts.append(s["alias"])
            by_tier[a["tier"]].append("|".join(parts))
        out.append({"id": q["id"], "category": q["category"], "text": q["text"], "answers": by_tier})
    # Server-only (bundled into the Worker, never served). Generated: change the
    # database (add/reject/tier) and export again rather than editing it.
    # Tiers: C Common, U Uncommon, R Rare, E Epic, L Legendary. Answers: "Name|alias|alias".
    with open(BANK_JSON, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write("\n")
    total = sum(len(v) for q in out for v in q["answers"].values())
    print(f"Exported {len(out)} questions, {total} answers -> {BANK_JSON}")
    print("Deploy (npm run deploy) to put them live.")


# ---------------------------------------------------------------- inspect & edit

def cmd_report(args):
    con = db()
    print(f"{'question':28} {'source':14} " + " ".join(f"{t:>4}" for t in TIERS) + "  total")
    for qid in question_ids(con, args):
        counts = dict(con.execute("""SELECT tier, COUNT(*) FROM answers WHERE question_id=? AND status='active'
                                     GROUP BY tier""", (qid,)).fetchall())
        spec = spec_for(con, qid)
        src = spec["kind"] + ("+views" if spec["rarity"] == "pageviews" else "")
        print(f"{qid:28} {src:14} " + " ".join(f"{counts.get(t, 0):4}" for t in TIERS) + f"  {sum(counts.values()):5}")


def cmd_show(args):
    con = db()
    row = con.execute("SELECT players FROM plays WHERE question_id=?", (args[0],)).fetchone()
    print(f"{row['players'] if row else 0} players have finished this question.")
    print(f"{'tier':4} {'source':9} {'views':>9} {'picks':>6}  answer")
    for a in con.execute("""SELECT * FROM answers WHERE question_id=? ORDER BY status, picks DESC, COALESCE(views,-1) DESC, name""", (args[0],)):
        flag = "" if a["status"] == "active" else "  [rejected]"
        print(f"{a['tier'] or '-':4} {a['tier_source']:9} {a['views'] if a['views'] is not None else '':>9} {a['picks']:>6}  {a['name']}{flag}")


def cmd_add(args):
    qid, name, *aliases = args
    con = db()
    con.execute("""INSERT INTO answers(question_id, name, norm, origin, tier, hand_tier, tier_source) VALUES (?,?,?,?,?,?, 'hand')
                   ON CONFLICT(question_id, norm) DO UPDATE SET status='active'""", (qid, name, norm(name), "manual", "R", "R"))
    aid = find(con, qid, name)["id"]
    for a in aliases:
        add_alias(con, aid, a, "manual")
    con.commit()
    print(f"Added '{name}' to {qid} (tier R until rated or set with `tier`)")


def cmd_status(args, status):
    con = db()
    a = find(con, args[0], args[1])
    con.execute("UPDATE answers SET status=? WHERE id=?", (status, a["id"]))
    con.commit()
    print(f"{a['name']}: {status}")


def cmd_unalias(args):
    """unalias <id> <answer> <alias...>: stop accepting these aliases for that answer."""
    if len(args) < 3:
        sys.exit("usage: unalias <id> <answer> <alias> [alias...]")
    con = db()
    a = find(con, args[0], args[1])
    for alias in args[2:]:
        n = norm(alias)
        hit = con.execute("UPDATE aliases SET status='rejected' WHERE answer_id=? AND norm=?", (a["id"], n)).rowcount
        if not hit:  # not there yet: block it so a later collect can't add it
            con.execute("INSERT INTO aliases(answer_id, alias, norm, origin, status) VALUES (?,?,?,'manual','rejected')",
                        (a["id"], alias, n))
        print(f"{a['name']}: no longer accepts '{alias}'")
    con.commit()
    print("Run `export` to update worker/bank.json.")


def cmd_clean_aliases(args):
    """Reject every collected alias that alias_ok() would refuse today (hand-typed ones are kept)."""
    dry = "--dry" in args
    con = db()
    rows = con.execute("""SELECT s.rowid AS rid, a.question_id, a.name, s.alias FROM aliases s JOIN answers a ON a.id=s.answer_id
                          WHERE s.status='active' AND s.origin NOT IN ('manual','seed')""").fetchall()
    bad = [r for r in rows if not alias_ok(r["name"], r["alias"])]
    for r in bad:
        print(f"  {r['question_id']:24} {r['name'][:40]:40} x {r['alias']}")
        if not dry:
            con.execute("UPDATE aliases SET status='rejected' WHERE rowid=?", (r["rid"],))
    con.commit()
    print(f"{len(bad)} of {len(rows)} collected aliases {'would be' if dry else ''} rejected."
          + ("" if dry else " Run `export` to update worker/bank.json."))


def cmd_tier(args):
    qid, name, tier = args
    con = db()
    a = find(con, qid, name)
    if tier == "auto":
        if spec_for(con, qid)["rarity"] in ("pageviews", "mentions"):  # re-tiered by the next `rarity`
            con.execute("UPDATE answers SET tier_source='pageviews' WHERE id=?", (a["id"],))
        else:  # back to the hand tier (and play data, once there is enough)
            con.execute("UPDATE answers SET tier=COALESCE(hand_tier, tier), tier_source='hand' WHERE id=?", (a["id"],))
    elif tier in TIERS:
        con.execute("UPDATE answers SET tier=?, tier_source='locked' WHERE id=?", (tier, a["id"]))
    else:
        sys.exit("Tier must be one of C U R E L auto")
    con.commit()
    print(f"{a['name']}: {tier}")


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    cmd, args = sys.argv[1], sys.argv[2:]
    {"seed": cmd_seed, "collect": cmd_collect, "rarity": cmd_rarity, "export": cmd_export,
     "plays": cmd_plays, "misses": cmd_misses, "import": cmd_import, "find": cmd_find, "merge": cmd_merge,
     "report": cmd_report, "show": cmd_show, "add": cmd_add, "tier": cmd_tier,
     "reject": lambda a: cmd_status(a, "rejected"), "restore": lambda a: cmd_status(a, "active"),
     "unalias": cmd_unalias, "clean-aliases": cmd_clean_aliases,
     }.get(cmd, lambda a: sys.exit(__doc__))(args)


if __name__ == "__main__":
    main()
