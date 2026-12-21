/* The debugger's model: a recording (bin/flowtrace.py, bin/untangle-node.mjs) as a list of steps to move through, like a debugger's
   stops, with the variables and call stack at each. No DOM: public/js/debug.js draws it, and the tests use it.

   A recording made with --lines has steps: { c: call id, l: line, v?: variables that changed (null: deleted),
   x?: an exception raised here, e?: leaves by an exception, r?: returns (text), p?: a generator or coroutine
   pausing or returning }. One without (calls only) gets a step where each call starts, with its arguments, and
   one where it returns, so the debugger still works on every recording, a call at a time. */

export function prepare(doc) {
  const calls = new Map((doc.calls || []).map((c) => [c.id, c]));
  let steps = Array.isArray(doc.steps) ? doc.steps : null, sources = doc.sources || {};
  const callsOnly = !steps;
  if (callsOnly) ({ steps, sources } = callSteps(doc));
  const byCall = new Map(), counts = {};
  steps.forEach((s, i) => {
    if (!byCall.has(s.c)) byCall.set(s.c, []);
    byCall.get(s.c).push(i);
    const c = calls.get(s.c);
    if (c && isLine(s)) { const f = counts[c.file] || (counts[c.file] = {}); f[s.l] = (f[s.l] || 0) + 1; }
  });
  const kids = new Map(); // call id → the ids of the calls it made, in order
  for (const c of calls.values()) if (c.parent != null) { if (!kids.has(c.parent)) kids.set(c.parent, []); kids.get(c.parent).push(c.id); }
  for (const list of kids.values()) list.sort((a, b) => a - b);
  const depth = new Map();
  const depthOf = (id) => {
    if (depth.has(id)) return depth.get(id);
    let d = 0, c = calls.get(id), n = 0;
    while (c && c.parent != null && n++ < 1000) { d++; c = calls.get(c.parent); }
    depth.set(id, d);
    return d;
  };
  return { doc, calls, steps, sources, callsOnly, byCall, counts, depthOf, kids };
}

/* The calls the step's function made on its previous line (or since its previous step), each with what it returned
   or raised: what a line just did, shown after Step over or Step out. */
export function returnedBefore(m, i) {
  const s = m.steps[i];
  if (!s) return [];
  const own = m.byCall.get(s.c) || [];
  let lo = 0, hi = own.length - 1, at = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (own[mid] === i) { at = mid; break; } if (own[mid] < i) lo = mid + 1; else hi = mid - 1; }
  if (at <= 0) return [];
  const prev = own[at - 1];
  return (m.kids.get(s.c) || []).filter((id) => { const k = m.byCall.get(id); return k && k[0] > prev && k[0] < i; }).map((id) => m.calls.get(id));
}

/* The lines [first, last] (1-based) of the function whose def (or first decorator) is on line, from its source:
   its decorators, its def (over several lines too) and every line indented under it. null when it isn't a def
   (a lambda, a comprehension, the module) or a line isn't known. With end (the call's endLine, which the Node
   recorder notes): from line to there. */
export function fnRange(lines, line, end = null) {
  if (end != null) return Array.isArray(lines) && lines[line - 1] != null && end >= line ? [line, end] : null;
  const indent = (t) => t.length - t.trimStart().length;
  let at = line - 1;
  if (!Array.isArray(lines) || lines[at] == null) return null;
  const first = at;
  while (lines[at] != null && /^\s*@/.test(lines[at])) at++; // decorators, then the def
  if (lines[at] == null || !/^\s*(async\s+)?def\s/.test(lines[at])) return null;
  const base = indent(lines[at]);
  let last = at;
  for (let j = at + 1; j < lines.length; j++) {
    const t = lines[j];
    if (t == null) return null;
    if (!t.trim()) continue;
    if (indent(t) <= base && !/^\s*[)\]}]/.test(t)) break; // the end of a def's arguments, ") -> int:", is still its own
    last = j;
  }
  return [first + 1, last + 1];
}

/* What a function that returned nothing returned, in the recording's language. */
export const nothing = (doc) => (doc && doc.language === "javascript" ? "undefined" : "None");

/* The whole API hit as one tree: each recording, the calls in it (nested as they were made), and under each call
   the SQL, Redis, HTTP, gRPC, task and message calls it made, in time order; a call into another recorded service
   holds that service's recording. spansOf(hop) gives the spans a hop leads to (trace.js hopSpans). Nodes:
   { kind: "rec" | "call" | "hop", rec, call?, hop? and i (its index in the recording's hops), start, end
   (wall-clock ms), children }. Recordings no other
   recording leads to are the roots, in the order given. */
export function traceTree(recs, spansOf) {
  const target = (h, from) => recs.filter((y) => y !== from && y.doc.parentSpan && spansOf(h).includes(y.doc.parentSpan));
  const led = new Set(recs.flatMap((x) => (x.doc.hops || []).flatMap((h) => target(h, x))));
  const seen = new Set();
  const build = (x) => {
    seen.add(x);
    const doc = x.doc, t0 = doc.startedAt || 0;
    const root = { kind: "rec", rec: x, start: t0, end: t0 + (doc.duration || 0), children: [] };
    const nodes = new Map((doc.calls || []).map((c) => [c.id, { kind: "call", rec: x, call: c, start: t0 + (c.start || 0), end: t0 + (c.end ?? c.start ?? 0), children: [] }]));
    for (const c of doc.calls || []) (nodes.get(c.parent) || root).children.push(nodes.get(c.id));
    for (const [i, h] of (doc.hops || []).entries()) {
      const parent = nodes.get(h.caller) || root;
      const at = h.at ?? (parent === root ? 0 : parent.start - t0);
      const node = { kind: "hop", rec: x, hop: h, i, start: t0 + at, end: t0 + (h.end ?? at), children: [] };
      for (const y of target(h, x)) if (!seen.has(y)) node.children.push(build(y));
      parent.children.push(node);
    }
    const order = (n) => { n.children.sort((a, b) => a.start - b.start || (a.kind === "hop") - (b.kind === "hop")); n.children.forEach(order); };
    order(root);
    return root;
  };
  const roots = [];
  for (const x of recs) if (!led.has(x) && !seen.has(x)) roots.push(build(x));
  for (const x of recs) if (!seen.has(x)) roots.push(build(x)); // only reached in a loop of recordings
  return roots;
}

/* A line about to run (not a raise or a return). */
export const isLine = (s) => !("x" in s || "e" in s || "r" in s || "p" in s);

/* Steps from calls alone: each call's start (its arguments as the variables) and its end, in time order. */
function callSteps(doc) {
  const ev = [], sources = {};
  const note = (file, line, text) => { if (file && line && text) (sources[file] || (sources[file] = {}))[line] = text; };
  for (const c of doc.calls || []) {
    if (c.name === "<script>") continue;
    ev.push({ t: c.start || 0, o: 1, d: c.id, s: { c: c.id, l: c.line, v: Object.fromEntries((c.args || []).map(([k, v]) => [k, v])) } });
    ev.push({ t: c.end ?? c.start ?? 0, o: 0, d: -c.id, s: { c: c.id, l: c.returnLine || c.line, ...(c.error ? { e: c.error } : { r: c.returns ?? nothing(doc) }) } });
    note(c.file, c.line, c.defCode);
    note(c.file, c.returnLine, c.returnCode);
    note(c.callFile, c.callLine, c.callCode);
  }
  // In time order; at the same moment, ends before starts, and an inner call's end before its caller's.
  ev.sort((a, b) => a.t - b.t || a.o - b.o || a.d - b.d);
  return { steps: ev.map((e) => e.s), sources };
}

/* Is call a inside call b (called by it, or deeper)? */
export function isInside(m, a, b) {
  let c = m.calls.get(a), n = 0;
  while (c && c.parent != null && n++ < 1000) { if (c.parent === b) return true; c = m.calls.get(c.parent); }
  return false;
}

/* The calls from the step's call up to the outermost: [{ call, line, here }] (line: where each one is now). */
export function stackAt(m, i) {
  const s = m.steps[i];
  if (!s) return [];
  const out = [];
  let c = m.calls.get(s.c), line = s.l, n = 0;
  while (c && n++ < 1000) {
    out.push({ call: c, line, here: out.length === 0 });
    line = c.callLine; // where its caller is: the line that called it
    c = c.parent != null ? m.calls.get(c.parent) : null;
  }
  return out;
}

/* The variables of one call as they are at step i: { vars: {name: text}, changed: Set of names changed by the
   step before (only for the step's own call), stale }. stale, when the call's latest step is a turn of a loop the
   recorder took no variables at (q: its line had run varsPerLine times in the request), is { since: the step they
   were last taken at, line: the line that ran too often }: vars are as they were then. */
export function variablesAt(m, i, callId) {
  const vars = {}, idx = m.byCall.get(callId) || [];
  let last = -1, full = -1;
  for (const j of idx) {
    if (j > i) break;
    last = j;
    if (m.steps[j].q) continue;
    full = j;
    for (const [k, v] of Object.entries(m.steps[j].v || {})) { if (v === null) delete vars[k]; else vars[k] = v; }
  }
  const s = m.steps[i];
  const changed = new Set(s && s.c === callId ? Object.keys(s.v || {}).filter((k) => s.v[k] !== null) : []);
  const stale = last >= 0 && m.steps[last].q ? { since: full, line: m.steps[last].l } : null;
  return { vars, changed, stale };
}

/* What the step is, besides a line: { kind: "raise" | "leave" | "return" | "pause" | null, text }. */
export function eventAt(m, i) {
  const s = m.steps[i];
  if (!s) return { kind: null };
  if ("x" in s) return { kind: "raise", text: s.x };
  if ("e" in s) return { kind: "leave", text: s.e };
  if ("r" in s) return { kind: "return", text: s.r };
  if ("p" in s) {
    const idx = m.byCall.get(s.c) || [];
    return idx[idx.length - 1] === i ? { kind: "return", text: s.p } : { kind: "pause", text: s.p };
  }
  return { kind: null };
}

/* ---- moving: each returns the index to go to, or null when there's nowhere further (the end) ---- */
export function stepInto(m, i) { return i + 1 < m.steps.length ? i + 1 : null; }
export function stepBack(m, i) { return i > 0 ? i - 1 : null; }
/* The next step in this call or its callers: the calls this line makes run without stopping. */
export function stepOver(m, i) {
  const cur = m.steps[i] && m.steps[i].c;
  for (let j = i + 1; j < m.steps.length; j++) if (!isInside(m, m.steps[j].c, cur)) return j;
  return null;
}
/* The next step outside this call: back in its caller, after it returned. */
export function stepOut(m, i) {
  const cur = m.steps[i] && m.steps[i].c;
  for (let j = i + 1; j < m.steps.length; j++) { const c = m.steps[j].c; if (c !== cur && !isInside(m, c, cur)) return j; }
  return null;
}
/* The next step on a breakpoint ("file:line", file as in the recording), or an exception being raised. */
export function nextStop(m, i, breakpoints, onErrors = true) {
  for (let j = i + 1; j < m.steps.length; j++) {
    const s = m.steps[j], c = m.calls.get(s.c);
    if (onErrors && "x" in s) return j;
    if (c && isLine(s) && breakpoints.has(`${c.file}:${s.l}`)) return j;
  }
  return null;
}
/* The next time a line ran after step i (or the first time, if not after). */
export function nextRunOf(m, i, file, line) {
  let first = null;
  for (let j = 0; j < m.steps.length; j++) {
    const s = m.steps[j], c = m.calls.get(s.c);
    if (!c || c.file !== file || s.l !== line || !isLine(s)) continue;
    if (j > i) return j;
    if (first === null) first = j;
  }
  return first;
}

/* The outgoing calls (HTTP, gRPC, Kafka, Celery) made while step i's line ran. */
export function hopsAt(m, i) {
  const s = m.steps[i];
  if (!s) return [];
  return (m.doc.hops || []).filter((h) => (h.step != null ? h.step === i + 1 : m.callsOnly && h.caller === s.c && "v" in s));
}
/* Where a hop's own step is (for "go to caller"). */
export function stepOfHop(m, hop) {
  if (hop.step != null) return Math.max(0, Math.min(m.steps.length - 1, hop.step - 1));
  const idx = m.byCall.get(hop.caller);
  return idx ? idx[0] : 0;
}

const TASK_NAMES = { rq: "RQ", dramatiq: "Dramatiq", arq: "arq", pool: "process pool" };

/* A hop as one line: "POST payments:8001/charge → 200", "send task reserve_stock", "Catalog/GetItem (gRPC) → NOT_FOUND". */
export function hopText(h) {
  if (h.kind === "redis") return `Redis ${h.command}${h.args ? ` ${String(h.args).length > 80 ? String(h.args).slice(0, 79) + "…" : h.args}` : ""}${h.error ? ` → ${h.error}` : ""}`;
  if (h.kind === "sql" && h.outbox) return `event ${h.outbox.events.map((e) => e.type || "?").join(", ")} (outbox)${h.error ? ` → ${h.error}` : ""}`;
  if (h.kind === "sql") { const t = String(h.statement || "").replace(/\s+/g, " ").trim(); return `${h.mongo ? "MongoDB" : "SQL"} ${t.length > 90 ? t.slice(0, 89) + "…" : t}${h.error ? ` → ${h.error}` : ""}`; }
  if (h.kind === "task" && h.system === "pool") return `submit ${String(h.task || "").split(".").pop()} to a process pool`;
  if (h.kind === "celery" || h.kind === "task") return `send task ${String(h.task || "").split(".").pop()} to ${h.queue || "the queue"}${h.kind === "task" ? ` (${TASK_NAMES[h.system] || h.system})` : ""}`;
  if (h.kind === "kafka") return `send to Kafka topic ${h.topic}`;
  if (h.kind === "message") return `send to ${h.system === "rabbitmq" ? `RabbitMQ ${h.where || "queue"}` : h.system === "servicebus" ? `Service Bus ${h.where || "queue"}` : h.system === "sqs" ? "SQS queue" : h.system === "nats" ? "NATS subject" : h.system === "redis" ? "Redis stream" : h.system === "pubsub" ? "Pub/Sub topic" : `${h.system} topic`} ${h.topic}${h.key != null ? ` (${h.system === "rabbitmq" ? "routing key" : h.system === "sqs" ? "group" : "key"} ${h.key})` : ""}`;
  const end = h.error ? ` → ${h.error}` : h.status != null ? ` → ${h.status}${h.detail ? ` ${h.detail}` : ""}` : "";
  if (h.kind === "grpc") return `${String(h.path || "").replace(/^\//, "")} (gRPC)${end}`;
  if (h.kind === "ws") return `WebSocket ${h.scheme || "ws"}://${h.host || ""}${h.path || "/"}${h.error ? ` → ${h.error}` : h.close ? ` → closed ${h.close.code}${h.close.by ? ` by the ${h.close.by}` : ""}` : h.open ? " → still open" : ""}`;
  return `${h.method || "GET"} ${h.host || ""}${h.path || ""}${end}`;
}

/* A call as text: "OrderService.reserve(name='tea', qty=2)". */
export const callText = (c) => (c.name === "<script>" ? "the script's top level" : `${c.qualname || c.name}(${(c.args || []).map(([k, v]) => `${k}=${v}`).join(", ")})`);
