{
  const E = window.LootEngine;
  const FX = window.LootFX;
  const $ = id => document.getElementById(id);
  const KEY = "lootdrop:v1:";

  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(KEY + k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(KEY + k, JSON.stringify(v)); } catch {} }
  };

  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const tierColor = t => `var(--t-${t || "miss"})`;
  const article = w => (/^[aeiou]/i.test(w) ? "An" : "A");

  // Anonymous player id: lets the server resume today's drop and keep one daily round per player.
  const pid = store.get("pid") || (() => {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
    store.set("pid", id);
    return id;
  })();

  async function api(path, body) {
    let res;
    try {
      res = await fetch("/api/" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pid, ...body })
      });
    } catch {
      throw new Error("Can't reach the loot server. Check your connection.");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "The loot server didn't answer.");
    return data;
  }

  const today = E.dayNumber(new Date());
  const dropKey = "drop:" + today;
  // { mode, n, round, prompts, results, idx, deadline, tick, locked, busy, retry }
  let game = null;

  /* ---------- views ---------- */

  function show(view) {
    for (const v of ["intro", "play", "results"]) $(v).hidden = v !== view;
    $("hud").hidden = view !== "play";
  }

  function renderPips() {
    $("pips").innerHTML = game.prompts.map((p, i) => {
      const r = game.results[i];
      const cls = r ? "done" : i === game.idx ? "now" : "";
      const style = r ? ` style="background:${tierColor(r.tier)};color:${tierColor(r.tier)}"` : "";
      return `<li class="${cls}"${style}></li>`;
    }).join("");
  }

  function updatePurse(bump) {
    FX.countUp($("purse"), E.score(game.results), 700);
    if (bump) {
      const p = $("purse").parentElement;
      p.classList.remove("bump");
      void p.offsetWidth;
      p.classList.add("bump");
    }
  }

  function say(text, bad) {
    $("feedback").textContent = text;
    $("feedback").className = bad ? "feedback bad" : "feedback";
  }

  /** Show a server error with a button that retries the failed step. */
  function offerRetry(message, retry) {
    say(message, true);
    game.retry = retry;
    $("nextBtn").hidden = false;
    $("nextBtn").textContent = "Try again";
    $("nextBtn").focus();
  }

  function save() {
    if (game.mode !== "daily") return;
    const prev = store.get(dropKey);
    store.set(dropKey, { round: game.round, prompts: game.prompts, results: game.results, done: !!(prev && prev.done) });
  }

  function renderStreak() {
    const s = store.get("stats");
    const live = s && s.streak && s.lastDay >= today - 1;
    $("streakChip").hidden = !live;
    if (live) $("streakChip").textContent = `${s.streak} day streak`;
  }

  /* ---------- round flow ---------- */

  async function start(mode) {
    for (const b of ["playBtn", "practiceBtn", "againBtn"]) $(b).disabled = true;
    $("introMsg").textContent = "";
    let data;
    try {
      data = await api("round", { mode, day: today });
    } catch (e) {
      show("intro");
      $("introMsg").textContent = e.message;
      return;
    } finally {
      for (const b of ["playBtn", "practiceBtn", "againBtn"]) $(b).disabled = false;
    }
    if (game) clearInterval(game.tick);
    game = { mode, n: data.day, round: data.round, prompts: data.prompts, results: data.results, idx: data.results.length };
    save();
    $("dayLabel").textContent = mode === "daily" ? `Drop #${game.n}` : "Practice";
    $("purse").textContent = E.score(game.results);
    show("play");
    ask();
  }

  async function ask() {
    if (game.idx >= game.prompts.length) return finish();
    const p = game.prompts[game.idx];
    $("qNum").textContent = `Question ${game.idx + 1} of ${game.prompts.length}`;
    $("qCat").textContent = p.category;
    $("qText").textContent = p.text;
    say("");
    $("tries").replaceChildren();
    $("answer").value = "";
    $("answer").disabled = true;
    $("submitBtn").hidden = $("skipBtn").hidden = false;
    $("submitBtn").disabled = $("skipBtn").disabled = true;
    $("nextBtn").hidden = true;
    game.locked = false;
    game.retry = null;
    clearInterval(game.tick);
    $("timerFill").style.transform = "scaleX(1)";
    $("timerFill").classList.remove("low", "mid");
    $("timerNum").textContent = E.SECONDS_PER_PROMPT;
    FX.ready();
    renderPips();

    let r;
    try {
      r = await api("ask", { round: game.round, idx: game.idx });
    } catch (e) {
      return offerRetry(e.message, ask);
    }
    if (r.result) return showResult(r.result, "Time's up");
    game.deadline = Date.now() + r.remainingMs;
    $("answer").disabled = false;
    $("submitBtn").disabled = $("skipBtn").disabled = false;
    $("answer").focus();
    game.tick = setInterval(tick, 100);
    tick();
  }

  function tick() {
    const left = Math.max(0, game.deadline - Date.now());
    const frac = left / (E.SECONDS_PER_PROMPT * 1000);
    $("timerFill").style.transform = `scaleX(${frac})`;
    $("timerFill").classList.toggle("low", left < 6000);
    $("timerFill").classList.toggle("mid", left >= 6000 && frac < 0.5);
    $("timerNum").textContent = Math.ceil(left / 1000);
    if (!left) giveUp("timeout");
  }

  function addTry(text) {
    const li = document.createElement("li");
    li.textContent = text;
    $("tries").append(li);
  }

  async function guess(text) {
    text = text.trim();
    if (game.locked || game.busy || !text) return;
    const idx = game.idx;
    game.busy = true;
    $("submitBtn").disabled = true;
    let r;
    try {
      r = await api("guess", { round: game.round, idx, text });
    } catch (e) {
      if (!game.locked && game.idx === idx) say(e.message, true);
      return;
    } finally {
      game.busy = false;
      $("submitBtn").disabled = false;
    }
    if (game.idx !== idx) return;
    if (r.result) return showResult(r.result, "Time's up");
    if (game.locked) return;
    if (r.limited) say("That's enough guesses for this one.", true);
    else { say(""); addTry(text); }
    $("answer").value = "";
    $("answer").classList.remove("input-shake");
    void $("answer").offsetWidth;
    $("answer").classList.add("input-shake");
    FX.shake();
  }

  /** Skip, or the clock ran out. The server decides the result (a last-second hit may still count). */
  async function giveUp(reason) {
    if (game.locked) return;
    game.locked = true;
    clearInterval(game.tick);
    $("answer").disabled = true;
    $("submitBtn").disabled = $("skipBtn").disabled = true;
    try {
      const r = await api("resolve", { round: game.round, idx: game.idx, reason });
      showResult(r.result, reason === "skip" ? "Skipped" : "Time's up");
    } catch (e) {
      offerRetry(e.message, () => { game.locked = false; giveUp(reason); });
    }
  }

  function bestLine(best) {
    if (!best) return "";
    const t = E.TIERS[best.tier].name;
    return `${article(t)} ${t.toLowerCase()} answer was ${best.name}.`;
  }

  function shareLine(share) {
    if (share == null) return "";
    const pct = share * 100;
    if (pct === 0) return "Nobody else has found this one yet.";
    return `${pct < 1 ? "Under 1" : Math.round(pct)}% of players said this.`;
  }

  async function showResult(result, missLabel) {
    if (game.results[game.idx]) return; // already shown (a guess and a timeout can both answer)
    game.locked = true;
    game.retry = null;
    clearInterval(game.tick);
    game.results[game.idx] = result;
    save();
    $("answer").disabled = true;
    $("submitBtn").hidden = $("skipBtn").hidden = true;
    say("");

    if (result.answer) {
      const t = E.TIERS[result.tier];
      const rarer = result.best && E.TIER_ORDER.indexOf(result.best.tier) > E.TIER_ORDER.indexOf(result.tier) ? bestLine(result.best) : "";
      await FX.open(result.tier, t.name, result.answer, `+${t.points} gold`, shareLine(result.share) || rarer);
      updatePurse(true);
    } else {
      FX.miss(result.outcome === "skip" ? "Skipped" : missLabel, bestLine(result.best));
    }
    renderPips();
    $("nextBtn").hidden = false;
    $("nextBtn").textContent = game.idx === game.prompts.length - 1 ? "See your haul" : "Next";
    $("nextBtn").focus();
  }

  function finish() {
    clearInterval(game.tick);
    if (game.mode === "daily") {
      const prev = store.get(dropKey);
      if (!prev || !prev.done) {
        store.set(dropKey, { round: game.round, prompts: game.prompts, results: game.results, done: true });
        recordStats(E.score(game.results));
      }
    }
    renderResults();
  }

  function recordStats(points) {
    const s = store.get("stats") || { played: 0, streak: 0, maxStreak: 0, best: 0, lastDay: 0 };
    s.played++;
    s.streak = s.lastDay === today - 1 ? s.streak + 1 : 1;
    s.maxStreak = Math.max(s.maxStreak, s.streak);
    s.best = Math.max(s.best, points);
    s.lastDay = today;
    store.set("stats", s);
    renderStreak();
  }

  /* ---------- results ---------- */

  const RANKS = [[600, "Legend of the vault"], [500, "Dragon's hoard"], [400, "Treasure hunter"], [300, "Raider"],
    [200, "Looter"], [100, "Pickpocket"], [1, "Spare change"], [0, "Empty pockets"]];

  function renderResults() {
    show("results");
    const total = E.score(game.results);
    const topTier = game.results.reduce((m, r) => (r && r.tier && E.TIER_ORDER.indexOf(r.tier) > E.TIER_ORDER.indexOf(m || "") ? r.tier : m), null);
    const found = game.results.filter(r => r && r.answer).length;
    const rank = RANKS.find(([min]) => total >= min)[1];
    FX.summary(topTier, game.mode === "daily" ? `Drop #${game.n}` : "Practice", `${total} gold`,
      `${found} of ${game.prompts.length} chests opened`, topTier ? `Best find: ${E.TIERS[topTier].name}` : "");
    $("total").textContent = "0";
    FX.countUp($("total"), total, 1100);
    $("totalMax").textContent = `of ${E.maxScore()} gold`;
    $("rank").textContent = rank;
    $("haul").innerHTML = game.prompts.map((p, i) => {
      const r = game.results[i] || {};
      const best = r.best;
      const pts = r.tier ? `+${E.TIERS[r.tier].points}` : "0";
      const tier = r.tier ? `<span class="tier" style="color:${tierColor(r.tier)}">${E.TIERS[r.tier].name}</span>` : "";
      const bestLine = best && best.name !== r.answer ? `<div class="best">${esc(E.TIERS[best.tier].name)} find: ${esc(best.name)}</div>` : "";
      return `<li style="--i:${i}"><span class="sw" style="background:${tierColor(r.tier)}"></span>
        <div><div class="q">${esc(p.text)}</div><div class="a">${r.answer ? esc(r.answer) : "No answer"}${tier}</div>${bestLine}<div class="crowd" hidden></div></div>
        <span class="pts">${pts}</span></li>`;
    }).join("");
    loadAnswers(game);

    const daily = game.mode === "daily";
    $("shareBtn").hidden = $("shareText").hidden = !daily;
    $("shareText").textContent = daily ? E.shareText(game.n, game.results) : "";
    const s = store.get("stats");
    $("stats").hidden = !s;
    if (s) $("stats").innerHTML = [["Played", s.played], ["Streak", s.streak], ["Best streak", s.maxStreak], ["Best gold", s.best]]
      .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");
    countdown();
  }

  // After the drop: how many others gave the same answer, and a dropdown of every valid answer by tier.
  async function loadAnswers(g) {
    let data;
    try { data = await api("answers", { round: g.round }); } catch { return; }
    if (game !== g || $("results").hidden) return;
    const items = $("haul").children;
    data.questions.forEach((q, i) => {
      const li = items[i];
      if (!q || !li) return;
      const mine = (g.results[i] || {}).answer || null;
      const crowd = li.querySelector(".crowd");
      if (g.mode === "daily" && q.players > 0) {
        if (mine) {
          const others = Math.max(0, (q.counts[mine] || 1) - 1);
          const pct = Math.round(((q.counts[mine] || 1) / q.players) * 100);
          crowd.textContent = others === 0
            ? `Only you gave this answer (of ${q.players} ${q.players === 1 ? "player" : "players"})`
            : `You and ${others} ${others === 1 ? "other" : "others"} gave this answer (${pct}% of ${q.players} players)`;
        } else {
          crowd.textContent = `${q.players} ${q.players === 1 ? "player" : "players"} so far`;
        }
        crowd.hidden = false;
      }
      const total = E.TIER_ORDER.reduce((n, t) => n + q.tiers[t].length, 0);
      const groups = E.TIER_ORDER.filter(t => q.tiers[t].length).map(t => {
        const names = q.tiers[t].slice().sort((a, b) => (q.counts[b] || 0) - (q.counts[a] || 0) || a.localeCompare(b));
        const chips = names.map(n => {
          const c = q.counts[n] ? `<i>${q.counts[n]}</i>` : "";
          return `<li${n === mine ? ' class="mine"' : ""}>${esc(n)}${c}</li>`;
        }).join("");
        return `<div class="grp" style="--tc:${tierColor(t)}"><h4>${E.TIERS[t].name} <span>+${E.TIERS[t].points} · ${names.length}</span></h4><ul>${chips}</ul></div>`;
      }).join("");
      const det = document.createElement("details");
      det.className = "all";
      det.innerHTML = `<summary>All ${total} answers</summary>${groups}`
        + (q.players ? `<p class="hint">Numbers show how many daily players gave that answer.</p>` : "");
      li.appendChild(det);
    });
  }

  function countdown() {
    const now = new Date();
    const mid = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const ms = mid - now;
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60;
    $("nextDrop").textContent = `Next drop in ${h}h ${m}m`;
  }
  setInterval(() => { if (!$("results").hidden) countdown(); }, 30000);

  /* ---------- wiring ---------- */

  $("answerForm").addEventListener("submit", e => { e.preventDefault(); guess($("answer").value); });
  $("skipBtn").addEventListener("click", () => giveUp("skip"));
  $("nextBtn").addEventListener("click", () => {
    if (game.retry) { const retry = game.retry; game.retry = null; $("nextBtn").hidden = true; return retry(); }
    game.idx++;
    ask();
  });
  $("playBtn").addEventListener("click", () => start("daily"));
  $("practiceBtn").addEventListener("click", () => start("practice"));
  $("againBtn").addEventListener("click", () => start("practice"));
  $("shareBtn").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("shareText").textContent); $("shareBtn").textContent = "Copied!"; }
    catch { $("shareBtn").textContent = "Select the text below to copy"; }
    setTimeout(() => ($("shareBtn").textContent = "Copy result"), 2500);
  });
  $("helpBtn").addEventListener("click", () => $("help").showModal());

  $("ladder").innerHTML = E.TIER_ORDER.map(k => {
    const t = E.TIERS[k];
    return `<li style="--tc:${tierColor(k)}"><b>${t.name}</b><span>${t.points}</span></li>`;
  }).join("");
  $("tierList").innerHTML = E.TIER_ORDER.map(k => {
    const t = E.TIERS[k];
    return `<li><i style="background:${tierColor(k)}"></i><b>${t.name}</b> ${t.points} gold</li>`;
  }).join("") + `<li><i style="background:${tierColor(null)}"></i><b>No answer</b> 0 gold</li>`;
  $("helpMax").textContent = E.maxScore();

  /* ---------- boot ---------- */

  $("dayLabel").textContent = `Drop #${today}`;
  renderStreak();
  // Embers drifting up from the torches.
  $("embers").innerHTML = Array.from({ length: 22 }, () => {
    const side = Math.random() < 0.5 ? Math.random() * 30 : 70 + Math.random() * 30;
    return `<i style="left:${side.toFixed(1)}%;--d:${(8 + Math.random() * 9).toFixed(1)}s;--delay:${(-Math.random() * 16).toFixed(1)}s;--x:${Math.round(Math.random() * 80 - 40)}px"></i>`;
  }).join("");
  const saved = store.get(dropKey);
  if (saved && saved.done) {
    game = { mode: "daily", n: today, round: saved.round, prompts: saved.prompts, results: saved.results, idx: saved.prompts.length };
    renderResults();
  } else {
    if (saved && saved.results.length) $("playBtn").textContent = "Continue today's drop";
    show("intro");
    FX.ready();
  }
}
