/* The recordings store: every recording `untangled up` and `untangled attach` receive, for one project, in one
   SQLite file outside the project (so nothing lands in its folder or its Git repository):
     ~/.untangled/projects/<folder name>-<hash of its path>/recordings.db   (UNTANGLE_HOME moves ~/.untangled)
   beside the inbox/ folder a recorder writes to when it can't reach the server (drained into the store and emptied)
   and the Compose override `untangled up` writes.

   Each recording is kept twice over: its summary (recordingSummary in public/js/trace.js: title, counts, the hops
   that join recordings, the methods that ran), which the Recorded page lists from memory, and the recording itself,
   gzip-compressed, read only when one is opened (a diagram, the debugger, one method's calls).

   It keeps the newest `keep` recordings (2,000), none older than `days` (7) and no more than `maxMB` (500) in all;
   the requests a person pinned are kept whatever their age. A request repeated as it was (polling: the same GET,
   HEAD or OPTIONS of the same path from the same service, answered with the same status) is kept `repeats` times
   (3), the newest; the older ones are folded: their recordings removed, and counted. No dependencies beyond Node itself. */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { recordingSummary, summarizeRecordings, linkOutbox } from "../public/js/trace.js";

export const DEFAULT_LIMITS = { keep: 2000, days: 7, maxMB: 500, repeats: 3 };
const SETTLE_MS = 5000;        // a request is judged (repeated or not) once nothing new came for it in this long
const FOLDED_MEMORY_MS = 600_000; // how long a folded request's late recordings are still recognised and dropped
const POLLED = new Set(["GET", "HEAD", "OPTIONS"]);

/** What makes a request the repeat of another (repeatKey), from the summary of its first recording, or null. */
export function repeatKey(s) {
  const r = s && s.request;
  if (r && r.method === "JOB") return s.nErrors ? null : `${s.service || "service"}|JOB|${r.path}|`; // a scheduled job, every few seconds
  if (!r || !POLLED.has(String(r.method || "").toUpperCase())) return null;
  return `${s.service || "service"}|${String(r.method).toUpperCase()}|${r.path || "/"}|${r.status ?? ""}`;
}

/** Where the store of the project in root lives: its own folder under ~/.untangled/projects. */
export function storeDir(root) {
  const home = process.env.UNTANGLE_HOME || path.join(os.homedir(), ".untangled");
  const real = (() => { try { return fs.realpathSync.native(root); } catch { return path.resolve(root); } })();
  const key = process.platform === "win32" ? real.toLowerCase() : real;
  const name = path.basename(real).replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "").slice(0, 40) || "project";
  return path.join(home, "projects", `${name}-${crypto.createHash("sha256").update(key).digest("hex").slice(0, 10)}`);
}

/** The store's limits for the project in root, from its untangled.json: "recordings": { "keep", "days", "maxMB" }. */
export function projectLimits(root) {
  try { const r = JSON.parse(fs.readFileSync(path.join(root, "untangled.json"), "utf8")).recordings; return r && typeof r === "object" ? r : {}; }
  catch { return {}; }
}

/** Shows a path under the home folder as ~/… */
export const shortPath = (p) => { const h = os.homedir(); return h && (p === h || p.startsWith(h + path.sep)) ? "~" + p.slice(h.length) : p; };

const isRecording = (d) => d && typeof d === "object" && d.format === "untangle-code-trace" && typeof d.trace === "string" && d.trace;

/** Is this SQLite saying that the file isn't a (whole) database any more? */
const damaged = (e) => e && e.code === "ERR_SQLITE_ERROR" && [11, 26].includes(e.errcode & 0xff);
export const diskFull = (e) => !!e && ((e.code === "ERR_SQLITE_ERROR" && (e.errcode & 0xff) === 13) || e.code === "ENOSPC");

export class RecordingStore {
  /** dir: the project's store folder (storeDir). limits: { keep, days, maxMB } (DEFAULT_LIMITS). */
  constructor(dir, limits = {}) {
    this.dir = dir;
    this.inbox = path.join(dir, "inbox");
    fs.mkdirSync(this.inbox, { recursive: true });
    try { fs.chmodSync(this.inbox, 0o777); } catch { /* a program running as another user then can't write: it says so */ }
    this.limits = { ...DEFAULT_LIMITS, ...Object.fromEntries(Object.entries(limits).filter(([, v]) => Number.isFinite(v) && v >= 0)) };
    try { this.open(); } catch (e) {
      if (!damaged(e)) throw e;
      this.setAside();
      this.open();
    }
  }

  /** The database can't be read: it's kept beside the new one, for whoever wants to try and save it. */
  setAside() {
    try { this.db.close(); } catch { /* it never opened */ }
    const file = path.join(this.dir, "recordings.db"), to = `${file}.damaged-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
    for (const end of ["", "-wal", "-shm"]) try { fs.renameSync(file + end, to + end); } catch { /* there's none */ }
    this.repaired = to;
    process.stderr.write(`untangled: the store of recordings was damaged and couldn't be read. It's now ${shortPath(to)}; a new, empty one was started.\n`);
  }

  open() {
    this.db = new DatabaseSync(path.join(this.dir, "recordings.db"));
    this.db.exec(`
      PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 256;
      PRAGMA journal_size_limit = 1048576;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS recordings (
        id        INTEGER PRIMARY KEY,
        trace     TEXT NOT NULL,
        span      TEXT NOT NULL,
        service   TEXT NOT NULL,
        added_at  INTEGER NOT NULL,
        size      INTEGER NOT NULL,
        summary   TEXT NOT NULL,
        doc       BLOB NOT NULL,
        UNIQUE (trace, span, service)
      );
      CREATE INDEX IF NOT EXISTS recordings_added ON recordings(added_at);
      CREATE TABLE IF NOT EXISTS pins (trace TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS imported (file TEXT PRIMARY KEY, mtime REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS folds (key TEXT PRIMARY KEY, count INTEGER NOT NULL, first_at REAL NOT NULL, last_at REAL NOT NULL);
    `);
    this.q = {
      insert: this.db.prepare("INSERT OR IGNORE INTO recordings (trace, span, service, added_at, size, summary, doc) VALUES (?, ?, ?, ?, ?, ?, ?)"),
      doc: this.db.prepare("SELECT doc FROM recordings WHERE id = ?"),
      del: this.db.prepare("DELETE FROM recordings WHERE id = ?"),
      pin: this.db.prepare("INSERT OR IGNORE INTO pins (trace) VALUES (?)"),
      unpin: this.db.prepare("DELETE FROM pins WHERE trace = ?"),
      imported: this.db.prepare("SELECT mtime FROM imported WHERE file = ?"),
      markImported: this.db.prepare("INSERT OR REPLACE INTO imported (file, mtime) VALUES (?, ?)"),
      fold: this.db.prepare("INSERT INTO folds (key, count, first_at, last_at) VALUES (?, 1, ?, ?) ON CONFLICT(key) DO UPDATE SET " +
        "count = count + 1, first_at = MIN(first_at, excluded.first_at), last_at = MAX(last_at, excluded.last_at)"),
    };
    this.rows = new Map(); // id → { id, addedAt, size, summary }: what the page lists, without reading the recordings
    for (const r of this.db.prepare("SELECT id, added_at, size, summary FROM recordings").iterate()) {
      try { this.rows.set(r.id, { id: r.id, addedAt: r.added_at, size: r.size, summary: JSON.parse(r.summary) }); } catch { this.q.del.run(r.id); }
    }
    this.pins = new Set(this.db.prepare("SELECT trace FROM pins").all().map((r) => r.trace));
    this.bytes = [...this.rows.values()].reduce((t, r) => t + r.size, 0);
    this.removedSinceVacuum = 0;
    this.version = 0; // goes up with every change, for the page to know when to ask again
    // Repeats: the recordings of each trace (as it came, before any linking), the traces still being judged
    // (trace → when its last recording came), each judged trace's repeat key, the traces kept for each key (oldest
    // first), what was folded per key, and the traces folded lately (trace → until when its late recordings are dropped)
    this.byTrace = new Map(); this.pending = new Map(); this.keyOf = new Map(); this.kept = new Map(); this.folded = new Map();
    this.folds = new Map(this.db.prepare("SELECT key, count, first_at, last_at FROM folds").all().map((r) => [r.key, { count: r.count, firstAt: r.first_at, lastAt: r.last_at }]));
    for (const r of this.rows.values()) {
      this.index(r);
      this.pending.set(r.summary.trace, Math.max(this.pending.get(r.summary.trace) || 0, r.addedAt));
    }
    this.settle(Infinity);
    if (this.prune(-Infinity)) this.shrink(); // the limits may be lower than last time. Not by age: whoever opens it again after two weeks wants to see it
  }

  index(r) {
    const t = r.summary.trace;
    if (!this.byTrace.has(t)) this.byTrace.set(t, new Set());
    this.byTrace.get(t).add(r.id);
  }

  /** Removes one recording, from the database (the caller's transaction) and from memory. */
  drop(id) {
    const r = this.rows.get(id);
    if (!r) return;
    this.q.del.run(id);
    this.rows.delete(id);
    this.bytes -= r.size;
    const t = r.summary.trace, ids = this.byTrace.get(t);
    if (ids) { ids.delete(id); if (!ids.size) this.forget(t); }
  }

  /** A trace with no recordings left: out of the repeat bookkeeping too. */
  forget(trace) {
    this.byTrace.delete(trace); this.pending.delete(trace);
    const key = this.keyOf.get(trace);
    if (key) { this.keyOf.delete(trace); const list = this.kept.get(key) || []; const i = list.findIndex((k) => k.trace === trace); if (i >= 0) list.splice(i, 1); }
  }

  /** The first recording of a trace: the one no other recording of it called (the earliest, if several). */
  rootOf(trace) {
    const sums = [...(this.byTrace.get(trace) || [])].map((id) => this.rows.get(id).summary);
    const spans = new Set(sums.flatMap((s) => (s.hops || []).map((h) => h.span)));
    return sums.filter((s) => !s.parentSpan || !spans.has(s.parentSpan)).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))[0] || null;
  }

  /** Judges the traces nothing new came for in SETTLE_MS (all of them with Infinity): a repeated request keeps its
      newest `repeats` (pinned ones aside; one with its lines among them, if there is one), and the older ones are folded. Returns how many were folded. */
  settle(now = Date.now()) {
    for (const [t, until] of this.folded) if (until < now && now !== Infinity) this.folded.delete(t);
    const ready = [...this.pending].filter(([, at]) => now === Infinity || at <= now - SETTLE_MS).map(([t]) => t);
    if (!ready.length) return 0;
    const touched = new Set();
    for (const t of ready) {
      this.pending.delete(t);
      if (this.keyOf.has(t) || !this.byTrace.has(t)) continue;
      const root = this.rootOf(t), key = root && repeatKey(root);
      if (!key) continue;
      this.keyOf.set(t, key);
      if (!this.kept.has(key)) this.kept.set(key, []);
      this.kept.get(key).push({ trace: t, startedAt: root.startedAt || 0, light: !!root.light });
      touched.add(key);
    }
    const max = this.limits.repeats;
    if (!max) return 0;
    let folded = 0;
    for (const key of touched) {
      const list = this.kept.get(key).sort((a, b) => a.startedAt - b.startedAt);
      const loose = list.filter((k) => !this.pins.has(k.trace));
      let unpinned = loose.length;
      // while an app was busy its requests were recorded without their lines (light): the newest that has them stays
      const whole = loose.slice(-max).every((k) => k.light) ? loose.findLast((k) => !k.light) : null;
      for (const k of [...list]) {
        if (unpinned <= max) break;
        if (this.pins.has(k.trace) || k === whole) continue;
        this.foldTrace(k.trace, key, k.startedAt, now);
        unpinned--; folded++;
      }
    }
    if (folded) { this.version++; this.vacuumSoon(folded); }
    return folded;
  }

  foldTrace(trace, key, startedAt, now) {
    this.db.exec("BEGIN");
    try {
      for (const id of [...(this.byTrace.get(trace) || [])]) this.drop(id);
      this.q.fold.run(key, startedAt, startedAt);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    this.forget(trace);
    const f = this.folds.get(key) || { count: 0, firstAt: startedAt, lastAt: startedAt };
    this.folds.set(key, { count: f.count + 1, firstAt: Math.min(f.firstAt, startedAt), lastAt: Math.max(f.lastAt, startedAt) });
    if (now !== Infinity) this.folded.set(trace, now + FOLDED_MEMORY_MS);
  }

  close() { try { this.db.close(); } catch { /* closed */ } }

  /** Adds one recording: its JSON text, gzipped JSON (a Buffer starting with the gzip magic bytes), or the object.
      Returns { added: true }, { added: false } (already there), or throws when it isn't a recording. */
  add(input, options) {
    try { const r = this.insert(input, options); this.full = null; return r; } catch (e) {
      if (diskFull(e)) { this.full = Date.now(); throw Object.assign(new Error("The disk is full: the recording couldn't be kept."), { status: 507 }); }
      if (!damaged(e)) throw e;
      this.setAside(); // it went bad while in use
      this.open();
      return this.insert(input, options);
    }
  }
  insert(input, { now = Date.now() } = {}) {
    let doc, gz;
    if (Buffer.isBuffer(input) && input[0] === 0x1f && input[1] === 0x8b) { gz = input; doc = JSON.parse(zlib.gunzipSync(input, { maxOutputLength: 512 * 1024 * 1024 }).toString("utf8")); }
    else if (Buffer.isBuffer(input) || typeof input === "string") { const text = String(input); doc = JSON.parse(text); gz = zlib.gzipSync(text, { level: 6 }); }
    else { doc = input; gz = zlib.gzipSync(JSON.stringify(doc), { level: 6 }); }
    if (!isRecording(doc)) throw Object.assign(new Error("That isn't a recording made by Untangle's recorder."), { status: 400 });
    if (this.folded.has(doc.trace)) return { added: false, folded: true }; // a late recording of a request folded already
    const summary = recordingSummary(doc);
    const r = this.q.insert.run(doc.trace, String(doc.span || ""), summary.service, now, gz.length, JSON.stringify(summary), gz);
    if (!r.changes) return { added: false };
    const id = Number(r.lastInsertRowid);
    const row = { id, addedAt: now, size: gz.length, summary };
    this.rows.set(id, row);
    this.index(row);
    this.bytes += gz.length;
    this.version++;
    if (this.keyOf.has(summary.trace)) { // judged already, and now it has more: judged again, as it is now
      const key = this.keyOf.get(summary.trace); this.keyOf.delete(summary.trace);
      const list = this.kept.get(key) || []; const i = list.findIndex((k) => k.trace === summary.trace); if (i >= 0) list.splice(i, 1);
    }
    this.pending.set(summary.trace, now);
    this.settle(now);
    this.prune(now);
    return { added: true };
  }

  /** Removes what's over the limits: the oldest recordings first, never a pinned request's. */
  prune(now = Date.now()) {
    const { keep, days, maxMB } = this.limits, maxBytes = maxMB * 1024 * 1024;
    const tooOld = days > 0 ? now - days * 86400_000 : -Infinity;
    if (this.rows.size <= keep && this.bytes <= maxBytes && ![...this.rows.values()].some((r) => r.addedAt < tooOld)) return 0;
    const pinned = this.pinnedIds();
    const candidates = [...this.rows.values()].filter((r) => !pinned.has(r.id)).sort((a, b) => a.addedAt - b.addedAt || a.id - b.id);
    let count = this.rows.size, bytes = this.bytes, removed = 0;
    this.db.exec("BEGIN");
    try {
      for (const r of candidates) {
        if (!(count > keep || bytes > maxBytes || r.addedAt < tooOld)) break;
        this.drop(r.id);
        count--; bytes -= r.size; removed++;
      }
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    if (removed) { this.version++; this.vacuumSoon(removed); }
    return removed;
  }

  vacuumSoon(removed) {
    this.removedSinceVacuum += removed;
    if (this.removedSinceVacuum >= 200) { this.removedSinceVacuum = 0; this.shrink(); }
  }

  /** The summaries, each a copy (linking recordings across services changes its trace), with the store's row id. */
  summaries() { return [...this.rows.values()].map((r) => ({ ...r.summary, rowId: r.id })); }

  /** The rows of one API hit, as the page groups them (recordings joined through an outbox or a Redis stream
      belong to the request that made the event, whatever trace they came with). */
  rowsOf(trace) { return linkOutbox(this.summaries()).filter((s) => s.trace === trace).map((s) => s.rowId); }

  /** The ids of every pinned request's recordings. */
  pinnedIds() {
    if (!this.pins.size) return new Set();
    return new Set(linkOutbox(this.summaries()).filter((s) => this.pins.has(s.trace)).map((s) => s.rowId));
  }

  /** One recording as it was recorded. */
  doc(id) {
    let r;
    try { r = this.q.doc.get(id); } catch (e) { if (!damaged(e)) throw e; this.unreadable = (this.unreadable || 0) + 1; return null; } // that one is lost, the others aren't
    return r ? JSON.parse(zlib.gunzipSync(r.doc, { maxOutputLength: 512 * 1024 * 1024 }).toString("utf8")) : null;
  }

  /** Every recording of one API hit, linked as the page shows them. */
  docsOf(trace) {
    const docs = this.rowsOf(trace).map((id) => this.doc(id)).filter(Boolean);
    return linkOutbox(docs).filter((d) => d.trace === trace).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  }

  /** One entry per API hit, newest first, as summarizeRecordings makes them, each with pinned; the newest kept of
      a repeated request has folded: { count, every } (how many older ones were folded, and about how often it
      comes, in ms). */
  hits(now = Date.now()) {
    this.settle(now);
    const newest = new Map([...this.kept].map(([key, list]) => [list.reduce((a, b) => (b.startedAt >= a.startedAt ? b : a), list[0])?.trace, key]));
    return summarizeRecordings(this.summaries()).map((h) => {
      const key = newest.get(h.trace), f = key && this.folds.get(key);
      const all = f ? f.count + this.kept.get(key).length : 0;
      const last = f ? Math.max(f.lastAt, ...this.kept.get(key).map((k) => k.startedAt)) : 0;
      return { ...h, pinned: this.pins.has(h.trace), ...(f ? { folded: { count: f.count, every: all > 1 ? Math.round((last - f.firstAt) / (all - 1)) : null } } : {}) };
    });
  }

  pin(trace, on = true) {
    if (on) { this.q.pin.run(trace); this.pins.add(trace); } else { this.q.unpin.run(trace); this.pins.delete(trace); }
    this.version++;
  }

  /** Removes every recording, pinned ones too. */
  clear() {
    this.db.exec("DELETE FROM recordings; DELETE FROM pins; DELETE FROM folds;");
    this.rows.clear(); this.pins.clear(); this.bytes = 0; this.version++;
    for (const m of [this.byTrace, this.pending, this.keyOf, this.kept, this.folded, this.folds]) m.clear();
    this.shrink();
  }

  /** Gives the room of what was removed back to the disk: out of the database, then out of the file. */
  shrink() { try { this.db.exec("PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);"); } catch { /* next time */ } }

  stats() {
    let oldest = null;
    for (const r of this.rows.values()) if (oldest === null || r.addedAt < oldest) oldest = r.addedAt;
    const folded = [...this.folds.values()].reduce((t, f) => t + f.count, 0);
    let onDisk = 0; // the files themselves: what's kept, room to reuse, and what SQLite hasn't moved into place yet
    for (const end of ["", "-wal"]) try { onDisk += fs.statSync(path.join(this.dir, `recordings.db${end}`)).size; } catch { /* none */ }
    return { count: this.rows.size, bytes: this.bytes, onDisk, ...(this.full ? { full: true } : {}), oldest, pinned: this.pins.size, folded, limits: this.limits, dir: shortPath(this.dir) };
  }

  /** Adds the recordings in a folder: the inbox (each file removed once it's in; one changed in the last second
      waits, as docker cp may still be copying it), or a folder of recordings from before the store, or that
      `untangled run --requests --runs` writes, which is left as it is (each file read once, again only if it
      changes; the recorder writes each whole, under a .tmp name first). Returns how many were added. */
  importFolder(dir, { remove = false, now = Date.now() } = {}) {
    let names;
    try { names = fs.readdirSync(dir); } catch { return 0; }
    let added = 0;
    const files = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const full = path.join(dir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile() || (remove && now - st.mtimeMs < 1000)) continue; // the inbox: docker cp may still be copying it
      if (!remove) { const seen = this.q.imported.get(full); if (seen && seen.mtime === st.mtimeMs) continue; }
      files.push({ full, st });
    }
    // An old folder can hold thousands: only the newest the store keeps are read (the rest are noted as seen)
    files.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
    for (const [i, { full, st }] of files.entries()) {
      if (!remove && i >= this.limits.keep) { this.q.markImported.run(full, st.mtimeMs); continue; }
      try {
        const text = fs.readFileSync(full);
        let ok = true;
        try { if (this.add(text, { now: remove ? now : Math.min(now, st.mtimeMs) }).added) added++; } catch { ok = false; /* not a recording, or half-written */ }
        if (remove) { if (ok || now - st.mtimeMs > 60_000) fs.rmSync(full, { force: true }); }
        else this.q.markImported.run(full, st.mtimeMs);
      } catch { /* unreadable: next time */ }
    }
    return added;
  }
}
