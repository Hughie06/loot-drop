/*
 * Loot Drop engine: pure logic, no DOM. Works in the browser (window.LootEngine)
 * and in Node (module.exports) so it can be tested.
 */
(function (root) {
  const TIERS = {
    C: { key: "C", name: "Common", points: 10, emoji: "⬜" },
    U: { key: "U", name: "Uncommon", points: 25, emoji: "🟩" },
    R: { key: "R", name: "Rare", points: 45, emoji: "🟦" },
    E: { key: "E", name: "Epic", points: 70, emoji: "🟪" },
    L: { key: "L", name: "Legendary", points: 100, emoji: "🟧" }
  };
  const TIER_ORDER = ["C", "U", "R", "E", "L"];
  const MISS_EMOJI = "⬛";
  const PROMPTS_PER_DAY = 7;
  const SECONDS_PER_PROMPT = 25;
  // Day #1 of the daily puzzle. Changing this renumbers every puzzle.
  const LAUNCH = { y: 2026, m: 12, d: 12 };

  /* ---------- text matching ----------
   *
   * Every answer string (name or alias) and every guess is folded the same way:
   * accents dropped, case ignored, "&" -> "and", "+" -> "plus", apostrophes and
   * dots removed, everything else that is not a letter or digit splits words,
   * a leading "The" is dropped, then the words are glued together. "Pokémon",
   * "pokemon", "Chun-Li", "chun li" and "Majora's Mask"/"majoras mask" all agree.
   *
   * On top of the answers' own names and aliases, compile() derives extra forms
   * of each answer (numeral spellings, subtitle-only, without the parenthetical
   * year, ...). A derived form is only kept when no other answer in the question
   * has it as a name/alias or also derives it, so it can never steal another answer.
   *
   * Matching: an exact (folded) hit always wins. Otherwise a small typo is
   * allowed (Damerau-Levenshtein; 0 edits under 5 letters, 1 up to 8, 2 beyond),
   * but only against forms with exactly the same numbers in them, and only when
   * one answer is strictly closest: ties are rejected.
   */

  /** Legacy key form. Kept byte-for-byte equal to norm() in tools/lootdb.py; used for logging. */
  function normalize(s) {
    return String(s)
      .normalize("NFD").replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/^\s*the\s+/, "")
      .replace(/[^a-z0-9]/g, "");
  }

  // Letters that NFKD does not split into "base + accent".
  const TRANSLIT = { "ł": "l", "ø": "o", "æ": "ae", "œ": "oe", "ß": "ss", "đ": "d", "ð": "d", "þ": "th", "ı": "i", "ħ": "h", "ŀ": "l" };
  const NUM_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
  const WORD_NUM = Object.fromEntries(NUM_WORDS.map((w, i) => [w, i]));
  const ROMAN_RE = /^(x{0,3})(ix|iv|v?i{0,3})$/; // 1..39, letters i/v/x only (so "mix", "civ", "liv" are words)
  const ROMAN_VAL = { i: 1, v: 5, x: 10 };
  // Subtitles that name an edition, not a game: "Diablo II: Resurrected" is not "Diablo II".
  const EDITION_WORDS = new Set(("remastered remaster remake reforged resurrected classic hd definitive edition deluxe complete " +
    "ultimate anniversary collection redux reloaded directors cut goty game of the year vr online mobile portable pocket " +
    "forever source gold plus dx 3d legacy reborn enhanced special remixed royal golden trilogy bundle pack beta demo " +
    "and the a").split(" "));
  // One-word subtitles too generic to stand alone as an answer.
  const GENERIC_SUBS = new Set("returns origins zero legends heroes chronicles episode battle arena party world adventure adventures".split(" "));

  function romanValue(t) {
    if (!t || !ROMAN_RE.test(t)) return 0;
    let v = 0;
    for (let i = 0; i < t.length; i++) {
      const c = ROMAN_VAL[t[i]], n = ROMAN_VAL[t[i + 1]] || 0;
      v += c < n ? -c : c;
    }
    return v;
  }
  function toRoman(n) {
    let s = "";
    for (const [v, r] of [[10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]]) while (n >= v) { s += r; n -= v; }
    return s;
  }

  function fold(s) {
    return String(s)
      .normalize("NFKD").replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[łøæœßđðþıħŀ]/g, c => TRANSLIT[c])
      .replace(/&/g, " and ")
      .replace(/\+/g, " plus ")
      .replace(/['’‘ʼ`´.]/g, "");
  }
  function words(folded) { return folded.split(/[^a-z0-9]+/).filter(Boolean); }
  function keyOf(ws) { return (ws.length > 1 && ws[0] === "the" ? ws.slice(1) : ws).join(""); }

  /**
   * What a typo may not change: the numbers, in order and in place. Number words
   * and roman numerals (II..XXXIX) count as numbers; a word with digits in it
   * counts whole ("3d" is not "3", "vr2" is not "2"); a lone trailing letter
   * counts too ("Pokemon Y" is not "Pokemon Z", "Mega Man X" is not "Mega Man 10").
   */
  function sigOf(ws) {
    const out = [];
    ws.forEach((w, i) => {
      if (w in WORD_NUM) out.push(WORD_NUM[w]);
      else if (/\d/.test(w)) out.push(w.replace(/\d+/g, d => String(parseInt(d, 10))));
      else if (w.length > 1 && romanValue(w)) out.push(romanValue(w));
      else if (w.length === 1 && i === ws.length - 1 && i > 0) out.push("'" + w);
    });
    const skeleton = keyOf(ws).replace(/[a-z]+/g, "a");
    return out.join(",") + "#" + skeleton;
  }

  /** Folded words of each part of a raw string, split at ":" / " - " / brackets. */
  function segments(raw) {
    return String(raw).split(/\s*(?::|\s[-–—]+\s|[()[\]])\s*/).map(p => words(fold(p))).filter(ws => ws.length);
  }

  /**
   * Spellings of a raw answer string with its sequel numbers swapped between
   * digits, roman numerals and words: "Final Fantasy VII" -> "final fantasy 7",
   * "Halo 2" -> "halo ii"/"halo two". Never touches the first word, so "Vi" stays
   * a name. A lone I/V/X is only read as a number when it ends a title part and
   * another answer in the question uses roman sequel numbers after the same words
   * ("Final Fantasy X" -> 10 next to "Final Fantasy VII"; "Mega Man X" stays X).
   */
  function numeralVariants(raw, romanStems) {
    const segs = segments(raw);
    const slots = [];
    segs.forEach((ws, si) => ws.forEach((w, wi) => {
      if (si === 0 && wi === 0) return;
      let n = 0;
      if (/^\d+$/.test(w)) n = parseInt(w, 10);
      else if (w in WORD_NUM) n = WORD_NUM[w];
      else if (romanValue(w)) {
        if (w.length > 1) n = romanValue(w);
        else if (wi === ws.length - 1 && wi > 0 && romanStems.has(ws.slice(0, wi).join(" "))) n = romanValue(w);
      }
      if (n < 1 || n > 20) return;
      const forms = new Set([w, String(n), NUM_WORDS[n]]);
      if (toRoman(n).length > 1) forms.add(toRoman(n));
      slots.push({ si, wi, forms: [...forms].filter(f => f !== w) });
    }));
    const flat = segs.flat();
    if (!slots.length) return [];
    let combos = [segs.map(ws => ws.slice())];
    for (const s of slots) {
      const next = [];
      for (const c of combos) {
        next.push(c);
        for (const f of s.forms) { if (next.length >= 64) break; const d = c.map(ws => ws.slice()); d[s.si][s.wi] = f; next.push(d); }
      }
      combos = next.slice(0, 64);
    }
    return combos.slice(1).map(c => c.flat()).filter(ws => ws.join(" ") !== flat.join(" "));
  }

  /** Stems that take roman sequel numbers in this question: "final fantasy" from "Final Fantasy VII". */
  function romanStemsOf(strings) {
    const stems = new Set();
    for (const raw of strings) for (const ws of segments(raw)) {
      ws.forEach((w, i) => { if (i > 0 && w.length > 1 && romanValue(w)) stems.add(ws.slice(0, i).join(" ")); });
    }
    return stems;
  }

  /** Raw shorter forms of an answer's name: no "(year)", subtitle alone, no leading "A", ... */
  function shortForms(name, questionKey, seriesKeys) {
    const out = [];
    const base = name.replace(/\s*[([][^)\]]*[)\]]\s*/g, " ").trim();
    if (base && base !== name) out.push(base);
    const m = base.match(/^(.*?)\s*(?::|\s[-–—]+\s)\s*(.+)$/);
    if (m) {
      const main = m[1], sub = m[2];
      const subWords = words(fold(sub));
      const edition = subWords.every(w => EDITION_WORDS.has(w));
      if (!edition) {
        const subWs = subWords[0] === "the" || subWords[0] === "a" || subWords[0] === "an" ? subWords.slice(1) : subWords;
        // "Zelda II: The Adventure of Link" -> "Zelda II Adventure of Link"
        if (subWs.length !== subWords.length) out.push(main + " " + subWs.join(" "));
        // "Breath of the Wild" alone, if it is distinctive enough.
        const subKey = subWs.join("");
        if (subWs.length && /[a-z]/.test(subKey) && (subWs.length > 1 ? subKey.length >= 6 : subKey.length >= 4 && !GENERIC_SUBS.has(subKey))) out.push(subWs.join(" "));
        // "Sekiro" alone, unless it is the series the question is about, another
        // answer's name starts with it ("Halo" next to "Halo Wars"), or the subtitle
        // looks like a separate release ("Halo 3: ODST").
        const mainKey = keyOf(words(fold(main)));
        const acronymSub = subWords.length === 1 && subKey.length <= 4;
        if (mainKey.length >= 3 && !acronymSub && !questionKey.includes(mainKey) &&
            !seriesKeys.some(k => k !== mainKey && k.startsWith(mainKey))) out.push(main);
      }
    }
    for (const s of [base, ...out.slice()]) {
      if (/^(a|an)\s/i.test(s)) out.push(s.replace(/^(a|an)\s+/i, ""));      // "A Hat in Time" -> "Hat in Time"
      if (/['’]s\b/i.test(s)) out.push(s.replace(/['’]s\b/gi, ""));         // "Majora's Mask" -> "Majora Mask"
      if (/\s[&+]\s/.test(s)) out.push(s.replace(/\s[&+]\s/g, " "));        // "Ratchet & Clank" -> "Ratchet Clank"
    }
    return out;
  }

  // Aliases written in another script fold to nothing useful ("バイオハザード4" -> "4").
  function foreign(raw) {
    const rest = String(raw).normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[łøæœßđðþıħŀŁØÆŒĐÐÞĦĿ]/g, "");
    return /[^\x00-\x7f]/.test(rest) && /\p{L}/u.test(rest.replace(/[\x00-\x7f]/g, ""));
  }

  /**
   * Turn a prompt's answer lists into [{name, tier, keys}], one per answer, in
   * tier order. keys holds every accepted folded form (own + derived). The array
   * also carries a lookup index used by match(); compile once per prompt and reuse.
   */
  function compile(prompt) {
    const entries = [];
    for (const tier of TIER_ORDER) {
      for (const raw of prompt.answers[tier] || []) {
        const [name, ...aliases] = raw.split("|");
        entries.push({ name, tier, keys: new Set(), aliases: aliases.filter(a => a.trim() && !foreign(a)) });
      }
    }
    const allStrings = entries.flatMap(e => [e.name, ...e.aliases]);
    const romanStems = romanStemsOf(allStrings);
    const questionKey = keyOf(words(fold(prompt.text || "")));

    // Own names and aliases. On a clash, an answer's own name beats someone else's alias,
    // otherwise the more common tier (listed first) wins.
    const exact = new Map(); // key -> {e, sig, rank}
    const put = (k, e, sig, rank) => {
      if (!k) return;
      const cur = exact.get(k);
      if (!cur || rank < cur.rank) exact.set(k, { e, sig, rank });
    };
    for (const e of entries) {
      const ws = words(fold(e.name));
      put(keyOf(ws), e, sigOf(ws), 0);
      for (const a of e.aliases) { const aw = words(fold(a)); put(keyOf(aw), e, sigOf(aw), 1); }
    }

    // Derived forms: kept only if exactly one answer derives them and nobody owns them.
    const seriesKeys = entries.map(e => keyOf(words(fold(e.name))));
    const derived = new Map(); // key -> {e, sig} or null when contested
    for (const e of entries) {
      const raws = shortForms(e.name, questionKey, seriesKeys.filter((k, i) => entries[i] !== e));
      const forms = [];
      for (const r of [e.name, ...e.aliases, ...raws]) {
        if (r !== e.name && !e.aliases.includes(r)) forms.push(words(fold(r)));
        for (const v of numeralVariants(r, romanStems)) forms.push(v);
      }
      for (const ws of forms) {
        const k = keyOf(ws);
        if (!k || (exact.has(k))) continue;
        const cur = derived.get(k);
        if (cur === undefined) derived.set(k, { e, sig: sigOf(ws) });
        else if (cur && cur.e !== e) derived.set(k, null);
      }
    }

    const index = new Map();
    for (const [k, v] of exact) index.set(k, v);
    for (const [k, v] of derived) if (v) index.set(k, v);
    for (const [k, v] of index) v.e.keys.add(k);
    for (const e of entries) delete e.aliases;
    const fuzzy = [...index].filter(([k]) => k.length >= 5).map(([k, v]) => ({ k, sig: v.sig, e: v.e }));
    Object.defineProperty(entries, "index", { value: index });
    Object.defineProperty(entries, "fuzzy", { value: fuzzy });
    Object.defineProperty(entries, "questionKey", { value: questionKey });
    return entries;
  }

  /** Damerau-Levenshtein (optimal string alignment), giving up once past max. */
  function dist(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    let pp = null, prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      let best = i;
      for (let j = 1; j <= b.length; j++) {
        let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (pp && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, pp[j - 2] + 1);
        cur[j] = d;
        if (d < best) best = d;
      }
      if (best > max) return max + 1;
      pp = prev; prev = cur;
    }
    return prev[b.length];
  }

  // Typos allowed: none under 5 letters, 1 up to 8, 2 beyond (by the shorter of guess and answer).
  // Numbers must match exactly, so "Halo 2" never matches "Halo 3" and "Diablo III" never "Diablo II".
  function typoBudget(len) { return len < 5 ? 0 : len <= 8 ? 1 : 2; }

  /** How a guess matched: {entry, key, distance} (distance 0 = exact), or null. */
  function explain(prompt, input, compiled) {
    const entries = compiled && compiled.index ? compiled : compile(prompt);
    const ws = words(fold(input));
    const q = keyOf(ws);
    if (!q) return null;
    const hit = entries.index.get(q);
    if (hit) return { entry: hit.e, key: q, distance: 0 };
    // "Legend of Zelda Breath of the Wild" in a Zelda question whose answer is "Breath of the Wild":
    // drop leading words that the question itself names, if the rest is an exact answer.
    const gw = ws.length > 1 && ws[0] === "the" ? ws.slice(1) : ws;
    for (let i = 1; i < gw.length; i++) {
      const pre = gw.slice(0, i).join(""), rest = keyOf(gw.slice(i));
      if (!entries.questionKey.includes(pre)) break;
      if (pre.length < 4) continue;
      const h = rest.length >= 3 && entries.index.get(rest);
      if (h) return { entry: h.e, key: rest, distance: 0 };
    }
    if (q.length < 5) return null;
    const sig = sigOf(ws);
    let best = null, bestD = Infinity, tie = false;
    for (const f of entries.fuzzy) {
      if (f.sig !== sig) continue;
      const budget = typoBudget(Math.min(q.length, f.k.length));
      if (!budget || Math.abs(f.k.length - q.length) > Math.min(budget, bestD)) continue;
      const d = dist(q, f.k, Math.min(budget, bestD));
      if (d > budget) continue;
      if (d < bestD) { best = f; bestD = d; tie = false; }
      else if (d === bestD && f.e !== best.e) tie = true;
    }
    return best && !tie ? { entry: best.e, key: best.k, distance: bestD } : null;
  }

  /** Returns the matching entry or null. Exact matches win over typo matches; ambiguous typos are rejected. */
  function match(prompt, input, compiled) {
    const r = explain(prompt, input, compiled);
    return r ? r.entry : null;
  }

  /** The folded key a string is matched by (for tests and tools). */
  function matchKey(s) { return keyOf(words(fold(s))); }

  /* ---------- daily selection ---------- */

  function dayNumber(date) {
    const today = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    const launch = Date.UTC(LAUNCH.y, LAUNCH.m - 1, LAUNCH.d);
    return Math.floor((today - launch) / 86400000) + 1;
  }

  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffle(list, seed) {
    const out = list.slice();
    const r = rng(seed);
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  /**
   * Prompts for puzzle #n. The bank is shuffled once per "cycle"
   * (as many days as the bank can fill), so nothing repeats within a cycle.
   */
  function promptsForDay(bank, n) {
    const perCycle = Math.max(1, Math.floor(bank.length / PROMPTS_PER_DAY));
    const idx = Math.max(0, n - 1);
    const cycle = Math.floor(idx / perCycle);
    const slot = idx % perCycle;
    const order = shuffle(bank.slice().sort((a, b) => (a.id < b.id ? -1 : 1)), 9173 + cycle * 7919);
    return order.slice(slot * PROMPTS_PER_DAY, slot * PROMPTS_PER_DAY + PROMPTS_PER_DAY);
  }

  function randomPrompts(bank) {
    return shuffle(bank, Math.floor(Math.random() * 1e9)).slice(0, PROMPTS_PER_DAY);
  }

  /** One rarest answer to reveal after a prompt, picked the same way for everyone. */
  function showcase(prompt, seed) {
    for (const tier of ["L", "E", "R"]) {
      const list = prompt.answers[tier] || [];
      if (list.length) return { name: list[Math.floor(rng(seed)() * list.length)].split("|")[0], tier };
    }
    return null;
  }

  /* ---------- scoring & sharing ---------- */

  function score(results) {
    return results.reduce((sum, r) => sum + (r && r.tier ? TIERS[r.tier].points : 0), 0);
  }

  function maxScore() { return PROMPTS_PER_DAY * TIERS.L.points; }

  function shareText(n, results) {
    const row = results.map(r => (r && r.tier ? TIERS[r.tier].emoji : MISS_EMOJI)).join("");
    return `Loot Drop #${n}\n${row}\n${score(results)} / ${maxScore()} gold`;
  }

  const api = { TIERS, TIER_ORDER, PROMPTS_PER_DAY, SECONDS_PER_PROMPT, normalize, matchKey, compile, match, explain, dayNumber, promptsForDay, randomPrompts, showcase, score, maxScore, shareText };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.LootEngine = api;
})(typeof window !== "undefined" ? window : globalThis);
