{
  const E = window.LootEngine;
  const FX = window.LootFX;
  const S = window.LootSound;
  const $ = id => document.getElementById(id);
  const KEY = "lootdrop:v1:";

  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(KEY + k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(KEY + k, JSON.stringify(v)); } catch {} },
    /** Every saved key that starts with a prefix, e.g. "drop:". */
    keys(prefix) {
      const out = [];
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(KEY + prefix)) out.push(k.slice(KEY.length));
        }
      } catch {}
      return out;
    }
  };

  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const tierColor = t => `var(--t-${t || "miss"})`;
  const article = w => (/^[aeiou]/i.test(w) ? "An" : "A");
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + "s"}`;
  const finePointer = matchMedia("(pointer: fine)");
  const coarsePointer = matchMedia("(pointer: coarse)");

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
    if (!res.ok) {
      const err = new Error(data.error || "The loot server didn't answer.");
      err.status = res.status;
      throw err;
    }
    return data;
  }

  const today = E.dayNumber(new Date());
  /** Local date of drop #n (drop numbers count local calendar days). */
  const dateOf = n => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - (today - n)); };
  const fmtDate = (n, opts) => dateOf(n).toLocaleDateString(undefined, opts || { weekday: "short", month: "short", day: "numeric" });

  // Saved rounds. Daily drops keep the original "drop:N" key; past drops played from the archive use "archive:N".
  const saveKey = (mode, n) => (mode === "archive" ? "archive:" : "drop:") + n;

  // { mode, n, round, prompts, results, idx, deadline, tick, locked, busy, retry, lastSec }
  let game = null;

  /** Announce text to screen readers (polite, or assertive for urgent things). */
  function announce(text, urgent) {
    const el = $(urgent ? "alerter" : "announcer");
    el.textContent = "";
    setTimeout(() => { el.textContent = text; }, 30);
  }

  /* ---------- views ---------- */

  const VIEWS = ["intro", "play", "results", "archive"];
  function show(view) {
    for (const v of VIEWS) $(v).hidden = v !== view;
    $("hud").hidden = view !== "play";
    document.body.classList.toggle("playing", view === "play");
  }

  function setLabel() {
    if (!game) { $("dayLabel").textContent = `Drop #${today}`; return; }
    $("dayLabel").textContent = game.mode === "practice" ? "Practice" : game.mode === "archive" ? `Past drop #${game.n}` : `Drop #${game.n}`;
  }

  function renderPips() {
    $("pips").innerHTML = game.prompts.map((p, i) => {
      const r = game.results[i];
      const cls = r ? "done" : i === game.idx ? "now" : "";
      const style = r ? ` style="background:${tierColor(r.tier)};color:${tierColor(r.tier)}"` : "";
      return `<li class="${cls}"${style}></li>`;
    }).join("");
    const done = game.results.filter(Boolean).length;
    $("pips").setAttribute("aria-label", `Question ${Math.min(game.idx + 1, game.prompts.length)} of ${game.prompts.length}, ${done} done`);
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

  function say(text, cls) {
    $("feedback").textContent = text;
    $("feedback").className = "feedback" + (cls ? " " + cls : "");
  }

  /** Show a server error with a button that retries the failed step. */
  function offerRetry(message, retry) {
    say(message, "bad");
    announce(message, true);
    game.retry = retry;
    $("nextBtn").hidden = false;
    $("nextBtn").textContent = "Try again";
    $("nextBtn").focus();
  }

  function save() {
    if (game.mode === "practice") return;
    const key = saveKey(game.mode, game.n);
    const prev = store.get(key);
    store.set(key, { round: game.round, prompts: game.prompts, results: game.results, done: !!(prev && prev.done), at: prev && prev.at });
  }

  function streakLive() {
    const s = store.get("stats");
    return s && s.streak && s.lastDay >= today - 1 ? s.streak : 0;
  }

  function renderStreak() {
    const n = streakLive();
    $("streakChip").hidden = !n;
    if (n) {
      $("streakChip").textContent = `${n} day streak`;
      $("streakChip").title = `You've played ${plural(n, "day")} in a row`;
    }
  }

  /* ---------- round flow ---------- */

  const START_BUTTONS = ["playBtn", "practiceBtn", "againBtn"];

  async function start(mode, day = today) {
    for (const b of START_BUTTONS) $(b).disabled = true;
    $("introMsg").textContent = $("archiveMsg").textContent = "";
    let data;
    try {
      data = await api("round", { mode, day });
    } catch (e) {
      if (mode === "archive") { $("archiveMsg").textContent = e.message; return; }
      show("intro");
      $("introMsg").textContent = e.message;
      return;
    } finally {
      for (const b of START_BUTTONS) $(b).disabled = false;
    }
    if (game) stopClock();
    // The server answers an archive request with the daily round if this player already has one for that day.
    const realMode = data.mode === "daily" || data.mode === "archive" || data.mode === "practice" ? data.mode : mode;
    game = { mode: realMode, n: data.day || day, round: data.round, prompts: data.prompts, results: data.results || [], idx: (data.results || []).length };
    save();
    setLabel();
    $("purse").textContent = E.score(game.results);
    show("play");
    if (game.idx >= game.prompts.length) return finish();
    ask();
  }

  function stopClock() {
    clearInterval(game.tick);
    FX.urgent(false);
    $("timerRow").classList.remove("urgent");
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
    $("answer").classList.remove("wrong");
    $("submitBtn").hidden = $("skipBtn").hidden = false;
    $("submitBtn").disabled = $("skipBtn").disabled = true;
    $("nextBtn").hidden = true;
    game.locked = false;
    game.retry = null;
    game.lastSec = null;
    stopClock();
    $("timerFill").style.transform = "scaleX(1)";
    $("timerFill").classList.remove("low", "mid", "urgent");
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
    focusAnswer(true);
    announce(`Question ${game.idx + 1}. ${p.category}. ${p.text}. ${Math.round(r.remainingMs / 1000)} seconds.`);
    game.tick = setInterval(tick, 100);
    tick();
  }

  /** Put the cursor in the answer box and keep it in view above a phone keyboard. */
  function focusAnswer(scroll) {
    const input = $("answer");
    if (input.disabled || $("play").hidden || document.querySelector("dialog[open]")) return;
    input.focus({ preventScroll: true });
    if (scroll && coarsePointer.matches) {
      setTimeout(() => $("answerForm").scrollIntoView({ block: "nearest", behavior: FX.reduced() ? "auto" : "smooth" }), 250);
    }
  }

  function tick() {
    const left = Math.max(0, game.deadline - Date.now());
    const frac = left / (E.SECONDS_PER_PROMPT * 1000);
    const sec = Math.ceil(left / 1000);
    const urgent = left > 0 && left <= 5000;
    $("timerFill").style.transform = `scaleX(${frac})`;
    $("timerFill").classList.toggle("low", left < 10000 && !urgent);
    $("timerFill").classList.toggle("urgent", urgent);
    $("timerFill").classList.toggle("mid", left >= 10000 && frac < 0.5);
    $("timerRow").classList.toggle("urgent", urgent);
    FX.urgent(urgent && !game.locked);
    if (sec !== game.lastSec) {
      game.lastSec = sec;
      $("timerNum").textContent = sec;
      if (urgent) {
        S.tick(sec);
        const n = $("timerNum");
        n.classList.remove("beat");
        void n.offsetWidth;
        n.classList.add("beat");
        if (sec === 5) { S.buzz(30); announce("5 seconds left", true); }
      } else if (sec === 10) {
        announce("10 seconds left");
      }
    }
    if (!left) giveUp("timeout");
  }

  function addTry(text) {
    const li = document.createElement("li");
    li.textContent = text;
    $("tries").append(li);
  }

  async function guess(text) {
    text = text.trim();
    if (game.locked || game.busy) return;
    if (!text) { focusAnswer(); return; }
    const idx = game.idx;
    game.busy = true;
    $("submitBtn").disabled = true;
    let r;
    try {
      r = await api("guess", { round: game.round, idx, text });
    } catch (e) {
      if (!game.locked && game.idx === idx) say(e.message, "bad");
      return;
    } finally {
      game.busy = false;
      $("submitBtn").disabled = false;
    }
    if (game.idx !== idx) return;
    if (r.result) return showResult(r.result, "Time's up");
    if (game.locked) return;
    if (r.limited) { say("That's enough guesses for this one.", "bad"); announce("That's enough guesses for this one."); }
    else {
      say(`“${text}” isn't on the list. Try another!`, "bad");
      announce(`${text} is not on the list. Try another.`);
      addTry(text);
    }
    const input = $("answer");
    input.value = "";
    input.classList.remove("input-shake", "wrong");
    void input.offsetWidth;
    input.classList.add("input-shake", "wrong");
    clearTimeout(game.wrongT);
    game.wrongT = setTimeout(() => input.classList.remove("wrong"), 700);
    FX.shake();
    S.thud();
    S.buzz([25, 40, 25]);
    focusAnswer();
  }

  /** Skip, or the clock ran out. The server decides the result (a last-second hit may still count). */
  async function giveUp(reason) {
    if (game.locked) return;
    game.locked = true;
    stopClock();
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

  const HAPTICS = [[20], [30], [40, 30, 40], [50, 40, 60], [80, 50, 80, 50, 160]];

  async function showResult(result, missLabel) {
    if (game.results[game.idx]) return; // already shown (a guess and a timeout can both answer)
    game.locked = true;
    game.retry = null;
    stopClock();
    game.results[game.idx] = result;
    save();
    $("answer").disabled = true;
    $("submitBtn").hidden = $("skipBtn").hidden = true;
    say("");

    if (result.answer) {
      const t = E.TIERS[result.tier];
      const level = E.TIER_ORDER.indexOf(result.tier);
      const rarer = result.best && E.TIER_ORDER.indexOf(result.best.tier) > level ? bestLine(result.best) : "";
      const note = shareLine(result.share) || rarer;
      const ms = FX.chargeMs(result.tier);
      S.charge(level, ms);
      S.open(level, ms);
      setTimeout(() => S.buzz(HAPTICS[level] || [30]), ms);
      announce(`${t.name}! ${result.answer}. Plus ${t.points} gold. ${note}`);
      await FX.open(result.tier, t.name, result.answer, `+${t.points} gold`, note);
      if (!game.results[game.idx]) return;
      updatePurse(true);
    } else {
      const label = result.outcome === "skip" ? "Skipped" : missLabel;
      S.miss();
      S.buzz(60);
      FX.miss(label, bestLine(result.best));
      announce(`No loot. ${label}. ${bestLine(result.best)}`);
    }
    renderPips();
    $("nextBtn").hidden = false;
    $("nextBtn").textContent = game.idx === game.prompts.length - 1 ? "See your haul" : "Next";
    $("nextBtn").focus({ preventScroll: true });
  }

  function finish() {
    stopClock();
    if (game.mode !== "practice") {
      const key = saveKey(game.mode, game.n);
      const prev = store.get(key);
      if (!prev || !prev.done) {
        store.set(key, { round: game.round, prompts: game.prompts, results: game.results, done: true, at: Date.now() });
        if (game.mode === "daily") recordStats(game.n, E.score(game.results));
      }
    }
    renderResults(true);
  }

  /** Daily totals. Only today's drop moves the streak; a daily finished late still counts as played. */
  function recordStats(n, points) {
    const s = store.get("stats") || { played: 0, streak: 0, maxStreak: 0, best: 0, lastDay: 0 };
    s.played++;
    if (n === today) {
      s.streak = s.lastDay === today - 1 ? s.streak + 1 : s.lastDay === today ? s.streak : 1;
      s.lastDay = today;
    }
    s.maxStreak = Math.max(s.maxStreak || 0, s.streak || 0);
    s.best = Math.max(s.best || 0, points);
    store.set("stats", s);
    renderStreak();
  }

  /* ---------- history (derived from saved rounds, so older saves need no migration) ---------- */

  /** Every finished daily and past drop saved in this browser: [{n, mode, score, results, prompts}]. */
  function history() {
    const out = [];
    for (const k of [...store.keys("drop:"), ...store.keys("archive:")]) {
      const [kind, num] = k.split(":");
      const n = Number(num);
      const v = store.get(k);
      if (!Number.isInteger(n) || !v || !v.done || !Array.isArray(v.results)) continue;
      out.push({ n, mode: kind === "drop" ? "daily" : "archive", score: E.score(v.results), results: v.results, prompts: v.prompts || [], round: v.round });
    }
    return out.sort((a, b) => a.n - b.n);
  }

  function lifetime() {
    const h = history();
    const daily = h.filter(x => x.mode === "daily");
    const s = store.get("stats") || {};
    const tiers = { C: 0, U: 0, R: 0, E: 0, L: 0, miss: 0 };
    const trophies = [];
    for (const x of h) {
      x.results.forEach((r, i) => {
        if (r && r.tier && tiers[r.tier] != null) tiers[r.tier]++;
        else tiers.miss++;
        if (r && r.tier === "L") trophies.push({ answer: r.answer, q: (x.prompts[i] || {}).text || "", n: x.n, mode: x.mode });
      });
    }
    return {
      played: Math.max(s.played || 0, daily.length),
      streak: streakLive(),
      maxStreak: s.maxStreak || 0,
      best: Math.max(s.best || 0, ...daily.map(x => x.score), 0),
      average: daily.length ? Math.round(daily.reduce((a, x) => a + x.score, 0) / daily.length) : null,
      pastPlayed: h.length - daily.length,
      tiers, trophies: trophies.reverse(), history: h
    };
  }

  /* ---------- results ---------- */

  const RANKS = [[600, "Legend of the vault"], [500, "Dragon's hoard"], [400, "Treasure hunter"], [300, "Raider"],
    [200, "Looter"], [100, "Pickpocket"], [1, "Spare change"], [0, "Empty pockets"]];
  const rankOf = total => RANKS.find(([min]) => total >= min)[1];

  function renderResults(fresh) {
    show("results");
    setLabel();
    const total = E.score(game.results);
    const topTier = game.results.reduce((m, r) => (r && r.tier && E.TIER_ORDER.indexOf(r.tier) > E.TIER_ORDER.indexOf(m || "") ? r.tier : m), null);
    const found = game.results.filter(r => r && r.answer).length;
    const rank = rankOf(total);
    const label = game.mode === "daily" ? `Drop #${game.n}` : game.mode === "archive" ? `Past drop #${game.n}` : "Practice";
    FX.summary(topTier, label, `${total} gold`,
      `${found} of ${game.prompts.length} chests opened`, topTier ? `Best find: ${E.TIERS[topTier].name}` : "");
    if (fresh) {
      if (topTier === "L") S.fanfare(0.2);
      else if (topTier) S.coin();
    }
    $("resultKind").textContent = game.mode === "daily"
      ? (game.n === today ? `Today's drop #${game.n}` : `Drop #${game.n} · ${fmtDate(game.n)}`)
      : game.mode === "archive" ? `Past drop #${game.n} · ${fmtDate(game.n)}` : "Practice round";
    $("total").textContent = "0";
    FX.countUp($("total"), total, 1100);
    $("totalMax").textContent = `of ${E.maxScore()} gold`;
    $("rank").textContent = rank;
    announce(`${label} done. ${total} of ${E.maxScore()} gold. ${rank}. ${found} of ${game.prompts.length} chests opened.`);
    $("haul").innerHTML = game.prompts.map((p, i) => {
      const r = game.results[i] || {};
      const best = r.best;
      const pts = r.tier ? `+${E.TIERS[r.tier].points}` : "0";
      const tier = r.tier ? `<span class="tier" style="color:${tierColor(r.tier)}">${E.TIERS[r.tier].name}</span>` : "";
      const bestLine = best && best.name !== r.answer ? `<div class="best">${esc(E.TIERS[best.tier].name)} find: ${esc(best.name)}</div>` : "";
      return `<li style="--i:${i}"><span class="sw" style="background:${tierColor(r.tier)}"></span>
        <div><div class="q">${esc(p.text)}</div><div class="a">${r.answer ? esc(r.answer) : "No answer"}${tier}</div>${bestLine}<div class="crowd" hidden></div></div>
        <span class="pts">${pts}<span class="sr"> gold</span></span></li>`;
    }).join("");
    loadAnswers(game);

    $("standing").hidden = true;
    loadStanding(game);

    const sharable = game.mode !== "practice";
    $("shareBtn").hidden = $("shareText").hidden = !sharable;
    $("nativeShareBtn").hidden = !sharable || !navigator.share || !coarsePointer.matches;
    $("shareText").textContent = sharable ? shareText() : "";
    $("againBtn").textContent = game.mode === "practice" ? "Practice again" : "Practice round";

    const L = lifetime();
    $("stats").hidden = !L.played;
    if (L.played) $("stats").innerHTML = [["Played", L.played], ["Streak", L.streak], ["Best streak", L.maxStreak], ["Best gold", L.best]]
      .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");
    countdown();
    if (fresh) $("main").focus({ preventScroll: true });
  }

  function shareText(pct) {
    let text = E.shareText(game.n, game.results);
    if (game.mode === "archive") text = text.replace(`#${game.n}`, `#${game.n} (past drop)`);
    const extra = [];
    extra.push(rankOf(E.score(game.results)));
    if (pct != null) extra.push(`Beat ${pct}% of players`);
    const streak = game.mode === "daily" && game.n === today ? streakLive() : 0;
    if (streak > 1) extra.push(`${streak} day streak`);
    text += "\n" + extra.join(" · ");
    if (/^https?:$/.test(location.protocol)) text += "\n" + location.origin + "/";
    return text;
  }

  /** How this score compares with everyone else's on the same drop. */
  async function loadStanding(g) {
    if (g.mode === "practice") return;
    let s;
    try { s = await api("stats", { round: g.round }); } catch { return; }
    if (game !== g || $("results").hidden || !s) return;
    const score = typeof s.score === "number" ? s.score : E.score(g.results);
    const who = g.mode === "daily" && g.n === today ? "today's players" : `players on drop #${g.n}`;
    const players = s.players || 0;
    let pct = null;
    if (typeof s.percentile === "number") {
      pct = Math.round(Math.max(0, Math.min(1, s.percentile)) * 100);
      $("beat").innerHTML = pct >= 100 ? `You beat <b>every one</b> of ${esc(who)}!` : `You beat <b>${pct}%</b> of ${esc(who)}`;
    } else if (players > 0) {
      $("beat").textContent = `${plural(players, "player")} so far. Check back later to see how you rank.`;
    } else {
      $("beat").textContent = g.mode === "daily" ? "You're one of the first to finish this drop." : "Nobody played this drop on its day yet, so there's no one to compare with.";
    }
    const hist = Array.isArray(s.histogram) ? s.histogram.filter(b => b && typeof b.min === "number") : [];
    if (hist.length && players >= 2) {
      let me = -1;
      hist.forEach((b, i) => { if (score >= b.min) me = i; });
      const top = Math.max(1, ...hist.map(b => b.n || 0));
      $("hist").innerHTML = hist.map((b, i) => {
        const h = b.n ? Math.max(6, Math.round(((b.n / top) * 100) / 8) * 8) : 0;
        return `<i class="${i === me ? "me" : ""}" style="height:${Math.min(100, h)}%" title="${b.min}–${b.max} gold: ${plural(b.n || 0, "player")}"></i>`;
      }).join("");
      $("hist").setAttribute("aria-label", `Score spread: ${hist.map(b => `${b.min} to ${b.max} gold, ${plural(b.n || 0, "player")}`).join("; ")}. Your score, ${score}, is in the highlighted bar.`);
      const axis = document.querySelector("#standing .hist-axis") || document.createElement("div");
      axis.className = "hist-axis";
      axis.setAttribute("aria-hidden", "true");
      axis.innerHTML = `<span>${hist[0].min}</span><span>${hist[hist.length - 1].max} gold</span>`;
      $("hist").after(axis);
    } else {
      $("hist").replaceChildren();
      const axis = document.querySelector("#standing .hist-axis");
      if (axis) axis.remove();
    }
    const bits = [];
    if (players) bits.push(plural(players, "player"));
    if (typeof s.mean === "number") bits.push(`average ${Math.round(s.mean)} gold`);
    $("histNote").textContent = bits.join(" · ");
    $("standing").hidden = false;
    if (pct != null) {
      $("shareText").textContent = shareText(pct);
      announce(`You beat ${pct}% of ${who}.`);
    }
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
            ? `Only you gave this answer (of ${plural(q.players, "player")})`
            : `You and ${plural(others, "other")} gave this answer (${pct}% of ${q.players} players)`;
        } else {
          crowd.textContent = `${plural(q.players, "player")} so far`;
        }
        crowd.hidden = false;
      } else if (g.mode === "archive" && q.players > 0) {
        const n = mine ? q.counts[mine] || 0 : 0;
        crowd.textContent = mine
          ? (n ? `${Math.max(1, Math.round((n / q.players) * 100))}% of that day's ${plural(q.players, "player")} gave this answer` : `None of that day's ${plural(q.players, "player")} gave this answer`)
          : `${plural(q.players, "player")} on that day`;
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

  const pad = n => String(n).padStart(2, "0");
  function countdown() {
    const now = new Date();
    const mid = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const fresh = E.dayNumber(now) !== today;
    $("reloadBtn").hidden = !fresh;
    if (fresh) {
      $("nextDrop").textContent = "A new drop is ready!";
      return;
    }
    const ms = mid - now;
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
    $("nextDrop").innerHTML = `Next drop in <b>${pad(h)}:${pad(m)}:${pad(s)}</b>`;
    $("nextDrop").setAttribute("aria-label", `Next drop in ${h} hours ${m} minutes`);
  }
  setInterval(() => { if (!$("results").hidden) countdown(); }, 1000);

  /* ---------- past drops ---------- */

  function openArchive() {
    $("archiveMsg").textContent = "";
    const rows = [];
    for (let n = today - 1; n >= 1; n--) {
      const daily = store.get("drop:" + n);
      const past = store.get("archive:" + n);
      const done = daily && daily.done ? { v: daily, how: "Daily" } : past && past.done ? { v: past, how: "Past drop" } : null;
      const started = !done && ((daily && daily.results && daily.results.length) || (past && past.results && past.results.length));
      let got, tc = "";
      if (done) {
        const sc = E.score(done.v.results);
        const top = done.v.results.reduce((m, r) => (r && r.tier && E.TIER_ORDER.indexOf(r.tier) > E.TIER_ORDER.indexOf(m || "") ? r.tier : m), null);
        if (top) tc = ` style="--tc:${tierColor(top)}"`;
        got = `<span class="got">${sc}<small>${done.how}</small></span>`;
      } else {
        got = `<span class="got todo">${started ? "Continue" : "Play"}<small>${started ? "Unfinished" : "Not played"}</small></span>`;
      }
      const what = done ? `see your drop #${n} results` : `play drop #${n}`;
      rows.push(`<li><button type="button" data-day="${n}"${tc} aria-label="Drop ${n}, ${esc(fmtDate(n, { weekday: "long", month: "long", day: "numeric" }))}: ${done ? `${E.score(done.v.results)} gold, ${done.how.toLowerCase()}` : started ? "unfinished" : "not played"}. Press to ${what}.">
        <span class="num">#${n}</span><span class="when"><b>${esc(fmtDate(n))}</b><span>${done ? `${done.v.results.filter(r => r && r.answer).length} of ${done.v.prompts.length} chests` : "7 questions"}</span></span>${got}</button></li>`);
    }
    $("drops").innerHTML = rows.length ? rows.join("") : `<li class="empty-list">No past drops yet. Drop #1 is today, so come back tomorrow!</li>`;
    show("archive");
    $("dayLabel").textContent = "Past drops";
    const first = $("drops").querySelector("button");
    (first || $("archiveBack")).focus({ preventScroll: true });
    scrollTo({ top: 0, behavior: FX.reduced() ? "auto" : "smooth" });
  }

  function openPast(n) {
    for (const mode of ["daily", "archive"]) {
      const v = store.get(saveKey(mode, n));
      if (v && v.done) {
        if (game) stopClock();
        game = { mode, n, round: v.round, prompts: v.prompts, results: v.results, idx: v.prompts.length };
        renderResults(true);
        return;
      }
    }
    start("archive", n);
  }

  function backFromArchive() {
    if (game && game.mode !== "practice" && game.idx >= game.prompts.length && game.results.length >= game.prompts.length) {
      renderResults(false);
    } else {
      game = null;
      setLabel();
      renderIntro();
      show("intro");
      FX.ready();
    }
    ($("results").hidden ? $("playBtn") : $("shareBtn")).focus({ preventScroll: true });
  }

  /* ---------- stats dialog ---------- */

  function renderStatsDialog() {
    const L = lifetime();
    $("statsGrid").innerHTML = [["Played", L.played], ["Streak", L.streak], ["Best streak", L.maxStreak],
      ["Best gold", L.best], ["Average", L.average == null ? "–" : L.average], ["Past drops", L.pastPlayed]]
      .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");
    $("collection").innerHTML = E.TIER_ORDER.map(k => {
      const n = L.tiers[k];
      return `<li class="${n ? "" : "none"}" style="--tc:${tierColor(k)}"><i></i><b>${n}</b><span>${E.TIERS[k].name}</span></li>`;
    }).join("");
    $("collection").setAttribute("aria-label", "Chests opened by tier: " + E.TIER_ORDER.map(k => `${E.TIERS[k].name} ${L.tiers[k]}`).join(", "));
    $("trophies").innerHTML = L.trophies.length
      ? L.trophies.map(t => `<li><b>${esc(t.answer)}</b><span>${esc(t.q)} · #${t.n}</span></li>`).join("")
      : `<li class="none">No Legendary finds yet. Think of the answer nobody else will!</li>`;
    const days = [];
    for (let n = today - 13; n <= today; n++) days.push(n);
    const byDay = new Map();
    for (const x of L.history) if (!byDay.has(x.n) || x.mode === "daily") byDay.set(x.n, x);
    $("chart").innerHTML = days.map(n => {
      const x = n >= 1 ? byDay.get(n) : null;
      const label = n >= 1 ? `#${n}` : "";
      const bar = x
        ? `<i class="${x.mode === "archive" ? "arch" : ""}" style="height:${Math.max(4, Math.round((x.score / E.maxScore()) * 100))}%" title="Drop #${n}: ${x.score} gold"></i>`
        : `<i class="none"></i>`;
      return `<div class="col${n === today ? " today" : ""}">${bar}<span>${label}</span></div>`;
    }).join("");
    const played = days.filter(n => byDay.has(n));
    $("chart").setAttribute("role", "img");
    $("chart").setAttribute("aria-label", played.length
      ? "Gold per drop, last 14 days: " + played.map(n => `drop ${n}, ${byDay.get(n).score}`).join("; ")
      : "No drops played in the last 14 days.");
  }

  function openDialog(dlg, opener) {
    if (dlg.open) return;
    if (dlg.id === "statsDlg") renderStatsDialog();
    dlg._opener = opener || document.activeElement;
    dlg.showModal();
    const first = dlg.querySelector("[data-close]");
    if (first) first.focus();
  }

  for (const dlg of document.querySelectorAll("dialog")) {
    dlg.addEventListener("close", () => {
      const o = dlg._opener;
      if (o && document.contains(o) && !o.disabled && !o.closest("[hidden]")) o.focus({ preventScroll: true });
      else focusAnswer();
    });
    // Click on the dimmed backdrop closes.
    dlg.addEventListener("click", e => { if (e.target === dlg) dlg.close(); });
    for (const b of dlg.querySelectorAll("[data-close]")) b.addEventListener("click", () => dlg.close());
    // Keep Tab inside the dialog (browsers let it escape to the address bar).
    dlg.addEventListener("keydown", e => {
      if (e.key !== "Tab") return;
      const f = [...dlg.querySelectorAll("button, [href], summary, input, [tabindex]:not([tabindex='-1'])")].filter(el => !el.disabled && el.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
  }

  /* ---------- intro ---------- */

  function renderIntro() {
    const saved = store.get("drop:" + today);
    $("playBtn").textContent = saved && saved.done ? "See today's haul" : saved && saved.results && saved.results.length ? "Continue today's drop" : "Play today's drop";
    const streak = streakLive();
    const s = store.get("stats");
    const playedToday = s && s.lastDay === today;
    const note = $("introNote");
    if (streak && !playedToday) {
      note.textContent = `Keep your ${streak} day streak alive: play today's drop!`;
      note.hidden = false;
    } else {
      note.hidden = true;
    }
    $("archiveBtn").hidden = today <= 1;
  }

  /* ---------- wiring ---------- */

  $("answerForm").addEventListener("submit", e => { e.preventDefault(); guess($("answer").value); });
  $("skipBtn").addEventListener("click", () => giveUp("skip"));
  $("nextBtn").addEventListener("click", () => {
    if (game.retry) { const retry = game.retry; game.retry = null; $("nextBtn").hidden = true; return retry(); }
    game.idx++;
    ask();
  });
  $("playBtn").addEventListener("click", () => {
    const saved = store.get("drop:" + today);
    if (saved && saved.done) {
      game = { mode: "daily", n: today, round: saved.round, prompts: saved.prompts, results: saved.results, idx: saved.prompts.length };
      return renderResults(true);
    }
    start("daily");
  });
  $("practiceBtn").addEventListener("click", () => start("practice"));
  $("againBtn").addEventListener("click", () => start("practice"));
  $("archiveBtn").addEventListener("click", openArchive);
  $("archiveBtn2").addEventListener("click", openArchive);
  $("archiveBack").addEventListener("click", backFromArchive);
  $("drops").addEventListener("click", e => {
    const b = e.target.closest("button[data-day]");
    if (b) openPast(Number(b.dataset.day));
  });
  $("reloadBtn").addEventListener("click", () => location.reload());

  let shareReset;
  function shareDone(text, ok) {
    const b = $("shareBtn");
    b.textContent = text;
    b.classList.toggle("ok", ok);
    announce(text);
    clearTimeout(shareReset);
    shareReset = setTimeout(() => { b.textContent = "Copy result"; b.classList.remove("ok"); }, 2500);
  }
  $("shareBtn").addEventListener("click", async () => {
    const text = $("shareText").textContent;
    try {
      await navigator.clipboard.writeText(text);
      S.coin();
      S.buzz(20);
      shareDone("Copied!", true);
    } catch {
      // No clipboard access: select the text so the player can copy it themselves.
      const range = document.createRange();
      range.selectNodeContents($("shareText"));
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      shareDone("Text selected: copy it", false);
    }
  });
  $("nativeShareBtn").addEventListener("click", async () => {
    try { await navigator.share({ text: $("shareText").textContent }); } catch {}
  });
  $("helpBtn").addEventListener("click", e => openDialog($("help"), e.currentTarget));
  $("statsBtn").addEventListener("click", e => openDialog($("statsDlg"), e.currentTarget));

  function renderSoundBtn() {
    $("soundBtn").setAttribute("aria-pressed", String(S.on));
    $("soundBtn").title = S.on ? "Sound and vibration on" : "Sound and vibration off";
  }
  $("soundBtn").addEventListener("click", () => { S.set(!S.on); renderSoundBtn(); announce(S.on ? "Sound on" : "Sound off"); });
  renderSoundBtn();

  // Desktop: typing anywhere during a question goes into the answer box.
  document.addEventListener("keydown", e => {
    if ($("play").hidden || !game || game.locked || document.querySelector("dialog[open]")) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
    const a = document.activeElement;
    if (a === $("answer") || (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA"))) return;
    focusAnswer();
  });
  // Clicking empty space during a question keeps the cursor in the answer box.
  $("play").addEventListener("pointerup", e => {
    if (!finePointer.matches || !game || game.locked) return;
    if (e.target.closest("button, a, input, summary") || getSelection().toString()) return;
    focusAnswer();
  });
  // Phones: when the keyboard opens and shrinks the viewport, keep the answer box visible.
  if (window.visualViewport) {
    visualViewport.addEventListener("resize", () => {
      if (document.activeElement === $("answer")) $("answerForm").scrollIntoView({ block: "nearest" });
    });
  }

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

  setLabel();
  renderStreak();
  // Embers drifting up from the torches.
  $("embers").innerHTML = Array.from({ length: 22 }, () => {
    const side = Math.random() < 0.5 ? Math.random() * 30 : 70 + Math.random() * 30;
    return `<i style="left:${side.toFixed(1)}%;--d:${(8 + Math.random() * 9).toFixed(1)}s;--delay:${(-Math.random() * 16).toFixed(1)}s;--x:${Math.round(Math.random() * 80 - 40)}px"></i>`;
  }).join("");
  const saved = store.get("drop:" + today);
  if (saved && saved.done) {
    game = { mode: "daily", n: today, round: saved.round, prompts: saved.prompts, results: saved.results, idx: saved.prompts.length };
    renderResults(false);
  } else {
    renderIntro();
    show("intro");
    FX.ready();
  }
}
