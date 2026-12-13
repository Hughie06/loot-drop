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

  /* ---------- text matching ---------- */

  function normalize(s) {
    return String(s)
      .normalize("NFD").replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/^\s*the\s+/, "")
      .replace(/[^a-z0-9]/g, "");
  }

  function digits(s) { return s.replace(/[^0-9]/g, ""); }

  function lev(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      let best = i;
      for (let j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (cur[j] < best) best = cur[j];
      }
      if (best > max) return max + 1;
      prev = cur;
    }
    return prev[b.length];
  }

  // Typos allowed: none under 5 letters, 1 up to 8, 2 beyond. Numbers must match
  // exactly, so "Halo 2" never matches "Halo 3".
  function typoBudget(len) { return len < 5 ? 0 : len <= 8 ? 1 : 2; }

  /** Turn a prompt's answer lists into a flat lookup of {name, tier, keys[]}. */
  function compile(prompt) {
    const entries = [];
    for (const tier of TIER_ORDER) {
      for (const raw of prompt.answers[tier] || []) {
        const [name, ...aliases] = raw.split("|");
        const keys = new Set([name, ...aliases].map(normalize).filter(Boolean));
        entries.push({ name, tier, keys, colonKey: name.includes(":") ? normalize(name.split(":")[0]) : null });
      }
    }
    // Auto-alias "Series: Subtitle" -> "Series" when only one answer would claim it.
    const counts = {};
    for (const e of entries) if (e.colonKey) counts[e.colonKey] = (counts[e.colonKey] || 0) + 1;
    const taken = new Set(entries.flatMap(e => [...e.keys]));
    for (const e of entries) if (e.colonKey && counts[e.colonKey] === 1 && !taken.has(e.colonKey)) e.keys.add(e.colonKey);
    return entries;
  }

  /** Returns the matching entry or null. Exact matches win over typo matches. */
  function match(prompt, input, compiled) {
    const entries = compiled || compile(prompt);
    const q = normalize(input);
    if (!q) return null;
    for (const e of entries) if (e.keys.has(q)) return e;
    const budget = typoBudget(q.length);
    if (!budget) return null;
    let best = null, bestD = budget + 1;
    for (const e of entries) {
      for (const k of e.keys) {
        if (k.length < 5 || digits(k) !== digits(q)) continue;
        const d = lev(q, k, budget);
        if (d < bestD) { best = e; bestD = d; }
      }
    }
    return best;
  }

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

  const api = { TIERS, TIER_ORDER, PROMPTS_PER_DAY, SECONDS_PER_PROMPT, normalize, compile, match, dayNumber, promptsForDay, randomPrompts, showcase, score, maxScore, shareText };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.LootEngine = api;
})(typeof window !== "undefined" ? window : globalThis);
