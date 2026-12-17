/* The recordings store: every recording `untangled up` and `untangled attach` receive, for one project, in one
   SQLite file outside the project (so nothing lands in its folder or its Git repository):
     ~/.untangled/projects/<folder name>-<hash of its path>/recordings.db   (UNTANGLE_HOME moves ~/.untangled)
   beside the inbox/ folder a recorder writes to when it can't reach the server (drained into the store and emptied)
   and the Compose override `untangled up` writes.

   Each recording is kept twice over: its summary (recordingSummary in public/js/trace.js: title, counts, the hops
   that join recordings, the methods that ran), which the Recorded page lists from memory, and the recording itself,
   gzip-compressed, read only when one is opened (a diagram, the debugger, one method's calls).

   It keeps the newest `keep` recordings (2,000), none older than `days` (7) and no more than `maxMB` (500) in all;
   the requests a person pinned are kept whatever their age. No dependencies beyond Node itself. */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { recordingSummary, summarizeRecordings, linkOutbox } from "../public/js/trace.js";

export const DEFAULT_LIMITS = { keep: 2000, days: 7, maxMB: 500 };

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

export class RecordingStore {
  /** dir: the project's store folder (storeDir). limits: { keep, days, maxMB } (DEFAULT_LIMITS). */
  constructor(dir, limits = {}) {
    this.dir = dir;
    this.inbox = path.join(dir, "inbox");
    fs.mkdirSync(this.inbox, { recursive: true });
    try { fs.chmodSync(this.inbox, 0o777); } catch { /* a program running as another user then can't write: it says so */ }
    this.limits = { ...DEFAULT_LIMITS, ...Object.fromEntries(Object.entries(limits).filter(([, v]) => Number.isFinite(v) && v >= 0)) };
    this.db = new DatabaseSync(path.join(dir, "recordings.db"));
    this.db.exec(`
      PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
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
    `);
    this.q = {
      insert: this.db.prepare("INSERT OR IGNORE INTO recordings (trace, span, service, added_at, size, summary, doc) VALUES (?, ?, ?, ?, ?, ?, ?)"),
      doc: this.db.prepare("SELECT doc FROM recordings WHERE id = ?"),
      del: this.db.prepare("DELETE FROM recordings WHERE id = ?"),
      pin: this.db.prepare("INSERT OR IGNORE INTO pins (trace) VALUES (?)"),
      unpin: this.db.prepare("DELETE FROM pins WHERE trace = ?"),
      imported: this.db.prepare("SELECT mtime FROM imported WHERE file = ?"),
      markImported: this.db.prepare("INSERT OR REPLACE INTO imported (file, mtime) VALUES (?, ?)"),
    };
    this.rows = new Map(); // id → { id, addedAt, size, summary }: what the page lists, without reading the recordings
    for (const r of this.db.prepare("SELECT id, added_at, size, summary FROM recordings").iterate()) {
      try { this.rows.set(r.id, { id: r.id, addedAt: r.added_at, size: r.size, summary: JSON.parse(r.summary) }); } catch { this.q.del.run(r.id); }
    }
    this.pins = new Set(this.db.prepare("SELECT trace FROM pins").all().map((r) => r.trace));
    this.bytes = [...this.rows.values()].reduce((t, r) => t + r.size, 0);
    this.removedSinceVacuum = 0;
    this.version = 0; // goes up with every change, for the page to know when to ask again
  }

  close() { try { this.db.close(); } catch { /* closed */ } }

  /** Adds one recording: its JSON text, gzipped JSON (a Buffer starting with the gzip magic bytes), or the object.
      Returns { added: true }, { added: false } (already there), or throws when it isn't a recording. */
  add(input, { now = Date.now() } = {}) {
    let doc, gz;
    if (Buffer.isBuffer(input) && input[0] === 0x1f && input[1] === 0x8b) { gz = input; doc = JSON.parse(zlib.gunzipSync(input, { maxOutputLength: 512 * 1024 * 1024 }).toString("utf8")); }
    else if (Buffer.isBuffer(input) || typeof input === "string") { const text = String(input); doc = JSON.parse(text); gz = zlib.gzipSync(text, { level: 6 }); }
    else { doc = input; gz = zlib.gzipSync(JSON.stringify(doc), { level: 6 }); }
    if (!isRecording(doc)) throw Object.assign(new Error("That isn't a recording made by Untangle's recorder."), { status: 400 });
    const summary = recordingSummary(doc);
    const r = this.q.insert.run(doc.trace, String(doc.span || ""), summary.service, now, gz.length, JSON.stringify(summary), gz);
    if (!r.changes) return { added: false };
    const id = Number(r.lastInsertRowid);
    this.rows.set(id, { id, addedAt: now, size: gz.length, summary });
    this.bytes += gz.length;
    this.version++;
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
        this.q.del.run(r.id);
        this.rows.delete(r.id);
        count--; bytes -= r.size; removed++;
      }
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    this.bytes = bytes;
    if (removed) { this.version++; this.vacuumSoon(removed); }
    return removed;
  }

  vacuumSoon(removed) {
    this.removedSinceVacuum += removed;
    if (this.removedSinceVacuum >= 200) { this.removedSinceVacuum = 0; try { this.db.exec("PRAGMA incremental_vacuum"); } catch { /* next time */ } }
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
    const r = this.q.doc.get(id);
    return r ? JSON.parse(zlib.gunzipSync(r.doc, { maxOutputLength: 512 * 1024 * 1024 }).toString("utf8")) : null;
  }

  /** Every recording of one API hit, linked as the page shows them. */
  docsOf(trace) {
    const docs = this.rowsOf(trace).map((id) => this.doc(id)).filter(Boolean);
    return linkOutbox(docs).filter((d) => d.trace === trace).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  }

  /** One entry per API hit, newest first, as summarizeRecordings makes them, each with pinned. */
  hits() { return summarizeRecordings(this.summaries()).map((h) => ({ ...h, pinned: this.pins.has(h.trace) })); }

  pin(trace, on = true) {
    if (on) { this.q.pin.run(trace); this.pins.add(trace); } else { this.q.unpin.run(trace); this.pins.delete(trace); }
    this.version++;
  }

  /** Removes every recording, pinned ones too. */
  clear() {
    this.db.exec("DELETE FROM recordings; DELETE FROM pins;");
    this.rows.clear(); this.pins.clear(); this.bytes = 0; this.version++;
    try { this.db.exec("PRAGMA incremental_vacuum"); } catch { /* next time */ }
  }

  stats() {
    let oldest = null;
    for (const r of this.rows.values()) if (oldest === null || r.addedAt < oldest) oldest = r.addedAt;
    return { count: this.rows.size, bytes: this.bytes, oldest, pinned: this.pins.size, limits: this.limits, dir: shortPath(this.dir) };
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
