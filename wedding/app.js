/* Wedding checklist: a phone front end for a private "wedding" repo.
 *
 * Reads   plan/checklist.md (the master list), data/tasks.csv (dates and owners) and wedding.json.
 * Writes  plan/checklist.md only, the same Markdown you'd edit by hand:
 *           done   -> "- [x] ..."            planned -> "... · **Yes**"
 *           skip   -> "... · **Skip**"        notes   -> "... · Dec 8 (Katie): note"
 *           new    -> "- [ ] ➕ ..." at the end of its section
 * Every tap is saved on this device first, then synced. The repo name, key and your name live only in this
 * device's storage. This file holds no wedding data.
 */
"use strict";
const APP_VERSION = "Dec 8 · v1";

// ------------------------------------------------------------ storage
const NS = "wedding:";   // storage prefix: the Health and Today apps share this web address
const LS = {
  get(k, d) { try { const v = localStorage.getItem(NS + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(NS + k, JSON.stringify(v)); } catch {} },
};
let cfg = LS.get("cfg", { repo: "", token: "", branch: "main", name: "" });
let cache = LS.get("cache", null);      // { checklist, sha, tasks, wedding, at }
let ops = LS.get("ops", []);            // pending changes, oldest first
let view = LS.get("view", { name: "home", tab: "sections" });
let syncState = "";                     // "" | "pending" | "syncing" | "bad"
let owner = "All";
const API = "https://api.github.com";
const CHECKLIST = "plan/checklist.md";

// ------------------------------------------------------------ helpers
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function todayISO() {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t).value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}
function dayLabel(iso, withDay = true) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || "")) return iso || "";
  const d = new Date(iso + "T12:00:00");
  const y = d.getFullYear() !== new Date().getFullYear() ? `, ${d.getFullYear()}` : "";
  return `${withDay ? DAYS[d.getDay()] + " " : ""}${MON[d.getMonth()]} ${d.getDate()}${y}`;
}
function shortToday() { const d = new Date(todayISO() + "T12:00:00"); return `${MON[d.getMonth()]} ${d.getDate()}`; }
function daysBetween(a, b) { return Math.round((new Date(b + "T12:00:00") - new Date(a + "T12:00:00")) / 864e5); }
function toast(msg, ms = 2600) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), ms); }
function b64decode(b64) { const bin = atob(b64.replace(/\s/g, "")); return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))); }
function b64encode(text) { const bytes = new TextEncoder().encode(text); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin); }
const oneLine = (s) => String(s || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();

// Markdown bits used in the checklist -> safe HTML
function inline(md) {
  let s = esc(md);
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  s = s.replace(/~~(.+?)~~/g, "$1");
  s = s.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  s = s.replace(/\*\((.+?)\)\*/g, '<span class="opt">($1)</span>');
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, "$1<i>$2</i>");
  s = s.replace(/\[((?:T|D)\d+[^\]]*)\]/g, '<span class="ref">[$1]</span>');
  return s;
}

// ------------------------------------------------------------ GitHub
async function gh(path, { method = "GET", body } = {}) {
  const r = await fetch(`${API}/repos/${cfg.repo}/${path}`, {
    method, cache: "no-store",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    let msg = ""; try { msg = (await r.json()).message || ""; } catch {}
    const e = new Error(`GitHub ${r.status}${msg ? ": " + msg : ""}`); e.status = r.status; throw e;
  }
  return r;
}
const ref = () => `ref=${encodeURIComponent(cfg.branch || "main")}`;
async function getFile(path) {
  const j = await (await gh(`contents/${path}?${ref()}`)).json();
  return { text: b64decode(j.content).replace(/\r\n/g, "\n"), sha: j.sha };
}
async function putFile(path, text, sha, message) {
  const j = await (await gh(`contents/${path}`, { method: "PUT", body: { message, content: b64encode(text), sha, branch: cfg.branch || "main" } })).json();
  return j.content.sha;
}

async function loadAll() {
  const [c, t, w] = await Promise.all([getFile(CHECKLIST), getFile("data/tasks.csv"), getFile("wedding.json")]);
  let wedding = {}; try { wedding = JSON.parse(w.text); } catch {}
  cache = { checklist: c.text, sha: c.sha, tasks: t.text, wedding: { date: wedding.date || "", couple: wedding.couple || "" }, at: Date.now() };
  LS.set("cache", cache);
}

// ------------------------------------------------------------ checklist model
const ITEM = /^- \[( |x)\] (.*)$/;
const VERDICT = /\s*·\s*\*\*(?:Yes|Skip)\*\*/g;
function stripVerdict(t) { return t.replace(VERDICT, "").replace(/\*\*(?:Yes|Skip)\*\*/g, "").trim(); }
// The stable identity of an item: its first segment, with markers and strike-through removed.
function coreOf(text) { return text.split(" · ")[0].replace(/~~/g, "").replace(/^[✅📌➕]\s*/u, "").trim(); }

function stateOf(checked, text) {
  if (text.includes("**Skip**") || (text.startsWith("~~") && !checked)) return "skip";
  if (checked) return text.startsWith("~~") ? "skip" : "done";
  if (text.includes("**Yes**") || text.includes("📌")) return "plan";
  return "open";
}

function parse(md) {
  const sections = []; let cur = null, sub = "";
  md.split("\n").forEach((line, i) => {
    let m = line.match(/^## (\d+)\. (.+)/);
    if (m) { cur = { n: +m[1], title: m[2].trim(), items: [], end: i }; sections.push(cur); sub = ""; return; }
    if (/^## /.test(line) || /^---\s*$/.test(line)) { cur = null; return; }
    if (!cur) return;
    m = line.match(/^\*\*(.+)\*\*\s*$/);
    if (m) { sub = m[1]; return; }
    m = line.match(ITEM);
    if (!m) return;
    const checked = m[1] === "x", text = m[2];
    const parts = stripVerdict(text).split(" · ");
    const main = parts[0].replace(/^[✅📌➕]\s*/u, "");
    const notes = parts.slice(1).filter((p) => p.trim());
    const refs = [...text.matchAll(/\bT\d{2,3}\b/g)].map((x) => x[0]);
    cur.items.push({ line: i, section: cur.n, sub, checked, text, main, notes, refs: [...new Set(refs)],
      state: stateOf(checked, text), core: coreOf(text), isNew: text.includes("➕") });
    cur.end = i;
  });
  return sections;
}

// Apply one change to the Markdown. Returns [newText, found].
function applyOp(md, op) {
  const lines = md.split("\n");
  if (op.kind === "add") {
    const secs = parse(md); const s = secs.find((x) => x.n === op.section);
    if (!s) return [md, false];
    const at = s.items.length ? s.items[s.items.length - 1].line + 1 : s.end + 1;
    lines.splice(at, 0, `- [ ] ➕ ${oneLine(op.text)} · added ${op.date} (${op.who})`);
    return [lines.join("\n"), true];
  }
  const idx = lines.findIndex((l) => { const m = l.match(ITEM); return m && coreOf(m[2]) === op.core; });
  if (idx < 0) return [md, false];
  const m = lines[idx].match(ITEM); let text = m[2], box = m[1];
  if (op.kind === "note") {
    const verdict = (text.match(/\*\*(Yes|Skip)\*\*/) || [])[0];
    text = stripVerdict(text) + ` · ${op.date} (${op.who}): ${oneLine(op.text)}` + (verdict ? ` · ${verdict}` : "");
  } else {
    text = stripVerdict(text.replace(/~~/g, ""));
    if (op.kind === "done") box = "x";
    else { box = " "; if (op.kind === "plan") text += " · **Yes**"; if (op.kind === "skip") text += " · **Skip**"; }
  }
  lines[idx] = `- [${box}] ${text}`;
  return [lines.join("\n"), true];
}
function applyAll(md, list) { let t = md; for (const op of list) t = applyOp(t, op)[0]; return t; }
function current() { return cache ? applyAll(cache.checklist, ops) : ""; }

// ------------------------------------------------------------ tasks.csv
function parseCSV(text) {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n") { row.push(f); rows.push(row); row = []; f = ""; }
    else if (c !== "\r") f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  const head = rows.shift() || [];
  return rows.filter((r) => r.length > 1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}
let _tasks = null, _tasksSrc = null;
function tasks() {
  if (!cache) return {};
  if (_tasksSrc !== cache.tasks) { _tasksSrc = cache.tasks; _tasks = Object.fromEntries(parseCSV(cache.tasks).map((t) => [t.id, t])); }
  return _tasks;
}
function taskLine(t) {
  if (!t) return "";
  const late = ["todo", "waiting"].includes(t.status) && t.due && t.due < todayISO();
  const st = t.status === "done" ? "✓ done" : t.status === "dropped" ? "dropped" : t.status === "waiting" ? "waiting" : (late ? "overdue" : "to do");
  return `<div class="task${late ? " late" : ""}"><b>${esc(t.owner)}</b> · ${t.due ? "by " + esc(dayLabel(t.due)) : "no date"} · ${st}<br>${esc(t.task)}</div>`;
}

// ------------------------------------------------------------ sync
function setSync(s) { syncState = s; const el = $("#sync"); if (el) { el.className = "sync " + s; el.textContent = syncLabel(); } }
function syncLabel() {
  if (syncState === "syncing") return "Saving…";
  if (syncState === "bad") return "Not saved yet";
  if (ops.length) return `${ops.length} to save`;
  return cache ? "Saved" : "";
}
let syncTimer;
function queue(op) {
  ops.push({ ...op, date: shortToday(), who: cfg.name || "App" });
  LS.set("ops", ops); setSync("pending"); render();
  clearTimeout(syncTimer); syncTimer = setTimeout(sync, 4000);
}
function summary(list) {
  const n = (k) => list.filter((o) => o.kind === k).length;
  const bits = [["done", "done"], ["plan", "planned"], ["skip", "skipped"], ["open", "reopened"], ["note", "note"], ["add", "added"]]
    .filter(([k]) => n(k)).map(([k, w]) => `${n(k)} ${w}`);
  return bits.join(", ");
}
async function sync() {
  if (!ops.length || syncState === "syncing" || !navigator.onLine) return;
  setSync("syncing");
  const sending = ops.slice();
  try {
    for (let i = 0; i < 3; i++) {
      const { text, sha } = await getFile(CHECKLIST);
      let next = text; const lost = [];
      for (const op of sending) { const [t, ok] = applyOp(next, op); next = t; if (!ok) lost.push(op); }
      const msg = `chore(checklist): ${cfg.name || "app"} from the wedding app: ${summary(sending)}`;
      try {
        const newSha = next === text ? sha : await putFile(CHECKLIST, next, sha, msg);
        cache.checklist = next; cache.sha = newSha; cache.at = Date.now(); LS.set("cache", cache);
        ops = ops.slice(sending.length); LS.set("ops", ops);
        if (lost.length) toast(`Couldn't find ${lost.length} item(s); someone may have reworded them. Pull down to refresh.`, 5000);
        setSync(ops.length ? "pending" : ""); render();
        if (ops.length) sync();
        return;
      } catch (e) { if (![409, 422].includes(e.status) || i === 2) throw e; }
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
  try { await loadAll(); if (!quiet) toast("Up to date"); render(); sync(); }
  catch (e) { if (!quiet) toast(e.status === 401 ? "The key was refused. Check Settings." : "Offline; showing the saved copy."); }
}

// ------------------------------------------------------------ views
const LABEL = { done: "Done", plan: "Planned", skip: "Skipped", open: "Needs a look" };
function counts(items) {
  const c = { done: 0, plan: 0, skip: 0, open: 0 }; items.forEach((i) => c[i.state]++);
  c.total = items.length; c.accounted = c.total - c.open; return c;
}
function bar(c) {
  const p = (n) => (c.total ? (100 * n) / c.total : 0);
  return `<div class="bar"><i class="d" style="width:${p(c.done)}%"></i><i class="k" style="width:${p(c.plan)}%"></i><i class="s" style="width:${p(c.skip)}%"></i></div>`;
}
function legend(c) {
  return `<div class="legend"><span><i class="dot" style="background:var(--done)"></i><b>${c.done}</b> done</span>
    <span><i class="dot" style="background:var(--keep)"></i><b>${c.plan}</b> planned</span>
    <span><i class="dot" style="background:var(--muted)"></i><b>${c.skip}</b> skipped</span>
    <span><i class="dot" style="background:var(--open)"></i><b>${c.open}</b> need a look</span></div>`;
}
function itemRow(it) {
  return `<button class="item ${it.state}" data-core="${esc(it.core)}">
    <span class="txt"><div class="main">${inline(it.main)}</div>${it.notes.length ? `<div class="note">${inline(it.notes[it.notes.length - 1])}</div>` : ""}</span>
    <span class="state ${it.state === "plan" ? "keep" : it.state}">${LABEL[it.state]}</span></button>`;
}
function header(title, back) {
  return `<header class="top">${back ? `<button class="icon-btn" data-go="home" aria-label="Back">‹</button>` : ""}
    <h1>${esc(title)}</h1><span id="sync" class="sync ${syncState}">${syncLabel()}</span>
    <button class="icon-btn" data-act="refresh" aria-label="Refresh">↻</button>
    ${back ? "" : `<button class="icon-btn" data-go="settings" aria-label="Settings">⚙</button>`}</header>`;
}

function home(secs) {
  const all = secs.flatMap((s) => s.items); const c = counts(all);
  const date = cache.wedding.date; const left = date ? daysBetween(todayISO(), date) : null;
  const q = (view.q || "").trim().toLowerCase();
  let body = "";
  if (q) {
    const hits = all.filter((i) => (i.text + " " + i.sub).toLowerCase().includes(q));
    body = `<div class="card">${hits.length ? hits.map(itemRow).join("") : `<p class="muted">Nothing matches “${esc(q)}”. If it's missing, add it from the section it belongs in.</p>`}</div>`;
  } else if (view.tab === "open") {
    const groups = secs.map((s) => [s, s.items.filter((i) => i.state === "open")]).filter(([, l]) => l.length);
    body = groups.length ? groups.map(([s, l]) => `<h2>${esc(s.title)}</h2><div class="card">${l.map(itemRow).join("")}</div>`).join("")
      : `<div class="card"><b>Everything is accounted for.</b><p class="muted">Each item is done, planned or deliberately skipped.</p></div>`;
  } else if (view.tab === "soon") {
    const t = todayISO(), horizon = new Date(Date.now() + 60 * 864e5).toISOString().slice(0, 10);
    let list = Object.values(tasks()).filter((x) => ["todo", "waiting"].includes(x.status) && x.due && x.due <= horizon);
    if (owner !== "All") list = list.filter((x) => x.owner === owner || (owner !== "Both" && x.owner === "Both"));
    list.sort((a, b) => a.due.localeCompare(b.due));
    const late = list.filter((x) => x.due < t), next = list.filter((x) => x.due >= t);
    const row = (x) => `<div class="item"><span class="txt"><div class="main">${esc(x.task)}</div><div class="note">${esc(x.owner)} · ${esc(x.area)} · ${x.id}</div></span><span class="state ${x.due < t ? "open" : "keep"}">${esc(dayLabel(x.due, false))}</span></div>`;
    body = `<div class="tabs">${["All", "Katie", "Barrett", "Both"].map((o) => `<button data-owner="${o}" class="${owner === o ? "sel" : ""}">${o}</button>`).join("")}</div>
      ${late.length ? `<h2>Past due</h2><div class="card">${late.map(row).join("")}</div>` : ""}
      <h2>Next 60 days</h2><div class="card">${next.length ? next.map(row).join("") : `<p class="muted">Nothing due.</p>`}</div>
      <p class="small muted">Dates come from the plan's task list. To change one, tell Barrett (Claude keeps the dates and the shared calendar in step).</p>`;
  } else {
    body = secs.map((s) => { const k = counts(s.items);
      return `<button class="sec" data-sec="${s.n}"><div class="row"><span class="t grow">${s.n}. ${esc(s.title)}</span><span class="c">${k.accounted}/${k.total}</span></div>${bar(k)}${k.open ? `<div class="c" style="margin-top:6px">${k.open} need a look</div>` : ""}</button>`; }).join("");
  }
  const tab = (id, t) => `<button data-tab="${id}" class="${view.tab === id ? "sel" : ""}">${t}</button>`;
  return `${header("Our wedding")}<div class="wrap">
    <div class="card">
      ${date ? `<div class="muted small">${esc(dayLabel(date))} · ${left} days to go</div>` : ""}
      <div class="big">${c.accounted} of ${c.total}</div>
      <div class="muted">items accounted for: done, planned or skipped on purpose</div>
      ${bar(c)}${legend(c)}
    </div>
    <input class="search" type="search" placeholder="Search everything (e.g. cake, license, shoes)" value="${esc(view.q || "")}" id="q">
    ${q ? "" : `<div class="tabs">${tab("sections", "Sections")}${tab("open", `Needs a look (${c.open})`)}${tab("soon", "Coming up")}</div>`}
    ${body}
    <p class="small muted" style="margin-top:24px">The master list lives in the wedding repo (${esc(CHECKLIST)}). Every tap here is saved there. Updated ${cache.at ? new Date(cache.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : ""}.</p>
  </div>`;
}

function section(secs) {
  const s = secs.find((x) => x.n === view.n); if (!s) { view = { name: "home", tab: "sections" }; return home(secs); }
  const k = counts(s.items); let html = "", sub = null;
  s.items.forEach((it) => {
    if (it.sub !== sub) { if (sub !== null) html += "</div>"; sub = it.sub; html += `${sub ? `<h3 class="sub">${esc(sub)}</h3>` : ""}<div class="card">`; }
    html += itemRow(it);
  });
  if (sub !== null) html += "</div>";
  return `${header(`${s.n}. ${s.title}`, true)}<div class="wrap">
    <div class="card"><b>${k.accounted} of ${k.total}</b> accounted for${bar(k)}${legend(k)}</div>
    ${html}
    <button class="btn block ghost" data-act="add" style="margin-top:12px">＋ Add something we're missing</button>
    <div class="row" style="margin-top:12px">
      ${s.n > 1 ? `<button class="btn grow" data-sec="${s.n - 1}">‹ ${s.n - 1}</button>` : ""}
      ${secs.some((x) => x.n === s.n + 1) ? `<button class="btn grow" data-sec="${s.n + 1}">${s.n + 1} ›</button>` : ""}
    </div></div>`;
}

function settings() {
  return `${header("Settings", true)}<div class="wrap"><div class="card">
    <p>Connect this phone to the private wedding repo. Nothing here leaves the phone except to GitHub.</p>
    <label class="lbl">Your name (shown on changes)</label><input class="field" id="s-name" value="${esc(cfg.name)}" placeholder="Katie">
    <label class="lbl">Repository</label><input class="field" id="s-repo" value="${esc(cfg.repo)}" placeholder="username/wedding" autocapitalize="off" autocorrect="off">
    <label class="lbl">Key (GitHub token)</label><input class="field" id="s-token" type="password" value="${esc(cfg.token)}" placeholder="github_pat_…" autocapitalize="off" autocorrect="off">
    <label class="lbl">Branch</label><input class="field" id="s-branch" value="${esc(cfg.branch || "main")}">
    <button class="btn primary block" data-act="save" style="margin-top:16px">Save and test</button>
    </div><p class="small muted">App version: ${APP_VERSION}. Changes waiting to save: ${ops.length}.</p></div>`;
}

function setup() {
  return `<header class="top"><h1>Our wedding</h1></header><div class="wrap"><div class="card">
    <h3 style="margin-top:0">Welcome</h3><p>This app shows the whole wedding checklist and saves your check-offs to the plan. Barrett will give you the three things below once.</p></div>${settings().replace(/^[\s\S]*?<div class="wrap">/, "")}`;
}

function render() {
  const root = $("#app");
  if (!cfg.repo || !cfg.token || !cache) { root.innerHTML = view.name === "settings" || !cfg.repo ? setup() : `${header("Our wedding")}<div class="wrap"><p>Loading…</p></div>`; return; }
  const secs = parse(current());
  LS.set("view", { ...view, q: "" });
  root.innerHTML = view.name === "section" ? section(secs) : view.name === "settings" ? settings() : home(secs);
}

// ------------------------------------------------------------ item sheet
function openSheet(it) {
  const t = tasks();
  const choice = (k, title, hint) => `<button class="choice${it.state === k ? " sel" : ""}" data-set="${k}">${title}<small>${hint}</small></button>`;
  const bg = document.createElement("div"); bg.className = "sheet-bg";
  bg.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">
    <h3>${inline(it.main)}</h3>
    ${it.sub ? `<div class="small muted">${esc(it.sub)}</div>` : ""}
    ${it.notes.map((n) => `<div class="small" style="margin-top:6px">${inline(n)}</div>`).join("")}
    ${it.refs.map((r) => taskLine(t[r])).join("")}
    <div class="choices">
      ${choice("done", "✓ Done", "It's taken care of")}
      ${choice("plan", "Planned", "We're doing it")}
      ${choice("skip", "Skip", "Not for us")}
      ${it.text.includes("📌") ? "" : choice("open", "Needs a look", "Not decided yet")}
    </div>
    <label class="lbl">Add a note</label>
    <textarea class="field" id="note" placeholder="A question, a detail, who's handling it…"></textarea>
    <div class="row" style="margin-top:12px"><button class="btn grow" data-x="close">Close</button><button class="btn primary grow" data-x="note">Save note</button></div>
  </div>`;
  bg.addEventListener("click", (e) => {
    if (e.target === bg || e.target.closest("[data-x=close]")) return bg.remove();
    const set = e.target.closest("[data-set]");
    if (set) { const k = set.dataset.set; if (k !== it.state) queue({ kind: k, core: it.core }); bg.remove(); toast(`${LABEL[k]} ✓`); return; }
    if (e.target.closest("[data-x=note]")) { const v = $("#note", bg).value.trim(); if (v) { queue({ kind: "note", core: it.core, text: v }); toast("Note saved"); } bg.remove(); }
  });
  document.body.appendChild(bg);
}
function addSheet() {
  const bg = document.createElement("div"); bg.className = "sheet-bg";
  bg.innerHTML = `<div class="sheet"><h3>Add to this section</h3><p class="small muted">It shows as “Needs a look” until you decide.</p>
    <textarea class="field" id="new" placeholder="e.g. Sparklers for the exit"></textarea>
    <div class="row" style="margin-top:12px"><button class="btn grow" data-x="close">Cancel</button><button class="btn primary grow" data-x="add">Add</button></div></div>`;
  bg.addEventListener("click", (e) => {
    if (e.target === bg || e.target.closest("[data-x=close]")) return bg.remove();
    if (e.target.closest("[data-x=add]")) { const v = $("#new", bg).value.trim(); if (v) { queue({ kind: "add", section: view.n, text: v }); toast("Added"); } bg.remove(); }
  });
  document.body.appendChild(bg); $("#new", bg).focus();
}

// ------------------------------------------------------------ events
document.addEventListener("click", async (e) => {
  const el = e.target.closest("button"); if (!el || el.closest(".sheet-bg")) return;
  if (el.dataset.go) { view = { name: el.dataset.go, tab: view.tab || "sections" }; render(); scrollTo(0, 0); return; }
  if (el.dataset.sec) { view = { name: "section", n: +el.dataset.sec, tab: view.tab }; render(); scrollTo(0, 0); return; }
  if (el.dataset.tab) { view.tab = el.dataset.tab; render(); return; }
  if (el.dataset.owner) { owner = el.dataset.owner; render(); return; }
  if (el.dataset.core) { const it = parse(current()).flatMap((s) => s.items).find((i) => i.core === el.dataset.core); if (it) openSheet(it); return; }
  const act = el.dataset.act;
  if (act === "refresh") { toast("Refreshing…"); await refresh(); }
  if (act === "add") addSheet();
  if (act === "save") {
    cfg = { name: $("#s-name").value.trim(), repo: $("#s-repo").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, ""), token: $("#s-token").value.trim(), branch: $("#s-branch").value.trim() || "main" };
    LS.set("cfg", cfg);
    try { el.disabled = true; await loadAll(); view = { name: "home", tab: "sections" }; toast("Connected ✓"); render(); scrollTo(0, 0); sync(); }
    catch (err) { el.disabled = false; toast(err.status === 401 ? "The key was refused." : err.status === 404 ? "Repo or file not found; check the name and the key's access." : "Couldn't connect: " + err.message, 5000); }
  }
});
document.addEventListener("input", (e) => {
  if (e.target.id !== "q") return;
  view.q = e.target.value; const pos = e.target.selectionStart; render();
  const q = $("#q"); q.focus(); q.setSelectionRange(pos, pos);
});

// ------------------------------------------------------------ start
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
view.q = "";
render();
refresh(true);
if (ops.length) sync();
