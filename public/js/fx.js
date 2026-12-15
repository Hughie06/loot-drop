/*
 * Loot Drop chest effects: drop in, shake, spin-and-explode reveal, empty chest, round summary.
 * Rarer tiers spin longer, climb further up the glow ladder and explode bigger.
 */
window.LootFX = (() => {
  const $ = id => document.getElementById(id);
  const ORDER = ["C", "U", "R", "E", "L"];
  const CHARGE_MS = [650, 850, 1050, 1300, 1700];
  const TURNS = [2, 3, 4, 5, 7];
  const STATES = ["drop-in", "shake", "idle", "charging", "exploded", "empty", "quake", "summary", "revealed", "boom", "urgent"];
  const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const color = tier => (tier ? css(`--t-${tier}`) : "transparent");
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const stage = () => $("stage");
  let run = 0; // each sequence takes a number; a newer one cancels older timers

  function reset() {
    const st = stage();
    st.classList.remove(...STATES);
    $("burst").replaceChildren();
    for (const el of [$("chest"), $("chestWrap")]) el.getAnimations().forEach(a => a.cancel());
  }

  function glow(c, size) {
    stage().style.setProperty("--glow", c);
    stage().style.setProperty("--glow-size", (size || 10) + "px");
  }

  function text(badge, name, pts, note) {
    $("revealTier").textContent = badge || "";
    $("revealName").textContent = name || "";
    $("revealPts").textContent = pts || "";
    $("revealNote").textContent = note || "";
    $("reveal").hidden = !(badge || name);
  }

  /** A fresh, closed chest falls into the vault. */
  function ready() {
    const my = ++run;
    reset();
    text();
    glow("transparent");
    const st = stage();
    void st.offsetWidth;
    st.classList.add("drop-in");
    setTimeout(() => { if (my === run) { st.classList.remove("drop-in"); st.classList.add("idle"); } }, 560);
  }

  /** Wrong answer: the chest rattles. */
  function shake() {
    const st = stage();
    st.classList.remove("shake");
    void st.offsetWidth;
    st.classList.add("shake");
    setTimeout(() => st.classList.remove("shake"), 420);
  }

  function explode(c, level) {
    const burst = $("burst");
    const n = 28 + level * 12;
    const palette = [c, c, c, css("--wood"), css("--wood-hi"), "coin", "coin"];
    for (let i = 0; i < n; i++) {
      const el = document.createElement("i");
      const kind = palette[Math.floor(Math.random() * palette.length)];
      if (kind === "coin") el.className = "coin";
      else el.style.setProperty("--c", kind);
      el.style.setProperty("--s", (kind === "coin" ? 10 : 5) + Math.round(Math.random() * 8) + "px");
      burst.append(el);
      const a = Math.random() * Math.PI * 2;
      const d = 110 + Math.random() * (150 + level * 30);
      const dx = Math.cos(a) * d, dy = Math.sin(a) * d * 0.75;
      el.animate([
        { transform: "translate(0,0) rotate(0deg) scale(1)", opacity: 1 },
        { transform: `translate(${dx * 0.75}px,${dy * 0.75 - 30}px) rotate(${Math.random() * 360}deg) scale(1)`, opacity: 1, offset: 0.45 },
        { transform: `translate(${dx}px,${dy + 90}px) rotate(${Math.random() * 720}deg) scale(.5)`, opacity: 0 }
      ], { duration: 800 + Math.random() * 600, easing: "cubic-bezier(.15,.7,.35,1)", fill: "forwards" });
    }
    for (let k = 0; k < (level >= 3 ? 2 : 1); k++) {
      const ring = document.createElement("span");
      ring.className = "ring";
      ring.style.setProperty("--c", c);
      burst.append(ring);
      ring.animate([{ transform: "scale(.2)", opacity: 1 }, { transform: `scale(${7 + level * 1.5})`, opacity: 0 }],
        { duration: 650, delay: k * 140, easing: "cubic-bezier(.2,.7,.3,1)", fill: "forwards" });
    }
    setTimeout(() => burst.replaceChildren(), 1700);
  }

  /**
   * Correct answer: the chest spins faster and faster while its glow climbs the
   * tiers up to the one won, then bursts and reveals the answer.
   */
  async function open(tier, badge, name, pts, note) {
    const my = ++run;
    reset();
    text();
    const level = ORDER.indexOf(tier);
    const st = stage();
    if (reduced()) {
      glow(color(tier));
      text(badge, name, pts, note);
      st.classList.add("revealed");
      return;
    }
    st.classList.add("charging");
    const ms = CHARGE_MS[level];
    $("chest").animate([{ transform: "rotateY(0deg)" }, { transform: `rotateY(${TURNS[level] * 360}deg)` }],
      { duration: ms, easing: "cubic-bezier(.55,0,.8,.3)" });
    $("chestWrap").animate([{ transform: "translateY(0) scale(1)" }, { transform: "translateY(-14px) scale(1.12)" }],
      { duration: ms, easing: "ease-in", fill: "forwards" });
    for (let k = 0; k <= level; k++) {
      setTimeout(() => { if (my === run) glow(color(ORDER[k]), 8 + k * 7); }, (k * ms) / (level + 1));
    }
    await wait(ms);
    if (my !== run) return;
    explode(color(tier), level);
    st.classList.remove("charging");
    st.classList.add("exploded", "boom", "revealed");
    if (level >= 3) st.classList.add("quake");
    text(badge, name, pts, note);
    await wait(450);
  }

  /** Skip or time out: a dull, empty chest. */
  function miss(label, note) {
    ++run;
    reset();
    glow("transparent");
    stage().classList.add("empty");
    text("No loot", label, "", note);
  }

  /** End of the round: the haul, lit by the best tier found. */
  function summary(topTier, badge, name, pts, note) {
    ++run;
    reset();
    glow(color(topTier));
    stage().classList.add("summary");
    text(badge, name, pts, note);
  }

  /** How long the chest spins before it opens for a tier (0 when motion is reduced). */
  function chargeMs(tier) {
    return reduced() ? 0 : CHARGE_MS[Math.max(0, ORDER.indexOf(tier))];
  }

  /** Last seconds on the clock: the vault pulses red. */
  function urgent(on) {
    stage().classList.toggle("urgent", !!on);
  }

  /** Count a number up in an element. */
  function countUp(el, to, ms = 900) {
    const from = Number(el.textContent) || 0;
    if (reduced() || from === to) { el.textContent = to; return; }
    const t0 = performance.now();
    const step = now => {
      const k = Math.min(1, (now - t0) / ms);
      el.textContent = Math.round(from + (to - from) * (1 - Math.pow(1 - k, 3)));
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  return { ready, shake, open, miss, summary, countUp, color, chargeMs, urgent, reduced };
})();
