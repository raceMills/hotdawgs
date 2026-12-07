// The pool's background clock, run every 10 minutes by GitHub Actions.
//  - Opens the draft once the week's field is posted (PGA Tour field.json or ESPN)
//  - Auto-picks for whoever's pick clock has run out (their queue first)
//  - Settles finished weeks: winner and payouts, straight from the final leaderboard
//  - Sends phone notifications: draft open, on the clock, auto-picked, draft done, results
// Uses the same rules file as the app (core.js). Notifications need the
// VAPID_PRIVATE_KEY repository secret; without it everything else still runs.
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const C = require("../core.js");

const html = readFileSync("index.html", "utf8");
const DB = html.match(/SUPABASE_URL = "([^"]+)"/)[1];
const KEY = html.match(/SUPABASE_KEY = "([^"]+)"/)[1];
const APP_URL = process.env.APP_URL || "https://racemills.github.io/hotdawgs/";
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || "BAyYGAS98RtfK9KtuSmWJwE_GpNDsmOUo6mEDEClKumfHA26w38r7xM41C3FAj5exzCe_mFEEkUdV4EU3hL_x_s";
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || "";
const ESPN = "https://site.api.espn.com/apis/site/v2/sports/golf/pga/scoreboard";
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
const NOW = Number(process.env.TICK_NOW) || Date.now();
const DRY = process.env.DRY_RUN === "1";
const log = (...a) => console.log(...a);
let QUIET = C.quietAt(NOW); // overnight (11pm–7am Central, or earlier if set): notifications wait for morning

// ---------- Database ----------
const isObj = (o) => o && typeof o === "object" && !Array.isArray(o);
function deepMerge(t, s) {
  for (const k of Object.keys(s)) {
    if (isObj(s[k]) && isObj(t[k])) deepMerge(t[k], s[k]);
    else t[k] = s[k];
  }
  return t;
}
async function getRow(table, col, val) {
  const r = await fetch(`${DB}/rest/v1/${table}?${col}=eq.${val}&select=*`, { headers: H });
  if (!r.ok) throw new Error(`Read ${table} failed: ${r.status} ${await r.text()}`);
  return (await r.json())[0] || null;
}
// Merge into the freshest copy so we never clobber a pick made seconds ago
async function patchRow(table, key, patch) {
  const [col, val] = Object.entries(key)[0];
  const row = await getRow(table, col, val);
  const data = deepMerge(row ? row.data : {}, patch);
  if (DRY) { log(`[dry run] ${table} ${val}:`, JSON.stringify(patch)); return data; }
  const r = await fetch(`${DB}/rest/v1/${table}`, {
    method: "POST",
    headers: { ...H, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ ...key, data })
  });
  if (!r.ok) throw new Error(`Write ${table} failed: ${r.status} ${await r.text()}`);
  return data;
}
const loadWeek = async (w) => ((await getRow("pool_weeks", "week", w)) || {}).data || {};
const saveWeek = (w, patch) => patchRow("pool_weeks", { week: w }, patch);

// ---------- Golf data ----------
async function board(start) {
  try {
    const r = await fetch(ESPN + (start ? "?dates=" + start.replace(/-/g, "") : ""));
    if (!r.ok) return null;
    const json = await r.json();
    const ev0 = ((json && json.events) || [])[0];
    const saved = ev0 && ev0.date ? savedField(String(ev0.date).slice(0, 10)) : null;
    return C.parseScoreboard(json, { tees: saved && saved.tees });
  } catch (e) { return null; }
}
function savedField(start) {
  if (!existsSync("field.json")) return null;
  const e = (JSON.parse(readFileSync("field.json", "utf8")).events || []).find(x => x.start === start);
  return e && e.players.length ? e : null;
}
const rankings = existsSync("rankings.json") ? JSON.parse(readFileSync("rankings.json", "utf8")).players : [];
const rankOf = C.rankLookup(rankings);

// The week's field, the same way the app builds it: ESPN's field, else the PGA Tour's
async function weekField(doc) {
  const t = doc.tournament;
  const b = await board(t && t.start);
  const sameEvent = b && b.event && (!t || b.event.start === t.start);
  let players = sameEvent ? b.players : [];
  if (!players.length && t) {
    const saved = savedField(t.start);
    if (saved) players = saved.players.map((p, i) => ({ name: p.name, pos: i + 1 }));
  }
  return { board: sameEvent ? b : null, golfers: C.buildField(players, rankOf), tourney: t || (b && b.event) };
}
const shortName = (n) => (n || "").replace(/\s+(pres\.?|presented) by .*$/i, "");

// ---------- Notifications ----------
let webpush = null;
if (VAPID_PRIVATE) {
  try {
    webpush = (await import("web-push")).default;
    webpush.setVapidDetails("mailto:hotdawgs-bot@users.noreply.github.com", VAPID_PUBLIC, VAPID_PRIVATE);
  } catch (e) { log("web-push not available:", e.message); webpush = null; }
} else log("No VAPID_PRIVATE_KEY secret yet: notifications are recorded but not sent.");

let config = {};
const outbox = []; // { to: [members], title, body, tag }
function notify(to, title, body, tag) { outbox.push({ to: [].concat(to), title, body, tag }); }
async function flush() {
  const gone = {};
  for (const n of outbox) {
    for (const m of n.to) {
      const subs = (config.push || {})[m] || {};
      for (const [k, sub] of Object.entries(subs)) {
        if (!sub || !sub.endpoint) continue;
        log(`notify ${m}: ${n.title} | ${n.body}`);
        if (!webpush || DRY) continue;
        try {
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify({ title: n.title, body: n.body, tag: n.tag, url: APP_URL }), { TTL: 6 * 3600 });
        } catch (e) {
          log(`  push failed (${e.statusCode || e.message})`);
          if (e.statusCode === 404 || e.statusCode === 410) (gone[m] = gone[m] || {})[k] = null;
        }
      }
    }
  }
  if (Object.keys(gone).length) await patchRow("pool_config", { id: "main" }, { push: gone });
}

// ---------- The tick ----------
async function draftTick(w) {
  let doc = await loadWeek(w);
  const { golfers, tourney } = await weekField(doc);
  const ev = shortName(tourney && tourney.name) || `Week ${C.seasonWeek(w, config)}`;
  const sent = doc.notified || {};
  const mark = {};
  const once = (key, fn) => { if (!QUIET && !sent[key] && !mark[key]) { fn(); mark[key] = NOW; } };
  const patch = {};

  const fieldUp = golfers.length > 0;
  const open = fieldUp || !!doc.forceOpen;
  let st = C.draftState(w, doc.picks || {});
  if (fieldUp && !doc.draftOpenAt && !st.complete) { patch.draftOpenAt = NOW; doc.draftOpenAt = NOW; log(`Week ${C.seasonWeek(w, config)}: field is posted (${golfers.length} golfers). Draft open.`); }
  if (open && !st.complete) {
    once("open", () => notify(C.MEMBERS, `🌭 Week ${C.seasonWeek(w, config)} draft is open`, `The ${ev} field is set. ${st.board[0].m} picks first.`, `open-${w}`));

    // "Draft from my queue as soon as I'm up": make those picks right away, in a row if
    // several people in a row turned it on
    for (let n = 0; n < 12 && golfers.length; n++) {
      const qa = C.queueAutoPick(doc, w, golfers);
      if (!qa) break;
      const kind = qa.golfer.hot ? "hot" : "dawg";
      const pp = C.pickPatch(doc, w, qa.m, qa.golfer.name, kind, true, "queue", Date.now());
      await saveWeek(w, pp);
      log(`Week ${C.seasonWeek(w, config)}: drafted ${qa.golfer.name} (${kind}) for ${qa.m} from their queue (auto-draft on).`);
      doc = await loadWeek(w);
      st = C.draftState(w, doc.picks || {});
      once(`qauto-${Object.keys(pp.pickLog)[0]}`, () => notify(qa.m, "⚡ Drafted from your queue", `${qa.golfer.name} is your ${kind}. Your queue did the work.`, `auto-${w}`));
    }

    // Clock ran out: auto-pick (one per tick; the next person's clock starts now)
    const ci = C.clockInfo(doc, config, NOW);
    if (ci && ci.due && golfers.length) {
      const m = st.onClock;
      const mine = (doc.picks || {})[m] || {};
      const choice = C.chooseAutoPick(golfers, C.entriesOf(doc.picks).map(e => e.name), mine, (doc.queues || {})[m]);
      if (choice) {
        const g = choice.golfer, kind = g.hot ? "hot" : "dawg";
        const pp = C.pickPatch(doc, w, m, g.name, kind, true, "clock", NOW);
        await saveWeek(w, pp);
        log(`Week ${C.seasonWeek(w, config)}: auto-picked ${g.name} (${kind}) for ${m}${choice.fromQueue ? " from their queue" : ""}.`);
        doc = await loadWeek(w);
        st = C.draftState(w, doc.picks || {});
        once(`auto-${pp.pickLog && Object.keys(pp.pickLog)[0]}`, () => notify(m, "⏱ Your clock ran out", `Auto-picked ${g.name} as your ${kind}${choice.fromQueue ? " (from your queue)" : ""}.`, `auto-${w}`));
      }
    }
    if (!st.complete) {
      const ci2 = C.clockInfo(doc, config, NOW);
      // The first picker already heard about it in the "draft is open" note
      if (st.clock === 0 && mark.open) mark["clock-0"] = NOW;
      const joke = C.nudgeLine(st.onClock, NOW);
      const prev = st.clock > 0 ? ((doc.pickLog || {})[st.clock - 1] || null) : null;
      const roast = prev && prev.name ? C.pickLine(prev.m, prev.name, prev.kind, (golfers.find(g => g.name === prev.name) || {}).rank, Math.floor(NOW / 60000) + 3) + " " : "";
      const timing = ci2 && !ci2.waiting ? ` Auto-pick in ${Math.round(ci2.leftMs / 3600000 * 10) / 10}h.` : ci2 && ci2.waiting ? " No clock until Wednesday 7am, but early picks are welcome." : "";
      once(`clock-${st.clock}`, () => {
        // The person who's up
        notify(st.onClock, "🌭 You're on the clock!",
          `${(l => l[0].toUpperCase() + l.slice(1))(joke.replace(/^@\S+, /, ""))} Week ${C.seasonWeek(w, config)}, pick ${st.clock + 1} of ${st.total}.${timing}`, `clock-${w}`);
        // Everyone else, so the whole group can heckle
        notify(C.MEMBERS.filter(m => m !== st.onClock && !(prev && prev.m === m && !prev.auto)), `🌭 ${st.onClock} is up (pick ${st.clock + 1} of ${st.total})`, roast + joke, `clock-${w}`);
        // The person who just picked gets the roast without the reminder
        if (prev && prev.m !== st.onClock && !prev.auto) notify(prev.m, `🌭 ${st.onClock} is up`, roast + joke, `clock-${w}`);
      });
    }
  }
  if (st.complete && C.entriesOf(doc.picks).length) {
    once("done", () => notify(C.MEMBERS, `✅ Week ${C.seasonWeek(w, config)} draft is done`, `All ${st.total} picks are in for the ${ev}. Let the sweat begin.`, `done-${w}`));
  }
  if (Object.keys(mark).length) patch.notified = mark;
  if (Object.keys(patch).length) await saveWeek(w, patch);
}

// Chicago calendar day and hour for a moment
function chicago(ms) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", hourCycle: "h23" }).formatToParts(new Date(ms));
  const g = (t) => parts.find(p => p.type === t).value;
  return { day: `${g("year")}-${g("month")}-${g("day")}`, hour: Number(g("hour")) % 24 };
}
const dayBefore = (iso) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
const ordinal = (n) => { const s = ["th", "st", "nd", "rd"], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); };
const where = (posText) => { const n = parseInt(String(posText).replace("T", ""), 10); if (!n) return posText;
  return n === 1 && !/^T/.test(posText) ? "leading the tournament" : /^T/.test(posText) ? `tied for ${ordinal(n)}` : `in ${ordinal(n)}`; };
const thruNum = (t) => t === "F" ? 18 : (parseInt(t, 10) || 0);

// Before the tournament: withdrawals and the night-before reminder.
// During it: lead changes on Sunday and eagles by pool golfers.
async function liveTick(w) {
  const doc = await loadWeek(w);
  const t = doc.tournament;
  const entries = C.entriesOf(doc.picks);
  if (!t || !entries.length) return;
  const b = await board(t.start);
  const sameEvent = b && b.event && b.event.start === t.start;
  const started = sameEvent && b.players.some(p => p.posText && p.posText !== "—");
  const sent = doc.notified || {};
  const mark = {}, patch = {};
  const once = (key, fn) => { if (!QUIET && !sent[key] && !mark[key]) { fn(); mark[key] = NOW; } };
  const ev = shortName(t.name);
  const commish = config.commissioner || "Race";

  if (!started && !(sameEvent && b.event.final)) {
    // Withdrawals: a picked golfer is no longer in a full field
    let players = sameEvent ? b.players.map(p => ({ name: p.name })) : [];
    const saved = savedField(t.start);
    const need = saved ? Math.min(60, Math.max(10, saved.players.length - 2)) : 60;
    if (players.length < need) players = saved ? saved.players.map(p => ({ name: p.name })) : [];
    if (players.length >= need) {
      C.matchPickNames(players, entries.map(e => e.name));
      for (const e of entries) {
        if (players.some(p => p.name === e.name)) continue;
        log(`Week ${C.seasonWeek(w, config)}: ${e.name} (${e.who}) is no longer in the field.`);
        once(`wd-${e.name}`, () => {
          notify(e.who, "⚠️ Your golfer withdrew", `${e.name} is out of the ${ev}. Open the app to pick a replacement (anyone who hasn't teed off).`, `wd-${w}`);
          if (commish !== e.who) notify(commish, "⚠️ Withdrawal", `${e.name} (${e.who}'s ${e.kind}) is out of the ${ev}. They can pick a replacement in the app.`, `wd-${w}`);
        });
      }
    }
    // Night before: anyone with an empty slot
    const c = chicago(NOW);
    const st = C.draftState(w, doc.picks || {});
    if (!st.complete && c.day === dayBefore(t.start) && c.hour >= 19) {
      const empty = C.MEMBERS.filter(m => { const p = (doc.picks || {})[m] || {}; return !p.hot || !p.dawg; });
      once("lockremind", () => empty.forEach(m => {
        const p = (doc.picks || {})[m] || {};
        const slot = !p.hot && !p.dawg ? "hot and dawg slots are" : !p.hot ? "hot slot is" : "dawg slot is";
        notify(m, "⏰ Tee off is tomorrow", `Your ${slot} still empty for the ${ev}. ${st.onClock === m ? "You're on the clock right now." : `${st.onClock} is on the clock.`}`, `lock-${w}`);
      }));
    }
  } else if (started && !b.event.final) {
    C.matchPickNames(b.players, entries.map(e => e.name));
    const find = (n) => b.players.find(p => p.name === n);
    const finishes = {};
    entries.forEach(e => { const p = find(e.name); finishes[e.name] = p ? p.pos : 999; });
    const ranked = b.players.filter(p => p.pos < 999).sort((x, y) => x.pos - y.pos);
    const r = C.computeWeek(entries, finishes, ranked[0] && ranked[0].name, ranked[1] && ranked[1].name, rankOf, config.amounts, t.name);
    // Lead changes: tracked all week, announced in the final round
    if (r.winner && r.winner !== doc.liveLeader) {
      patch.liveLeader = r.winner;
      if (doc.liveLeader && b.event.round >= 4 && !QUIET) {
        const best = entries.filter(e => e.who === r.winner).map(e => ({ e, p: find(e.name) })).filter(x => x.p).sort((x, y) => x.p.pos - y.p.pos)[0];
        const amt = r.rules.reduce((sum, id) => sum + C.amountFor(id, config.amounts), 0);
        notify(C.MEMBERS, `🔄 ${r.winner} takes the lead!`, `${best ? `${best.e.name} is ${where(best.p.posText)} (${best.p.toPar}${best.p.thru ? ", thru " + best.p.thru : ""}). ` : ""}${doc.liveLeader} drops out of the money. $${amt} each on the line.`, `lead-${w}`);
      }
    }
    // Withdrawals mid-tournament: everyone has teed off, so there's no replacement
    for (const e of entries) {
      const p = find(e.name);
      if (!p || p.posText !== "WD") continue;
      once(`wd-${e.name}`, () => {
        notify(e.who, "⚠️ Your golfer withdrew", `${e.name} withdrew from the ${ev}. Everyone has teed off, so there's no replacement this week.`, `wd-${w}`);
        notify(C.MEMBERS.filter(m => m !== e.who), "⚠️ Withdrawal", `${e.name} (${e.who}'s ${e.kind}) withdrew from the ${ev}.`, `wd-${w}`);
      });
    }
    // Eagles: a pool golfer's score drops 2+ on a single hole
    const snap = {};
    for (const e of entries) {
      const p = find(e.name);
      if (!p) continue;
      const score = C.parsePar(p.toPar), thru = thruNum(p.thru);
      snap[e.name] = [score, thru];
      const prev = (doc.liveSnap || {})[e.name];
      if (prev && thru === prev[1] + 1 && prev[0] - score >= 2 && prev[0] - score <= 3) {
        const big = prev[0] - score >= 3;
        once(`eagle-${e.name}-${b.event.round}-${thru}`, () => notify(C.MEMBERS, big ? "🤯 ALBATROSS (or an ace)!" : "🦅 EAGLE!",
          `${e.name} (${e.who}'s ${e.kind}) just made ${big ? "a 3-under" : "eagle"} on hole ${thru}. Now ${p.toPar}, ${where(p.posText)}.`, `eagle-${w}`));
      }
    }
    patch.liveSnap = snap;
  }
  if (Object.keys(mark).length) patch.notified = mark;
  if (Object.keys(patch).length) await saveWeek(w, patch);
}

// Payment nudges: Tuesday is gentle, Thursday is louder (10am Central or later)
async function nudgeTick(cur) {
  const c = chicago(NOW);
  const dow = new Date(c.day + "T12:00:00Z").getUTCDay(); // 2 = Tue, 4 = Thu
  if ((dow !== 2 && dow !== 4) || c.hour < 10 || QUIET) return;
  const from = Math.max(config.seasonStartWeek || 1, cur - 3);
  for (let w = from; w <= cur; w++) {
    const doc = await loadWeek(w);
    const s = doc.settle;
    if (!s || !s.winner || (s.at && NOW - s.at < 12 * 3600000)) continue;
    const amt = (s.rules || []).reduce((t, id) => t + C.amountFor(id, config.amounts), 0);
    const players = [...new Set(C.entriesOf(doc.picks).map(e => e.who))];
    const owe = players.filter(m => m !== s.winner && !(doc.paid || {})[m]);
    if (!owe.length) continue;
    const mark = {};
    for (const m of owe) {
      const key = `nudge-${m}-${c.day}`;
      if ((doc.notified || {})[key]) continue;
      if (dow === 2) notify(m, "🌭 Friendly reminder", `You owe ${s.winner} $${amt} for week ${C.seasonWeek(w, config)}. One tap in the app opens Venmo.`, `nudge-${w}`);
      else notify(m, "🚨 Coach Frank has noticed", `Still unpaid: $${amt} to ${s.winner} for week ${C.seasonWeek(w, config)}. The whole pool can see your name on the Money tab.`, `nudge-${w}`);
      mark[key] = NOW;
    }
    if (Object.keys(mark).length) await saveWeek(w, { notified: mark });
  }
}

// Someone started a watch party in the app: ping everyone else (once per party)
async function partyTick(w) {
  const doc = await loadWeek(w);
  const p = doc.party;
  if (!p || !p.at || NOW - p.at > 30 * 60000 || (doc.notified || {})[`party-${p.at}`] || QUIET) return;
  const t = doc.tournament;
  notify(C.MEMBERS.filter(m => m !== p.host), `🍿 ${p.host} started a watch party`,
    `${t ? shortName(t.name) + " " : ""}${p.network ? `on ${p.network}` : "is on"}. Jump on the FaceTime and open the app for live pool standings.`, `party-${w}`);
  await saveWeek(w, { notified: { [`party-${p.at}`]: NOW } });
}

async function settleTick(w) {
  const doc = await loadWeek(w);
  const t = doc.tournament;
  if (!C.entriesOf(doc.picks).length) return;
  let settle = doc.settle;
  if (!(settle && settle.winner)) {
    const b = t ? await board(t.start) : null;
    if (!b || !b.event || !b.event.final || (t && b.event.start !== t.start)) return;
    const patch = C.settlePatch(doc, b, rankOf, config.amounts, NOW);
    if (!patch) return;
    await saveWeek(w, patch);
    settle = patch.settle;
    log(`Week ${C.seasonWeek(w, config)}: final. ${settle.winner} wins (${settle.rules.join(", ")}).`);
  }
  if ((doc.notified || {}).settled || QUIET) return;
  const amt = settle.rules.reduce((s, id) => s + C.amountFor(id, config.amounts), 0);
  const ev = shortName(t && t.name) || `Week ${C.seasonWeek(w, config)}`;
  notify(settle.winner, `🏆 You won week ${C.seasonWeek(w, config)}!`, `The ${ev} is final. Everyone owes you $${amt}. Watch for those Venmos.`, `paid-${w}`);
  notify(C.MEMBERS.filter(m => m !== settle.winner), `🏁 ${settle.winner} wins week ${C.seasonWeek(w, config)}`, `The ${ev} is final. You owe ${settle.winner} $${amt}. Pay in the app.`, `paid-${w}`);
  await saveWeek(w, { notified: { settled: NOW } });
}

config = ((await getRow("pool_config", "id", "main")) || {}).data || {};
const cur = config.currentWeek || 1;
QUIET = C.quietAt(NOW, config.quietFrom);
if (QUIET) log("Quiet hours (overnight Central): the pick clock is paused and notifications wait until morning.");
for (const w of [cur - 1, cur]) {
  if (w < 1) continue;
  try { await settleTick(w); } catch (e) { log(`Week ${C.seasonWeek(w, config)} settle: ${e.message}`); }
}
try { await draftTick(cur); } catch (e) { log(`Week ${cur} draft: ${e.message}`); }
try { await liveTick(cur); } catch (e) { log(`Week ${cur} live: ${e.message}`); }
try { await partyTick(cur); } catch (e) { log(`Week ${cur} party: ${e.message}`); }
try { await nudgeTick(cur); } catch (e) { log(`Payment nudges: ${e.message}`); }
// One-time ping for anyone who hasn't added their group-chat number/email yet
try {
  if (!QUIET) {
    const need = []; // retired: group texts use the share sheet, no contacts needed
    for (const m of need) notify(m, "💬 10-second setup", m === "Zach"
      ? "Add your Hot Dawgs chat info in the app. Heads up: you're in the group by your Yahoo email, so enter that email, not your phone number."
      : "Add the number the Hot Dawgs group chat uses for you, so nudges and payouts go straight to the group.", "setup");
    if (need.length) await patchRow("pool_config", { id: "main" }, { setupPinged: Object.fromEntries(need.map(m => [m, NOW])) });
  }
} catch (e) { log(`Setup ping: ${e.message}`); }
await flush();
