/* The recordings folder (written by `untangled run --requests` or `untangled up`, from one service or several):
   - writeStitched: `untangled runs`, one sequence diagram file per API hit
   - listHits, listMethods, methodCalls, writeDiagram: the live "Recorded" page of local mode (server/local.js)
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

/* ---- the live "Recorded" page ---- */
const cache = new Map(); // file → { mtime, size, doc }: the folder is read again on every refresh, files only when they change

/** Every recording in dir, newest first. Unchanged files aren't parsed again. */
export function loadRecordings(dir) {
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
  return linkOutbox(docs).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)); // consumers of outbox events join their request
}

/** One entry per API hit, newest first: { trace, title, startedAt, duration, services, recordings, calls, errors }. */
export const listHits = (dir) => summarizeRecordings(loadRecordings(dir));

/* A call's file relative to the services' common folder ("orders/app.py"), as the code view expects. */
function relFile(docs, served = null) {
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

/** Every function that ran while serving a request, with how often and how it went, most recent first:
    [{ key, service, qualname, file, line, count, errors, avgMs, lastAt }]. */
export function listMethods(dir, served = null) {
  const docs = loadRecordings(dir), rel = relFile(docs, served), by = new Map();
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
  const group = loadRecordings(dir).filter((d) => d.trace === trace);
  if (!group.length) throw Object.assign(new Error("That request isn't in the recordings any more."), { status: 404 });
  const focus = span && call != null ? { span: String(span), call: Number(call) } : null;
  const [r] = stitchRecordings(group, { ...(focus ? { focus } : {}), ...(served ? { base: served } : {}) });
  const when = new Date(r.startedAt || Date.now()).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const name = `${when}-${r.slug}${focus ? `-${String(span).slice(0, 6)}-${focus.call}` : ""}.mmd`;
  fs.mkdirSync(path.join(dir, "diagrams"), { recursive: true });
  fs.writeFileSync(path.join(dir, "diagrams", name), r.source);
  return `diagrams/${name}`;
}
