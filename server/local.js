/* Local mode: edit the .mmd files of a folder (usually a Git repository) in place.
   No accounts and no database: the files are the storage, and Git is the history.

   Two kinds of diagram:
     docs/erd.mmd       a whole .mmd or .mermaid file
     README.md#2        the second ```mermaid block of a Markdown file (see server/markdown.js)
   That path is the diagram's id. The browser sends it URL-encoded, so "#" arrives as %23. */
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { detectKind } from "./app.js";
import { findMermaidBlocks, replaceBlock, blockHash, withPlaceholders } from "./markdown.js";
import crypto from "node:crypto";
import { withRoot, storeMethods, storeMethodCalls, drawHit } from "./runs.js";
import { RecordingStore, storeDir, projectLimits } from "./store.js";
// On Windows the native one, which also turns 8.3 short names (C:\Users\RUNNER~1) into the long ones, as Python's
// os.path.realpath does: recordings hold those, and are compared with the folders here.
const realpath = process.platform === "win32" ? fs.realpathSync.native : fs.realpathSync;

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, "..", "public");
const require = createRequire(import.meta.url);
const MERMAID_FILE = require.resolve("mermaid/dist/mermaid.min.js");
/* The Markdown viewer's renderer and sanitizer (both already installed as dependencies of Mermaid). */
const MARKED_FILE = path.join(path.dirname(require.resolve("marked")), "marked.esm.js");
const PURIFY_FILE = path.join(path.dirname(require.resolve("dompurify")), "purify.es.mjs");
const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;
/* Source files the editor may show beside a recorded run (GET /api/source): code only, never config or secrets. */
const SOURCE = /\.(py|pyi|js|mjs|cjs|ts|tsx|jsx|go|rb|java|kt|cs|php|rs|swift|c|h|cc|cpp|hpp|scala|ex|exs|lua|sql)$/i;

const EXT = /\.(mmd|mermaid)$/i, MD = /\.(md|markdown)$/i;
const BLOCK_ID = /^(.+\.(?:md|markdown))#([1-9]\d{0,4})$/i;
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "target", "vendor", "coverage"]);
const MAX_FILES = 2000, MAX_DEPTH = 10, MAX_SIZE = 2_000_000;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const fail = (status, message) => { throw new HttpError(status, message); };
const wrap = (fn) => (req, res, next) => { try { fn(req, res, next); } catch (e) { next(e); } };

/** What a diagram id names: { file, block } where block is null for a .mmd file. Doesn't check the file. */
export function parseId(rel) {
  rel = String(rel || "").replace(/\\/g, "/");
  const m = BLOCK_ID.exec(rel);
  return m ? { file: m[1], block: Number(m[2]) } : { file: rel, block: null };
}
/** The text shown for a Markdown diagram: "README.md · Checkout flow", or "README.md · diagram 2". */
const blockTitle = (file, b, count) => `${file} · ${b.heading || (count > 1 ? `diagram ${b.index}` : "diagram")}`;

/** Lists the diagrams under root, newest file first: every .mmd/.mermaid file, and every ```mermaid
    block of every .md/.markdown file (one entry per block, rel = "README.md#2"). Folders in skip (absolute
    paths: the recordings folder) are left out. */
export function listDiagramFiles(root, skip = []) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !skip.includes(full)) walk(full, depth + 1); }
      else if (e.isFile() && EXT.test(e.name)) {
        try { const st = fs.statSync(full); out.push({ rel: path.relative(root, full).split(path.sep).join("/"), mtime: Math.round(st.mtimeMs), size: st.size }); } catch { /* unreadable: skip */ }
      } else if (e.isFile() && MD.test(e.name)) {
        try {
          const st = fs.statSync(full);
          if (st.size > MAX_SIZE) continue;
          const text = fs.readFileSync(full, "utf8");
          if (!/mermaid/i.test(text)) continue;
          const file = path.relative(root, full).split(path.sep).join("/");
          const blocks = findMermaidBlocks(text);
          for (const b of blocks) out.push({ rel: `${file}#${b.index}`, file, block: b.index, title: blockTitle(file, b, blocks.length), source: b.source, mtime: Math.round(st.mtimeMs), size: b.source.length });
        } catch { /* unreadable: skip */ }
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** The handler of POST /api/ingest: a recorder sending one recording (gzipped JSON) with the token it was given. */
function ingestHandler(getStore, token) {
  const expected = Buffer.from(String(token));
  return [
    (req, res, next) => { // the token first, so nothing is read from whoever doesn't have it
      const got = Buffer.from(String(req.get("X-Untangle-Token") || ""));
      return got.length === expected.length && crypto.timingSafeEqual(got, expected) ? next() : res.status(401).json({ error: "Wrong or missing token." });
    },
    express.raw({ type: () => true, limit: "256mb", inflate: false }),
    (req, res) => {
      try { const r = getStore().add(req.body); res.json({ ok: true, added: r.added }); }
      catch (e) { res.status(e.status || 400).json({ error: e.message }); }
    },
  ];
}

/** An app that only takes recordings (POST /api/ingest with the token): what containers reach on Linux, where they
    can't reach this machine's 127.0.0.1 (untangled up listens for them on the other addresses, for this alone). */
export function createIngestApp(store, token) {
  const app = express();
  app.disable("x-powered-by");
  app.post("/api/ingest", ...ingestHandler(() => store, token));
  app.use((req, res) => res.status(404).json({ error: "Not found." }));
  return app;
}

/* root: the folder. services: when started by `untangled up`, a function giving the services' status.
   store: the recordings store (server/store.js); by default the project's, opened the first time recordings are
   asked for. token: with one, recorders may send recordings to POST /api/ingest (untangled up, untangled attach).
   runs: a folder of recordings from before the store (default <root>/untangled-runs, the old place), read into
   the store, and again as files appear in it (untangled run --requests --runs writes there). */
export function createLocalApp({ root, runs, services = null, store = null, token = null }) {
  root = realpath(path.resolve(root));
  runs = path.resolve(root, runs || "untangled-runs");
  const diagramsDir = path.join(root, "untangled-diagrams"); // a request drawn to open in the editor ("Open as diagram")
  let opened = store;
  const getStore = () => opened || (opened = new RecordingStore(storeDir(root), projectLimits(root)));
  const sync = () => { const s = getStore(); s.importFolder(s.inbox, { remove: true }); if (runs !== s.inbox) s.importFolder(runs); return s; };
  if (store || token) { // recorders may write to the inbox when they can't reach this server: it's emptied every second
    let n = 0; // and once a minute, what has become too old goes, even when nothing new comes
    const timer = setInterval(() => { try { const s = getStore(); s.importFolder(s.inbox, { remove: true }); if (++n % 60 === 0) s.prune(); } catch { /* next time */ } }, 1000);
    timer.unref();
  }
  const app = express();
  app.disable("x-powered-by");
  app.locals.getStore = getStore;
  if (token) app.post("/api/ingest", ...ingestHandler(getStore, token)); // before the localhost check: a container calls it by another name

  // Only answer requests addressed to this machine, so no outside website can reach the files.
  app.use((req, res, next) => (LOCAL_HOST.test(req.headers.host || "") ? next() : res.status(403).send("Untangle local mode only answers on localhost.")));
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN"); // the Markdown viewer frames the editor; other sites can't
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; " +
      "connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'");
    next();
  });

  /** Turns a path from the browser into a safe absolute path inside root, or refuses. */
  function resolveFile(rel, { mustExist = true, images = false, source = false, json = false } = {}) {
    rel = String(rel || "").replace(/\\/g, "/");
    if (!rel || rel.includes("\0") || !(EXT.test(rel) || MD.test(rel) || (images && IMAGE.test(rel)) || (source && SOURCE.test(rel)) || (json && /\.json$/i.test(rel)))) fail(400, "Only .mmd, .mermaid and Markdown files can be opened.");
    if (rel.split("/").some((s) => s === ".." || s === "." || s === "" || s.startsWith("."))) fail(400, "That file path isn't allowed.");
    const full = path.resolve(root, rel);
    if (!full.startsWith(root + path.sep)) fail(400, "That file is outside this folder.");
    // A link inside the folder must not lead outside it.
    let dir = path.dirname(full);
    while (!fs.existsSync(dir)) dir = path.dirname(dir);
    const realDir = realpath(dir);
    if (realDir !== root && !realDir.startsWith(root + path.sep)) fail(400, "That file is outside this folder.");
    if (fs.existsSync(full)) {
      const real = realpath(full);
      if (!real.startsWith(root + path.sep)) fail(400, "That file is outside this folder.");
      if (!fs.statSync(real).isFile()) fail(400, "That isn't a file.");
    } else if (mustExist) fail(404, "That file doesn't exist any more. It may have been moved or deleted.");
    return full;
  }
  const id = (rel) => encodeURIComponent(rel);
  function readText(full) {
    const st = fs.statSync(full);
    if (st.size > MAX_SIZE) fail(413, "This file is too large to open (over 2 MB).");
    return { st, text: fs.readFileSync(full, "utf8") };
  }
  /** The ```mermaid block `n` of a Markdown file, with all the file's blocks. */
  function readBlock(file, n) {
    const full = resolveFile(file);
    const { st, text } = readText(full);
    const blocks = findMermaidBlocks(text);
    return { full, st, text, blocks, block: blocks[n - 1] || null };
  }
  /** The diagram for an id, in the shape the editor expects (the same as the web app's API).
      path is the id unencoded; Markdown diagrams add file, block and blockHash. */
  function readDiagram(rel) {
    const { file, block } = parseId(rel);
    if (block === null) {
      if (MD.test(file)) fail(400, "Pick one of this file's diagrams from the file list.");
      const full = resolveFile(file);
      const { st, text: source } = readText(full);
      return { id: id(file), path: file, title: file, kind: detectKind(source), source, shareToken: null, createdAt: Math.round(st.birthtimeMs), updatedAt: Math.round(st.mtimeMs) };
    }
    const r = readBlock(file, block);
    if (!r.block) fail(404, `${file} doesn't have a diagram number ${block} any more. It may have been removed.`);
    const b = r.block, rel2 = `${file}#${b.index}`;
    return { id: id(rel2), path: rel2, title: blockTitle(file, b, r.blocks.length), file, block: b.index, blockHash: blockHash(b.source),
      kind: detectKind(b.source), source: b.source, shareToken: null, createdAt: Math.round(r.st.birthtimeMs), updatedAt: Math.round(r.st.mtimeMs) };
  }
  /** Writes text exactly as given, replacing the file in one step so a crash can't leave half a file. */
  function writeRaw(full, text) {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const tmp = `${full}.untangle-${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, full);
  }
  /** A whole .mmd file: normalised to \n line endings and one final newline. */
  const writeFile = (full, source) => writeRaw(full, source.replace(/\r\n/g, "\n").replace(/\s*$/, "") + "\n");

  const api = express.Router();
  api.use(express.json({ limit: "4mb" }));
  api.use((req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  api.use((req, res, next) => (req.method !== "GET" && req.get("X-Requested-With") !== "untangle" ? next(new HttpError(403, "Missing request header.")) : next()));

  api.get("/session", (req, res) => res.json({ user: null, local: true, root }));
  api.get("/diagrams", wrap((req, res) => {
    const diagrams = listDiagramFiles(root, [runs, diagramsDir]).map((f) => {
      let kind = "unknown";
      if (!f.block) try { if (f.size <= MAX_SIZE) kind = detectKind(fs.readFileSync(path.join(root, f.rel), "utf8").slice(0, 4000)); } catch { /* keep unknown */ }
      if (f.block) return { id: id(f.rel), path: f.rel, title: f.title, file: f.file, block: f.block, kind: detectKind(f.source.slice(0, 4000)), shared: false, has_thumb: false, created_at: f.mtime, updated_at: f.mtime };
      return { id: id(f.rel), path: f.rel, title: f.rel, kind, shared: false, has_thumb: false, created_at: f.mtime, updated_at: f.mtime };
    });
    const recordings = opened ? opened.rows.size > 0 : fs.existsSync(path.join(storeDir(root), "recordings.db")) || (fs.existsSync(runs) && fs.readdirSync(runs).some((f) => f.endsWith(".json")));
    res.json({ diagrams, root, name: path.basename(root), recordings });
  }));
  api.post("/diagrams", wrap((req, res) => {
    let rel = String(req.body.title || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rel) fail(400, "Give the file a name, for example docs/checkout.mmd.");
    if (MD.test(rel)) fail(400, "New diagrams are saved as .mmd files. To add one to a Markdown file, add a ```mermaid block to it.");
    if (!EXT.test(rel)) rel += ".mmd";
    const full = resolveFile(rel, { mustExist: false });
    if (fs.existsSync(full)) fail(409, `${rel} already exists. Pick another name.`);
    const source = String(req.body.source || "");
    if (!source.trim()) fail(400, "The diagram is empty.");
    writeFile(full, source);
    res.status(201).json({ diagram: readDiagram(rel) });
  }));
  api.get("/diagrams/:id", wrap((req, res) => res.json({ diagram: readDiagram(req.params.id) })));
  api.put("/diagrams/:id", wrap((req, res) => {
    const rel = req.params.id;
    const source = req.body.source;
    if (source !== undefined && (typeof source !== "string" || !source.trim())) fail(400, "The diagram is empty.");
    if (source !== undefined && source.length > MAX_SIZE) fail(413, "This diagram is too large to save (over 2 MB).");
    if (parseId(rel).block !== null) return saveBlock(rel, source, req.body, res);
    const before = readDiagram(rel);
    if (source === undefined) return res.json({ diagram: before });
    const same = source.replace(/\s*$/, "") === before.source.replace(/\r\n/g, "\n").replace(/\s*$/, "");
    const base = req.body.baseUpdatedAt;
    if (!same && typeof base === "number" && base !== before.updatedAt) {
      return res.status(409).json({ error: "This file was changed on disk since you opened it.", updatedAt: before.updatedAt });
    }
    if (!same) writeFile(resolveFile(rel), source);
    res.json({ diagram: readDiagram(rel) });
  }));
  /* Saving a diagram inside a Markdown file. The editor sends blockHash, the fingerprint of the block as it
     opened it. Only that block's lines are rewritten, into the file as it is now, so changes elsewhere in
     the file (by Git or another editor) are kept and are not a conflict. A conflict is when the block itself
     changed. If lines were added above it, the block is found again by its fingerprint. */
  function saveBlock(rel, source, body, res) {
    const { file, block } = parseId(rel);
    const r = readBlock(file, block);
    const base = typeof body.baseBlock === "string" ? body.baseBlock : null;
    const force = typeof body.baseUpdatedAt !== "number"; // "Keep my version" saves without baseUpdatedAt
    let target = r.block;
    if (base && (!target || blockHash(target.source) !== base)) {
      const moved = r.blocks.filter((b) => blockHash(b.source) === base);
      if (moved.length === 1) target = moved[0];
      else if (!force) return res.status(409).json({ error: "This diagram was changed in the file since you opened it.", updatedAt: Math.round(r.st.mtimeMs) });
    }
    if (!target) fail(404, `${file} doesn't have a diagram number ${block} any more. It may have been removed.`);
    const relNow = `${file}#${target.index}`;
    if (source === undefined || source.replace(/\s+$/, "") === target.source.replace(/\s+$/, "")) return res.json({ diagram: readDiagram(relNow) });
    let text;
    try { text = replaceBlock(r.text, target, source); } catch (e) { fail(400, e.message); }
    writeRaw(r.full, text);
    res.json({ diagram: readDiagram(relNow) });
  }
  /* The Markdown viewer: the file's text with each diagram replaced by a marker line (see withPlaceholders). */
  api.get("/markdown/:id", wrap((req, res) => {
    const file = String(req.params.id || "");
    if (!MD.test(file)) fail(400, "Only Markdown files can be viewed here.");
    const full = resolveFile(file);
    const { st, text } = readText(full);
    const blocks = findMermaidBlocks(text);
    res.json({ path: file, text: withPlaceholders(text, blocks), updatedAt: Math.round(st.mtimeMs),
      blocks: blocks.map((b) => ({ index: b.index, path: `${file}#${b.index}`, title: blockTitle(file, b, blocks.length), kind: detectKind(b.source) })) });
  }));
  /* A source file's lines, for the code view beside a recorded run (see "code locations" in editor.js). */
  api.get("/source/:id", wrap((req, res) => {
    const full = resolveFile(req.params.id, { source: true });
    if (!SOURCE.test(full)) fail(400, "Only source code files can be shown.");
    const { text } = readText(full);
    res.json({ path: req.params.id, abs: full, lines: text.replace(/\r\n/g, "\n").split("\n") }); // abs: for "Open in VS Code"
  }));
  /* The "Recorded" page (/runs): requests and methods from the recordings store, and diagrams of them. */
  const hitId = (trace) => { if (typeof trace !== "string" || !/^[0-9a-f]{32}$/.test(trace)) fail(400, "Which request?"); return trace; };
  api.get("/runs", wrap((req, res) => { const s = sync(); res.json({ name: path.basename(root), store: s.stats(), services: services ? services() : null, hits: s.hits() }); }));
  api.get("/runs/methods", wrap((req, res) => res.json({ methods: storeMethods(sync(), root) })));
  api.get("/runs/calls", wrap((req, res) => res.json({ calls: storeMethodCalls(getStore(), String(req.query.key || "")) })));
  api.post("/runs/open", wrap((req, res) => {
    const { trace, span, call } = req.body || {};
    const docs = getStore().docsOf(hitId(trace)).map((d) => withRoot(root, d));
    let file;
    try { file = drawHit(docs, diagramsDir, { span: span ? String(span) : null, call: call != null ? Number(call) : null }, root); }
    catch (e) { fail(e.status || 400, e.message); }
    res.json({ path: `untangled-diagrams/${file}` });
  }));
  /* Pinned requests are kept whatever the store's limits; Clear removes every recording. */
  api.post("/runs/pin", wrap((req, res) => { getStore().pin(hitId((req.body || {}).trace), (req.body || {}).pinned !== false); res.json({ ok: true }); }));
  api.post("/runs/clear", wrap((req, res) => { getStore().clear(); res.json({ ok: true }); }));
  /* The debugger (/debug): one recording (?file=, a recording's .json inside this folder), or every recording
     of one API hit (?trace=), each with base: where its root is in this folder, for GET /api/source. */
  api.get("/debug", wrap((req, res) => {
    let docs = [];
    if (req.query.trace) {
      const trace = String(req.query.trace);
      if (!/^[0-9a-f]{32}$/.test(trace)) fail(400, "Which request?");
      docs = sync().docsOf(trace).map((d) => withRoot(root, d));
      if (!docs.length) fail(404, "That request isn't in the recordings any more.");
    } else {
      const full = resolveFile(String(req.query.file || ""), { json: true });
      let d = null;
      try { d = JSON.parse(readText(full).text); } catch { /* not JSON */ }
      if (!d || d.format !== "untangle-code-trace") fail(400, "That file isn't a recording made by untangled run.");
      docs = [withRoot(root, d)];
    }
    const base = (d) => {
      if (!d.root) return "";
      const rel = path.relative(root, d.root);
      return rel.startsWith("..") || path.isAbsolute(rel) ? null : rel.split(path.sep).join("/");
    };
    res.json({ name: path.basename(root), recordings: docs.map((d) => ({ doc: d, base: base(d) })) });
  }));
  api.use((req, res) => res.status(404).json({ error: "Not found." }));
  app.use("/api", api);

  const page = (file) => (req, res) => res.sendFile(path.join(PUBLIC, file));
  app.get("/", page("local.html"));
  app.get("/runs", page("runs.html"));
  app.get("/debug", page("debug.html"));
  app.get(/^\/f\/.+/, page("editor.html"));
  // The viewer may show images from anywhere (README badges are usually on other sites); everything else stays 'self'.
  app.get(/^\/m\/.+/, (req, res) => {
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob: https:; " +
      "connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
    res.sendFile(path.join(PUBLIC, "md.html"));
  });
  /* Images in the folder, for Markdown documents. Sandboxed, so an SVG opened directly can't run scripts. */
  app.get(/^\/raw\/(.+)$/, wrap((req, res) => {
    const full = resolveFile(decodeURIComponent(req.params[0]), { images: true });
    if (!IMAGE.test(full)) fail(400, "Only images can be served.");
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(full);
  }));
  app.get("/vendor/marked.esm.js", (req, res) => res.sendFile(MARKED_FILE, { maxAge: "7d" }));
  app.get("/vendor/purify.es.mjs", (req, res) => res.sendFile(PURIFY_FILE, { maxAge: "7d" }));
  app.get("/vendor/mermaid.min.js", (req, res) => res.sendFile(MERMAID_FILE, { maxAge: "7d" }));
  app.use(express.static(PUBLIC, { index: false, setHeaders: (res, file) => { if (/\.(js|css|html)$/.test(file)) res.setHeader("Cache-Control", "no-cache"); } }));
  app.use((req, res) => res.status(404).sendFile(path.join(PUBLIC, "404.html")));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || (err.type === "entity.too.large" ? 413 : 500);
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? "Something went wrong. Check the terminal where Untangle is running." : err.message });
  });
  return app;
}
