/* `untangled docs`: one sequence diagram for each route of each recorded service (and each task, message and job), and an
   index page, written into the project to be read on GitHub and committed.

   They're meant to be shared, and to change only when the code does. So a recording isn't drawn as it is:
   - bare() makes a new recording from it, with the fields that are fine to publish and nothing else: names, files,
     lines of code, routes, status codes. An argument is its name, a returned value what kind of thing it is, an error
     its class; bodies, headers, parameters and messages are left out. In paths, SQL and Redis keys, what comes from
     the request (ids, literals, and any text that was an argument or in the request's body: tainted()) is masked.
   - tidy() takes the times and counts out of the finished diagram.
   --values leaves all of that in.

   A route is recorded many times. The one drawn is one whose code is still what's on disk, that succeeded, and that
   went through the most functions and calls out; among those the shortest (best()).

   Each diagram's second line says what it's of ("%% route: {...}"), so a later run finds it again, keeps those of routes
   that weren't recorded this time, and makes the index from all of them.
   No dependencies beyond Node itself. */
import fs from "node:fs";
import path from "node:path";
import { stitchRecordings, workKey, linkOutbox, hopSpans, hopSystem, gqlOperation, placeName, hitTitle, TASK_SYSTEMS } from "../public/js/trace.js";
import { withRoot } from "./runs.js";

const MADE = '%% Made by "untangled docs" from a recorded request. Run it again to update this file: edits are replaced.';
const INDEX_MADE = "<!-- Made by \"untangled docs\". Run it again to update this file: edits are replaced. -->";
const STATIC = /\.(js|mjs|css|map|ico|png|jpe?g|gif|webp|avif|svg|woff2?|ttf|otf|wasm)$/i; // served through code, but not a route
const MAX_MESSAGES = 120;  // more than this can't be read: the deepest calls are left out first (fit)
const MAX_TEXT = 45000;    // Mermaid refuses a diagram over 50,000 characters
const CANDIDATES = 12;     // of each route, the newest recordings looked at

/* ---------------- what may be published ---------------- */

const FIXED = /^(v\d+|oauth2?|s3|ec2|sqs|base64|sha\d+|md5|utf-?8|2fa|i18n|e2e|b2b|p2p|h264|mp[34]|web3|k8s|\d{4}-\d{2}-\d{2}\.(json|xml))$/i;
/** Does a part of a path or key look like an id, rather than a word someone wrote in the code? */
export const idLike = (t) => !FIXED.test(t) && (/\d/.test(t) || /[@%=]/.test(t) || t.length > 32);
const quoted = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;
/** The texts that came in with a request: they were an argument, in its body, its query or its path's parameters. */
export function tainted(docs) {
  const out = new Set(), add = (t) => { t = String(t).toLowerCase(); if (t.length > 1) out.add(t); };
  const json = (v, n = 0) => { if (n > 8 || v == null) return; if (typeof v === "string") add(v); else if (Array.isArray(v)) v.slice(0, 200).forEach((x) => json(x, n + 1)); else if (typeof v === "object") Object.values(v).slice(0, 200).forEach((x) => json(x, n + 1)); };
  for (const d of docs) {
    for (const c of d.calls || []) for (const [, v] of c.args || []) for (const m of String(v ?? "").matchAll(quoted)) add(m[1] ?? m[2]);
    const r = d.request || {}, [where, query] = String(r.path || "").split("?");
    for (const [, v] of new URLSearchParams(query || "")) add(v);
    if (r.route) { const a = where.split("/"), b = r.route.split("/"); b.forEach((p, i) => { if (/^\{.*\}$/.test(p) && a[i]) { add(a[i]); try { add(decodeURIComponent(a[i])); } catch { /* as it is */ } } }); }
    for (const body of [r.requestBody, d.messaging && d.messaging.payload]) { if (!body) continue; try { json(typeof body === "string" ? JSON.parse(body) : body); } catch { for (const m of String(body).matchAll(quoted)) add(m[1] ?? m[2]); } }
  }
  return out;
}
const masker = (taint) => {
  const part = (t) => (!t || /^\{.*\}$/.test(t) ? t : idLike(t) || taint.has(t.toLowerCase()) ? "{id}" : t);
  return {
    path: (p) => String(p || "/").split("?")[0].split("/").map((t) => { try { return part(decodeURIComponent(t)); } catch { return "{id}"; } }).join("/"),
    key: (k) => String(k || "").split(/([:|/.])/).map(part).join(""),
  };
};
/** A statement without what's written into it: 'text' and numbers become ?, and any number of them in a list, (?). */
export function maskSql(sql, db = "") {
  let t = String(sql || "").replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, "?").replace(/(?:\b[xbne])?'(?:[^'\\]|''|\\.)*'?/gi, "?");
  if (/mysql|mariadb/i.test(db)) t = t.replace(/"(?:[^"\\]|\\.)*"?/g, "?");
  t = t.replace(/^(\s*SELECT\s+)1\b/i, "$1one~").replace(/(?<![\w$:."`%])-?\d+(?:\.\d+)?(?:e[+-]?\d+)?\b(?!["`])/gi, "?");
  const one = "(?:\\?|%s|\\$\\d+|:\\w+|%\\(\\w+\\)s)", row = `\\(\\s*${one}(?:\\s*,\\s*${one})*\\s*\\)`; // how many there are differs from one time to the next:
  t = t.replace(new RegExp(`\\bIN\\s*${row}`, "gi"), "IN (?)").replace(new RegExp(`(${row})(?:\\s*,\\s*${row})+`, "g"), "$1"); // in IN (...), and the rows of an INSERT
  return t.replace("one~", "1").replace(/\s+/g, " ").trim(); // SELECT 1 FROM: is there one
}
/** A MongoDB command: the same, for the values in its JSON; without it when it was cut short. */
export function maskMongo(statement) {
  const m = /^(\S+(?: [^{\s]\S*)?)\s*(\{[\s\S]*)?$/.exec(String(statement || "").trim());
  if (!m || !m[2]) return m ? m[1] : "";
  const walk = (v) => (Array.isArray(v) ? (v.length ? [walk(v[0])] : []) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [idLike(k) && !k.startsWith("$") ? "{id}" : k, walk(x)])) : "?");
  try { return `${m[1]} ${JSON.stringify(walk(JSON.parse(m[2])))}`; } catch { return m[1]; }
}
/** What kind of thing a recorded value is, from its text: "a list", "text", "Order". null for None and undefined. */
export function kindOf(text) {
  const t = String(text ?? "").trim();
  if (!t || /^(None|null|undefined)$/.test(t)) return null;
  if (/^(True|False|true|false)$/.test(t)) return "true or false";
  if (/^\d{4}-\d\d-\d\dT/.test(t)) return "a date";
  if (/^[-+]?(\d|\.\d|inf\b|nan\b|Infinity\b|NaN\b)/.test(t)) return "a number";
  if (/^b['"]/.test(t)) return "bytes";
  if (/^[rfu]?['"`]/.test(t)) return "text";
  if (t[0] === "(") return "a tuple";
  if (t[0] === "[") return /^\[(Function|class|AsyncFunction)/.test(t) ? "a function" : "a list";
  if (/^\{/.test(t)) return "an object";
  if (/^<(function|bound method|built-in)/.test(t)) return "a function";
  if (/^<(async_)?(generator|coroutine)/.test(t)) return "a generator";
  if (/^<hidden>/.test(t)) return "a hidden value";
  const m = /^<([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(:)?/.exec(t) || /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?:\(\d+\)\s*)?[({[]/.exec(t);
  if (!m) return "a value";
  const names = m[1].split(".");
  return m[2] ? names[0] : names.pop(); // <Color.RED: 1> is a Color
}
/** An error's class: its message may quote what came in. */
export const errorKind = (e) => (e == null ? null : (/^[\w$.]+/.exec(String(e)) || ["an error"])[0].split(".").pop());

/** A recording with what may be published and nothing else. routes: a call out's span → the route it reached. */
export function bare(d, { mask, routes, route }) {
  const code = (x) => ({ callFile: x.callFile, callLine: x.callLine, callCode: x.callCode });
  const graphql = (text) => { // over a WebSocket or in events: which operation, not its variables or results
    let v; try { v = JSON.parse(text); } catch { return ""; }
    if (!v || typeof v !== "object") return "";
    const { type, id, event } = v, p = v.payload;
    return JSON.stringify({ ...(type ? { type: String(type) } : {}), ...(event ? { event: String(event) } : {}), ...(id != null && type ? { id } : {}), ...(p && p.query ? { payload: { operationName: gqlOperation(p) } } : type ? { payload: {} } : { data: {} }) });
  };
  const speaksGraphql = (x) => /graphql/i.test(String(x.protocol || "")) || (x.messages || []).some((m) => /"connection_init"/.test(m.m || ""));
  const messages = (x) => (x.messages ? { messages: x.messages.map((m) => ({ d: m.d, t: m.t, m: speaksGraphql(x) ? graphql(m.m) : "" })), messageCount: x.messageCount, protocol: x.protocol } : {});
  const events = (x) => { // answered with server-sent events
    if (!Array.isArray(x.events)) return {};
    const p = operation(x);
    return { events: x.events.map((e) => ({ t: e.t, m: p ? graphql(e.m) : "" })), eventCount: x.eventCount, multipart: x.multipart, ended: x.ended, ...(p ? { requestBody: JSON.stringify({ query: `${p.kind} {`, operationName: p.name }) } : {}) };
  };
  const close = (x) => (x.close ? { close: { code: x.close.code, by: x.close.by } } : {});
  const calls = (d.calls || []).filter((c) => c && c.id != null).map((c) => ({ id: c.id, parent: c.parent, module: c.module, cls: c.cls, name: c.name, qualname: c.qualname, file: c.file, line: c.line, start: c.start, end: c.end,
    ...code(c), defCode: c.defCode, returnLine: c.returnLine, returnCode: c.returnCode, args: (c.args || []).map(([n]) => [n, null]), returns: kindOf(c.returns), ...(c.error ? { error: errorKind(c.error) } : {}), quiet: true }));
  // a callback that leads to nothing (a promise's, a timer's, a listener's): how it's done, not what
  const leads = new Set([...calls.map((c) => c.parent), ...(d.hops || []).map((h) => h.caller)]);
  for (let i = calls.length - 1; i >= 0; i--) if (calls[i].parent != null && !calls[i].error && !leads.has(calls[i].id) && /(^|\s)callback$|^anonymous$|^on [a-z]+$|<lambda>$/.test(calls[i].name || "")) calls.splice(i, 1);
  const hops = (d.hops || []).map((h) => {
    const x = { span: h.span, kind: h.kind, caller: h.caller, at: h.at, end: h.end, ...code(h), ...(h.error ? { error: errorKind(h.error) } : {}) };
    if (h.kind === "sql") return { ...x, db: h.db, mongo: h.mongo, statement: h.mongo ? maskMongo(h.statement) : maskSql(h.statement, h.db), quiet: true,
      ...(h.outbox ? { outbox: { table: h.outbox.table, events: (h.outbox.events || []).map((e) => ({ id: e.id, span: e.span, type: e.type, topic: e.topic })) } } : {}) };
    if (h.kind === "redis") {
      const pipeline = h.command === "PIPELINE", [key] = String(h.args || "").split(" ");
      return { ...x, db: h.db, command: h.command, args: pipeline ? String(h.args || "").split("; ").map((c) => c.split(" ")[0]).join("; ") : mask.key(key), quiet: true };
    }
    if (hopSystem(h)) return { ...x, system: h.system, topic: h.topic && mask.key(h.topic), where: h.where, task: h.task, queue: h.queue };
    const reached = (hopSpans(h).map((s) => routes.get(s)).find(Boolean) || {}).path;
    if (h.kind === "ws") return { ...x, scheme: h.scheme, host: h.host, path: reached || mask.path(h.path), status: h.status, open: h.open, ...messages(h), ...close(h) };
    if (h.kind === "grpc") return { ...x, host: h.host, path: h.path, status: h.status, streaming: h.streaming };
    return { ...x, method: h.method, scheme: h.scheme, host: h.host, path: reached || mask.path(h.path), status: h.status, ...events(h) };
  });
  const r = d.request, m = d.messaging;
  if (!(r && (r.messages || r.events)) && !hops.some((h) => h.messages || h.events)) settleOrder(calls, hops); // messages are placed by their times
  return { format: d.format, version: d.version, language: d.language, service: d.service, root: d.root, trace: d.trace, span: d.span, parentSpan: d.parentSpan, startedAt: d.startedAt, duration: 0, took: d.duration, viaOutbox: d.viaOutbox,
    command: (d.command || []).filter((a) => !String(a).startsWith("-")).slice(0, 1).map((a) => String(a).split(/[\\/]/).pop()),
    messaging: m ? { system: m.system, topic: m.topic && mask.key(m.topic), where: m.where, task: m.task, queue: m.queue, group: m.group, result: kindOf(m.result) } : null,
    request: r ? { method: r.method, path: route.path, status: r.status, ...(r.error ? { error: errorKind(r.error) } : {}), ...(r.job ? { job: { trigger: String(r.job.trigger || "").replace(/\W.*$/, "") } } : {}), ...messages(r), ...close(r), ...events(r) } : null,
    calls, hops };
}

/** Calls that ran at the same time (asyncio.gather, Promise.all) start in whatever order it was that time: here, in
    the order of the lines that made them, then of their names. */
function settleOrder(calls, hops) {
  const by = new Map(), put = (parent, x, at) => { const k = parent ?? 0; if (!by.has(k)) by.set(k, []); by.get(k).push({ x, at, from: x[at] ?? 0, to: x.end ?? x[at] ?? 0 }); };
  for (const c of calls) put(c.parent, c, "start");
  for (const h of hops) put(h.caller, h, "at");
  const what = ({ x }) => [String(x.callFile || ""), String(x.callLine || 0).padStart(7, "0"), String(x.qualname || `${x.kind || "http"} ${x.host || x.db || x.topic || x.task || ""} ${x.path || x.statement || x.args || ""}`)].join("|");
  for (const list of by.values()) {
    list.sort((a, b) => a.from - b.from);
    for (let i = 0; i < list.length;) {
      let j = i + 1, end = list[i].to;
      while (j < list.length && list[j].from < end) end = Math.max(end, list[j++].to);
      // those made from one line of yours: gather(a(), b()). What a framework calls (FastAPI's dependencies) came in this order
      const group = list.slice(i, j).filter(({ x }) => x.callFile && (!x.qualname || String(x.callCode || "").includes(x.name))), times = group.map((e) => e.from);
      if (group.length > 1) group.map((e) => [what(e), e]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1].from - b[1].from)).forEach(([, e], n) => { e.x[e.at] = times[n]; });
      i = j;
    }
  }
}

/** The finished diagram without what differs from one time to the next: times, counts, how often a loop went round. */
export function tidy(source) {
  return source.split("\n").flatMap((l) => {
    if (l.startsWith("%% sql: ")) {
      const m = /^%% sql: (\d+) (.*)$/.exec(l), v = JSON.parse(m[2]);
      if (!v.q || !(v.k === undefined || ["redis", "kafka", "msg", "celery", "task"].includes(v.k))) return [];
      return [`%% sql: ${m[1]} ${JSON.stringify(Object.fromEntries(["k", "sys", "q", "mg", "db", "d", "w", "queue"].filter((k) => v[k] !== undefined).map((k) => [k, v[k]])))}`];
    }
    if (l.startsWith("%%")) return [l];
    return [l.replace(/^(\s*)loop \d+ times$/, "$1loop repeated").replace(/ · (?:[\d.]+ (?:ms|s|min|h)(?: later)?|\d+ (?:messages?|events?|parts?)|client went away)(?=$| ·)/g, "").replace(/, streamed in \d+ parts/, ", streamed").replace(/( stream) · \d+ (?:events?|parts?)/, "$1").replace(/ \{\}$/, "")];
  }).join("\n");
}

/* ---------------- routes ---------------- */

const operation = (r) => { // the GraphQL operation in a request, if there's one
  try { const v = JSON.parse(r.requestBody); if (!v || typeof v.query !== "string") return null; return { name: gqlOperation(v), kind: (/^\s*(query|mutation|subscription)\b/.exec(v.query) || [, "query"])[1] }; } catch { return null; }
};
/** What a recording is of: { kind, method, path, title }, or null for what isn't a route (a script's run, a 404). */
export function routeOf(d) {
  const r = d.request, m = d.messaging;
  if (m && TASK_SYSTEMS[m.system]) return { kind: "task", method: "TASK", path: String(m.task || "task"), title: `Task ${m.task}` };
  if (m) return { kind: "message", method: "MESSAGE", path: masker(new Set()).key(m.topic), title: `Message on ${masker(new Set()).key(m.topic)}` };
  if (!r) return null;
  const at = { method: r.method, path: String(r.path || "/") };
  if (r.method === "JOB") return { ...at, kind: "job", title: `Job ${r.path}` };
  if (r.method === "CALL") return { ...at, kind: "job", title: hitTitle(d) };
  if (r.method === "GRPC") return { ...at, kind: "route", title: hitTitle(d) };
  if (r.method === "OPTIONS" || r.method === "HEAD") return null;
  const calls = (d.calls || []).length, answered = typeof r.status === "number" ? r.status : 0;
  if (!r.route && [404, 405, 501].includes(answered)) return null; // nothing is there
  if (!calls && !(d.hops || []).length) return null;                    // a file it serves, a page of the framework's
  if (!r.route && r.method === "GET" && STATIC.test(String(r.path).split("?")[0])) return null;
  const p = r.route || fromPath(d), op = r.method === "POST" && operation(r), unknown = !r.route && answered >= 400 && answered < 500;
  const path1 = p.length > 1 && !r.route ? p.replace(/\/$/, "") : p; // a route the framework named, as it's written
  if (r.method === "WS") return { kind: "route", method: "WS", path: path1, title: `WebSocket ${path1}` };
  return { kind: "route", method: r.method, path: path1, ...(op ? { op: op.name } : {}), ...(unknown ? { unknown } : {}), title: `${r.method} ${path1}${op ? `: ${op.name}` : ""}` };
}
/** The route from a path, for a recording that doesn't say: a part that the function handling it was given as an
    argument is named after that, and one that looks like an id, or had to be escaped, is {id}. */
function fromPath(d) {
  const args = [], top = handlerOf(d);
  for (const c of [top, ...(d.calls || []).slice(0, 30)]) for (const [n, v] of (c && c.args) || []) args.push([n, String(v ?? "").replace(/^(['"])([\s\S]*)\1$/, "$2")]);
  return String(d.request.path || "/").split("?")[0].split("/").map((t) => {
    if (!t) return t;
    let text = t; try { text = decodeURIComponent(t); } catch { /* as it is */ }
    const named = args.find(([, v]) => v === text);
    return named ? `{${named[0]}}` : idLike(text) || t.includes("%") ? "{id}" : t;
  }).join("/");
}
/** "OrderView.post"; a function with no name of its own, by where it is: "server.js:12". */
const handlerName = (c) => (/(^|\s)callback$|^anonymous$|<lambda>$/.test(c.name || "") ? `${String(c.file || "").split("/").pop()}:${c.line}` : String(c.qualname || c.name).replace(/^.*<locals>\.(?=\w+$)/, ""));
const keyOf = (service, r) => [service, r.method, r.path, r.op || ""].join(" ");

/** The recordings a request led to, itself first: through its calls, messages and tasks. */
function subtree(d, bySpan) {
  const out = [d];
  for (let i = 0; i < out.length; i++) for (const h of out[i].hops || []) for (const s of hopSpans(h)) for (const c of bySpan.get(s) || []) if (!out.includes(c)) out.push(c);
  return out;
}
/** The function that handles it: the outermost one most of the work happens under, past any middleware. */
function handlerOf(d) {
  const calls = d.calls || [], view = (d.request || {}).view, kids = new Map(), size = new Map();
  if (view && view.name && view.file) { // the framework said: this function or class of yours
    const named = calls.find((c) => c.qualname === view.name && (!view.module || c.module === view.module || String(c.module).endsWith(`.${view.module}`) || String(view.module).endsWith(`.${c.module}`)))
      || calls.find((c) => String(c.qualname).startsWith(`${view.name}.`)) || calls.find((c) => c.qualname === view.name);
    return named || { qualname: view.name, name: view.name, file: view.file };
  }
  for (const c of calls) { const p = c.parent ?? 0; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(c); }
  const count = (c) => { if (!size.has(c.id)) { size.set(c.id, 0); size.set(c.id, 1 + (kids.get(c.id) || []).reduce((t, k) => t + count(k), 0) + (d.hops || []).filter((h) => h.caller === c.id).length); } return size.get(c.id); };
  const takes = (c, re) => (c.args || []).some(([n]) => re.test(n));
  // JavaScript: what's given the request and the response handles it, and may pass both on (a router, a middleware): the last that has them
  const web = calls.filter((c) => takes(c, /^(req|request)$/) && takes(c, /^(res|resp|response|reply)$/) && !takes(c, /^(err|error|e)$/) && !/^(log|send|write|end)/i.test(c.name));
  const own = web.filter((c) => !takes(c, /^next$/)), last = (own.length ? own : web).at(-1);
  if (last && (own.length || !/middleware/i.test(`${last.qualname} ${last.file}`))) { // else a framework's (Nest's) controller is called with neither
    const main = /(^|\s)callback$|^anonymous$/.test(last.name || "") && (kids.get(last.id) || []).find((c) => count(c) > count(last) / 2 && count(c) > 1);
    return main || last; // createServer((req, res) => signUp(...)): what most of it happens in, if there's such a one
  }
  let list = kids.get(0) || [], best = null;
  while (list.length) {
    // after one that failed, what's given the error only answers it
    const real = list.some((c) => c.error) ? list.filter((c) => c.error || !takes(c, /^(e|err|error|exc|exception)$/)) : list;
    best = (real.length ? real : list).reduce((a, b) => (count(b) >= count(a) ? b : a));
    const passes = takes(best, /^(call_next|get_response|next|handler|receive|send|start_response)$/) || /middleware/i.test(best.qualname || "") || /(^|\s)callback$|^anonymous$|<lambda>$/.test(best.name || "");
    if (!passes || !(kids.get(best.id) || []).length) break;
    list = kids.get(best.id);
  }
  // a page of a library's own (Django's login), with only a middleware of yours around it
  if (view && view.name && best && (/middleware/i.test(`${best.qualname} ${best.file}`) || takes(best, /^(call_next|get_response)$/))) return { qualname: view.name.replace(/^.*<locals>\./, ""), name: view.name };
  return best;
}

/* ---------------- which recording of a route to draw ---------------- */

const files = new Map();
const linesOf = (full) => { if (!files.has(full)) { try { files.set(full, fs.readFileSync(full, "utf8").split(/\r\n|\r|\n/)); } catch { files.set(full, null); } } return files.get(full); };
/** Is the code still what ran? false: a line has changed; null: its files aren't here. */
function current(docs) {
  let seen = null;
  for (const d of docs) for (const c of d.calls || []) for (const [f, n, t] of [[c.file, c.line, c.defCode], [c.callFile, c.callLine, c.callCode]]) {
    if (!f || !n || !t || !d.root) continue;
    const lines = linesOf(path.join(d.root, f));
    if (!lines) continue;
    if ((lines[n - 1] || "").trim().slice(0, t.length) !== t.trim()) return false;
    seen = true;
  }
  return seen;
}
const failed = (d) => { const r = d.request || {}; return typeof r.status === "number" ? r.status >= 400 : r.status != null && !/^(OK|SUCCESS)$/.test(r.status) ? true : !!r.error; };
/** Higher first: [its code is current, it succeeded, how many different things it did, how short it is]. */
function rank(docs) {
  const things = new Set();
  let calls = 0;
  for (const d of docs) {
    for (const c of d.calls || []) { things.add(`${d.service}|${c.file}|${c.qualname}`); calls++; }
    for (const h of d.hops || []) things.add(`${d.service}|${h.kind || "http"}|${h.db || h.host || h.topic || h.task}|${h.method || h.command || String(h.statement || "").split(" ")[0]}`);
  }
  return [current(docs) !== false ? 1 : 0, failed(docs[0]) ? 0 : 1, things.size, -calls];
}
const higher = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false; };

/* ---------------- drawing ---------------- */

/** The same recording with only its calls up to a depth, and those a query or a call out happens under. */
function shallower(d, depth) {
  const byId = new Map(d.calls.map((c) => [c.id, c])), keep = new Set();
  const level = (c) => { let n = 1; while (c.parent != null && byId.has(c.parent)) { c = byId.get(c.parent); n++; } return n; };
  for (const h of d.hops) for (let c = byId.get(h.caller); c && !keep.has(c.id); c = byId.get(c.parent)) keep.add(c.id);
  return { ...d, calls: d.calls.filter((c) => keep.has(c.id) || level(c) <= depth) };
}
const messagesIn = (source) => (source.match(/^ +\w+(?:--?>>|--?\)|--x)\w+: /gm) || []).length;
/** Draws it, leaving out the deepest calls until it's short enough to read and for Mermaid to take. */
function draw(docs, options) {
  const once = (list, more = {}) => tidy(stitchRecordings(list, { ...options, ...more, fold: true })[0].source);
  const fits = (s) => messagesIn(s) <= MAX_MESSAGES && s.length <= MAX_TEXT;
  let source = once(docs);
  for (let depth = 8; depth >= 1 && !fits(source); depth--) source = once(docs.map((d) => shallower(d, depth)), { notes: [`Calls more than ${depth} deep are left out, but for those that lead to a query or another service.`] });
  for (let max = 60; max >= 10 && !fits(source); max = Math.floor(max / 2)) source = once(docs.map((d) => shallower(d, 1)), { maxCalls: max });
  return source;
}

/** What a request's recordings talk to: [from, to, what "to" is] for each pair of services, stores, queues and hosts. */
function linksOf(docs, bySpan) {
  const out = new Map(), add = (a, b, kind) => out.set(`${a}|${b}`, [a, b, kind]);
  for (const d of docs) for (const h of d.hops || []) {
    const me = d.service || "service", sys = hopSystem(h), reached = hopSpans(h).flatMap((s) => bySpan.get(s) || []);
    if (h.kind === "sql" && !h.outbox) add(me, h.db || "database", "store");
    else if (h.kind === "redis") add(me, String(h.db || "redis").replace(/\/\d+\)$/, ")"), "store");
    else if (sys || h.outbox) {
      if (sys === "pool") continue;
      const via = h.outbox ? `${h.outbox.table} (outbox)` : TASK_SYSTEMS[sys] ? `${h.queue || "default"} (${TASK_SYSTEMS[sys]} queue)` : `${h.topic} (${placeName(sys, h.where)})`;
      add(me, via, "queue");
      for (const c of reached) add(via, c.service || "service", "service");
    } else if (reached.length) { if (reached[0].service !== d.service) add(me, reached[0].service || "service", "service"); } else add(me, h.host || "outside service", "outside");
  }
  return [...out.values()].sort((a, b) => (a.join() < b.join() ? -1 : 1));
}

/* ---------------- the files ---------------- */

const slug = (t) => String(t).replace(/[{}]/g, "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 80);
const nameOf = (service, r) => `${slug(service) || "service"}/${r.method}-${slug(r.path) || "root"}${r.op ? `-${slug(r.op)}` : ""}.mmd`;
const about = (text) => { const m = /^%% route: (\{.*\})\r?$/m.exec(text.slice(0, 20000)); if (!text.startsWith(MADE) || !m) return null; try { return JSON.parse(m[1]); } catch { return null; } };
/** The diagrams an earlier run made: file (relative to out) → { info, text }. */
function madeBefore(out) {
  const found = new Map();
  const go = (dir, rel) => {
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (e.isDirectory() && !rel) go(path.join(dir, e.name), `${e.name}/`);
      else if (e.isFile() && e.name.endsWith(".mmd")) { const text = fs.readFileSync(path.join(dir, e.name), "utf8"), info = about(text); if (info && info.service && info.method) found.set(rel + e.name, { info, text: text.replace(/\r\n/g, "\n") }); }
    }
  };
  go(out, "");
  return found;
}

/** Makes the diagrams. traces: a function* giving each request's recordings, newest first, and skip(service, method,
    path) to pass over one. Gives [{ service, title, file, state: "new" | "updated" | "unchanged", stale, failed }]. */
export function writeDocs({ root, out, traces, values = false, clean = false, only = null }) {
  files.clear();
  const best = new Map(), seen = new Map(), later = new Map(), named = new Set(); // later: route → the tasks and topics seen to outlive the request that sent them // named: services whose framework says which route it matched
  for (const linked of traces((service, r) => (seen.get(keyOf(service, r)) || 0) >= CANDIDATES)) {
    const docs = linked.map((d) => withRoot(root, d)), bySpan = new Map();
    for (const d of docs) if (d.parentSpan) { if (!bySpan.has(d.parentSpan)) bySpan.set(d.parentSpan, []); bySpan.get(d.parentSpan).push(d); }
    for (const d of docs) {
      const service = d.service || "service", route = routeOf(d);
      if (d.request && d.request.route) named.add(service);
      if (!route || (only && !only.includes(service))) continue;
      const key = keyOf(service, route) + (route.unknown ? " ?" : ""), n = seen.get(key) || 0; // turned away before its route was known: that says nothing of the route itself
      if (n >= CANDIDATES) continue;
      seen.set(key, n + 1);
      const own = subtree(d, bySpan), score = rank(own), had = best.get(key);
      if (!later.has(key)) later.set(key, new Set());
      for (const c of own) { const by = c.messaging && own.find((x) => x !== c && (x.hops || []).some((h) => hopSpans(h).includes(c.parentSpan))); if (by && c.startedAt + c.duration > by.startedAt + by.duration) later.get(key).add(workKey(c.messaging)); }
      if (!had || higher(score, had.score)) best.set(key, { service, route, docs: own, bySpan, score });
    }
  }
  // Turned away before the framework had matched a route (a middleware's 401): that's of no route, and the one it was
  // meant for has its own diagram, from when it was let in
  for (const [key, b] of [...best]) {
    if (!b.route.unknown) continue;
    best.delete(key);
    const plain = key.slice(0, -2), had = best.get(plain); // a server that names no routes: one like any other
    if (!named.has(b.service) && (!had || higher(b.score, had.score))) { best.set(plain, b); later.set(plain, new Set([...(later.get(plain) || []), ...(later.get(key) || [])])); }
  }
  const before = madeBefore(out), byKey = new Map([...before].map(([f, v]) => [keyOf(v.info.service, v.info), f])), taken = new Set([...before.keys()].map((f) => f.toLowerCase()));
  const results = [], all = new Map([...before].map(([f, v]) => [f, v.info]));
  for (const [key, { service, route, docs, bySpan, score }] of [...best].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const routes = new Map(docs.filter((d) => d.parentSpan).map((d) => [d.parentSpan, routeOf(d) || { path: null }])), mask = masker(tainted(docs));
    const drawn = values ? docs : docs.map((d) => bare(d, { mask, routes, route: d === docs[0] ? route : routes.get(d.parentSpan) || routeOf(d) || { path: "/" } }));
    const top = handlerOf(docs[0]), rel = top && top.file && docs[0].root ? path.relative(root, path.join(docs[0].root, top.file)).split(path.sep).join("/") : null;
    const info = { service, kind: route.kind, method: route.method, path: route.path, ...(route.op ? { op: route.op } : {}), title: route.title, ...(top ? { runs: handlerName(top) } : {}), ...(rel && !rel.startsWith("..") ? { file: rel } : {}),
      ...(failed(docs[0]) ? { only: errorKind((docs[0].request || {}).status) } : {}), links: linksOf(drawn, bySpan) };
    const comment = `${MADE}\n%% route: ${JSON.stringify(info)}`;
    const text = values ? stitchRecordings(docs, { base: root, title: route.title, comment })[0].source : draw(drawn, { base: root, title: route.title, comment, later: later.get(key) });
    let file = byKey.get(key);
    if (!file) { file = nameOf(service, route); for (let n = 2; taken.has(file.toLowerCase()); n++) file = nameOf(service, route).replace(/\.mmd$/, `-${n}.mmd`); taken.add(file.toLowerCase()); }
    const state = !before.has(file) ? "new" : before.get(file).text === text ? "unchanged" : "updated";
    if (state !== "unchanged") { fs.mkdirSync(path.dirname(path.join(out, file)), { recursive: true }); fs.writeFileSync(path.join(out, file), text); }
    all.set(file, info);
    results.push({ service, title: route.title, file, state, stale: score[0] === 0, failed: score[1] === 0 });
  }
  const removed = [];
  if (clean) for (const f of before.keys()) if (!results.some((r) => r.file === f)) { fs.unlinkSync(path.join(out, f)); all.delete(f); removed.push(f); }
  const index = all.size ? writeIndex(out, root, all) : null;
  return { results, removed, index, total: all.size };
}

/* ---------------- the index page ---------------- */

const cell = (t) => String(t).replace(/\|/g, "\\|").replace(/\s+/g, " ");
const text = (t) => String(t).replace(/[\\`*_[\]<>]/g, "\\$&");
/** A flowchart of what talks to what, from every diagram's links. */
export function servicesChart(infos) {
  const links = new Map(), kinds = new Map(infos.map((i) => [i.service, "service"]));
  for (const i of infos) for (const [a, b, kind] of i.links || []) { links.set(`${a}|${b}`, [a, b]); if (!kinds.has(b) || kind === "service") kinds.set(b, kind); if (!kinds.has(a)) kinds.set(a, kind === "service" ? "queue" : "service"); }
  if (!links.size) return null;
  const ids = new Map(), used = new Set(["end", "graph", "flowchart", "subgraph", "style", "class", "click", "default"]);
  for (const n of [...kinds.keys()].sort()) { let id = n.replace(/\W+/g, "_").replace(/^_+|_+$/g, "") || "n"; if (/^\d/.test(id)) id = `n${id}`; while (used.has(id.toLowerCase())) id += "_"; used.add(id.toLowerCase()); ids.set(n, id); }
  const shape = { service: ['["', '"]'], store: ['[("', '")]'], queue: ['[["', '"]]'], outside: ['(["', '"])'] };
  const label = (n) => n.replace(/"/g, "#quot;");
  return ["flowchart LR", ...[...ids].map(([n, id]) => `    ${id}${shape[kinds.get(n)][0]}${label(n)}${shape[kinds.get(n)][1]}`), ...[...links.values()].map(([a, b]) => [ids.get(a), ids.get(b)]).sort((x, y) => (x.join() < y.join() ? -1 : 1)).map(([a, b]) => `    ${a} --> ${b}`)].join("\n");
}
function writeIndex(out, root, all) {
  let file = path.join(out, "README.md");
  if (fs.existsSync(file) && !fs.readFileSync(file, "utf8").startsWith(INDEX_MADE)) file = path.join(out, "routes.md"); // someone's own page
  const infos = [...all.values()], chart = servicesChart(infos), byService = new Map();
  for (const [f, i] of [...all].sort((a, b) => (`${a[1].path} ${a[1].method} ${a[1].op || ""}` < `${b[1].path} ${b[1].method} ${b[1].op || ""}` ? -1 : 1))) { if (!byService.has(i.service)) byService.set(i.service, []); byService.get(i.service).push([f, i]); }
  const up = path.relative(out, root).split(path.sep).join("/") || ".", lines = [INDEX_MADE, `# ${text(path.basename(root))}: what each route does`, "",
    "One diagram for each route, made from a request that was really handled: which functions it goes through, which queries it makes and which services it calls. Only routes that were called while recording are here.", ""];
  if (chart) lines.push("## The services", "", "```mermaid", chart, "```", "");
  for (const [service, list] of [...byService].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    lines.push(`## ${text(service)}`, "", `| ${list.every(([, i]) => i.kind === "route") ? "Route" : "Route, task or message"} | Runs | Uses |`, "| --- | --- | --- |");
    for (const [f, i] of list) {
      const runs = i.runs ? (i.file ? `[\`${i.runs}\`](${encodeURI(`${up}/${i.file}`)})` : `\`${i.runs}\``) : "";
      const order = ["service", "store", "queue", "outside"], uses = [...new Map((i.links || []).filter(([, b]) => b !== i.service).sort((a, b) => order.indexOf(a[2]) - order.indexOf(b[2])).map(([, b]) => [b, 1])).keys()].map(text).join(", ");
      lines.push(`| [${cell(text(i.title))}](${encodeURI(f)})${i.only ? ` (so far it only failed: ${cell(text(i.only))})` : ""} | ${cell(runs)} | ${cell(uses)} |`);
    }
    lines.push("");
  }
  lines.push("Made with [Untangle](https://github.com/krithick/untangled): `untangled docs`.", "");
  const next = lines.join("\n");
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n") !== next) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(file, next); }
  return file;
}

/* ---------------- where the recordings come from ---------------- */

/** The traces in a store (server/store.js), newest first. Those that only have routes seen often enough already aren't
    read: their summaries say. */
export const fromStore = (store) => function* (enough) {
  const by = new Map(), at = (list) => Math.min(...list.map((s) => s.startedAt || 0));
  for (const s of linkOutbox(store.summaries())) { if (!by.has(s.trace)) by.set(s.trace, []); by.get(s.trace).push(s); }
  for (const list of [...by.values()].sort((a, b) => at(b) - at(a))) {
    if (list.every((s) => { const r = s.request && s.request.route ? routeOf({ ...s, calls: [1] }) : null; return r && enough(s.service || "service", r); })) continue;
    yield linkOutbox(list.map((s) => store.doc(s.rowId)).filter(Boolean)).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  }
};
/** The traces in a folder of recordings (untangled run --requests --runs folder). */
export const fromFolder = (dir) => function* () {
  const docs = [];
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".json")) { try { const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); if (d && d.format === "untangle-code-trace" && d.trace) docs.push(d); } catch { /* half-written */ } }
  const by = new Map();
  for (const d of linkOutbox(docs)) { if (!by.has(d.trace)) by.set(d.trace, []); by.get(d.trace).push(d); }
  yield* [...by.values()].map((l) => l.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))).sort((a, b) => (b[0].startedAt || 0) - (a[0].startedAt || 0));
};
