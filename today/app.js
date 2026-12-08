/* Today: a phone front end for life-os/next.md.
 *
 * Shows Overdue + Today. One tap = done. "Later" moves an item to a day you pick (and counts the move, ↻).
 * Writes next.md with the same rules as scripts/brief.py, so the 6:45 roll-up keeps working:
 *   done    -> "- [x] text · done Dec 8"      dropped -> "- [x] text · dropped Dec 8"
 *   later   -> moved under that day's heading, ↻ +1, "was …" removed
 *   add     -> "- [ ] text" under the chosen day
 * Every tap is saved on this phone first, then synced. Repo name and key live only in this phone's storage.
 * This file holds no personal data.
 */
"use strict";
const APP_VERSION = "Dec 8 · v1";
const NS = "today:";   // storage prefix: other apps share this web address

// ------------------------------------------------------------ storage
const LS = {
  get(k, d) { try { const v = localStorage.getItem(NS + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(NS + k, JSON.stringify(v)); } catch {} },
};
let cfg = LS.get("cfg", { repo: "", token: "", branch: "main" });
let cache = LS.get("cache", null);   // { text, sha, at }
let ops = LS.get("ops", []);
let view = "today";                  // today | week | settings
let syncState = "";
const API = "https://api.github.com";
const FILE = "next.md";

// ------------------------------------------------------------ helpers
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function toast(msg, ms = 2400) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), ms); }
function b64decode(b64) { const bin = atob(b64.replace(/\s/g, "")); return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))); }
function b64encode(text) { const bytes = new TextEncoder().encode(text); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin); }
const oneLine = (s) => String(s || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();

// Dates are "YYYY-MM-DD" strings; arithmetic in UTC so time zones never shift a day.
function todayISO() {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t).value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}
const D = (iso) => new Date(iso + "T00:00:00Z");
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => iso(new Date(D(s).getTime() + n * 864e5));
const dow = (s) => D(s).getUTCDay();
const label = (s) => `${DAYS[dow(s)]} ${MONTHS[D(s).getUTCMonth()]} ${D(s).getUTCDate()}`;
const short = (s) => `${MONTHS[D(s).getUTCMonth()]} ${D(s).getUTCDate()}`;

// ------------------------------------------------------------ next.md model (port of scripts/brief.py)
const DATE_RE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? (\d{1,2})\b/g;
function resolve(month, day, today) {
  const ty = +today.slice(0, 4); let best = null;
  for (const y of [ty - 1, ty, ty + 1]) {
    const d = new Date(Date.UTC(y, month - 1, day));
    if (d.getUTCMonth() !== month - 1) continue;
    const s = iso(d);
    if (best === null || Math.abs(D(s) - D(today)) < Math.abs(D(best) - D(today))) best = s;
  }
  return best;
}
function headingDates(text, today) {
  const found = [...text.matchAll(DATE_RE)].map((m) => resolve(MONTHS.indexOf(m[1].slice(0, 3)) + 1, +m[2], today));
  return found.length ? [found[0], found[found.length - 1]] : null;
}
function core(line) {
  let t = line.trim().replace(/^- \[[ xX]\] /, "");
  t = t.replace(/ · (?:was|done|dropped) [A-Z][a-z]{2} \d{1,2}\b/g, "");
  t = t.replace(/ ?↻\d+/g, "");
  return t.trim();
}
const moves = (line) => { const m = line.match(/↻(\d+)/); return m ? +m[1] : 0; };
function setMoves(line, n) {
  line = line.replace(/ ?↻\d+/g, "");
  const m = line.match(/ · (?:was|done) /);
  return m ? line.slice(0, m.index) + ` ↻${n}` + line.slice(m.index) : `${line} ↻${n}`;
}
const stripWas = (line) => line.replace(/ · was [A-Z][a-z]{2} \d{1,2}\b/g, "");
const isDone = (l) => /^- \[[xX]\]/.test(l);

function parse(text, today) {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.trim() === "## Ongoing");
  if (i < 0) throw new Error("next.md has no '## Ongoing' heading");
  const model = { preamble: lines.slice(0, i).join("\n").replace(/\s+$/, "") + "\n", ongoing: [], overdue: [], groups: [] };
  let bucket = null;
  for (const l of lines.slice(i)) {
    const s = l.trim();
    if (s.startsWith("## ") || s.startsWith("### ")) {
      let title = s.replace(/^#+/, "").trim();
      if (title === "Ongoing") bucket = model.ongoing;
      else if (title === "Overdue") bucket = model.overdue;
      else {
        const ds = headingDates(title, today);
        if (ds) {
          title = title.replace(/^Today · /, "");
          let g = model.groups.find((g) => g.title === title);
          if (!g) { g = { title, start: ds[0], end: ds[1], items: [] }; model.groups.push(g); }
          bucket = g.items;
        } else bucket = null;
      }
      continue;
    }
    if (s.startsWith("- [")) { if (!bucket) throw new Error("Item outside a dated section: " + s.slice(0, 60)); bucket.push(s); }
  }
  return model;
}
function write(model, today) {
  let out = [model.preamble.replace(/\s+$/, ""), "", "## Ongoing", ...model.ongoing, "", "## Overdue"];
  out.push(...(model.overdue.length ? model.overdue : ["Nothing overdue."]));
  const groups = model.groups.filter((g) => g.items.length).sort((a, b) => (a.start + a.end).localeCompare(b.start + b.end));
  const tg = groups.filter((g) => g.start <= today && today <= g.end && g.start === g.end);
  out.push("", `## Today · ${label(today)}`);
  for (const g of tg) out.push(...g.items);
  if (!tg.some((g) => g.items.length)) out.push("Nothing dated today.");
  const week = groups.filter((g) => !tg.includes(g) && g.start <= addDays(today, 6) && g.end >= today);
  const later = groups.filter((g) => !tg.includes(g) && !week.includes(g));
  for (const [name, gs] of [["This week", week], ["Later", later]]) {
    if (gs.length) { out.push("", `## ${name}`); for (const g of gs) out.push("", `### ${g.title}`, ...g.items); }
  }
  return out.join("\n").replace(/\s+$/, "") + "\n";
}
// The part of the morning roll that's safe to do any time: days that have passed move to Overdue.
function overdueRoll(model, today) {
  for (const g of model.groups) if (g.end < today) {
    for (const l of g.items) model.overdue.push(l.includes(" · was ") ? l : `${l} · was ${short(g.end)}`);
    g.items = [];
  }
}
function lists(model) { return [model.ongoing, model.overdue, ...model.groups.map((g) => g.items)]; }
function find(model, c) { for (const lst of lists(model)) { const i = lst.findIndex((l) => core(l) === c); if (i >= 0) return [lst, i]; } return [null, -1]; }
function dayGroup(model, day) {
  let g = model.groups.find((g) => g.start === day && g.end === day);
  if (!g) { g = { title: label(day), start: day, end: day, items: [] }; model.groups.push(g); }
  return g;
}

// Apply one change. Returns [text, found].
function applyOp(text, op, today) {
  const model = parse(text, today);
  overdueRoll(model, today);
  if (op.kind === "add") {
    dayGroup(model, op.day).items.push(`- [ ] ${oneLine(op.text)}`);
    return [write(model, today), true];
  }
  const [lst, i] = find(model, op.core);
  if (!lst) return [text, false];
  const l = lst[i];
  if (op.kind === "done") lst[i] = `- [x] ${core(l)} · done ${short(op.at)}`;
  else if (op.kind === "drop") lst[i] = `- [x] ${core(l)} · dropped ${short(op.at)}`;
  else if (op.kind === "undo") lst[i] = op.orig;
  else if (op.kind === "later") { lst.splice(i, 1); dayGroup(model, op.day).items.push(setMoves(stripWas(l), moves(l) + 1)); }
  else if (op.kind === "edit") lst[i] = l.replace(core(l).split(" · ")[0], oneLine(op.text));
  return [write(model, today), true];
}
function applyAll(text, list, today) { let t = text; for (const op of list) t = applyOp(t, op, today)[0]; return t; }

// ------------------------------------------------------------ GitHub
async function gh(path, { method = "GET", body } = {}) {
  const r = await fetch(`${API}/repos/${cfg.repo}/${path}`, {
    method, cache: "no-store",
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) { let msg = ""; try { msg = (await r.json()).message || ""; } catch {} const e = new Error(`GitHub ${r.status}${msg ? ": " + msg : ""}`); e.status = r.status; throw e; }
  return r;
}
async function getFile() {
  const j = await (await gh(`contents/${FILE}?ref=${encodeURIComponent(cfg.branch || "main")}`)).json();
  return { text: b64decode(j.content).replace(/\r\n/g, "\n"), sha: j.sha };
}
async function putFile(text, sha, message) {
  const j = await (await gh(`contents/${FILE}`, { method: "PUT", body: { message, content: b64encode(text), sha, branch: cfg.branch || "main" } })).json();
  return j.content.sha;
}
async function load() { const f = await getFile(); cache = { text: f.text, sha: f.sha, at: Date.now() }; LS.set("cache", cache); }

// ------------------------------------------------------------ sync
function syncLabel() { return syncState === "syncing" ? "Saving…" : syncState === "bad" ? "Not saved yet" : ops.length ? `${ops.length} to save` : cache ? "Saved" : ""; }
function setSync(s) { syncState = s; const el = $("#sync"); if (el) { el.className = "sync " + s; el.textContent = syncLabel(); } }
let syncTimer;
function queue(op) {
  ops.push({ ...op, at: todayISO() }); LS.set("ops", ops); setSync("pending"); render();
  clearTimeout(syncTimer); syncTimer = setTimeout(sync, 3000);
}
function summary(list) {
  const n = (k) => list.filter((o) => o.kind === k).length;
  return [["done", "done"], ["later", "moved"], ["drop", "dropped"], ["add", "added"], ["edit", "edited"], ["undo", "undone"]].filter(([k]) => n(k)).map(([k, w]) => `${n(k)} ${w}`).join(", ");
}
async function sync() {
  if (!ops.length || syncState === "syncing" || !navigator.onLine) return;
  setSync("syncing"); const sending = ops.slice(); const today = todayISO();
  try {
    for (let a = 0; a < 3; a++) {
      const { text, sha } = await getFile();
      let next = text, lost = 0;
      for (const op of sending) { const [t, ok] = applyOp(next, op, today); next = t; if (!ok) lost++; }
      try {
        const newSha = next === text ? sha : await putFile(next, sha, `chore(next): from the Today app: ${summary(sending)}`);
        cache = { text: next, sha: newSha, at: Date.now() }; LS.set("cache", cache);
        ops = ops.slice(sending.length); LS.set("ops", ops);
        if (lost) toast(`${lost} item(s) had changed in next.md; refreshed.`, 4000);
        setSync(ops.length ? "pending" : ""); render(); if (ops.length) sync();
        return;
      } catch (e) { if (![409, 422].includes(e.status) || a === 2) throw e; }
    }
  } catch (e) {
    setSync("bad"); toast(e.status === 401 ? "The key was refused. Check Settings." : "Couldn't save yet; it'll retry.", 4000);
    clearTimeout(syncTimer); syncTimer = setTimeout(sync, 30000);
  }
}
window.addEventListener("online", sync);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(true); });
async function refresh(quiet = false) {
  if (!cfg.repo || !cfg.token) return;
  try { await load(); render(); sync(); if (!quiet) toast("Up to date"); }
  catch (e) { if (!quiet) toast(e.status === 401 ? "The key was refused. Check Settings." : "Offline; showing the saved copy."); }
}

// ------------------------------------------------------------ views
function inline(s) { return esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*(.+?)\*\*/g, "<b>$1</b>"); }
function row(l) {
  const c = core(l), parts = c.split(" · "), mv = moves(l), was = (l.match(/was ([A-Z][a-z]{2} \d{1,2})/) || [])[1];
  const meta = [...parts.slice(1), mv ? `<span class="${mv >= 3 ? "strike3" : ""}">↻${mv}</span>` : "", was ? `was ${was}` : ""].filter(Boolean).join(" · ");
  const done = isDone(l);
  return `<div class="titem${done ? " done" : ""}">
    <button class="tick" data-tick="${esc(c)}" aria-label="${done ? "Undo" : "Done"}">${done ? "✓" : ""}</button>
    <div class="txt"><div class="main">${inline(parts[0])}</div>${meta ? `<div class="meta">${meta}</div>` : ""}</div>
    ${done ? "" : `<button class="later" data-later="${esc(c)}">Later</button>`}</div>`;
}
function header(title, back) {
  return `<header class="top">${back ? `<button class="icon-btn" data-go="today" aria-label="Back">‹</button>` : ""}<h1>${esc(title)}</h1>
    <span id="sync" class="sync ${syncState}">${syncLabel()}</span>
    <button class="icon-btn" data-act="refresh" aria-label="Refresh">↻</button>
    ${back ? "" : `<button class="icon-btn" data-go="settings" aria-label="Settings">⚙</button>`}</header>`;
}
function todayView(model, today) {
  const tItems = model.groups.filter((g) => g.start === g.end && g.start === today).flatMap((g) => g.items);
  const open = [...model.overdue, ...tItems].filter((l) => !isDone(l));
  const doneToday = [...model.overdue, ...tItems].filter(isDone);
  const card = (title, items) => items.length ? `<h2>${title}</h2><div class="card">${items.map(row).join("")}</div>` : "";
  let body;
  if (!open.length) {
    body = `<div class="card donecard"><div class="big">Done for today.</div><p class="muted">That's everything. The rest of the day is yours.</p></div>${card("Finished", doneToday)}`;
  } else {
    body = card(`Overdue (${model.overdue.filter((l) => !isDone(l)).length})`, model.overdue) + card(`Today · ${label(today)}`, tItems);
  }
  const ongoing = model.ongoing.length ? `<details class="more"><summary>Ongoing reminders (${model.ongoing.length})</summary><div class="card">${model.ongoing.map((l) => `<div class="titem"><div class="txt"><div class="main">${inline(core(l).split(" · ")[0])}</div></div></div>`).join("")}</div></details>` : "";
  return `${header("Today")}<div class="wrap">
    <div class="tabs"><button class="sel">Today</button><button data-go="week">Next 7 days</button></div>
    ${body}${ongoing}
    <p class="small muted" style="margin-top:24px">Your list lives in next.md. Moving something with Later counts a move (↻); at ↻3 it's do, shrink or drop.</p></div>
    <button class="fab" data-act="add" aria-label="Add">＋</button>`;
}
function weekView(model, today) {
  const end = addDays(today, 7);
  const gs = model.groups.filter((g) => g.items.length && g.start > today && g.start <= end).sort((a, b) => a.start.localeCompare(b.start));
  return `${header("Next 7 days", true)}<div class="wrap">
    <div class="tabs"><button data-go="today">Today</button><button class="sel">Next 7 days</button></div>
    ${gs.map((g) => `<h2>${esc(g.title)}</h2><div class="card">${g.items.map(row).join("")}</div>`).join("") || `<p class="muted">Nothing scheduled.</p>`}
    <p class="small muted">Look, don't pull forward: these already have a day.</p></div>`;
}
function settingsView() {
  return `${header("Settings", !!cache)}<div class="wrap"><div class="card">
    <p>Connect this phone to your life-os repo. Nothing leaves the phone except to GitHub.</p>
    <label class="lbl">Repository</label><input class="field" id="s-repo" value="${esc(cfg.repo)}" placeholder="username/life-os" autocapitalize="off" autocorrect="off">
    <label class="lbl">Key (GitHub token)</label><input class="field" id="s-token" type="password" value="${esc(cfg.token)}" placeholder="github_pat_…" autocapitalize="off" autocorrect="off">
    <label class="lbl">Branch</label><input class="field" id="s-branch" value="${esc(cfg.branch || "main")}">
    <button class="btn primary block" data-act="save" style="margin-top:16px">Save and test</button></div>
    <p class="small muted">App version: ${APP_VERSION}. Changes waiting to save: ${ops.length}.</p></div>`;
}
function render() {
  const root = $("#app"), today = todayISO();
  if (view === "settings" || !cfg.repo || !cfg.token) { root.innerHTML = settingsView(); return; }
  if (!cache) { root.innerHTML = `${header("Today")}<div class="wrap"><p>Loading…</p></div>`; return; }
  let model;
  try { model = parse(applyAll(cache.text, ops, today), today); overdueRoll(model, today); }
  catch (e) { root.innerHTML = `${header("Today")}<div class="wrap"><div class="banner">Couldn't read next.md: ${esc(e.message)}</div></div>`; return; }
  root.innerHTML = view === "week" ? weekView(model, today) : todayView(model, today);
}

// ------------------------------------------------------------ sheets
function sheet(html, onClick) {
  const bg = document.createElement("div"); bg.className = "sheet-bg"; bg.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">${html}</div>`;
  bg.addEventListener("click", (e) => { if (e.target === bg || e.target.closest("[data-x=close]")) return bg.remove(); onClick(e, bg); });
  document.body.appendChild(bg); return bg;
}
function dayChoices(today, includeToday) {
  const days = []; if (includeToday) days.push([today, "Today"]);
  for (let i = 1; i <= 6; i++) { const d = addDays(today, i); days.push([d, i === 1 ? "Tomorrow" : DAYS[dow(d)]]); }
  let sat = addDays(today, 1); while (dow(sat) !== 6) sat = addDays(sat, 1); if (sat <= addDays(today, 6)) sat = addDays(sat, 7);
  let mon = addDays(today, 1); while (dow(mon) !== 1) mon = addDays(mon, 1); if (mon <= addDays(today, 6)) mon = addDays(mon, 7);
  days.push(...[[mon, "Next Mon"], [sat, "Next Sat"]].sort((x, y) => x[0].localeCompare(y[0])));
  return `<div class="daychips">${days.map(([d, t]) => `<button data-day="${d}">${t}<small>${short(d)}</small></button>`).join("")}</div>
    <label class="lbl">Or pick a date</label><input class="field" type="date" id="pick" min="${today}">`;
}
function laterSheet(line) {
  const c = core(line), mv = moves(line), today = todayISO();
  const capped = mv >= 3;
  sheet(`<h3>${inline(c.split(" · ")[0])}</h3>
    ${capped ? `<div class="banner">Moved ${mv} times already. Three strikes: do it within 48 hours, shrink it, or drop it.</div>`
      : `<p class="small muted">Move to a day. It disappears until then${mv === 2 ? " (this is its 3rd move)" : ""}.</p>${dayChoices(today, false)}`}
    <label class="lbl">${capped ? "Shrink it" : "Or reword it"}</label><input class="field" id="edit" value="${esc(c.split(" · ")[0])}">
    <div class="row" style="margin-top:12px"><button class="btn grow danger" data-x="drop">Drop it</button><button class="btn grow" data-x="edit">Save wording</button></div>
    <button class="btn block ghost" data-x="close" style="margin-top:8px">Cancel</button>`,
  (e, bg) => {
    const day = e.target.closest("[data-day]");
    if (day) { queue({ kind: "later", core: c, day: day.dataset.day }); bg.remove(); toast(`Moved to ${label(day.dataset.day)}`); return; }
    if (e.target.closest("[data-x=drop]")) { queue({ kind: "drop", core: c }); bg.remove(); toast("Dropped"); return; }
    if (e.target.closest("[data-x=edit]")) { const v = $("#edit", bg).value.trim(); if (v && v !== c.split(" · ")[0]) { queue({ kind: "edit", core: c, text: v }); toast("Saved"); } bg.remove(); }
  });
  const pick = document.querySelector("#pick");
  if (pick) pick.addEventListener("change", () => { if (pick.value && pick.value >= today) { queue({ kind: "later", core: c, day: pick.value }); document.querySelector(".sheet-bg").remove(); toast(`Moved to ${label(pick.value)}`); } });
}
function addSheet() {
  const today = todayISO();
  const bg = sheet(`<h3>Add to the list</h3><p class="small muted">Action first, about 20 words: “Call the shop about the quote · 5 min · Car”</p>
    <textarea class="field" id="new" placeholder="What needs doing?"></textarea>
    <label class="lbl">When</label>${dayChoices(today, true)}
    <button class="btn block ghost" data-x="close" style="margin-top:12px">Cancel</button>`,
  (e, bg) => {
    const day = e.target.closest("[data-day]");
    if (day) { const v = $("#new", bg).value.trim(); if (!v) return toast("Type the item first"); queue({ kind: "add", text: v, day: day.dataset.day }); bg.remove(); toast(`Added to ${label(day.dataset.day)}`); }
  });
  $("#new", bg).focus();
  $("#pick", bg).addEventListener("change", (ev) => { const v = $("#new", bg).value.trim(), d = ev.target.value; if (v && d >= today) { queue({ kind: "add", text: v, day: d }); bg.remove(); toast(`Added to ${label(d)}`); } });
}

// ------------------------------------------------------------ events
document.addEventListener("click", async (e) => {
  const el = e.target.closest("button"); if (!el || el.closest(".sheet-bg")) return;
  if (el.dataset.go) { view = el.dataset.go; render(); scrollTo(0, 0); return; }
  const today = todayISO();
  const model = cache ? parse(applyAll(cache.text, ops, today), today) : null;
  if (model) overdueRoll(model, today);
  const lineFor = (c) => { const [lst, i] = find(model, c); return lst ? lst[i] : null; };
  if (el.dataset.tick) {
    const l = lineFor(el.dataset.tick); if (!l) return;
    if (isDone(l)) {
      const orig = (ops.slice().reverse().find((o) => (o.kind === "done" || o.kind === "drop") && o.core === el.dataset.tick) || {}).orig;
      queue({ kind: "undo", core: el.dataset.tick, orig: orig || `- [ ] ${el.dataset.tick}` });
    } else { queue({ kind: "done", core: el.dataset.tick, orig: l }); toast("Done ✓"); }
    return;
  }
  if (el.dataset.later) { const l = lineFor(el.dataset.later); if (l) laterSheet(l); return; }
  const act = el.dataset.act;
  if (act === "refresh") { toast("Refreshing…"); await refresh(); }
  if (act === "add") addSheet();
  if (act === "save") {
    cfg = { repo: $("#s-repo").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, ""), token: $("#s-token").value.trim(), branch: $("#s-branch").value.trim() || "main" };
    LS.set("cfg", cfg);
    try { el.disabled = true; await load(); view = "today"; toast("Connected ✓"); render(); scrollTo(0, 0); sync(); }
    catch (err) { el.disabled = false; toast(err.status === 401 ? "The key was refused." : err.status === 404 ? "Repo not found; check the name and the key's access." : "Couldn't connect: " + err.message, 5000); }
  }
});

// ------------------------------------------------------------ start
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
render();
refresh(true);
if (ops.length) sync();
