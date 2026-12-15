/*
 * Loot Drop sounds: tiny chiptune effects synthesized with WebAudio (no audio files).
 * Nothing plays, and no AudioContext is created, until the player's first tap or key press.
 * Quiet by default; the header toggle mutes sound and vibration (saved in localStorage).
 */
window.LootSound = (() => {
  const KEY = "lootdrop:v1:sound";
  const VOLUME = 0.14;
  let on = true;
  try { on = localStorage.getItem(KEY) !== "false"; } catch {}
  let ctx = null, master = null, unlocked = false;

  function unlock() {
    if (unlocked) return;
    unlocked = true;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = on ? VOLUME : 0;
      master.connect(ctx.destination);
    } catch { ctx = null; }
  }
  for (const ev of ["pointerdown", "keydown"]) addEventListener(ev, unlock, { capture: true, passive: true });

  function ready() {
    if (!on || !ctx) return false;
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    return true;
  }

  /** One note: a short enveloped oscillator, optionally sliding to another pitch. */
  function tone(freq, at, dur, { type = "square", vol = 0.5, slide = 0, attack = 0.005 } = {}) {
    const t = ctx.currentTime + at;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(20, slide), t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(master);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  function noise(at, dur, vol = 0.3, cutoff = 900) {
    const t = ctx.currentTime + at;
    const len = Math.ceil(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const f = ctx.createBiquadFilter();
    f.type = "lowpass";
    f.frequency.value = cutoff;
    const g = ctx.createGain();
    g.gain.value = vol;
    src.connect(f).connect(g).connect(master);
    src.start(t);
  }

  const NOTE = n => 440 * Math.pow(2, (n - 69) / 12); // MIDI note number to Hz
  // Major-ish arpeggios that climb higher for rarer tiers.
  const STINGS = [
    [72, 76],
    [72, 76, 79],
    [72, 76, 79, 84],
    [74, 78, 81, 86, 90],
    [72, 76, 79, 84, 88, 91, 96]
  ];

  const api = {
    get on() { return on; },
    set(value) {
      on = !!value;
      try { localStorage.setItem(KEY, String(on)); } catch {}
      if (master) master.gain.setTargetAtTime(on ? VOLUME : 0, ctx.currentTime, 0.02);
      if (on) { unlock(); api.coin(); }
    },
    /** Countdown tick in the last seconds; higher and louder at the very end. */
    tick(secondsLeft) {
      if (!ready()) return;
      const last = secondsLeft <= 2;
      tone(last ? 1320 : 990, 0, 0.06, { vol: last ? 0.35 : 0.22 });
    },
    /** A wrong answer: a dull wooden thud. */
    thud() {
      if (!ready()) return;
      tone(150, 0, 0.18, { type: "triangle", vol: 0.8, slide: 55 });
      noise(0, 0.09, 0.35, 500);
    },
    /** The chest spinning up: a riser lasting the charge time. */
    charge(level, ms) {
      if (!ready() || !ms) return;
      const s = ms / 1000;
      tone(180, 0, s, { type: "sawtooth", vol: 0.09 + level * 0.02, slide: 520 + level * 160, attack: s * 0.6 });
    },
    /** The chest bursts open: a sting that grows with the tier (0 Common .. 4 Legendary). */
    open(level, delayMs = 0) {
      if (!ready()) return;
      const at = delayMs / 1000;
      noise(at, 0.12 + level * 0.05, 0.25 + level * 0.05, 1800 + level * 600);
      const notes = STINGS[Math.max(0, Math.min(4, level))];
      const step = level >= 4 ? 0.07 : 0.06;
      notes.forEach((n, i) => tone(NOTE(n), at + i * step, 0.16, { vol: 0.32 }));
      if (level >= 4) api.fanfare(at + notes.length * step + 0.05);
      else if (level === 3) tone(NOTE(notes[notes.length - 1]), at + notes.length * step, 0.35, { type: "triangle", vol: 0.35 });
    },
    /** Legendary: a short triumphant phrase on top of the sting. */
    fanfare(at = 0) {
      if (!ready()) return;
      const phrase = [[79, 0, 0.12], [79, 0.13, 0.12], [79, 0.26, 0.12], [84, 0.4, 0.5]];
      for (const [n, t, d] of phrase) {
        tone(NOTE(n), at + t, d, { vol: 0.3 });
        tone(NOTE(n - 12), at + t, d, { type: "triangle", vol: 0.3 });
      }
      tone(NOTE(88), at + 0.4, 0.5, { type: "triangle", vol: 0.25 });
    },
    /** Skip or time out: two falling notes. */
    miss() {
      if (!ready()) return;
      tone(NOTE(64), 0, 0.14, { type: "triangle", vol: 0.4 });
      tone(NOTE(57), 0.15, 0.3, { type: "triangle", vol: 0.4, slide: NOTE(52) });
    },
    /** Small confirmation blip (copy, toggles). */
    coin() {
      if (!ready()) return;
      tone(NOTE(83), 0, 0.06, { vol: 0.25 });
      tone(NOTE(88), 0.06, 0.18, { vol: 0.25 });
    },
    /** Short vibration on phones that support it (also muted by the toggle). */
    buzz(pattern) {
      if (!on || !navigator.vibrate) return;
      try { navigator.vibrate(pattern); } catch {}
    }
  };
  return api;
})();
