// End-to-end checks against a running server: `npm run dev` in one terminal, then `node tests/api.js`.
// Another server: node tests/api.js https://loot-drop.example.workers.dev   (add --quick to skip the 27 s timeout test)
// Quota test: start the server with a small quota and pass it, e.g.
//   npx wrangler dev --var PRACTICE_PER_DAY:5   then   node tests/api.js --quota=5
const path = require("path");
const bank = require(path.join(__dirname, "../worker/bank.json"));
const E = require(path.join(__dirname, "../public/js/engine.js"));

const BASE = process.argv.slice(2).find(a => !a.startsWith("--")) || "http://localhost:8787";
const QUICK = process.argv.includes("--quick");
const QUOTA = Number((process.argv.find(a => a.startsWith("--quota=")) || "").slice(8)) || 0;
// A made-up client IP per run, so earlier runs' rounds don't count against this run's quota.
// (Cloudflare overwrites this header in production; a local server may honour it.)
const randomIp = () => `10.${Array.from({ length: 3 }, () => Math.floor(Math.random() * 256)).join(".")}`;
const IP = randomIp();
// Drop numbers in UTC, as the server counts them.
const HOUR = 3600000;
const utcDay = ms => Math.floor((ms - Date.UTC(2026, 11, 12)) / 86400000) + 1;
const newPid = () => "test-" + Math.random().toString(36).slice(2) + Date.now().toString(36);

let failed = 0;
const check = (ok, label, extra) => { console.log(`${ok ? "ok  " : "FAIL"} ${label}`); if (!ok) { failed++; if (extra !== undefined) console.log("     ", JSON.stringify(extra)); } };

async function post(route, body, ip = IP) {
  const res = await fetch(`${BASE}/api/${route}`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => null) };
}
const answerFor = id => bank.find(p => p.id === id).answers;
const points = results => results.reduce((s, r) => s + (r && r.tier ? E.TIERS[r.tier].points : 0), 0);
const firstAnswer = (id, tier) => { const a = answerFor(id); const t = tier || E.TIER_ORDER.find(k => a[k] && a[k].length); return { name: a[t][0].split("|")[0], tier: t }; };

(async () => {
  const pid = newPid();
  const today = E.dayNumber(new Date());

  // round
  let r = await post("round", { pid, mode: "daily", day: today });
  check(r.status === 200 && r.data.prompts.length === 7, "daily round has 7 prompts", r);
  check(r.data.prompts.every(p => p.id && p.text && !("answers" in p)), "prompts carry no answers");
  check(r.data.prompts.map(p => p.id).join() === E.promptsForDay(bank, today).map(p => p.id).join(), "daily prompts match the engine's pick for the day");
  const round = r.data.round, prompts = r.data.prompts;
  r = await post("round", { pid, mode: "daily", day: today });
  check(r.data.round === round, "second daily request resumes the same round");
  check((await post("round", { pid, mode: "daily", day: today + 5 })).status === 400, "future drop is refused");
  check((await post("round", { pid: "x", mode: "daily", day: today })).status === 400, "bad player id is refused");

  // ask
  check((await post("ask", { pid, round, idx: 1 })).status === 409, "can't skip ahead to question 2");
  check((await post("ask", { pid, round, idx: "0" })).status === 400, "question number must be an integer (string refused)");
  check((await post("ask", { pid, round, idx: 0.5 })).status === 400, "question number must be an integer (fraction refused)");
  check((await post("resolve", { pid, round, idx: 7, reason: "skip" })).status === 400, "question number out of range is refused");
  check((await post("ask", { pid: newPid(), round, idx: 0 })).status === 404, "another player can't use the round");
  r = await post("ask", { pid, round, idx: 0 });
  check(r.status === 200 && r.data.remainingMs > 20000 && r.data.remainingMs <= 25000, "question 1 clock starts at 25 s", r);
  await new Promise(res => setTimeout(res, 1200));
  r = await post("ask", { pid, round, idx: 0 });
  check(r.data.remainingMs < 24000, "asking again does not restart the clock", r);

  // guess
  r = await post("guess", { pid, round, idx: 0, text: "definitely not an answer zzz" });
  check(r.data && r.data.hit === false && !r.data.result, "wrong answer is a miss", r);
  const want = firstAnswer(prompts[0].id);
  r = await post("guess", { pid, round, idx: 0, text: want.name.toUpperCase() });
  check(r.data.hit === true && r.data.result.answer === want.name && r.data.result.tier === want.tier, `"${want.name}" scores ${want.tier}`, r);
  r = await post("guess", { pid, round, idx: 0, text: "anything" });
  check(r.data.result && r.data.result.answer === want.name, "question is closed after a hit");

  // skip
  await post("ask", { pid, round, idx: 1 });
  r = await post("resolve", { pid, round, idx: 1, reason: "skip" });
  check(r.data.result && r.data.result.outcome === "skip" && !r.data.result.answer, "skip gives no loot", r);
  check(r.data.result.best === null || E.TIERS[r.data.result.best.tier], "rare answer is revealed after a question");

  // resume after reload
  r = await post("round", { pid, mode: "daily", day: today });
  check(r.data.results.length === 2 && r.data.results[0].answer === want.name, "resumed round keeps finished answers", r.data.results);

  // all answers: locked until the drop is finished, then every answer with pick counts
  check((await post("answers", { pid, round })).status === 409, "all answers are locked mid-drop");
  for (let i = 2; i < 7; i++) {
    await post("ask", { pid, round, idx: i });
    await post("resolve", { pid, round, idx: i, reason: "skip" });
  }
  r = await post("answers", { pid, round });
  const q0 = r.data && r.data.questions && r.data.questions[0];
  check(r.status === 200 && r.data.questions.length === 7 && q0 && q0.tiers[want.tier].includes(want.name),
    "finished drop reveals every answer", r);
  check(q0 && q0.counts[want.name] >= 1 && q0.players >= 1, "answers come with how many players picked them", q0 && { players: q0.players, counts: q0.counts });
  check((await post("answers", { pid: newPid(), round })).status === 404, "another player can't read the round's answers");

  // stats for the finished daily round
  check((await post("stats", { pid: newPid(), round })).status === 404, "another player can't read the round's stats");
  r = await post("stats", { pid, round });
  const st = r.data || {};
  const resumed = (await post("round", { pid, mode: "daily", day: today })).data;
  check(r.status === 200 && st.day === today && st.mode === "daily", "stats for a finished daily drop", r);
  check(st.score === points(resumed.results), "stats score matches the round's gold", { score: st.score, want: points(resumed.results) });
  check(Number.isInteger(st.players) && st.players >= 1 && Number.isInteger(st.mean), "stats count this day's daily players", st);
  check(Array.isArray(st.histogram) && st.histogram.length === 7 && st.histogram[0].min === 0 && st.histogram[6].max === 700
    && st.histogram.every((h, i) => h.min === i * 100), "histogram has 7 buckets of 100 gold covering 0-700", st.histogram);
  check(st.histogram && st.histogram.reduce((s, h) => s + h.n, 0) === st.players, "histogram sums to players", st);
  check(st.players < 5 ? st.percentile === null : st.percentile >= 0 && st.percentile <= 1, "percentile is 0..1, or null under 5 players", st);

  // practice + guess limit
  const p2 = newPid();
  r = await post("round", { pid: p2, mode: "practice" });
  const pr = r.data.round;
  check(r.status === 200 && pr !== round, "practice round is separate");
  await post("ask", { pid: p2, round: pr, idx: 0 });
  let last;
  for (let i = 0; i < 41; i++) last = await post("guess", { pid: p2, round: pr, idx: 0, text: "nope " + i });
  check(last.data.limited === true, "guesses are capped per question", last);

  // archive: replay a past drop
  const open = { first: utcDay(Date.now() - 12 * HOUR), last: utcDay(Date.now() + 14 * HOUR) };
  const ap = newPid();
  for (const [day, why] of [[0, "drop #0"], [open.last, "the newest drop"], [open.last + 3, "a future drop"], ["x", "a non-number"], [1.5, "a fraction"]]) {
    r = await post("round", { pid: ap, mode: "archive", day });
    check(r.status === 400 && r.data.error === "That drop isn't in the archive yet.", `archive refuses ${why}`, r);
  }
  r = await post("round", { pid: ap, mode: "archive", day: 1 });
  const ar = r.data && r.data.round;
  check(r.status === 200 && r.data.mode === "archive" && r.data.day === 1 && r.data.results.length === 0, "archive round for drop #1 starts", r);
  check(r.data.prompts.map(p => p.id).join() === E.promptsForDay(bank, 1).map(p => p.id).join(), "archive uses that day's daily questions");
  await post("ask", { pid: ap, round: ar, idx: 0 });
  const aw = firstAnswer(r.data.prompts[0].id);
  r = await post("guess", { pid: ap, round: ar, idx: 0, text: aw.name });
  check(r.data && r.data.hit === true && r.data.result.tier === aw.tier, "guessing works in archive rounds", r);
  const dailyBest = E.showcase(bank.find(p => p.id === r.data.result.id), 1 * 31 + 0);
  check(JSON.stringify(r.data.result.best) === JSON.stringify(dailyBest), "archive uses the daily seed for the rare answer");
  r = await post("round", { pid: ap, mode: "archive", day: 1 });
  check(r.data.round === ar && r.data.mode === "archive" && r.data.results.length === 1, "second archive request resumes the same round", r);
  check((await post("stats", { pid: ap, round: ar })).status === 409, "stats are locked mid-drop");
  for (let i = 1; i < 7; i++) {
    await post("ask", { pid: ap, round: ar, idx: i });
    await post("resolve", { pid: ap, round: ar, idx: i, reason: "skip" });
  }
  r = await post("stats", { pid: ap, round: ar });
  check(r.status === 200 && r.data.mode === "archive" && r.data.day === 1 && r.data.score === E.TIERS[aw.tier].points,
    "stats for a finished archive round", r);
  check(r.data.histogram.reduce((s, h) => s + h.n, 0) === r.data.players && (r.data.players ? r.data.mean !== null : r.data.mean === null),
    "archive stats compare against daily players only", r.data);
  r = await post("answers", { pid: ap, round: ar });
  check(r.status === 200 && r.data.mode === "archive", "answers work for a finished archive round");

  // archive of a day the player already played as a daily returns the daily round
  const dp = newPid();
  r = await post("round", { pid: dp, mode: "daily", day: open.first });
  const dr = r.data && r.data.round, drPrompts = r.data && r.data.prompts;
  check(r.status === 200, `daily round for drop #${open.first}`, r);
  r = await post("round", { pid: dp, mode: "archive", day: open.first });
  check(r.status === 200 && r.data.round === dr && r.data.mode === "daily", "archive request for a played day returns the daily round", r);

  // quota: archive rounds share the practice quota (needs a server started with a small PRACTICE_PER_DAY)
  if (QUOTA) {
    const qip = randomIp(), qpid = newPid();
    let made = 0, hit = null;
    for (let i = 0; i <= QUOTA && !hit; i++) {
      const res = i % 2
        ? await post("round", { pid: i === 1 ? qpid : newPid(), mode: "archive", day: 1 }, qip)
        : await post("round", { pid: newPid(), mode: "practice" }, qip);
      if (res.status === 200) made++; else hit = res;
    }
    check(made === QUOTA && hit && hit.status === 429 && /practice/.test(hit.data.error), `practice + archive rounds share a quota of ${QUOTA}`, { made, hit });
    r = await post("round", { pid: qpid, mode: "archive", day: 1 }, qip);
    check(r.status === 200 && r.data.mode === "archive", "resuming an archive round is not blocked by the quota", r);
    r = await post("round", { pid: newPid(), mode: "archive", day: 1 }, qip);
    check(r.status === 429, "a new archive round is blocked by the quota", r);
    r = await post("round", { pid: newPid(), mode: "daily", day: today }, qip);
    check(r.status === 200, "daily rounds are not limited by the quota", r);
  } else {
    console.log("skip quota test (start the server with --var PRACTICE_PER_DAY:N and pass --quota=N)");
  }

  // static files and secrets
  let res = await fetch(`${BASE}/`);
  check(res.ok && (await res.text()).includes("Loot Drop"), "page is served");
  for (const f of ["/worker/bank.json", "/bank.json", "/js/data/prompts.js", "/data/lootdrop.db", "/wrangler.jsonc"]) {
    res = await fetch(BASE + f);
    const body = await res.text();
    check(!body.includes(want.name) && !body.includes("database_id"), `${f} does not leak answers or config`);
  }
  check((await fetch(`${BASE}/api/round`)).status === 405, "GET on the API is refused");
  res = await fetch(`${BASE}/`);
  const csp = res.headers.get("content-security-policy") || "";
  check(csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'"), "page sends a Content-Security-Policy", csp);
  check(res.headers.get("x-content-type-options") === "nosniff", "page sends nosniff");
  res = await fetch(`${BASE}/_headers`);
  check(!(await res.text()).includes("Content-Security-Policy"), "_headers file itself is not served");
  res = await fetch(`${BASE}/api/guess`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ pid, round, idx: 0, text: "x".repeat(5000) }) });
  check(res.status === 413, "oversized request is refused", res.status);

  // timeout (server clock)
  if (!QUICK) {
    // (the first daily round is finished by now, so use the untouched daily round from the archive checks)
    await post("ask", { pid: dp, round: dr, idx: 0 });
    console.log("     waiting 27.5 s for the server clock...");
    await new Promise(res => setTimeout(res, 27500));
    const name = firstAnswer(drPrompts[0].id).name;
    r = await post("guess", { pid: dp, round: dr, idx: 0, text: name });
    check(r.data.result && r.data.result.outcome === "timeout" && !r.data.result.answer, "a correct answer after the clock runs out doesn't count", r);
  }

  // Rate limit last: it locks this machine out of new rounds for a minute.
  const burst = await Promise.all(Array.from({ length: 30 }, () => post("round", { pid: newPid(), mode: "practice" })));
  check(burst.some(x => x.status === 429), "too many new rounds in a minute are refused (429)", burst.map(x => x.status).join(","));

  console.log(failed ? `\n${failed} failed` : "\nall passed");
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
