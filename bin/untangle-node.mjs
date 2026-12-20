/* Untangle's recorder for Node.js: records each HTTP request a Node program serves, the calls it makes to other
   services (with a traceparent header, so they join the recordings of the services they reach, Python or Node), and
   each call of a function of yours while it runs: its arguments, what it returned or threw, and which call made it.
   The recordings are the same as the Python recorder's (bin/flowtrace.py), sent to Untangle (UNTANGLE_COLLECTOR,
   with UNTANGLE_TOKEN) or written to UNTANGLE_RUNS when it can't be reached.

   Loaded before the program: node --import <this file's URL> app.js. `untangled up` does it through NODE_OPTIONS, so
   it also reaches the node that npm start, nodemon or a cluster's workers start.

   How:
   - Requests: the 'request' event of every http and https server (Express, Fastify, Koa, Nest and the rest emit it)
     runs in an AsyncLocalStorage context holding the request, so all the code it runs, across awaits, belongs to it.
   - Calls out: http.request and https.request (axios, got, node-fetch use them), and fetch, through undici's
     diagnostics channels.
   - Your functions: as each file of yours (inside UNTANGLE_ROOT, not node_modules) is loaded, it's parsed with acorn
     and each function's body is wrapped, on the same lines: function f(a) { body } becomes
     function f(a) {return __untangle.c(handle, 3, [a], () => { body })}, so a call is recorded with its arguments and
     what it returned (an async function: what its promise gave). The arrow keeps this, arguments, super and
     new.target as they were. CommonJS through Module.prototype._compile, ES modules through a load hook
     (module.register, this same file with ?hooks). Generators are left as they are. Code that isn't plain
     JavaScript when Node loads it (TypeScript run by tsx) isn't parsed: its requests and calls out are still recorded.
   Not yet: each line with its variables (the debugger steps from call to call), database calls. Node 18.19 or newer. */
import { AsyncLocalStorage } from "node:async_hooks";
import diagnosticsChannel from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import nodeModule, { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import crypto from "node:crypto";
import util from "node:util";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as acorn from "acorn";

const HOOKS = new URL(import.meta.url).searchParams.has("hooks"); // this file as the ES module load hook (its own thread)
const SELF = fileURLToPath(import.meta.url.split("?")[0]);
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const ROOT = real(process.env.UNTANGLE_ROOT || process.cwd());
const SOURCE_FILE = /\.(m?js|cjs|jsx|tsx?|mts|cts)$/i;

/** Is this file one of the program's own (inside the root, not a dependency), to record its functions' calls? */
export function inside(file, root = ROOT) {
  if (!file || file === SELF || !SOURCE_FILE.test(file)) return false;
  const rel = path.relative(root, real(file)); // real: on Windows a short name (RUNNER~1) and the long one are one folder
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.split(path.sep).includes("node_modules");
}

/* ---------------- the transform: each function's body wrapped, on the lines it was on ---------------- */

const boundNames = (p, out = []) => {
  if (!p) return out;
  if (p.type === "Identifier") out.push(p.name);
  else if (p.type === "AssignmentPattern") boundNames(p.left, out);
  else if (p.type === "RestElement") boundNames(p.argument, out);
  else if (p.type === "ArrayPattern") for (const e of p.elements) boundNames(e, out);
  else if (p.type === "ObjectPattern") for (const q of p.properties) boundNames(q.type === "RestElement" ? q.argument : q.value, out);
  return out;
};
const keyName = (k, computed) => (!k ? null : computed ? null : k.type === "Identifier" || k.type === "PrivateIdentifier" ? (k.type === "PrivateIdentifier" ? "#" : "") + k.name : k.type === "Literal" ? String(k.value) : null);

/** What to call a function: its own name, the variable, property or method it is assigned to, or for a callback
    handed to app.get("/x", ...) and the like, "get /x". */
function nameOf(fn, parent, grand) {
  if (fn.id && fn.id.name) return fn.id.name;
  if (!parent) return "anonymous";
  if (parent.type === "VariableDeclarator" && parent.init === fn) return parent.id.type === "Identifier" ? parent.id.name : "anonymous";
  if (parent.type === "AssignmentExpression" && parent.right === fn) {
    const l = parent.left;
    return l.type === "Identifier" ? l.name : l.type === "MemberExpression" ? keyName(l.property, l.computed) || "anonymous" : "anonymous";
  }
  if ((parent.type === "Property" || parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") && parent.value === fn) {
    return parent.kind === "constructor" ? "constructor" : keyName(parent.key, parent.computed) || "anonymous";
  }
  if (parent.type === "CallExpression" && parent.arguments.includes(fn)) {
    const c = parent.callee, verb = c.type === "MemberExpression" ? keyName(c.property, c.computed) : c.type === "Identifier" ? c.name : null;
    const first = parent.arguments[0];
    if (verb && first && first.type === "Literal" && typeof first.value === "string" && first !== fn) return `${verb} ${first.value}`;
    return verb ? `${verb} callback` : "callback";
  }
  if (parent.type === "ExportDefaultDeclaration") return "default";
  return "anonymous";
}

/** The source with each function of the file wrapped to record its calls, or null when there's nothing to do
    (no functions, or not plain JavaScript). The wrapping adds no line breaks: line numbers stay as they were. */
export function transform(source, file, sourceType = "module") {
  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: "latest", sourceType, allowHashBang: true, allowReturnOutsideFunction: sourceType === "script",
      allowAwaitOutsideFunction: true, locations: true });
  } catch { return null; }
  const lines = source.split(/\r\n|\r|\n/);
  const fns = [], edits = []; // edits: [position, kind (0 close, 1 open), depth, text]
  const H = "__untangle$" + crypto.createHash("sha1").update(file).digest("hex").slice(0, 8);
  const visit = (node, parent, grand, cls, depth) => {
    if (!node || typeof node.type !== "string") return;
    let inner = cls;
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") inner = node.id ? node.id.name : (parent && parent.type === "VariableDeclarator" && parent.id.type === "Identifier" ? parent.id.name : "anonymous class");
    const isFn = node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";
    if (isFn && !node.generator) {
      const name = nameOf(node, parent, grand);
      const owner = parent && (parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") ? cls : null;
      const params = node.params.flatMap((p) => boundNames(p)).slice(0, 12);
      const line = node.loc.start.line, idx = fns.length;
      fns.push([name, owner ? `${owner}.${name}` : name, owner, line, params, (lines[line - 1] || "").trim().slice(0, 200), node.async ? 1 : 0]);
      const args = `[${params.join(",")}]`, arrow = node.async ? "async()=>" : "()=>";
      if (node.body.type === "BlockStatement") {
        const body = node.body.body;
        let at = node.body.start + 1, i = 0;
        while (i < body.length && body[i].type === "ExpressionStatement" && body[i].directive) at = body[i++].end; // "use strict" stays the function's
        edits.push([at, 1, depth, `return __untangle.c(${H},${idx},${args},${arrow}{`]);
        edits.push([node.body.end - 1, 0, depth, "})"]);
      } else {
        edits.push([node.body.start, 1, depth, `__untangle.c(${H},${idx},${args},${arrow}(`]);
        edits.push([node.body.end, 0, depth, "))"]);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "start" || key === "end") continue;
      const v = node[key];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") visit(c, node, parent, inner, depth + (isFn ? 1 : 0)); }
      else if (v && typeof v.type === "string") visit(v, node, parent, inner, depth + (isFn ? 1 : 0));
    }
  };
  visit(ast, null, null, null, 0);
  if (!fns.length) return null;
  let top = ast.body.length ? ast.body[0].start : source.length, k = 0;
  while (k < ast.body.length && ast.body[k].type === "ExpressionStatement" && ast.body[k].directive) top = ast.body[k++].end; // after "use strict"
  const head = `var ${H}=globalThis.__untangle?globalThis.__untangle.f(${JSON.stringify(file)},${JSON.stringify(fns)}):null;`;
  edits.push([top, 1, -1, k ? head : head]);
  // at one place: closes first (the innermost first), then opens (the outermost first)
  edits.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[1] === 0 ? b[2] - a[2] : a[2] - b[2]));
  let out = "", last = 0;
  for (const [at, , , text] of edits) { out += source.slice(last, at) + text; last = at; }
  return out + source.slice(last);
}

/* ---------------- the load hook (the ES modules of the program), when this file runs as one ---------------- */

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (result.format !== "module" || !url.startsWith("file:") || result.source == null) return result;
  let file;
  try { file = fileURLToPath(url); } catch { return result; }
  if (!inside(file)) return result;
  const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
  const changed = transform(source, file, "module");
  return changed == null ? result : { ...result, source: changed };
}

/* ---------------- recording (the program's own thread) ---------------- */

if (!HOOKS && !globalThis.__untangle) install();

function install() {
  const SERVICE = process.env.UNTANGLE_SERVICE || path.basename(ROOT);
  const HOST_ROOT = process.env.UNTANGLE_HOST_ROOT || null;
  const COLLECTOR = process.env.UNTANGLE_COLLECTOR || null, TOKEN = process.env.UNTANGLE_TOKEN || "", RUNS = process.env.UNTANGLE_RUNS || null;
  const MAX_CALLS = Number(process.env.UNTANGLE_MAX_CALLS) || 3000, MAX_BODY = 64 * 1024, MAX_TEXT = 4000;
  const RECORD_HEALTH = /^(1|true|yes|on)$/i.test(process.env.UNTANGLE_RECORD_HEALTH || "");
  const HEALTH = /^(\/[\w.-]+)?\/(health|healthz|healthcheck|health-check|ready|readyz|readiness|live|livez|liveness|ping|metrics)\/?$/i;
  const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
  const SECRET = /(^|_)(pass|passwd|password|pwd|secret|token|apikey|api_key|key_secret|authorization|auth|cookie|cookies|credential|credentials|private_key|privatekey|session|session_id|sessionid|signature)($|_)/;
  const secretName = (n) => SECRET.test(String(n).replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase());
  const als = new AsyncLocalStorage();
  const sendRequest = http.request; // the original: sending a recording is never itself recorded
  const hex = (n) => crypto.randomBytes(n).toString("hex");
  let sent = 0, written = 0, warned = false, downUntil = 0;

  /* ---- values as text, secrets hidden ---- */
  const hide = (v, depth = 0) => {
    if (!v || typeof v !== "object" || depth > 2) return v;
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => hide(x, depth + 1));
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return v;
    const o = {};
    for (const [k, x] of Object.entries(v).slice(0, 40)) o[k] = secretName(k) ? "<hidden>" : hide(x, depth + 1);
    return o;
  };
  // Objects that are machinery more than data (requests, responses, sockets, streams, promises): by what they are
  const machinery = (v) => {
    if (v instanceof http.IncomingMessage) return `<IncomingMessage ${v.method ? `${v.method} ${v.url}` : v.statusCode}>`;
    if (v instanceof http.ServerResponse) return `<ServerResponse ${v.statusCode}>`;
    if (v instanceof Promise) return "<Promise>";
    if (v instanceof EventEmitter) return `<${(v.constructor && v.constructor.name) || "EventEmitter"}>`;
    return null;
  };
  const short = (v, max = 120) => {
    if (v === undefined) return undefined;
    let t;
    try { t = typeof v === "string" ? JSON.stringify(v.length > max ? v.slice(0, max) : v) : typeof v === "function" ? `<function ${v.name || "anonymous"}>`
      : (v && typeof v === "object" && machinery(v)) || util.inspect(hide(v), { depth: 2, maxArrayLength: 10, maxStringLength: 120, breakLength: Infinity, compact: true }); }
    catch { t = `<${Object.prototype.toString.call(v).slice(8, -1)}>`; }
    return t.length > max ? t.slice(0, max - 3) + "..." : t;
  };
  const errText = (e) => (e && typeof e === "object" && "message" in e ? `${e.name || "Error"}: ${String(e.message).slice(0, 300)}` : `Thrown: ${short(e)}`);

  /* ---- the functions of each file of yours, as the transform registered them ---- */
  const files = new Map();
  const handleOf = (file, fns) => {
    const rel = path.relative(ROOT, real(file)).split(path.sep).join("/");
    const h = { rel, module: rel.replace(/\.[^./]+$/, "").replace(/\//g, "."), fns };
    files.set(file, h);
    return h;
  };
  const call = (h, idx, args, fn) => {
    const st = als.getStore();
    if (!h || !st || st.req.done) return fn();
    const req = st.req;
    if (req.calls.length >= MAX_CALLS) { req.truncated = true; return fn(); }
    const [name, qualname, cls, line, params, defCode, isAsync] = h.fns[idx];
    const rec = { id: req.calls.length + 1, parent: st.call ? st.call.id : null, module: h.module, cls, name, qualname, file: h.rel, line, defCode,
      args: params.map((p, i) => [p, secretName(p) ? "<hidden>" : short(args[i])]), start: req.since() };
    req.calls.push(rec);
    let out;
    try { out = als.run({ req, call: rec }, fn); }
    catch (e) { rec.end = req.since(); rec.error = errText(e); throw e; }
    if (isAsync && out && typeof out.then === "function") {
      return out.then((v) => { rec.end = req.since(); if (v !== undefined) rec.returns = short(v); return v; },
        (e) => { rec.end = req.since(); rec.error = errText(e); throw e; });
    }
    rec.end = req.since();
    if (out !== undefined) rec.returns = short(out);
    return out;
  };
  Object.defineProperty(globalThis, "__untangle", { value: { f: handleOf, c: call }, enumerable: false, configurable: true });

  /* ---- bodies and headers ---- */
  const headerPairs = (pairs) => pairs.slice(0, 60).map(([k, v]) => {
    const name = String(k), value = Array.isArray(v) ? v.join(", ") : String(v);
    if (!secretName(name) && !/^(set-)?cookie$|^x-api-key$|^proxy-authorization$/i.test(name)) return [name, value.slice(0, 300)];
    const scheme = /^([A-Za-z][\w-]*)\s+\S/.exec(value);
    return [name, scheme ? `${scheme[1]} <hidden>` : "<hidden>"];
  });
  class Tap {
    constructor() { this.parts = []; this.size = 0; this.total = 0; }
    add(chunk, enc) {
      if (chunk == null) return;
      const b = Buffer.isBuffer(chunk) ? chunk : typeof chunk === "string" ? Buffer.from(chunk, typeof enc === "string" ? enc : "utf8") : Buffer.from(chunk.buffer || chunk);
      this.total += b.length;
      if (this.size < MAX_BODY) { const take = b.subarray(0, MAX_BODY - this.size); this.parts.push(take); this.size += take.length; }
    }
    text(type, encoding) {
      if (!this.total) return null;
      let data = Buffer.concat(this.parts);
      const more = this.total > this.size;
      try {
        if (/gzip/i.test(encoding || "")) data = zlib.gunzipSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
        else if (/deflate/i.test(encoding || "")) data = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
        else if (/br/i.test(encoding || "")) data = zlib.brotliDecompressSync(data);
      } catch { return `<${this.total} bytes, ${encoding}>`; }
      const kind = String(type || "").toLowerCase().split(";")[0].trim();
      if (kind.startsWith("multipart/")) return `<${kind}, ${this.total} bytes>`;
      const textual = !kind || kind.startsWith("text/") || /json|xml|x-www-form-urlencoded|javascript|graphql|yaml|csv|ndjson/.test(kind);
      if (!textual || data.subarray(0, 512).includes(0)) return `<${this.total} bytes${kind ? ", " + kind : ""}>`;
      let text = data.toString("utf8");
      if (/json/.test(kind) || (!kind && /^\s*[{[]/.test(text))) { try { if (!more) text = JSON.stringify(hide(JSON.parse(text), -8)); } catch { /* as it is */ } }
      else if (/x-www-form-urlencoded/.test(kind)) text = text.split("&").map((p) => { const [k] = p.split("="); return secretName(decodeURIComponent(k || "")) ? `${k}=<hidden>` : p; }).join("&");
      if (text.length > MAX_TEXT) return text.slice(0, MAX_TEXT) + ` … (${this.total}+ bytes, the rest not kept)`;
      return more ? text + ` … (${this.total}+ bytes, the rest not kept)` : text;
    }
  }

  const pairsOf = (flat) => { const out = []; for (let i = 0; i + 1 < flat.length; i += 2) out.push([flat[i], flat[i + 1]]); return out; };

  /* ---- requests ---- */
  function startRequest(req, res) {
    const tp = TRACEPARENT.exec(String(req.headers.traceparent || ""));
    const t0 = performance.now();
    const r = { trace: tp ? tp[1] : hex(16), span: hex(8), parentSpan: tp ? tp[2] : null, wall: Date.now(), calls: [], hops: [], done: false, truncated: false,
      method: req.method, path: req.url, bodyIn: new Tap(), bodyOut: new Tap(), since: () => Math.round((performance.now() - t0) * 1000) / 1000 };
    const emit = req.emit; // the request's body, as the program reads it, without reading it ourselves
    req.emit = function (event, chunk) { if (event === "data") r.bodyIn.add(chunk); return emit.apply(this, arguments); };
    const write = res.write, end = res.end, writeHead = res.writeHead;
    res.writeHead = function (status, a, b) { // headers given here aren't in res.getHeaders()
      try { const h = typeof a === "object" && a ? a : b; if (h) r.headersOut = Array.isArray(h) ? (Array.isArray(h[0]) ? h : pairsOf(h)) : Object.entries(h); } catch { /* as they are */ }
      return writeHead.apply(this, arguments);
    };
    res.write = function (chunk, enc) { try { r.bodyOut.add(chunk, enc); } catch { /* never break the response */ } return write.apply(this, arguments); };
    res.end = function (chunk, enc) { try { if (chunk && typeof chunk !== "function") r.bodyOut.add(chunk, enc); } catch { /* as above */ } return end.apply(this, arguments); };
    const finish = () => {
      if (r.done) return;
      r.done = true;
      r.duration = r.since();
      try { deliver(toDoc(r, req, res)); } catch { /* never break the program */ }
    };
    res.once("finish", finish);
    res.once("close", finish);
    return r;
  }
  function toDoc(r, req, res) {
    const outHeaders = [...Object.entries(res.getHeaders ? res.getHeaders() : {}), ...(r.headersOut || [])];
    const typeOut = (res.getHeader && res.getHeader("content-type")) || (outHeaders.find(([k]) => /^content-type$/i.test(k)) || [])[1];
    const encodingOut = (res.getHeader && res.getHeader("content-encoding")) || (outHeaders.find(([k]) => /^content-encoding$/i.test(k)) || [])[1];
    const inPairs = []; for (let i = 0; i < (req.rawHeaders || []).length; i += 2) inPairs.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
    const request = { method: r.method, path: r.path, status: res.statusCode, requestHeaders: headerPairs(inPairs), responseHeaders: headerPairs(outHeaders) };
    const bodyIn = r.bodyIn.text(req.headers["content-type"], req.headers["content-encoding"]);
    const bodyOut = r.bodyOut.text(typeOut, encodingOut);
    if (bodyIn) request.requestBody = bodyIn;
    if (bodyOut) request.responseBody = bodyOut;
    for (const h of r.hops) if (h.end == null) h.end = r.duration;
    for (const c of r.calls) if (c.end == null) c.end = r.duration;
    return { format: "untangle-code-trace", version: 2, language: "javascript", node: process.version, service: SERVICE, root: HOST_ROOT || ROOT,
      command: process.argv.slice(1).map((a) => (path.isAbsolute(a) && a.startsWith(ROOT) ? path.relative(ROOT, a) || "." : a)),
      trace: r.trace, span: r.span, parentSpan: r.parentSpan, request, startedAt: r.wall, duration: r.duration, truncated: r.truncated,
      messaging: null, hops: r.hops, calls: r.calls };
  }
  for (const Server of [http.Server, https.Server]) {
    const emit = Server.prototype.emit;
    Server.prototype.emit = function (event, req, res) {
      if (event !== "request" || !req || !res || als.getStore()) return emit.apply(this, arguments);
      if (!RECORD_HEALTH && /^(GET|HEAD)$/.test(req.method) && HEALTH.test(String(req.url || "").split("?")[0])) return emit.apply(this, arguments);
      let r;
      try { r = startRequest(req, res); } catch { return emit.apply(this, arguments); }
      return als.run({ req: r, call: null }, () => emit.apply(this, arguments));
    };
  }

  /* ---- calls out ---- */
  function newHop(st, method, host, pathname, scheme) {
    const hop = { span: hex(8), method: String(method || "GET").toUpperCase(), scheme, host: String(host || ""), path: pathname || "/", caller: st.call ? st.call.id : null, at: st.req.since() };
    if (st.call) Object.assign(hop, { callFile: st.call.file, callLine: st.call.line, callCode: st.call.defCode });
    st.req.hops.push(hop);
    return hop;
  }
  const hostOf = (host, port, scheme) => { const h = String(host || "").replace(/:(80|443)$/, ""); return port && !((scheme === "http" && +port === 80) || (scheme === "https" && +port === 443)) && !/:\d+$/.test(h) ? `${h}:${port}` : h; };
  for (const [mod, scheme] of [[http, "http"], [https, "https"]]) {
    const request = mod.request;
    mod.request = function (...args) {
      const creq = request.apply(this, args);
      const st = als.getStore();
      if (!st || st.req.done) return creq;
      try {
        const hop = newHop(st, creq.method, hostOf(creq.getHeader("host") || creq.host, null, scheme), creq.path, scheme);
        if (!creq.headersSent) creq.setHeader("traceparent", `00-${st.req.trace}-${hop.span}-01`);
        creq.once("response", (res) => { hop.status = res.statusCode; res.once("end", () => { hop.end ??= st.req.since(); }); });
        creq.once("error", (e) => { hop.error = errText(e); hop.end ??= st.req.since(); });
        creq.once("close", () => { hop.end ??= st.req.since(); });
      } catch { /* never break the program's request */ }
      return creq;
    };
    mod.get = function (...args) { const r = mod.request.apply(this, args); r.end(); return r; };
  }
  try { nodeModule.syncBuiltinESMExports(); } catch { /* old Node: import { request } from "http" keeps the original */ }
  const fetching = new WeakMap(); // fetch: undici's request → its hop
  const sub = (name, fn) => { try { diagnosticsChannel.subscribe(name, (m) => { try { fn(m); } catch { /* never break fetch */ } }); } catch { /* an older Node */ } };
  sub("undici:request:create", ({ request }) => {
    const st = als.getStore();
    if (!st || st.req.done) return;
    let u; try { u = new URL(request.origin); } catch { return; }
    const scheme = u.protocol.replace(":", "");
    const hop = newHop(st, request.method, hostOf(u.hostname, u.port, scheme), request.path, scheme);
    request.addHeader("traceparent", `00-${st.req.trace}-${hop.span}-01`);
    fetching.set(request, { hop, req: st.req });
  });
  sub("undici:request:headers", ({ request, response }) => { const f = fetching.get(request); if (f) f.hop.status = response.statusCode; });
  sub("undici:request:trailers", ({ request }) => { const f = fetching.get(request); if (f) f.hop.end ??= f.req.since(); });
  sub("undici:request:error", ({ request, error }) => { const f = fetching.get(request); if (f) { f.hop.error = errText(error); f.hop.end ??= f.req.since(); } });

  /* ---- sending a recording: to Untangle, else into the folder ---- */
  const unsent = new Map(); // id → [doc, text]: sent at exit into the folder if Untangle hasn't answered yet
  let nextId = 0;
  function writeFile(doc, text) {
    if (!RUNS) return;
    try {
      const file = path.join(RUNS, `${doc.trace}-${String(doc.service).replace(/[^\w.-]+/g, "-")}-${doc.span}.json`);
      fs.writeFileSync(file + ".tmp", text);
      fs.renameSync(file + ".tmp", file);
      written++;
    } catch (e) { process.stderr.write(`untangled: couldn't write a recording into ${RUNS}: ${e.message}\n`); }
  }
  function trouble(why) {
    downUntil = Date.now() + 5000;
    if (!warned) { warned = true; process.stderr.write(`untangled: couldn't send a recording to Untangle at ${COLLECTOR} (${why}); until it answers they're written to the recordings folder instead\n`); }
  }
  function deliver(doc) {
    const text = JSON.stringify(doc);
    process.stderr.write(`untangled: recorded ${doc.request.method} ${doc.request.path} (${doc.calls.length} calls)\n`);
    if (!COLLECTOR || Date.now() < downUntil) return writeFile(doc, text);
    const id = nextId++;
    unsent.set(id, [doc, text]);
    zlib.gzip(text, (err, body) => {
      if (err) { unsent.delete(id); return writeFile(doc, text); }
      const done = (ok, why) => { if (!unsent.has(id)) return; unsent.delete(id); if (ok) sent++; else { trouble(why); writeFile(doc, text); } };
      try {
        const r = sendRequest(COLLECTOR, { method: "POST", timeout: 10000, headers: { "Content-Type": "application/x-untangle-recording+gzip", "X-Untangle-Token": TOKEN, "Content-Length": body.length } },
          (res) => { res.resume(); res.once("end", () => done(res.statusCode === 200, `it answered ${res.statusCode}`)); res.once("error", (e) => done(false, e.message)); });
        r.once("timeout", () => r.destroy(new Error("no answer")));
        r.once("error", (e) => done(false, e.code || e.message));
        r.end(body);
      } catch (e) { done(false, e.message); }
    });
  }
  const saveUnsent = () => { for (const [doc, text] of unsent.values()) writeFile(doc, text); unsent.clear(); };
  // Ctrl+C or a stop ends Node without its exit handlers: what wasn't sent yet goes into the folder first, then the
  // signal does what it would have done (unless the program handles it itself)
  for (const sig of ["SIGINT", "SIGTERM"]) {
    const onSignal = () => { saveUnsent(); if (process.listenerCount(sig) === 0) process.kill(process.pid, sig); };
    try { process.once(sig, onSignal); } catch { /* not on this platform */ }
  }
  process.once("exit", () => {
    saveUnsent();
    if (sent || written) process.stderr.write(`untangled: ${sent + written} request${sent + written === 1 ? "" : "s"} ${written ? `recorded (${written} in ${RUNS})` : "sent to Untangle"}\n`);
  });

  /* ---- your files: CommonJS as they're compiled, ES modules through the load hook ---- */
  const require = createRequire(import.meta.url);
  const Module = require("node:module");
  const compile = Module.prototype._compile;
  Module.prototype._compile = function (content, filename, ...rest) {
    if (inside(filename)) {
      try { const changed = transform(String(content), filename, rest[0] === "module" ? "module" : "script"); if (changed != null) content = changed; }
      catch { /* as it is */ }
    }
    return compile.call(this, content, filename, ...rest);
  };
  if (typeof nodeModule.register === "function") {
    try { nodeModule.register(new URL("?hooks", import.meta.url)); } catch { /* ES modules then aren't wrapped */ }
  }
}
