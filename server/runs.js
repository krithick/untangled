/* The recordings folder (written by `untangled run --requests` or `untangled up`, from one service or several):
   - writeStitched: `untangled runs`, one sequence diagram file per API hit
   - listHits, listMethods, methodCalls, writeDiagram: the live "Recorded" page of local mode (server/local.js)
   - placeRoot, withRoot: where a recording's code is in the folder local mode serves, when it was recorded elsewhere
   The joining itself is stitchRecordings in public/js/trace.js; this file only reads and writes the folder.
   No dependencies beyond Node itself. */
import fs from "node:fs";
import path from "node:path";
import { stitchRecordings, summarizeRecordings, linkOutbox } from "../public/js/trace.js";

const GENERATED = /^%% Recorded by Untangle across /; // first line of a diagram this command wrote

/** Reads every recording in dir, writes one .mmd per trace into out (default: dir), and returns lines to print.
    Diagrams it wrote earlier are replaced, so the folder always matches the recordings in it. */
export function writeStitched(dir, out) {
  out = out || dir;
  if (!fs.existsSync(dir)) throw new Error(`${dir} doesn't exist yet. Record a service first: untangled run --requests app.py`);
  const docs = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try { const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); if (d && d.format === "untangle-code-trace" && d.trace) docs.push(d); }
    catch { /* half-written or not a recording: skip */ }
  }
  if (!docs.length) return [`No recordings in ${dir} yet.`];
  const all = stitchRecordings(docs);
  const results = all.filter((r) => r.stats.calls > 0); // API hits that ran none of your code (a health check, /docs)
  if (!results.length) return [`${all.length} API hit${all.length === 1 ? "" : "s"} recorded, but none ran your own code.`];
  fs.mkdirSync(out, { recursive: true });
  for (const f of fs.readdirSync(out)) {
    if (!f.endsWith(".mmd")) continue;
    const full = path.join(out, f);
    try { if (GENERATED.test(fs.readFileSync(full, "utf8").split("\n", 1)[0])) fs.unlinkSync(full); } catch { /* keep it */ }
  }
  const lines = [];
  for (const r of results) {
    const file = path.join(out, `${r.name}.mmd`);
    fs.writeFileSync(file, r.source);
    lines.push(`${file}: ${r.stats.calls} calls in ${r.stats.services} service${r.stats.services === 1 ? "" : "s"}${r.stats.errors ? `, ${r.stats.errors} failed` : ""}`);
  }
  if (all.length > results.length) lines.push(`Skipped ${all.length - results.length} that ran none of your code.`);
  lines.push(`${results.length} API hit${results.length === 1 ? "" : "s"}. Step through one with: untangled ${path.join(out, `${results[0].name}.mmd`)}`);
  return lines;
}

/* ---- where a recording's code is ---- */
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "target", "vendor", "coverage", "__pycache__", "venv", "site-packages", "untangled-runs"]);
const MAX_DIRS = 5000, MAX_DEPTH = 6, TTL = 30_000;
const inside = (served, r) => { const rel = path.relative(served, r); return !rel.startsWith("..") && !path.isAbsolute(rel) && fs.existsSync(path.resolve(served, rel)); };
const dirsWith = new Map(); // served|file → { at, dirs }: the folders under served holding that file
const texts = new Map();    // full path → { mtime, lines }
const placedRoots = new WeakMap(); // recording → { at, root }

function linesOf(full) {
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || st.size > 2_000_000) return null;
    let hit = texts.get(full);
    if (!hit || hit.mtime !== st.mtimeMs) texts.set(full, hit = { mtime: st.mtimeMs, lines: fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n").split("\n") });
    return hit.lines;
  } catch { return null; }
}

/* The folders under served (itself first, then breadth first) that hold rel. Not hidden folders, dependencies or
   build output; at most MAX_DIRS folders looked at, MAX_DEPTH deep. */
function foldersHolding(served, rel) {
  const key = `${served}|${rel}`, hit = dirsWith.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.dirs;
  const dirs = [], queue = [[served, 0]];
  let seen = 0;
  while (queue.length && seen < MAX_DIRS) {
    const [dir, depth] = queue.shift();
    seen++;
    if (fs.existsSync(path.join(dir, rel))) dirs.push(dir);
    if (depth >= MAX_DEPTH) continue;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* unreadable */ }
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)) queue.push([path.join(dir, e.name), depth + 1]);
  }
  dirsWith.set(key, { at: Date.now(), dirs });
  return dirs;
}

/** Where a recording's code is in the served folder, when the root it was recorded in isn't there (a container's
    /app whose code isn't mounted from here, a recording made on another computer): the folder under served that
    holds its files as they were when it was recorded (every line the recording kept is the same), or null. A
    root inside served is kept as it is. */
export function placeRoot(served, doc) {
  if (!served || !doc || !doc.root || inside(served, doc.root)) return doc && doc.root;
  const hit = placedRoots.get(doc);
  if (hit && Date.now() - hit.at < TTL) return hit.root;
  const kept = doc.sources || {};
  const ok = (f) => typeof f === "string" && f && !path.isAbsolute(f) && !f.split(/[\\/]/).includes("..");
  let files = Object.keys(kept).filter(ok).sort((a, b) => Object.keys(kept[b]).length - Object.keys(kept[a]).length);
  if (!files.length) files = [...new Set((doc.calls || []).map((c) => c && c.file).filter(ok))];
  files = files.slice(0, 3);
  const same = (dir) => files.every((f) => {
    const lines = linesOf(path.join(dir, f));
    return lines && Object.entries(kept[f] || {}).every(([n, t]) => (lines[n - 1] ?? "").slice(0, 240) === t);
  });
  const root = files.length ? foldersHolding(served, files[0]).find(same) || null : null;
  placedRoots.set(doc, { at: Date.now(), root });
  return root;
}
/** The recording with its root moved to where its code is in served (placeRoot), when that differs; the root it
    was recorded in stays as recordedRoot. */
export function withRoot(served, d) { const r = placeRoot(served, d); return r && r !== d.root ? { ...d, root: r, recordedRoot: d.root } : d; }

/* ---- the live "Recorded" page ---- */
const cache = new Map(); // file → { mtime, size, doc }: the folder is read again on every refresh, files only when they change

/** Every recording in dir, newest first. Unchanged files aren't parsed again. With served (the folder local mode
    serves), a recording whose code isn't where it was recorded gets the root where it is in served (placeRoot). */
export function loadRecordings(dir, served = null) {
  if (!dir || !fs.existsSync(dir)) return [];
  const docs = [], seen = new Set();
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const full = path.join(dir, f);
    seen.add(full);
    try {
      const st = fs.statSync(full);
      let hit = cache.get(full);
      if (!hit || hit.mtime !== st.mtimeMs || hit.size !== st.size) {
        const d = JSON.parse(fs.readFileSync(full, "utf8"));
        hit = { mtime: st.mtimeMs, size: st.size, doc: d && d.format === "untangle-code-trace" && d.trace ? d : null };
        cache.set(full, hit);
      }
      if (hit.doc) docs.push(hit.doc);
    } catch { /* half-written or not a recording: skip */ }
  }
  for (const k of cache.keys()) if (k.startsWith(dir + path.sep) && !seen.has(k)) cache.delete(k);
  const all = linkOutbox(docs); // consumers of outbox events join their request
  return (served ? all.map((d) => withRoot(served, d)) : all).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

/** One entry per API hit, newest first: { trace, title, startedAt, duration, services, recordings, calls, errors }. */
export const listHits = (dir) => summarizeRecordings(loadRecordings(dir));

/* A call's file relative to the services' common folder ("orders/app.py"), as the code view expects. */
export function relFile(docs, served = null) {
  const roots = [...new Set(docs.map((d) => d.root).filter(Boolean))];
  const inServed = served && roots.every((r) => r === served || r.startsWith(served + path.sep));
  if (inServed) return (d, f) => (f && d.root ? [path.relative(served, d.root).split(path.sep).join("/"), f].filter(Boolean).join("/") : f);
  const parts = (r) => r.split(path.sep === "\\" ? /[\\/]/ : "/"); // on Windows either: a recording made in a Linux container has / in its root
  let base = roots.length ? parts(roots[0]) : [];
  for (const r of roots.slice(1)) { const s = parts(r); let i = 0; while (i < base.length && base[i] === s[i]) i++; base = base.slice(0, i); }
  const baseDir = base.join(path.sep);
  return (d, f) => { if (!f || !d.root) return f; const pre = path.relative(baseDir, d.root).split(path.sep).join("/"); return pre ? `${pre}/${f}` : f; };
}
const methodKey = (d, c) => `${d.service || "service"}|${c.qualname || c.name}|${c.file}|${c.line}`;

/* ---- the same from the recordings store (server/store.js), which keeps a summary of each recording ---- */

/** listMethods from the store's summaries (recordingSummary's methods). */
export function storeMethods(store, served = null) {
  const sums = store.summaries(), rel = relFile(sums, served), by = new Map();
  for (const d of sums) for (const [qualname, file, line, count, errors, totalMs, lastAt] of d.methods || []) {
    const key = `${d.service || "service"}|${qualname}|${file}|${line}`;
    let m = by.get(key);
    if (!m) by.set(key, m = { key, service: d.service || "service", qualname, file: rel(d, file), line, count: 0, errors: 0, totalMs: 0, lastAt: 0 });
    m.count += count; m.errors += errors; m.totalMs += totalMs; m.lastAt = Math.max(m.lastAt, lastAt);
  }
  return [...by.values()].map(({ totalMs, ...m }) => ({ ...m, avgMs: Math.round((totalMs / m.count) * 100) / 100 })).sort((a, b) => b.lastAt - a.lastAt);
}

/** methodCalls from the store: reads the newest recordings that ran the method (at most 100 of them). */
export function storeMethodCalls(store, key, limit = 200) {
  const sums = store.summaries();
  const titles = new Map(summarizeRecordings(sums).map((h) => [h.trace, h.title]));
  const linked = new Map(linkOutbox(sums.map((s) => ({ ...s }))).map((s) => [s.rowId, s.trace]));
  const rows = sums.filter((d) => (d.methods || []).some(([q, f, l]) => `${d.service || "service"}|${q}|${f}|${l}` === key))
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, 100);
  const out = [];
  for (const s of rows) {
    const d = store.doc(s.rowId);
    if (!d) continue;
    const trace = linked.get(s.rowId) || d.trace;
    for (const c of d.calls || []) {
      if (!c || methodKey(d, c) !== key) continue;
      out.push({ trace, span: d.span, call: c.id, hit: titles.get(trace) || "", at: (d.startedAt || 0) + (c.start || 0),
        ms: Math.round(Math.max(0, (c.end || 0) - (c.start || 0)) * 100) / 100, args: c.args || [], ...(c.error ? { error: c.error } : { returns: c.returns }) });
    }
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** writeDiagram for the recordings of one API hit (docs): writes it into outDir and returns the file's name. */
export function drawHit(docs, outDir, { span, call }, served = null) {
  if (!docs.length) throw Object.assign(new Error("That request isn't in the recordings any more."), { status: 404 });
  const focus = span && call != null ? { span: String(span), call: Number(call) } : null;
  const [r] = stitchRecordings(docs, { ...(focus ? { focus } : {}), ...(served ? { base: served } : {}) });
  const when = new Date(r.startedAt || Date.now()).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const name = `${when}-${r.slug}${focus ? `-${String(span).slice(0, 6)}-${focus.call}` : ""}.mmd`;
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, name), r.source);
  return name;
}

/** Every function that ran while serving a request, with how often and how it went, most recent first:
    [{ key, service, qualname, file, line, count, errors, avgMs, lastAt }]. */
export function listMethods(dir, served = null) {
  const docs = loadRecordings(dir, served), rel = relFile(docs, served), by = new Map();
  for (const d of docs) for (const c of d.calls || []) {
    if (!c || c.name === "<script>") continue;
    const key = methodKey(d, c);
    let m = by.get(key);
    if (!m) by.set(key, m = { key, service: d.service || "service", qualname: c.qualname || c.name, file: rel(d, c.file), line: c.line, count: 0, errors: 0, totalMs: 0, lastAt: 0 });
    m.count++;
    if (c.error) m.errors++;
    m.totalMs += Math.max(0, (c.end || 0) - (c.start || 0));
    m.lastAt = Math.max(m.lastAt, (d.startedAt || 0) + (c.start || 0));
  }
  return [...by.values()].map(({ totalMs, ...m }) => ({ ...m, avgMs: Math.round((totalMs / m.count) * 100) / 100 })).sort((a, b) => b.lastAt - a.lastAt);
}

/** Each time one method ran (key from listMethods), newest first, at most `limit`:
    [{ trace, span, call, hit, at, ms, args, returns | error }]. */
export function methodCalls(dir, key, limit = 200) {
  const docs = loadRecordings(dir), titles = new Map(summarizeRecordings(docs).map((h) => [h.trace, h.title])), out = [];
  for (const d of docs) for (const c of d.calls || []) {
    if (!c || methodKey(d, c) !== key) continue;
    out.push({ trace: d.trace, span: d.span, call: c.id, hit: titles.get(d.trace) || "", at: (d.startedAt || 0) + (c.start || 0),
      ms: Math.round(Math.max(0, (c.end || 0) - (c.start || 0)) * 100) / 100, args: c.args || [], ...(c.error ? { error: c.error } : { returns: c.returns }) });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** Draws one API hit (or, with span and call, one call in it and everything under it) and writes it to
    <dir>/diagrams/, so the editor can open it like any file. Returns the file's path relative to dir. */
export function writeDiagram(dir, { trace, span, call }, served = null) {
  const group = loadRecordings(dir, served).filter((d) => d.trace === trace);
  if (!group.length) throw Object.assign(new Error("That request isn't in the recordings any more."), { status: 404 });
  const focus = span && call != null ? { span: String(span), call: Number(call) } : null;
  const [r] = stitchRecordings(group, { ...(focus ? { focus } : {}), ...(served ? { base: served } : {}) });
  const when = new Date(r.startedAt || Date.now()).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const name = `${when}-${r.slug}${focus ? `-${String(span).slice(0, 6)}-${focus.call}` : ""}.mmd`;
  fs.mkdirSync(path.join(dir, "diagrams"), { recursive: true });
  fs.writeFileSync(path.join(dir, "diagrams", name), r.source);
  return `diagrams/${name}`;
}
