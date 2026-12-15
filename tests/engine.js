// Answer-matching tests: `node tests/engine.js`. Plain Node, no dependencies.
// Exits non-zero on failure. Also run by tests/check.js.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const E = require(path.join(__dirname, "../public/js/engine.js"));

let passed = 0, failed = 0;
const warnings = [];
function ok(cond, label) {
  if (cond) passed++;
  else { failed++; console.log("FAIL", label); }
}

/* ---------- table of cases on hand-made questions ---------- */

const Q = (text, answers) => ({ id: "t", text, answers });
const C = list => ({ C: list });

const prompts = {
  ff: Q("Name a numbered main-series Final Fantasy game",
    C(["Final Fantasy VII", "Final Fantasy X", "Final Fantasy VI", "Final Fantasy (1987)", "Final Fantasy XIV", "Final Fantasy II"])),
  mm: Q("Name a Capcom game", C(["Mega Man X", "Mega Man 2", "Mega Man 10", "Street Fighter II", "Street Fighter V", "Street Fighter 6", "Street Fighter X Tekken"])),
  mmOnly: Q("Name a Capcom game", C(["Mega Man X", "Mega Man 2"])),
  civ: Q("Name a strategy game", C(["Civilization IV", "Civilization V", "Civilization VI"])),
  pokeXY: Q("Name a Pokémon game", C(["Pokémon X", "Pokémon Y", "Pokémon Red"])),
  halo: Q("Name a game in the Halo series", C(["Halo 2", "Halo 3", "Halo 3: ODST", "Halo: Reach", "Halo Wars", "Halo Wars 2", "Halo Infinite"])),
  xbox: Q("Name an Xbox exclusive", C(["Halo 3: ODST", "Halo: Reach", "Sekiro: Shadows Die Twice", "Gears of War"])),
  zelda: Q("Name a main-series Legend of Zelda game",
    C(["Ocarina of Time|oot", "Majora's Mask", "Breath of the Wild|botw", "The Legend of Zelda (1986)|the legend of zelda",
       "Zelda II: The Adventure of Link", "The Wind Waker", "A Link Between Worlds"])),
  nintendo: Q("Name a Nintendo game", C(["The Legend of Zelda", "The Legend of Zelda: Breath of the Wild", "The Legend of Zelda: Ocarina of Time", "A Hat in Time"])),
  re: Q("Name a Resident Evil game", C(["Resident Evil 4", "Resident Evil 2|バイオハザード2", "Resident Evil Village", "Resident Evil 3: Nemesis"])),
  diablo: Q("Name a Blizzard game", C(["Diablo II", "Diablo II: Resurrected", "Warcraft III: Reforged"])),
  amp: Q("Name a platformer", C(["Ratchet & Clank", "Mario + Rabbids Kingdom Battle", "Banjo-Kazooie", "Sonic & Knuckles"])),
  intl: Q("Name a European game", C(["Pokémon Mini", "Wiedźmin", "Łowcy Smoków", "Half-Life 2|HL²", "Ørnen"])),
  starters: Q("Name a starter Pokémon", C(["Charmander", "Charmeleon", "Mudkip", "Pikachu", "Ryu"])),
  tie: Q("Name a word", C(["Reach", "Beach"])),
  hw: Q("Name a Nintendo console", C(["Nintendo 3DS|3ds", "Nintendo 2DS|2ds", "Nintendo 64|n64"])),
  sub: Q("Name a game", C(["Alpha: Dark Moon", "Beta: Dark Moon", "Batman: Arkham City", "Batman: Arkham Asylum", "Call of Duty: Black Ops II", "Call of Duty: Mobile"])),
  metroid: Q("Name a Metroid game", C(["Metroid (1986)", "Metroid Prime", "Metroid Prime 2: Echoes"]))
};
const compiled = Object.fromEntries(Object.entries(prompts).map(([k, p]) => [k, E.compile(p)]));

// [question, guess, expected answer name or null]
const cases = [
  // roman <-> arabic <-> words, answer side knows its own numbers
  ["ff", "Final Fantasy 7", "Final Fantasy VII"],
  ["ff", "final fantasy vii", "Final Fantasy VII"],
  ["ff", "Final Fantasy Seven", "Final Fantasy VII"],
  ["ff", "final fantasy 10", "Final Fantasy X"],
  ["ff", "final fantasy x", "Final Fantasy X"],
  ["ff", "final fantasy 14", "Final Fantasy XIV"],
  ["ff", "final fantasy 2", "Final Fantasy II"],
  ["ff", "final fantasy", "Final Fantasy (1987)"],
  ["ff", "final fantasy 1987", "Final Fantasy (1987)"],
  ["ff", "final fantasy 8", null],
  ["ff", "final fantasy viii", null],
  ["ff", "final fantasy 17", null],
  ["ff", "final fantsy 7", "Final Fantasy VII"],
  ["ff", "final fantasy 6", "Final Fantasy VI"],
  ["mm", "mega man x", "Mega Man X"],
  ["mm", "mega man 10", "Mega Man 10"],
  ["mm", "mega man ii", "Mega Man 2"],
  ["mmOnly", "mega man 10", null],
  ["mmOnly", "megaman x", "Mega Man X"],
  ["mm", "street fighter 2", "Street Fighter II"],
  ["mm", "street fighter two", "Street Fighter II"],
  ["mm", "street fighter 5", "Street Fighter V"],
  ["mm", "street fighter vi", "Street Fighter 6"],
  ["mm", "street fighter 10", null],
  ["mm", "street fighter iv", null],
  ["mm", "street fighter x tekken", "Street Fighter X Tekken"],
  ["mm", "street fighter 10 tekken", null],
  ["civ", "civilization 5", "Civilization V"],
  ["civ", "civilization 4", "Civilization IV"],
  ["civ", "civilization 7", null],
  ["pokeXY", "pokemon x", "Pokémon X"],
  ["pokeXY", "pokemon 10", null],
  ["pokeXY", "pokemon z", null],
  // halo: numbers exact, series name alone never matches
  ["halo", "halo 2", "Halo 2"],
  ["halo", "Halo II", "Halo 2"],
  ["halo", "halo two", "Halo 2"],
  ["halo", "halo 3", "Halo 3"],
  ["halo", "halo 4", null],
  ["halo", "halo", null],
  ["halo", "reach", "Halo: Reach"],
  ["halo", "halo reach", "Halo: Reach"],
  ["halo", "odst", "Halo 3: ODST"],
  ["halo", "halo 3 odst", "Halo 3: ODST"],
  ["halo", "halo wars 2", "Halo Wars 2"],
  ["halo", "halo war 2", "Halo Wars 2"],
  ["halo", "halo wars 3", null],
  ["halo", "halo wars ii", "Halo Wars 2"],
  ["xbox", "halo 3", null],             // ODST is not Halo 3
  ["xbox", "sekiro", "Sekiro: Shadows Die Twice"],
  ["xbox", "shadows die twice", "Sekiro: Shadows Die Twice"],
  // zelda: subtitles, series prefix, leading The / A, possessives
  ["zelda", "breath of the wild", "Breath of the Wild"],
  ["zelda", "Legend of Zelda: Breath of the Wild", "Breath of the Wild"],
  ["zelda", "The Legend of Zelda Breath of the Wild", "Breath of the Wild"],
  ["zelda", "zelda ocarina of time", "Ocarina of Time"],
  ["zelda", "the legend of zelda", "The Legend of Zelda (1986)"],
  ["zelda", "legend of zelda", "The Legend of Zelda (1986)"],
  ["zelda", "zelda", null],
  ["zelda", "adventure of link", "Zelda II: The Adventure of Link"],
  ["zelda", "the adventure of link", "Zelda II: The Adventure of Link"],
  ["zelda", "zelda 2", "Zelda II: The Adventure of Link"],
  ["zelda", "zelda ii adventure of link", "Zelda II: The Adventure of Link"],
  ["zelda", "majoras mask", "Majora's Mask"],
  ["zelda", "Majora’s Mask", "Majora's Mask"],
  ["zelda", "majora mask", "Majora's Mask"],
  ["zelda", "wind waker", "The Wind Waker"],
  ["zelda", "link between worlds", "A Link Between Worlds"],
  ["zelda", "Ocarina of TIme", "Ocarina of Time"],
  ["zelda", "ocarina of tmie", "Ocarina of Time"],
  ["nintendo", "legend of zelda", "The Legend of Zelda"],
  ["nintendo", "breath of the wild", "The Legend of Zelda: Breath of the Wild"],
  ["nintendo", "the legend of zelda: ocarina of time", "The Legend of Zelda: Ocarina of Time"],
  ["nintendo", "hat in time", "A Hat in Time"],
  // resident evil
  ["re", "resident evil iv", "Resident Evil 4"],
  ["re", "resident evil four", "Resident Evil 4"],
  ["re", "resident evl 4", "Resident Evil 4"],
  ["re", "resident evil 5", null],
  ["re", "resident evl 5", null],
  ["re", "2", null],                     // foreign-script alias must not become "2"
  ["re", "nemesis", "Resident Evil 3: Nemesis"],
  ["re", "resident evil 3", "Resident Evil 3: Nemesis"],
  ["re", "village", null],              // not a subtitle; no alias given
  // editions
  ["diablo", "diablo ii", "Diablo II"],
  ["diablo", "diablo 2", "Diablo II"],
  ["diablo", "diablo iii", null],
  ["diablo", "diablo 3", null],
  ["diablo", "resurrected", null],
  ["diablo", "diablo 2 resurrected", "Diablo II: Resurrected"],
  ["diablo", "reforged", null],
  ["diablo", "warcraft iii", null],
  ["diablo", "warcraft 3 reforged", "Warcraft III: Reforged"],
  // & + and hyphens
  ["amp", "ratchet and clank", "Ratchet & Clank"],
  ["amp", "Ratchet & Clank", "Ratchet & Clank"],
  ["amp", "ratchet clank", "Ratchet & Clank"],
  ["amp", "mario plus rabbids kingdom battle", "Mario + Rabbids Kingdom Battle"],
  ["amp", "mario + rabbids kingdom battle", "Mario + Rabbids Kingdom Battle"],
  ["amp", "mario rabbids kingdom battle", "Mario + Rabbids Kingdom Battle"],
  ["amp", "banjo kazooie", "Banjo-Kazooie"],
  ["amp", "banjokazooie", "Banjo-Kazooie"],
  ["amp", "sonic and knuckles", "Sonic & Knuckles"],
  // accents and letters NFD can't split
  ["intl", "pokemon mini", "Pokémon Mini"],
  ["intl", "POKÉMON MINI", "Pokémon Mini"],
  ["intl", "wiedzmin", "Wiedźmin"],
  ["intl", "lowcy smokow", "Łowcy Smoków"],
  ["intl", "hl2", "Half-Life 2"],
  ["intl", "ornen", "Ørnen"],
  // typos
  ["starters", "charmandr", "Charmander"],
  ["starters", "charmeleon", "Charmeleon"],
  ["starters", "mudkpi", "Mudkip"],     // transposition = 1 edit
  ["starters", "mudkop", "Mudkip"],
  ["starters", "mdkpi", null],          // 2 edits on a 6-letter answer
  ["starters", "pikachuu", "Pikachu"],
  ["starters", "ryo", null],            // no typos under 5 letters
  ["starters", "ryu", "Ryu"],
  ["starters", "", null],
  ["starters", "   ", null],
  ["tie", "beach", "Beach"],            // exact beats a typo of another answer
  ["tie", "reach", "Reach"],
  ["tie", "peach", null],               // equally close to both: reject
  // numbers in hardware names
  ["hw", "3ds", "Nintendo 3DS"],
  ["hw", "2ds", "Nintendo 2DS"],
  ["hw", "4ds", null],
  ["hw", "nintendo 46", null],
  ["hw", "nintendo 64", "Nintendo 64"],
  ["hw", "nintendo 3ds", "Nintendo 3DS"],
  ["hw", "nintendo 4ds", null],
  // subtitle uniqueness
  ["sub", "dark moon", null],
  ["sub", "alpha", "Alpha: Dark Moon"],
  ["sub", "alpha dark moon", "Alpha: Dark Moon"],
  ["sub", "batman", null],
  ["sub", "arkham city", "Batman: Arkham City"],
  ["sub", "arkam city", "Batman: Arkham City"],
  ["sub", "black ops 2", "Call of Duty: Black Ops II"],
  ["sub", "black ops two", "Call of Duty: Black Ops II"],
  ["sub", "black ops 3", null],
  ["sub", "mobile", null],
  ["metroid", "metroid", "Metroid (1986)"],
  ["metroid", "metroid prime 2", "Metroid Prime 2: Echoes"],
  ["metroid", "echoes", "Metroid Prime 2: Echoes"],
  ["metroid", "metroid prime 3", null],
  ["metroid", "metroid prime", "Metroid Prime"]
];

for (const [q, guess, want] of cases) {
  const got = E.match(prompts[q], guess, compiled[q]);
  ok((got ? got.name : null) === want, `${q}: ${JSON.stringify(guess)} -> ${got ? got.name : null}, want ${want}`);
  // the uncompiled path must agree
  const got2 = E.match(prompts[q], guess);
  ok((got2 ? got2.name : null) === want, `${q} (uncompiled): ${JSON.stringify(guess)}`);
}

// API shape and legacy normalize (kept equal to norm() in tools/lootdb.py)
ok(E.normalize("The Legend of Zelda") === "legendofzelda", "normalize strips leading The");
ok(E.normalize("Pokémon & Co.") === "pokemonandco", "normalize accents and &");
ok(E.normalize("Chun-Li") === "chunli", "normalize hyphen");
for (const fn of ["compile", "match", "normalize", "dayNumber", "promptsForDay", "randomPrompts", "showcase", "score", "maxScore", "shareText"])
  ok(typeof E[fn] === "function", `export ${fn}`);
ok(Array.isArray(E.TIER_ORDER) && E.SECONDS_PER_PROMPT > 0, "constants exported");
{
  const es = E.compile(prompts.halo);
  ok(es.every(e => typeof e.name === "string" && E.TIER_ORDER.includes(e.tier) && e.keys instanceof Set), "compile entry shape");
  ok(JSON.stringify(es).length > 0, "compiled entries serialise");
}

/* ---------- properties over the real bank ---------- */

const bankPath = path.join(__dirname, "../worker/bank.json");
let bankStats = "";
if (fs.existsSync(bankPath)) {
  const bank = JSON.parse(fs.readFileSync(bankPath, "utf8"));
  let checks = 0, ms = 0;
  for (const p of bank) {
    const t0 = Date.now();
    const es = E.compile(p);
    ms += Date.now() - t0;
    // explicit keys per entry, from the raw data
    const own = new Map(); // entry -> Set(keys)
    const ownerOf = new Map(); // key -> [entry names]
    let i = 0;
    for (const tier of E.TIER_ORDER) for (const raw of p.answers[tier] || []) {
      const e = es[i++];
      const strs = raw.split("|");
      const set = new Set(strs.map(E.matchKey).filter(Boolean));
      own.set(e, set);
      for (const k of set) { const l = ownerOf.get(k) || []; if (!l.includes(e.name)) l.push(e.name); ownerOf.set(k, l); }
    }
    for (const [k, names] of ownerOf) if (names.length > 1) warnings.push(`${p.id}: "${k}" is listed under ${names.map(n => JSON.stringify(n)).join(" and ")}`);

    for (const e of es) {
      const raws = p.answers[e.tier].find(r => r.split("|")[0] === e.name).split("|");
      // the canonical name always matches its own answer
      const m = E.match(p, e.name, es);
      checks++; ok(m === e, `${p.id}: name "${e.name}" matched ${m && m.name}`);
      // every alias matches its own answer, unless the data lists it under two answers
      for (const a of raws.slice(1)) {
        const k = E.matchKey(a);
        if (!k) continue;
        const r = E.explain(p, a, es);
        const contested = (ownerOf.get(k) || []).length > 1;
        if (r && r.entry !== e && r.distance === 0 && contested) continue;
        checks++;
        if (!E.matchKey(a).match(/[a-z0-9]/) || (r && r.entry === e)) { ok(true); continue; }
        // non-latin aliases are dropped on purpose
        if (/[^\x00-\x7f]/.test(a.normalize("NFKD").replace(/[̀-ͯ]/g, "")) && !r) { ok(true); continue; }
        ok(false, `${p.id}: alias "${a}" of "${e.name}" matched ${r && r.entry.name}`);
      }
      // derived keys never collide with another answer's own name or alias
      for (const k of e.keys) {
        if (own.get(e).has(k)) continue;
        const others = (ownerOf.get(k) || []).filter(n => n !== e.name);
        checks++; ok(!others.length, `${p.id}: derived "${k}" of "${e.name}" collides with ${others.join(", ")}`);
      }
      // numbers never cross-match: bump each number in the name and see the guess
      // never lands on this answer by a typo (only by an exact listed/derived form)
      const nums = e.name.match(/\d+/g) || [];
      for (const n of nums) {
        for (const d of [1, -1]) {
          const v = parseInt(n, 10) + d;
          if (v < 0) continue;
          const guess = e.name.replace(n, String(v));
          const r = E.explain(p, guess, es);
          checks++;
          ok(!r || r.distance === 0, `${p.id}: "${guess}" typo-matched ${r && r.entry.name}`);
        }
      }
      // a one-letter typo of an answer never typo-matches a *different* answer
      const letters = e.name.replace(/[^A-Za-z]/g, "");
      if (letters.length >= 6) {
        const mid = Math.floor(e.name.length / 2);
        let j = mid; while (j < e.name.length - 1 && !/[a-z]/i.test(e.name[j] + e.name[j + 1])) j++;
        const typo = e.name.slice(0, j) + e.name[j + 1] + e.name[j] + e.name.slice(j + 2);
        const r = E.explain(p, typo, es);
        checks++;
        ok(!r || r.entry === e || r.distance === 0, `${p.id}: typo "${typo}" of "${e.name}" matched ${r && r.entry.name}`);
      }
    }
    // keys are unique across answers
    const seen = new Map();
    for (const e of es) for (const k of e.keys) {
      checks++; ok(!seen.has(k) || seen.get(k) === e, `${p.id}: key "${k}" on both "${seen.get(k) && seen.get(k).name}" and "${e.name}"`);
      seen.set(k, e);
    }
  }
  // speed: worst question, a batch of misses (the slow path)
  const big = bank.reduce((a, b) => (E.compile(a).index.size >= E.compile(b).index.size ? a : b));
  const bigC = E.compile(big);
  const t1 = Date.now();
  for (let k = 0; k < 500; k++) E.match(big, "qwzx not a real game title " + (k % 7), bigC);
  const missMs = (Date.now() - t1) / 500;
  ok(missMs < 5, `fuzzy miss on ${big.id} takes ${missMs.toFixed(2)} ms`);
  bankStats = `bank: ${bank.length} questions, ${checks} property checks, compile ${ms} ms total, ` +
    `worst miss ${missMs.toFixed(2)} ms (${big.id}, ${bigC.index.size} keys)`;
}

if (warnings.length) {
  console.log(`data warnings (${warnings.length}): the same alias listed under two answers; the more common tier wins`);
  for (const w of warnings.slice(0, 40)) console.log("  warn", w);
  if (warnings.length > 40) console.log(`  ... ${warnings.length - 40} more`);
}
console.log(`engine tests: ${passed} passed, ${failed} failed${bankStats ? "; " + bankStats : ""}`);
assert.strictEqual(failed, 0, `${failed} engine test(s) failed`);
