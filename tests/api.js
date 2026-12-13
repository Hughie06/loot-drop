// End-to-end checks against a running server: `npm run dev` in one terminal, then `node tests/api.js`.
// Another server: node tests/api.js https://loot-drop.example.workers.dev   (add --quick to skip the 27 s timeout test)
const path = require("path");
const bank = require(path.join(__dirname, "../worker/bank.json"));
const E = require(path.join(__dirname, "../public/js/engine.js"));

const BASE = process.argv.slice(2).find(a => !a.startsWith("--")) || "http://localhost:8787";
const QUICK = process.argv.includes("--quick");
const newPid = () => "test-" + Math.random().toString(36).slice(2) + Date.now().toString(36);

let failed = 0;
const check = (ok, label, extra) => { console.log(`${ok ? "ok  " : "FAIL"} ${label}`); if (!ok) { failed++; if (extra !== undefined) console.log("     ", JSON.stringify(extra)); } };

async function post(route, body) {
  const res = await fetch(`${BASE}/api/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => null) };
}
const answerFor = id => bank.find(p => p.id === id).answers;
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

  // practice + guess limit
  const p2 = newPid();
  r = await post("round", { pid: p2, mode: "practice" });
  const pr = r.data.round;
  check(r.status === 200 && pr !== round, "practice round is separate");
  await post("ask", { pid: p2, round: pr, idx: 0 });
  let last;
  for (let i = 0; i < 41; i++) last = await post("guess", { pid: p2, round: pr, idx: 0, text: "nope " + i });
  check(last.data.limited === true, "guesses are capped per question", last);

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
    await post("ask", { pid, round, idx: 2 });
    console.log("     waiting 27.5 s for the server clock...");
    await new Promise(res => setTimeout(res, 27500));
    const name = firstAnswer(prompts[2].id).name;
    r = await post("guess", { pid, round, idx: 2, text: name });
    check(r.data.result && r.data.result.outcome === "timeout" && !r.data.result.answer, "a correct answer after the clock runs out doesn't count", r);
  }

  // Rate limit last: it locks this machine out of new rounds for a minute.
  const burst = await Promise.all(Array.from({ length: 30 }, () => post("round", { pid: newPid(), mode: "practice" })));
  check(burst.some(x => x.status === 429), "too many new rounds in a minute are refused (429)", burst.map(x => x.status).join(","));

  console.log(failed ? `\n${failed} failed` : "\nall passed");
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
