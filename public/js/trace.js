/* Turns a recorded distributed trace into a Mermaid sequence diagram you can step through.
   Used by the `untangled trace` command (bin/untangle.js) and by the "From a trace" import in the browser,
   so it must stay a plain ES module with no imports and no browser- or Node-only APIs.

   Input: the JSON that tracing tools export, in any of these shapes:
     OpenTelemetry (OTLP JSON)  { resourceSpans: [ { resource, scopeSpans: [ { spans } ] } ] }, or one such object per line
     Jaeger                     { data: [ { traceID, spans, processes } ] }
     Zipkin v2                  [ { traceId, id, parentId, name, kind, timestamp, duration, localEndpoint, ... } ]

   What becomes the diagram:
     - Participants are services (resource "service.name"), plus databases, queues and outside APIs that a
       service calls (from the client span's db.system, messaging.system, peer.service or server address).
     - A message is a call from one participant to another, in time order, with its reply (dashed) and how
       long it took. Work inside one service isn't shown, only what crosses between participants.
     - A failed call ends in a cross and gets a note with the error.
     - The same call repeated back to back becomes one "loop N times"; calls that ran at the same time
       become a "par" block.
   If the file holds several traces, the one with the most spans is used (or opts.traceId). */

const KINDS = ["internal", "internal", "server", "client", "producer", "consumer"]; // OTLP numeric span kinds

/* ---------- reading the three formats into one span shape ----------
   span = { id, parent, service, name, kind, start (ms), end (ms), error, errorText, attrs } */

const otlpValue = (v) => (v == null ? undefined : v.stringValue ?? (v.intValue != null ? Number(v.intValue) : undefined) ?? v.doubleValue ?? v.boolValue ??
  (v.arrayValue ? (v.arrayValue.values || []).map(otlpValue) : undefined));
const otlpAttrs = (list) => Object.fromEntries((list || []).map((a) => [a.key, otlpValue(a.value)]));
/* Nanosecond timestamps arrive as strings (exact) or numbers (already rounded by JSON). */
const nanoToMs = (n) => (n == null || n === "" ? 0 : typeof n === "number" ? n / 1e6 : Number(BigInt(String(n)) / 1000n) / 1000);

function fromOtlp(docs) {
  const spans = [];
  for (const doc of docs) for (const rs of doc.resourceSpans || []) {
    const res = otlpAttrs(rs.resource && rs.resource.attributes);
    for (const ss of rs.scopeSpans || rs.instrumentationLibrarySpans || []) for (const s of ss.spans || []) {
      const attrs = otlpAttrs(s.attributes);
      const kind = typeof s.kind === "number" ? KINDS[s.kind] || "internal" : String(s.kind || "").replace(/^SPAN_KIND_/, "").toLowerCase() || "internal";
      const code = s.status && s.status.code;
      const exc = (s.events || []).find((e) => e.name === "exception");
      spans.push({ trace: s.traceId, id: s.spanId, parent: s.parentSpanId || null, service: res["service.name"] || "unknown service", name: s.name || "", kind,
        start: nanoToMs(s.startTimeUnixNano), end: nanoToMs(s.endTimeUnixNano), attrs,
        error: code === 2 || code === "STATUS_CODE_ERROR" || code === "ERROR",
        errorText: (s.status && s.status.message) || (exc && otlpAttrs(exc.attributes)["exception.message"]) || "" });
    }
  }
  return spans;
}

function fromJaeger(doc) {
  const spans = [];
  for (const t of doc.data || []) for (const s of t.spans || []) {
    const attrs = Object.fromEntries((s.tags || []).map((x) => [x.key, x.value]));
    const parentRef = (s.references || []).find((r) => r.refType === "CHILD_OF") || (s.references || [])[0];
    const proc = (t.processes || {})[s.processID] || {};
    const log = (s.logs || []).flatMap((l) => l.fields || []).find((f) => f.key === "message" || f.key === "error.object" || f.key === "exception.message");
    spans.push({ trace: s.traceID || t.traceID, id: s.spanID, parent: parentRef ? parentRef.spanID : null, service: proc.serviceName || "unknown service",
      name: s.operationName || "", kind: String(attrs["span.kind"] || "internal").toLowerCase(), start: s.startTime / 1000, end: (s.startTime + (s.duration || 0)) / 1000, attrs,
      error: attrs.error === true || attrs.error === "true" || attrs["otel.status_code"] === "ERROR", errorText: attrs["otel.status_description"] || (log && String(log.value)) || "" });
  }
  return spans;
}

function fromZipkin(list) {
  return list.map((s) => {
    const attrs = { ...(s.tags || {}) };
    if (s.remoteEndpoint && s.remoteEndpoint.serviceName) attrs["peer.service"] ||= s.remoteEndpoint.serviceName;
    return { trace: s.traceId, id: s.id, parent: s.parentId || null, service: (s.localEndpoint && s.localEndpoint.serviceName) || "unknown service",
      name: s.name || "", kind: String(s.kind || "internal").toLowerCase(), start: (s.timestamp || 0) / 1000, end: ((s.timestamp || 0) + (s.duration || 0)) / 1000, attrs,
      error: "error" in attrs, errorText: attrs.error && attrs.error !== "true" ? String(attrs.error) : "" };
  });
}

/** Any supported trace export (a parsed object, or the file's text) → spans. Throws a readable Error otherwise. */
export function readSpans(input) {
  let docs;
  if (typeof input === "string") {
    try { docs = [JSON.parse(input)]; }
    catch { // the OpenTelemetry Collector's file exporter writes one JSON object per line
      try { docs = input.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l)); }
      catch { throw new Error("This file isn't JSON. Export the trace from Jaeger, Zipkin or an OpenTelemetry collector as JSON."); }
    }
  } else docs = [input];
  const first = docs[0];
  if (docs.every((d) => d && Array.isArray(d.resourceSpans))) return fromOtlp(docs);
  if (first && Array.isArray(first.data)) return fromJaeger(first);
  if (Array.isArray(first) && first.every((s) => s && "traceId" in s && "id" in s)) return fromZipkin(first);
  if (first && first.batches) throw new Error("This looks like a Jaeger protobuf-style export. Export it as JSON from the Jaeger UI (Download → JSON) instead.");
  throw new Error("This doesn't look like a trace. Supported: OpenTelemetry (OTLP JSON), Jaeger JSON, Zipkin v2 JSON, and Python runs recorded with untangled run.");
}

/* ---------- building the diagram ---------- */

/** Who a client or producer span talks to when no service in the trace answers it: a database, queue or outside host. */
function remoteOf(s) {
  const a = s.attrs;
  if (a["db.system"]) return String(a["db.name"] || a["db.namespace"] || a["db.system"]);
  if (a["messaging.system"]) return String(a["messaging.destination.name"] || a["messaging.destination"] || a["messaging.system"]);
  const host = a["peer.service"] || a["server.address"] || a["net.peer.name"] || a["http.host"] || (String(a["http.url"] || a["url.full"] || "").match(/^\w+:\/\/([^/:]+)/) || [])[1];
  return host ? String(host) : null;
}
/** A short label for a call: "GET /orders/{id}", "SELECT orders", "publish order-events" or the span name. */
function labelOf(s, server) {
  const pick = (k) => (server && server.attrs[k]) ?? s.attrs[k];
  const method = pick("http.request.method") || pick("http.method");
  const route = pick("http.route") || pick("url.path") || pick("http.target");
  if (method && route) return `${method} ${route}`;
  if (pick("rpc.method")) return `${pick("rpc.service") ? pick("rpc.service") + "/" : ""}${pick("rpc.method")}`;
  if (s.attrs["db.system"]) {
    const op = s.attrs["db.operation.name"] || s.attrs["db.operation"], table = s.attrs["db.collection.name"] || s.attrs["db.sql.table"];
    if (op) return `${op}${table ? " " + table : ""}`;
    const stmt = String(s.attrs["db.query.text"] || s.attrs["db.statement"] || "").replace(/\s+/g, " ").trim();
    if (stmt) return stmt.length > 48 ? stmt.slice(0, 45) + "…" : stmt;
  }
  if (s.attrs["messaging.system"]) return `${s.attrs["messaging.operation"] || s.attrs["messaging.operation.type"] || "send"} ${remoteOf(s) || ""}`.trim();
  return (server && server.name) || s.name || "call";
}
/** Text that can't break a Mermaid message line (";" and "#" have meanings there; new lines end the message). */
const clean = (s) => String(s).replace(/[\r\n]+/g, " ").replace(/;/g, ",").replace(/#/g, "").replace(/%%/g, "%").trim().slice(0, 120);
const ms = (d) => (d >= 1000 ? `${(d / 1000).toFixed(d >= 10000 ? 0 : 1)} s` : d >= 10 ? `${Math.round(d)} ms` : `${Math.max(0, d).toFixed(1)} ms`);

/** Spans → Mermaid text and a summary. opts: { traceId, title, maxCalls (default 400) } */
export function traceToMermaid(input, opts = {}) {
  // A recording of a program's own function calls (untangled run) has its own converter below.
  if (typeof input === "string" && input.includes('"untangle-code-trace"')) { try { input = JSON.parse(input); } catch { /* readSpans explains */ } }
  if (input && input.format === "untangle-code-trace") return codeFlowToMermaid(input, opts);
  let spans = readSpans(input);
  if (!spans.length) throw new Error("The trace has no spans.");
  const traces = new Map();
  for (const s of spans) { const k = s.trace || "?"; traces.set(k, (traces.get(k) || 0) + 1); }
  const traceId = opts.traceId || [...traces.entries()].sort((a, b) => b[1] - a[1])[0][0];
  spans = spans.filter((s) => (s.trace || "?") === traceId);
  if (!spans.length) throw new Error(`No spans with trace id ${traceId}.`);

  const byId = new Map(spans.map((s) => [s.id, s]));
  const kids = new Map();
  for (const s of spans) { const p = s.parent && byId.has(s.parent) ? s.parent : null; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(s); }
  for (const list of kids.values()) list.sort((a, b) => a.start - b.start);

  /* Calls form a tree: call = { from, to, label, start, end, error, errorText, kids: [calls], sig } */
  const order = [];
  const see = (p) => { if (!order.includes(p)) order.push(p); return p; };
  const firstServerChild = (s) => (kids.get(s.id) || []).find((c) => c.service !== s.service);
  let count = 0;
  function callsUnder(s, here) {
    const out = [];
    for (const c of kids.get(s.id) || []) {
      if (c.service !== here) { // another service answered: c is its server span
        out.push(call(here, c.service, labelOf(s.kind === "client" || s.kind === "producer" ? s : c, c), c, c, c.service));
      } else if ((c.kind === "client" || c.kind === "producer") && !firstServerChild(c) && remoteOf(c)) {
        out.push(call(here, remoteOf(c), labelOf(c), c, null, null)); // a database, queue or outside API
      } else out.push(...callsUnder(c, here)); // work inside the same service: look through it
    }
    return out;
  }
  function call(from, to, label, span, inner, innerService) {
    count++;
    see(from); see(to);
    const status = span.attrs["http.response.status_code"] || span.attrs["http.status_code"];
    const c = { from, to, label: clean(label), start: span.start, end: span.end, error: span.error, errorText: clean(span.errorText || ""), status, kids: inner ? callsUnder(inner, innerService) : [] };
    c.sig = `${from}>${to}:${c.label}:${c.error}(${c.kids.map((k) => k.sig).join(",")})`;
    return c;
  }

  const roots = kids.get(null) || [];
  const top = [];
  const CLIENT = "Client";
  for (const r of roots) {
    if (r.kind === "server" || r.kind === "consumer") top.push(call(CLIENT, r.service, labelOf(r), r, r, r.service));
    else if ((r.kind === "client" || r.kind === "producer") && !firstServerChild(r) && remoteOf(r)) top.push(call(r.service, remoteOf(r), labelOf(r), r, null, null));
    else { see(r.service); top.push(...callsUnder(r, r.service)); }
  }
  if (!count) throw new Error("This trace has no calls between services: everything happened inside one service, so there's nothing to draw.");

  /* participant ids: letters, digits and _ only; the real name goes after "as" */
  const ids = new Map(), used = new Set();
  for (const p of order) {
    let id = p.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1") || "svc";
    while (used.has(id)) id += "_";
    used.add(id); ids.set(p, id);
  }

  const max = opts.maxCalls || 400;
  let emitted = 0, truncated = false, errors = 0;
  const L = [];
  const ind = (d) => "    ".repeat(d + 1);
  function emitCall(c, d, labelOverride) {
    if (emitted >= max) { truncated = true; return; }
    emitted++;
    const a = ids.get(c.from), b = ids.get(c.to);
    L.push(`${ind(d)}${a}->>${b}: ${labelOverride || c.label}`);
    emitList(c.kids, d);
    const result = c.error ? "failed" : c.status ? `reply ${c.status}` : "reply";
    L.push(`${ind(d)}${b}${c.error ? "--x" : "-->>"}${a}: ${[result, ms(c.end - c.start)].filter(Boolean).join(" · ")}`);
    if (c.error) { errors++; L.push(`${ind(d)}Note over ${b}: ${c.errorText ? "Error: " + c.errorText : "Error"}`); }
  }
  /* Siblings: calls that overlap in time run in parallel; back-to-back identical calls collapse into a loop. */
  function emitList(list, d) {
    const groups = [];
    for (const c of list) {
      const g = groups[groups.length - 1];
      if (g && c.start < g.end - 0.001) { g.calls.push(c); g.end = Math.max(g.end, c.end); } else groups.push({ calls: [c], end: c.end });
    }
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (g.calls.length > 1) {
        const same = g.calls.every((c) => c.sig === g.calls[0].sig);
        if (same) { L.push(`${ind(d)}loop ${g.calls.length} times, in parallel`); emitCall(g.calls[0], d + 1); L.push(`${ind(d)}end`); continue; }
        L.push(`${ind(d)}par`);
        g.calls.forEach((c, k) => { if (k) L.push(`${ind(d)}and`); emitCall(c, d + 1); });
        L.push(`${ind(d)}end`);
        continue;
      }
      let j = i;
      while (j + 1 < groups.length && groups[j + 1].calls.length === 1 && groups[j + 1].calls[0].sig === g.calls[0].sig) j++;
      const n = j - i + 1;
      if (n >= 3) {
        const run = groups.slice(i, j + 1).map((x) => x.calls[0]);
        const avg = run.reduce((t, c) => t + (c.end - c.start), 0) / n;
        L.push(`${ind(d)}loop ${n} times, ${ms(avg)} each on average`);
        emitCall(g.calls[0], d + 1);
        L.push(`${ind(d)}end`);
        i = j;
      } else emitCall(g.calls[0], d);
    }
  }
  emitList(top, 0);

  const services = new Set(spans.map((s) => s.service));
  const head = [
    `%% Generated by Untangle from a trace${opts.file ? ` (${clean(opts.file)})` : ""}: trace ${clean(traceId)}, ${spans.length} spans, ${services.size} service${services.size === 1 ? "" : "s"}.`,
    "sequenceDiagram",
  ];
  if (opts.title !== false) head.push(`    title ${clean(opts.title || labelOf(roots[0] || spans[0]))}`);
  for (const p of order) head.push(`    ${p === CLIENT ? "actor" : "participant"} ${ids.get(p)}${ids.get(p) !== p ? ` as ${clean(p)}` : ""}`);
  if (truncated) L.push(`    Note over ${ids.get(order[0])}: Only the first ${max} calls are shown.`);
  return { source: head.concat(L).join("\n") + "\n", stats: { traceId, traces: traces.size, spans: spans.length, services: services.size, participants: order.length, calls: count, shown: emitted, errors, truncated } };
}

/* ---------- a program's own function calls (untangled run, bin/flowtrace.py) ----------
   Input: { format: "untangle-code-trace", command, calls: [{ id, parent, module, cls, name, qualname, file, line,
   args: [[name, repr]], returns | error, callFile, callLine, callCode, returnLine, returnCode, start, end }] }

   Participants are classes (for methods) and modules (for plain functions); the script itself is the first.
   Every call is a message, including calls inside one class (drawn as a message to itself), with its reply:
   "returns 285", or a cross and "raises CardDeclined: insufficient funds". A call to itself that returns
   nothing gets no reply line, to keep the diagram short. Identical calls in a row become a loop.

   Each message also gets a "%% code: N file:line source" comment: the line that made the call, or the line
   that returned. The editor shows it while stepping through with Walkthrough, like a debugger. */
export function codeFlowToMermaid(doc, opts = {}) {
  const calls = (doc.calls || []).filter((c) => c && c.id != null);
  if (!calls.length) throw new Error("The recording has no calls. Was the program inside the folder being recorded?");
  const kids = childrenOf(calls);
  const script = scriptName(doc);
  /* who a call belongs to: its class, or its module ("__main__" is the script) */
  const names = new Map([["__main__", { name: script }]]); // participant key → { name, actor }
  const keyOf = (c) => (c.name === "<script>" ? "__main__" : c.cls ? `${c.module}.${c.cls}` : c.module);
  for (const c of calls) { const k = keyOf(c); if (!names.has(k)) names.set(k, { name: c.cls || String(c.module).split(".").pop() }); }
  const shown = [...names.values()].map((v) => v.name);
  for (const [k, v] of names) if (shown.filter((x) => x === v.name).length > 1) v.name = k.replace(/^__main__\./, `${script}.`); // same class name in two modules

  /* what each call sent out: queries (SQLAlchemy, Django), Redis commands and HTTP calls, as messages to the database,
     the Redis server or the host */
  const drawn = (h) => h.kind === "sql" || h.kind === "redis" || h.kind === "ws" || isHttp(h);
  const whereTo = (h) => (isHttp(h) || h.kind === "ws" ? outsideOf(h) : storeOf(h));
  // WebSocket messages and closes, among the code running when they happened
  const evBy = byRunningCall(calls, (doc.hops || []).flatMap((h) => streamEvents(h, () => outsideOf(h)[0])));
  const sqlBy = new Map();
  for (const h of doc.hops || []) if (drawn(h)) { const k = h.caller ?? null; if (!sqlBy.has(k)) sqlBy.set(k, []); sqlBy.get(k).push(h); }
  for (const h of doc.hops || []) if (drawn(h)) { const [k, v] = whereTo(h); if (!names.has(k)) names.set(k, { name: v }); }
  const tree = (c, from) => {
    const to = keyOf(c);
    const kidsOf = [...(kids.get(c.id) || []).map((k) => ({ t: k.start, n: () => tree(k, to) })),
      ...(evBy.get(c.id) || []).map((e) => ({ t: e.t, n: () => e.make(to) })),
      ...(sqlBy.get(c.id) || []).map((h) => ({ t: h.at, n: () => { const at = whereAt(h.callFile, h.callLine, h.callCode), [k] = whereTo(h);
        return isHttp(h) ? [httpNode(h, to, k, at)] : h.kind === "ws" ? [wsConnectNode(h, to, k, at)] : h.outbox ? eventNodes(h, to, k, at) : [(h.kind === "redis" ? redisNode : sqlNode)(h, to, k, at)]; } }))]
      .sort((a, b) => (a.t ?? 0) - (b.t ?? 0)).flatMap((x) => [].concat(x.n()));
    return callNode(c, from, to, kidsOf);
  };
  const items = (evBy.get(null) || []).map((e) => ({ t: e.t, n: () => e.make("__main__") }));
  for (const r of kids.get(null) || []) {
    if (r.name === "<script>") items.push(...(kids.get(r.id) || []).map((k) => ({ t: k.start, n: () => tree(k, "__main__") })));
    else items.push({ t: r.start, n: () => tree(r, "__main__") });
  }
  const top = items.sort((a, b) => (a.t ?? 0) - (b.t ?? 0)).map((x) => x.n());
  if (!top.length) throw new Error("The program ran, but none of its own functions were called.");
  const notes = doc.failure ? [`The program stopped with ${doc.failure}`] : [];
  const out = emitSequence(top, { names, first: ["__main__"], title: opts.title || `Run of ${script}`, notes, max: opts.maxCalls,
    groupOf: (k) => (k.includes("|") ? groupOfKey(k) : script),
    comment: `%% Recorded by Untangle: ${clean(doc.language || "python")} ${clean((doc.command || []).join(" "))}, ${calls.length} calls${doc.truncated ? " (recording stopped early)" : ""}.` });
  return { source: out.source, stats: { kind: "code", calls: calls.length, shown: out.shown, participants: out.participants, errors: out.errors, truncated: out.truncated || !!doc.truncated, traces: 1 } };
}

/* ---------- one API hit across services (untangled run --requests, then untangled runs) ----------
   Each service writes one recording per request, with a trace id, its own span id, the span of the call that
   reached it (parentSpan) and its outgoing HTTP calls ("hops", each with its own span and the call that made
   it). stitchRecordings groups the recordings by trace and nests each one under the hop that reached it:

     Client ->> orders: POST /checkout                       (the first service's request)
       orders ->> orders: OrderService: checkout(...)        (its code)
         orders: PaymentsClient ->> payments: POST /charge   (a hop)
           payments ->> payments: ChargeService: charge(...)  (the next service's code)
         payments -->> orders: PaymentsClient: reply 200 · 12 ms

   A hop to a host that wasn't recorded (an outside API) goes to a participant named after the host. gRPC calls
   are hops too (kind "grpc", path "/package.Service/Method", status a gRPC code name such as "NOT_FOUND"), and a
   service's recording of an incoming gRPC call has request.method "GRPC" and request.status.
   File paths are made relative to the services' common folder ("orders/app.py"), so the code view finds them
   when local mode is opened there (or to opts.base, the folder it serves). Returns [{ trace, name, source, stats }], oldest first.
   opts.focus = { span, call } draws one call instead, and everything under it (into other services too). */
/* The spans a hop can be reached through: its own, and one per event of an outbox insert. */
export const hopSpans = (h) => [h.span, ...((h.outbox && h.outbox.events) || []).map((e) => e.span)].filter(Boolean);

/* Events written to an outbox table reach Kafka through Debezium (or another relay), outside any recorded
   program, so the consumer's message has no traceparent from the request. Its event id (Debezium's "id" header)
   matches the outbox row's id: the consumer's recording joins the request's trace, under that event. Changes
   the docs in place; returns them. */
export function linkOutbox(docs) {
  const byId = new Map();
  for (const d of docs) for (const h of d.hops || []) {
    for (const e of (h.outbox && h.outbox.events) || []) if (e.id) byId.set(String(e.id), { d, e });
    // a Redis stream entry carries no headers, so no traceparent: its id links it to who added it
    if (h.kind === "message" && h.system === "redis" && h.messageId) byId.set(`redis|${h.topic}|${h.messageId}`, { d, e: { span: h.span }, entry: true });
  }
  if (!byId.size) return docs;
  const spans = new Set(docs.flatMap((d) => (d.hops || []).flatMap(hopSpans)));
  for (const d of docs) {
    const m = d.messaging || {}, id = m.system === "redis" && m.messageId ? `redis|${m.topic}|${m.messageId}` : m.eventId;
    const hit = id != null && byId.get(String(id));
    if (!hit || hit.d === d) continue;
    if (d.parentSpan && spans.has(d.parentSpan) && d.parentSpan !== hit.e.span) continue; // already linked by its traceparent
    d.trace = hit.d.trace;
    d.parentSpan = hit.e.span;
    if (!hit.entry) d.viaOutbox = true;
  }
  return docs;
}

export function stitchRecordings(input, opts = {}) {
  const docs = linkOutbox((Array.isArray(input) ? input : [input]).filter((d) => d && d.format === "untangle-code-trace" && d.trace));
  if (!docs.length) throw new Error("No recordings with a trace id. Record services with: untangled run --requests app.py");
  const groups = new Map();
  for (const d of docs) { if (!groups.has(d.trace)) groups.set(d.trace, []); groups.get(d.trace).push(d); }
  const out = [...groups.entries()].map(([trace, group]) => ({ trace, ...stitchTrace(group, opts) }));
  out.sort((a, b) => a.startedAt - b.startedAt);
  return out.map((r, i) => ({ ...r, name: `${String(i + 1).padStart(3, "0")}-${r.slug}` }));
}

function stitchTrace(group, opts) {
  const reached = new Map(); // span of an outgoing call → the recordings it reached (HTTP: one; Kafka: one per consumer)
  for (const d of group) if (d.parentSpan) { if (!reached.has(d.parentSpan)) reached.set(d.parentSpan, []); reached.get(d.parentSpan).push(d); }
  for (const list of reached.values()) list.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  const readBy = new Set(group.flatMap((d) => (d.hops || []).filter((h) => Array.isArray(h.events)).map((h) => h.span))); // calls whose events the caller recorded
  const allSpans = new Set(group.flatMap((d) => (d.hops || []).flatMap(hopSpans)));
  const roots = group.filter((d) => !d.parentSpan || !allSpans.has(d.parentSpan)).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  // Relative to opts.base (the folder local mode serves) when every service is in it, else to their common folder.
  const dirs = group.map((d) => d.root).filter(Boolean);
  const base = opts.base && dirs.every((r) => under(r, opts.base)) ? segs(opts.base).join("/") : commonDir(dirs);
  const rel = (d, f) => { if (!f) return f; const pre = d.root ? relDir(base, d.root) : ""; return pre ? `${pre}/${f}` : f; };
  const names = new Map(), svcKey = (s) => `svc|${s}`;
  const name = (k, n, actor) => { if (!names.has(k)) names.set(k, { name: n, actor }); return k; };
  const services = new Set(group.map((d) => d.service || "service"));

  // A module is called by its last name, "orders: services"; when that says little (Django's views) or another module here
  // ends the same, by its last two: "library: books.views"
  const lastNames = new Map();
  for (const d of group) for (const c of d.calls || []) if (c && !c.cls && c.module) { const k = `${d.service}|${String(c.module).split(".").pop()}`; if (!lastNames.has(k)) lastNames.set(k, new Set()); lastNames.get(k).add(c.module); }
  const moduleName = (svc, m) => { const p = String(m).split("."), last = p[p.length - 1]; return p.length > 1 && (/^(views|__init__|index)$/.test(last) || (lastNames.get(`${svc}|${last}`) || new Set()).size > 1) ? p.slice(-2).join(".").replace(/\.__init__$/, "") : last; };
  const nodesOf = (d, entry, peer) => walker(d, peer).under(null, entry);
  const sigOf = (n, own) => (opts.fold ? `${n.from}>${n.to}:${n.label}:${n.quiet ? "" : n.reply}(${n.kids.map((k) => k.sig).join(",")})` : own); // untangled docs: the same calls out are one, too
  /* A task or message is worked on by itself: whoever sent it goes on. What came of it is drawn where it was sent only
     when it was over before its sender was (which may have waited for it); else after its sender, in the order things
     happened: "reply 202", then "run send_receipt". late: recording → what's still to be drawn once it's over.
     opts.later: tasks and topics known to outlive their sender ("celery|send_receipt"), whichever way it went this time. */
  const late = new Map(), overAt = (d) => (d.startedAt != null && (d.took ?? d.duration) != null ? d.startedAt + (d.took ?? d.duration) : null);
  const outlives = (c, d) => { const a = overAt(c), b = overAt(d); return (a != null && b != null && a > b) || !!(opts.later && c.messaging && opts.later.has(workKey(c.messaging))); };
  const putOff = (d, list) => { if (!late.has(d)) late.set(d, []); late.get(d).push(...list); };
  /** What came after recording c, once c is drawn in d: put off further when it outlives d too, else drawn here. */
  const afterwards = (c, d) => {
    const list = late.get(c) || [];
    if (!list.length) return [];
    late.delete(c);
    const [stay, go] = [list.filter((x) => !d || !outlives(x.c, d)), list.filter((x) => d && outlives(x.c, d))];
    if (go.length) putOff(d, go);
    if (!opts.fold) stay.sort((a, b) => (a.c.startedAt || 0) - (b.c.startedAt || 0)); // untangled docs: as they were sent, which is the same every time
    return stay.map((x) => x.n);
  };
  /** What a message sent by d led to (n: c's run), and what that led to in turn. */
  const received = (d, c, n) => {
    if (!outlives(c, d)) return [n, ...afterwards(c, d)];
    putOff(d, [{ c, n }, ...(late.get(c) || [])]);
    late.delete(c);
    return [];
  };
  const wsTarget = (h) => (h.kind === "ws" ? (reached.get(h.span) || []).find((x) => x.request && x.request.method === "WS") : null);
  /* For one recording: under(callId, from) is the list of messages made by that call (null: the request's
     top level), node(call, from) the message for one call, keyOf(call) the participant it runs in. */
  function walker(d, peer) {
    const svc = d.service || "service", calls = (d.calls || []).filter((c) => c && c.id != null), kids = childrenOf(calls);
    const hopsBy = new Map();
    for (const h of d.hops || []) { const k = h.caller ?? null; if (!hopsBy.has(k)) hopsBy.set(k, []); hopsBy.get(k).push(h); }
    const keyOf = (c) => (c.name === "<script>" ? entry : name(`${svc}|${c.cls ? c.module + "." + c.cls : c.module}`,
      `${svc}: ${c.cls || (c.module === "__main__" ? scriptName(d) : moduleName(d.service, c.module))}`));
    const fix = (c) => ({ ...c, file: rel(d, c.file), callFile: rel(d, c.callFile) });
    /* WebSocket messages, each under the innermost call running when it came or went (the handler awaiting receive
       or send): those of the connection this recording served, with whoever connected (peer: the client, or the
       recorded code that opened it), and those of connections it opened to outside hosts, with their close */
    const q = d.request, client = () => peer || name("client", "Client", true), events = [];
    const gq = (q && q.method === "WS" && gqlLabels(q.messages, q.protocol)) || [];
    (q && q.method === "WS" && q.messages || []).slice(0, MAX_WS_DRAWN).forEach((m, i) => events.push({ t: m.t, make: (here) => wsMessageNode(m, client(), here, false, gq[i]) }));
    if (q && Array.isArray(q.events) && !peer && !readBy.has(d.parentSpan)) { // server-sent events this request sent, to a client nobody recorded (else drawn as it read them)
      const gs = (gqlSse(q.requestBody, q.events, q.path) || {}).labels || [];
      q.events.slice(0, MAX_WS_DRAWN).forEach((e, i) => events.push({ t: e.t, make: (here) => sseEventNode(e, client(), here, gs[i], true, !!q.multipart) }));
    }
    for (const h of d.hops || []) { // server-sent events come from the recorded service, if it was, or the host
      if (h.kind === "ws" && wsTarget(h)) continue;
      const target = h.kind !== "ws" && (reached.get(h.span) || [])[0];
      events.push(...streamEvents(h, () => (target ? name(svcKey(target.service || "service"), target.service || "service") : name(...outsideOf(h)))));
    }
    const evBy = byRunningCall(calls, events);
    const under = (id, from) => [
      ...(evBy.get(id) || []).map((e) => ({ t: e.t, n: e.make(from) })),
      ...(kids.get(id) || []).map((c) => ({ t: c.start, n: c.name === "<script>" ? null : node(c, from) })),
      ...(id === null ? (kids.get(null) || []).filter((c) => c.name === "<script>").flatMap((c) => (kids.get(c.id) || []).map((k) => ({ t: k.start, n: node(k, from) }))) : []),
      ...(hopsBy.get(id) || []).flatMap((h) => (h.outbox ? outboxNodes(d, h, from) : hopNodes(d, h, from)).map((n) => ({ t: h.at, n }))),
    ].filter((x) => x.n).sort((a, b) => a.t - b.t).map((x) => x.n);
    const node = (c, from) => { const to = keyOf(c); return callNode(fix(c), from, to, under(c.id, to)); };
    return { under, node, keyOf, calls };
  }
  /* Message brokers (Kafka, RabbitMQ, SQS, NATS): the producer publishes to the topic (exchange, queue, subject)
     and goes on; each consumer that processed the message takes it from there later. Async arrows (-)) and no
     replies, because nothing answers a message. */
  const topicKey = (sys, t, where) => (sys === "kafka" ? name(`topic|${t}`, `${t} (Kafka topic)`)
    : name(`topic|${sys}|${placeWhere(sys, where)}|${t}`, `${t} (${placeName(sys, where)})`));
  /* Task queues (Celery, RQ, Dramatiq, arq) work the same way: the sender queues the task and goes on; a worker
     runs it later. A task that didn't succeed answers the queue with its state (FAILURE, RETRY). */
  const queueKey = (sys, q) => (sys === "celery" ? name(`queue|${q || "celery"}`, `${q || "celery"} (Celery queue)`)
    : sys === "pool" ? name("queue|pool", "process pool") // work a request handed to a process pool, run in a worker process
    : name(`queue|${sys}|${q || "default"}`, `${q || "default"} (${TASK_SYSTEMS[sys] || sys} queue)`));
  const placeOf = (sys, m) => (TASK_SYSTEMS[sys] ? queueKey(sys, m.queue) : topicKey(sys, m.topic, m.where));
  function consumeNode(c, from, publishedAt, sentTo) {
    const m = c.messaging || {}, entry = name(svcKey(c.service || "service"), c.service || "service"), task = !!TASK_SYSTEMS[m.system];
    const lag = publishedAt != null && c.startedAt != null ? c.startedAt - publishedAt : null;
    const later = lag != null && lag >= 0 ? ` · ${ms(lag)} later` : "";
    const q = c.request || {}, failed = task && !!q.status && q.status !== "SUCCESS";
    const ran = task && q.status === "SUCCESS" && m.result != null; // what the task returned
    const via = (c.viaOutbox || (sentTo != null && m.topic !== sentTo)) && m.topic; // a RabbitMQ queue an exchange routed it to
    const n = { from, to: entry, arrow: "-)", quiet: !failed && !ran, error: failed, callAt: null, retAt: null,
      label: task ? `run ${taskName(m.task)}${m.retries ? ` (retry ${m.retries})` : ""}${later}`
        : `consume${via ? ` from ${m.topic}` : ""}${m.count > 1 ? ` ${m.count} messages` : ""}${m.group ? ` (group ${m.group})` : ""}${later}`,
      reply: failed ? `${q.status}${q.error ? `: ${q.error}` : ""}` : ran ? `SUCCESS${m.result !== "None" ? ` · returns ${m.result.length > 50 ? m.result.slice(0, 49) + "…" : m.result}` : ""}` : "",
      kids: nodesOf(c, entry) };
    if (task && (m.args || m.result != null || failed)) n.sql = taskDetail({ ...m, state: q.status, error: q.error }, "ran", m.system);
    if (!task && (m.payload || m.headers)) n.sql = messageDetail(m, "received", m.system);
    n.sig = sigOf(n, `consume:${c.span}`);
    return n;
  }
  /* An outbox insert: one async message per event, to the outbox table, followed by whoever consumed it (linked
     by event id, see linkOutbox), as for Kafka. */
  function outboxNodes(d, h, from) {
    const to = name(`outbox|${h.db}|${h.outbox.table}`, outboxName(h));
    const publishedAt = d.startedAt != null && h.at != null ? d.startedAt + h.at : null;
    return eventNodes(h, from, to, whereAt(rel(d, h.callFile), h.callLine, h.callCode), (e) => (reached.get(e.span) || []).flatMap((c) => received(d, c, consumeNode(c, to, publishedAt))));
  }
  function hopNodes(d, h, from) {
    const n = hopNode(d, h, from), target = !hopSystem(h) && h.kind !== "sql" && h.kind !== "redis" && (reached.get(h.span) || [])[0];
    return target ? [n, ...afterwards(target, d)] : [n];
  }
  function hopNode(d, h, from) {
    if (h.kind === "sql" || h.kind === "redis") { const [k, v] = storeOf(h); return (h.kind === "redis" ? redisNode : sqlNode)(h, from, name(k, v), whereAt(rel(d, h.callFile), h.callLine, h.callCode)); }
    const sys = hopSystem(h);
    if (sys) {
      const task = !!TASK_SYSTEMS[sys], to = placeOf(sys, h);
      const publishedAt = d.startedAt != null && h.at != null ? d.startedAt + h.at : null;
      const n = { from, to, arrow: "-)", quiet: true, error: false, retAt: null,
        label: task ? `${sys === "pool" ? "submit" : "send task"} ${taskName(h.task)}` : `publish${h.key != null ? ` ${KEY_WORD[sys] || "key="}${h.key}` : ""}${h.count > 1 ? ` ${h.count} messages` : ""}`,
        callAt: whereAt(rel(d, h.callFile), h.callLine, h.callCode),
        kids: (reached.get(h.span) || []).flatMap((c) => received(d, c, consumeNode(c, to, publishedAt, h.topic))) };
      if (!task && (h.payload || h.headers)) n.sql = messageDetail(h, "sent", sys);
      if (task && h.args) n.sql = taskDetail(h, "sent", sys);
      n.sig = sigOf(n, `hop:${h.span}`);
      return n;
    }
    if (h.kind === "ws") { // to a recorded service: its code inside, its messages between it and the code that connected
      const target = wsTarget(h), at = whereAt(rel(d, h.callFile), h.callLine, h.callCode);
      if (!target) return wsConnectNode(h, from, name(...outsideOf(h)), at);
      const to = name(svcKey(target.service || "service"), target.service || "service");
      const n = wsNode(target, from, to);
      Object.assign(n, { callAt: at, kids: nodesOf(target, to, from), sig: `hop:${h.span}` });
      return n;
    }
    const target = (reached.get(h.span) || [])[0];
    const to = target ? name(svcKey(target.service || "service"), target.service || "service") : name(...outsideOf(h));
    const n = httpNode(h, from, to, whereAt(rel(d, h.callFile), h.callLine, h.callCode), target ? nodesOf(target, to) : []);
    n.sig = sigOf(n, `hop:${h.span}`); // every hop is its own message, never folded into a loop
    return n;
  }

  const top = [], first = [];
  const focus = opts.focus && group.find((d) => d.span === opts.focus.span);
  const focusCall = focus && (focus.calls || []).find((c) => c && c.id === opts.focus.call);
  if (opts.focus && !focusCall) throw new Error("That call isn't in these recordings any more.");
  if (focusCall) { // one call and everything under it, reached from whoever made it
    const w = walker(focus), entry = name(svcKey(focus.service || "service"), focus.service || "service");
    const caller = focusCall.parent != null ? w.calls.find((c) => c.id === focusCall.parent) : null;
    const from = caller ? w.keyOf(caller) : entry;
    first.push(from);
    top.push(w.node(focusCall, from), ...afterwards(focus));
  } else for (const r of roots) {
    root1(r);
    top.push(...afterwards(r));
  }
  function root1(r) {
    if (r.messaging && (TASK_SYSTEMS[r.messaging.system] || MESSAGE_SYSTEMS[r.messaging.system])) { // its sender wasn't recorded
      const from = placeOf(r.messaging.system, r.messaging);
      first.push(from);
      top.push(consumeNode(r, from, null));
    } else if (r.request && r.request.method === "WS") {
      const entry = name(svcKey(r.service || "service"), r.service || "service");
      const client = name("client", "Client", true);
      first.push(client);
      const n = wsNode(r, client, entry);
      n.kids = nodesOf(r, entry);
      top.push(n);
    } else if (r.request && (r.request.method === "JOB" || r.request.method === "CALL")) { // a scheduled job's run, a call of an --entry function
      const entry = name(svcKey(r.service || "service"), r.service || "service"), q = r.request, job = q.method === "JOB", j = q.job || {};
      const from = job ? name("scheduler", "Scheduler", true) : name("background", "Background", true);
      first.push(from);
      const failed = !!q.error, result = j.result != null && j.result !== "None" ? ` · returns ${j.result.length > 50 ? j.result.slice(0, 49) + "…" : j.result}` : "";
      const n = { from, to: entry, label: job ? `run job ${q.path}${j.trigger ? ` (${j.trigger.replace(/\[.*$/, "")})` : ""}` : `call ${String(q.path || "").split(":").pop()}`,
        reply: `${failed ? `failed: ${q.error}` : job ? `done${result}` : "done"} · ${ms(r.duration || 0)}`, error: failed, callAt: null, retAt: null, quiet: false, kids: nodesOf(r, entry) };
      if (job) n.sql = { k: "job", q: String(q.path || ""), ...(j.id ? { id: j.id } : {}), ...(j.trigger ? { tr: j.trigger } : {}), ...(j.scheduled ? { at: j.scheduled } : {}),
        ...(j.runs ? { n: j.runs } : {}), ...(j.result != null ? { r: j.result } : {}), ...(q.error ? { e: q.error } : {}), ms: ms(r.duration || 0) };
      n.sig = `root:${r.span}`;
      top.push(n);
    } else if (r.request) {
      const entry = name(svcKey(r.service || "service"), r.service || "service");
      const client = name("client", "Client", true);
      first.push(client);
      const q = r.request, grpc = q.method === "GRPC", failed = grpc && !!q.status && q.status !== "OK", gs = gqlSse(q.requestBody, q.events, q.path);
      const parts = Array.isArray(q.events) ? `, ${q.multipart ? "multipart" : "event"} stream · ${countOf(q.eventCount ?? q.events.length, partWord(q))}` : q.responseParts > 1 ? `, streamed in ${q.responseParts} parts` : "";
      const n = { from: client, to: entry, label: grpc ? `${rpcName(q.path)} (gRPC)` : gs ? gqlSseLabel(q.path, gs, q.multipart) : `${q.method || "?"} ${q.path || ""}`,
        reply: grpc ? `${q.status || "OK"}${failed && q.error ? `: ${q.error}` : ""} · ${ms(r.duration || 0)}` : `reply${typeof q.status === "number" ? ` ${q.status}` : ""}${parts} · ${ms(r.duration || 0)}${q.disconnected ? " · client went away" : ""}`,
        error: failed || (typeof q.status === "number" && q.status >= 500), callAt: null, retAt: null, quiet: false, kids: nodesOf(r, entry) };
      if (q.requestBody || q.responseBody || q.requestHeaders || q.responseHeaders) n.sql = { k: grpc ? "grpc" : "http", q: grpc ? String(q.path || "") : `${q.method || "?"} ${q.path || ""}`,
        ...(typeof q.status === "number" || grpc && q.status ? { s: q.status } : {}), ...(grpc && q.error ? { e: q.error } : {}),
        ms: ms(r.duration || 0), ...(q.requestHeaders ? { rh: q.requestHeaders } : {}), ...(q.requestBody ? { rb: q.requestBody } : {}),
        ...(q.responseHeaders ? { sh: q.responseHeaders } : {}), ...(q.responseBody ? { sb: q.responseBody } : {}),
        ...(q.responseParts > 1 ? { np: q.responseParts, fb: ms(q.firstPartMs || 0) } : {}), ...(q.disconnected ? { dc: true } : {}) };
      n.sig = `root:${r.span}`;
      top.push(n);
    } else {
      const entry = name(`${r.service || "service"}|__main__`, `${r.service || "service"}: ${scriptName(r)}`);
      first.push(entry);
      top.push(...nodesOf(r, entry));
    }
  }
  const root = roots[0] || group[0];
  const what = focusCall ? `${focusCall.qualname || focusCall.name} in ${hitTitle(focus)}` : hitTitle(root);
  const calls = group.reduce((t, d) => t + (d.calls || []).length, 0);
  const res = emitSequence(top, { names, first, title: opts.title || what, max: opts.maxCalls, groupOf: (k) => groupOfKey(k, services), minLoop: opts.fold ? 2 : 3, notes: opts.notes,
    comment: opts.comment || `%% Recorded by Untangle across ${services.size} service${services.size === 1 ? "" : "s"} (${[...services].map(clean).join(", ")}): trace ${clean(root.trace)}, ${calls} calls.` });
  const slug = (focusCall ? String(focusCall.qualname || focusCall.name) : root.request ? `${root.request.method}-${root.request.path}` : scriptName(root)).replace(/\?.*$/, "").replace(/[^\w]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "run";
  return { source: res.source, slug, startedAt: root.startedAt || 0,
    stats: { kind: "code", services: services.size, recordings: group.length, calls, shown: res.shown, participants: res.participants, errors: res.errors, truncated: res.truncated } };
}

/** Names a task or topic, for opts.later. */
export const workKey = (m) => `${m.system}|${m.task || m.topic}`;

/* A WebSocket connection: "WebSocket /ws/lobby", answered with how it closed, how many messages and how long it lasted.
   Its messages (the first MAX_WS_DRAWN) are async messages between the client and the service, among the code they ran. */
const MAX_WS_DRAWN = 100;
const WS_FAILED = new Set([1002, 1003, 1007, 1008, 1009, 1010, 1011, 1015]); // protocol errors, policy, server error
const closeText = (c) => `closed ${c.code}${c.by ? ` by the ${c.by}` : ""}${c.reason ? `: ${c.reason}` : ""}`;
const countText = (n) => `${n} message${n === 1 ? "" : "s"}`;
function wsNode(r, client, entry) {
  const q = r.request, c = q.close || {}, count = q.messageCount ?? (q.messages || []).length, accepted = q.status === 101;
  const how = !accepted ? `refused${c.code ? ` ${c.code}` : ""}` : c.code ? closeText(c) : "closed";
  const n = { from: client, to: entry, label: wsLabel(q.path || "", q.protocol, q.messages), error: !accepted || WS_FAILED.has(c.code), callAt: null, retAt: null, quiet: false, kids: [],
    reply: `${how} · ${count} message${count === 1 ? "" : "s"} · ${ms(r.duration || 0)}` };
  n.sql = { k: "ws", d: "conn", q: String(q.path || ""), ...(q.status != null ? { s: q.status } : {}), n: count, ...(q.close ? { c: q.close } : {}),
    ...(q.requestHeaders ? { rh: q.requestHeaders } : {}), ...(q.responseHeaders ? { sh: q.responseHeaders } : {}), ms: ms(r.duration || 0) };
  n.sig = `ws:${r.span}`;
  return n;
}
/* GraphQL over a WebSocket (graphql-transport-ws, and the older graphql-ws of subscriptions-transport-ws): each
   message read as what it is, by its type and the operation its id belongs to. gqlLabels(messages, protocol) gives,
   per message, { label, error } ("subscribe OnTicks(count: 3)", "next OnTicks {...}", "errors in Broken: ...",
   "complete OnTicks"), or null when the connection doesn't speak GraphQL. */
const GQL_TYPES = new Set(["connection_init", "connection_ack", "connection_error", "connection_terminate", "connection_keep_alive",
  "ka", "ping", "pong", "subscribe", "start", "next", "data", "complete", "stop", "error"]);
const gqlJson = (t) => { try { const v = JSON.parse(t); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; } };
const squash = (t, n = 60) => { t = String(t).replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
/* "OnTicks", from the operation's name, else "subscription { ticks }" from its first field. */
export function gqlOperation(payload) {
  const doc = String((payload && payload.query) || "");
  if (payload && payload.operationName) return String(payload.operationName);
  const named = doc.match(/^\s*(query|mutation|subscription)\s+([_A-Za-z]\w*)/);
  if (named) return named[2];
  const field = doc.match(/\{\s*([_A-Za-z]\w*)/);
  return `${(doc.match(/^\s*(query|mutation|subscription)/) || [, "query"])[1]} { ${field ? field[1] : "…"} }`;
}
export function gqlLabels(messages, protocol) {
  const parsed = (messages || []).map((m) => gqlJson(m.m));
  const speaks = /graphql/i.test(String(protocol || "")) || parsed.some((v) => v && v.type === "connection_init");
  if (!speaks) return null;
  const ops = new Map();
  return parsed.map((v) => {
    if (!v || !GQL_TYPES.has(v.type)) return null;
    const p = v.payload, op = v.id != null ? ops.get(String(v.id)) || `#${v.id}` : "";
    switch (v.type) {
      case "subscribe": case "start": {
        const name = gqlOperation(p);
        ops.set(String(v.id), name);
        const vars = gqlVars(p);
        return { label: `${name.includes("{") ? "" : "subscribe "}${name}${vars ? `(${squash(vars, 40)})` : ""}`, error: false, op: name };
      }
      case "next": case "data": {
        const errs = p && Array.isArray(p.errors) && p.errors.length ? p.errors : null;
        if (errs) return { label: `errors in ${op}: ${squash(errs.map((e) => (e && e.message) || "?").join("; "), 50)}`, error: true, op };
        return { label: `${v.type} ${op} ${squash(JSON.stringify(p && p.data !== undefined ? p.data : p), 50)}`, error: false, op };
      }
      case "error": case "connection_error": {
        const list = Array.isArray(p) ? p : p ? [p] : [];
        return { label: `${v.type === "error" ? `error in ${op}` : "connection refused"}: ${squash(list.map((e) => (e && e.message) || JSON.stringify(e)).join("; ") || "?", 50)}`, error: true, op };
      }
      case "complete": case "stop": return { label: `${v.type} ${op}`, error: false, op };
      case "ka": case "connection_keep_alive": return { label: "keep-alive", error: false };
      default: return { label: v.type, error: false };
    }
  });
}
/* GraphQL over server-sent events (the graphql-sse protocol's "next" and "complete" events, or events of bare results
   as some servers send them): a call whose request carries a GraphQL document (a JSON body, or ?query= for GET) and is
   answered with events. gqlSse(body, events, path) gives { op: "subscribe OnTicks(count: 3)", labels: per event
   { label, error } or null }, or null when it isn't GraphQL. */
function gqlRequest(body, path) {
  const v = typeof body === "string" ? gqlJson(body) : body && typeof body === "object" ? body : null;
  if (v && typeof v.query === "string") return v;
  const qs = String(path || "").split("?")[1];
  if (!qs) return null;
  const p = new URLSearchParams(qs), query = p.get("query");
  if (!query) return null;
  let variables = null;
  try { variables = p.get("variables") ? JSON.parse(p.get("variables")) : null; } catch { variables = null; }
  return { query, operationName: p.get("operationName") || undefined, variables };
}
/** The GraphQL operation a request posts ("Cart", "query { rooms }"), or null: every one goes to the same address. */
export const gqlPosted = (body) => { const v = body ? gqlRequest(body, "") : null; return v && /\{/.test(v.query) ? gqlOperation(v) : null; };
const gqlVars = (p) => (p && p.variables && typeof p.variables === "object" ? Object.entries(p.variables).map(([k, x]) => `${k}: ${JSON.stringify(x)}`).join(", ") : "");
export function gqlSse(body, events, path) {
  const p = gqlRequest(body, path);
  if (!p || !Array.isArray(events)) return null;
  const name = gqlOperation(p), vars = gqlVars(p), kind = (String(p.query).match(/^\s*(query|mutation|subscription)\b/) || [, "query"])[1];
  const result = (r) => {
    const errs = r && Array.isArray(r.errors) && r.errors.length ? r.errors : null;
    if (errs) return { label: `errors in ${name}: ${squash(errs.map((e) => (e && e.message) || "?").join("; "), 50)}`, error: true };
    return { label: `next ${name} ${squash(JSON.stringify(r && r.data !== undefined ? r.data : r), 50)}`, error: false };
  };
  return {
    op: `${name.includes("{") ? "" : `${kind === "subscription" ? "subscribe" : kind} `}${name}${vars ? `(${squash(vars, 40)})` : ""}`,
    labels: events.map((e) => {
      const v = gqlJson(e.m);
      if (!v) return null;
      if (typeof v.event === "string" && "data" in v) {
        if (v.event === "complete") return { label: `complete ${name}`, error: false };
        if (v.event === "next") return result(v.data && typeof v.data === "object" ? v.data : null);
        return { label: v.event, error: false };
      }
      if ("payload" in v) { // a multipart subscription's part: {payload: result}, or {payload: null, errors} when the transport failed
        if (v.payload && typeof v.payload === "object") return result(v.payload);
        if (Array.isArray(v.errors)) return { label: `error in ${name}: ${squash(v.errors.map((e) => (e && e.message) || "?").join("; "), 50)}`, error: true };
        return null;
      }
      if (Array.isArray(v.incremental)) return { label: `incremental ${name} ${squash(JSON.stringify(v.incremental.map((x) => x.data ?? x.items)), 40)}`, error: v.incremental.some((x) => x && x.errors) };
      if ("data" in v || Array.isArray(v.errors)) return result(v); // a bare result (@defer's first part too)
      return v.hasNext === false ? { label: `complete ${name}`, error: false } : null;
    }),
  };
}
/* "GraphQL over SSE /graphql: subscribe OnTicks(count: 3)", or "GraphQL over multipart ..." (h.multipart) */
const gqlSseLabel = (path, gs, multipart) => `GraphQL over ${multipart ? "multipart" : "SSE"} ${shortPath(String(path || "").split("?")[0])}: ${gs.op}`;
const partWord = (h) => (h && h.multipart ? "part" : "event");
/* A connection's protocol, for its label: "GraphQL over WebSocket /graphql (graphql-transport-ws)". */
const wsLabel = (path, protocol, messages) => (gqlLabels(messages, protocol) ? `GraphQL over WebSocket ${shortPath(path)}${protocol ? ` (${protocol})` : ""}`
  : `WebSocket ${shortPath(path)}${protocol ? ` (${protocol})` : ""}`);

/* One message of a connection, between the other end (peer) and the code that was running here when it came in
   ("in") or went out ("out"): an async arrow, no reply, solid towards the server and dashed towards the client
   (clientSide: this recording opened the connection). */
function wsMessageNode(m, peer, here, clientSide = false, gq = null) {
  const text = String(m.m || "").replace(/\s+/g, " "), inbound = m.d === "in";
  const n = { from: inbound ? peer : here, to: inbound ? here : peer, arrow: inbound !== clientSide ? "-)" : "--)",
    label: gq ? gq.label : `message ${text.length > 60 ? text.slice(0, 59) + "…" : text}`,
    quiet: true, error: !!(gq && gq.error), callAt: null, retAt: null, kids: [],
    sql: { k: "ws", d: inbound ? "received" : "sent", m: m.m, t: ms(m.t || 0), ...(gq ? { g: gq.label } : {}) } };
  n.sig = `ws:${m.d}:${m.m}`;
  return n;
}
/* An outgoing WebSocket connection (a hop of kind "ws") to a host nobody recorded: "WebSocket /feed", answered
   "connected · 6 ms" (or how the handshake failed). Its messages and its closing are drawn when they happened, among
   the code that was running (wsHopEvents). */
function wsConnectNode(h, from, to, callAt) {
  const ok = !h.error && h.status === 101;
  const n = { from, to, label: wsLabel(h.path, h.protocol, h.messages), error: !ok, callAt, retAt: null, quiet: false, kids: [],
    reply: h.error ? `failed: ${h.error}` : !ok ? `refused${h.status != null ? ` ${h.status}` : ""}`
      : `connected${h.connectMs != null ? ` · ${ms(h.connectMs)}` : ""}${h.open ? ` · still open when the recording ended (${countText(h.messageCount || 0)})` : ""}` };
  n.sql = wsHopDetail(h);
  n.sig = `hop:${h.span}`;
  return n;
}
const wsHopDetail = (h) => ({ k: "ws", d: "conn", q: `${h.scheme || "ws"}://${h.host || ""}${h.path || "/"}`, ...(h.status != null ? { s: h.status } : {}),
  n: h.messageCount ?? (h.messages || []).length, ...(h.close ? { c: h.close } : {}), ...(h.open ? { open: true } : {}), ...(h.error ? { e: h.error } : {}),
  ...(h.requestHeaders ? { rh: h.requestHeaders } : {}), ...(h.responseHeaders ? { sh: h.responseHeaders } : {}), ...(h.end != null && h.at != null ? { ms: ms(h.end - h.at) } : {}) });
/* How the connection ended, when it did: "close 1000 · 3 messages · 1.2 s" from this program, "closed 4000: bye now"
   from the server, or "connection lost (1006)". */
function wsCloseNode(h, here, peer) {
  const c = h.close, byUs = c.by === "client", lost = !c.by;
  const n = { from: byUs ? here : peer, to: byUs ? peer : here, arrow: byUs ? "-)" : "--)", quiet: true, error: lost || WS_FAILED.has(c.code), callAt: null, retAt: null, kids: [],
    label: `${lost ? `connection lost (${c.code})` : `${byUs ? "close" : "closed"} ${c.code}${c.reason ? `: ${c.reason}` : ""}`} · ${countText(h.messageCount || 0)}${h.end != null && h.at != null ? ` · ${ms(h.end - h.at)}` : ""}` };
  n.sql = wsHopDetail(h);
  n.sig = `ws-close:${h.span}`;
  return n;
}
/* The timed parts of an outgoing connection to an outside host: [{ t, make(here) }], its messages and its close. */
function wsHopEvents(h, peer) {
  const gq = gqlLabels(h.messages, h.protocol) || [];
  const out = (h.messages || []).slice(0, MAX_WS_DRAWN).map((m, i) => ({ t: m.t, make: (here) => wsMessageNode(m, peer(), here, true, gq[i]) }));
  if (h.close && h.end != null) out.push({ t: h.end, make: (here) => wsCloseNode(h, here, peer()) });
  return out;
}
/* Server-sent events an outgoing call read (h.events): each a dashed async arrow from the host, among the code that
   read it, and how the stream ended: "stream ended · 3 events · 1.2 s" from the server, or "stopped reading · ..." when
   this program let go first. */
const countOf = (n, what) => `${n} ${what}${n === 1 ? "" : "s"}`;
function sseEventNode(e, peer, here, gq = null, sent = false, multipart = false) {
  const text = String(e.m || "").replace(/\s+/g, " ");
  const n = { from: sent ? here : peer, to: sent ? peer : here, arrow: "--)", label: gq ? gq.label : `${multipart ? "part" : "event"} ${text.length > 60 ? text.slice(0, 59) + "…" : text}`,
    quiet: true, error: !!(gq && gq.error), callAt: null, retAt: null, kids: [],
    sql: { k: "sse", m: e.m, t: ms(e.t || 0), ...(sent ? { d: "sent" } : {}), ...(gq ? { g: gq.label } : {}), ...(multipart ? { mp: true } : {}) } };
  n.sig = `sse:${e.m}`;
  return n;
}
function sseEndNode(h, here, peer) {
  const byUs = h.ended === "client", took = h.end != null && h.at != null ? ` · ${ms(h.end - h.at)}` : "";
  const n = { from: byUs ? here : peer, to: byUs ? peer : here, arrow: byUs ? "-)" : "--)", quiet: true, error: false, callAt: null, retAt: null, kids: [],
    label: `${byUs ? "stopped reading" : "stream ended"} · ${countOf(h.eventCount || 0, partWord(h))}${took}` };
  n.sig = `sse-end:${h.span}`;
  return n;
}
function sseHopEvents(h, peer) {
  const gq = (gqlSse(h.requestBody, h.events, h.path) || {}).labels || [];
  const out = (h.events || []).slice(0, MAX_WS_DRAWN).map((e, i) => ({ t: e.t, make: (here) => sseEventNode(e, peer(), here, gq[i], false, !!h.multipart) }));
  if (h.ended && h.end != null) out.push({ t: h.end, make: (here) => sseEndNode(h, here, peer()) });
  return out;
}
/* The timed parts of an outgoing call or connection to a host nobody recorded: WebSocket messages, server-sent events. */
const streamEvents = (h, peer) => (h.kind === "ws" ? wsHopEvents(h, peer) : Array.isArray(h.events) ? sseHopEvents(h, peer) : []);

/* Timed events, each under the innermost call that was running at its time (ms since the recording started), so it
   sits among the code it led to: a Map of call id (null: outside every call) → events. */
function byRunningCall(calls, events) {
  const out = new Map();
  for (const e of events) {
    let best = null;
    for (const c of calls) if (c.name !== "<script>" && c.start <= e.t && (c.end == null || c.end >= e.t) && (!best || c.start >= best.start)) best = c;
    const k = best ? best.id : null;
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(e);
  }
  return out;
}

/* What a recording was: "POST /checkout", "gRPC shop.Inventory/Reserve", "Message on order-events", "Run of x.py". */
export function hitTitle(d) {
  if (d.request && d.request.method === "JOB") return `Job ${d.request.path}`;
  if (d.request && d.request.method === "CALL") return `Call of ${String(d.request.path || "").replace(":", ".")}`;
  if (d.messaging && TASK_SYSTEMS[d.messaging.system]) return `Task ${d.messaging.task}`;
  if (d.messaging) return `Message on ${d.messaging.topic}`;
  if (!d.request) return `Run of ${scriptName(d)}`;
  if (d.request.method === "WS") return `${gqlLabels(d.request.messages, d.request.protocol) ? "GraphQL over WebSocket" : "WebSocket"} ${d.request.path}`;
  const gs = gqlSse(d.request.requestBody, d.request.events, d.request.path);
  if (gs) return gqlSseLabel(d.request.path, gs, d.request.multipart);
  const op = d.request.method === "POST" && gqlPosted(d.request.requestBody);
  if (op) return `POST ${String(d.request.path || "").split("?")[0]}: ${op}`;
  return d.request.method === "GRPC" ? `gRPC ${String(d.request.path || "").replace(/^\//, "")}` : `${d.request.method} ${d.request.path}`;
}

/* A short summary of each API hit (trace) without drawing it, for lists: newest first.
   [{ trace, title, startedAt, duration, services, recordings, calls, errors }]
   Takes whole recordings, or the summaries the recordings store keeps of them (recordingSummary). */
/* A call that was cancelled didn't fail: the client went away from a stream, or asyncio stopped a task. */
const CANCELLED = /^(asyncio\.|exceptions\.|concurrent\.futures\.)*(CancelledError|GeneratorExit)\b/;
/* Errors raised in these calls: one that goes up through several of them is one. */
const raisedIn = (calls) => { const under = new Set(calls.filter((c) => c.error && c.parent != null).map((c) => `${c.parent}|${c.error}`)); return calls.filter((c) => c.error && !CANCELLED.test(c.error) && !under.has(`${c.id}|${c.error}`)).length; };
const failedHop = (h) => !!h.error || (h.kind === "grpc" ? !!h.status && h.status !== "OK" : h.status >= 500);
const callCount = (d) => (d.summary ? d.nCalls : (d.calls || []).length);
const errorCount = (d) => (d.summary ? d.nErrors : raisedIn(d.calls || []) + (d.hops || []).filter(failedHop).length);
/* The services in the order a request reached them: from the first one, along its calls (their clocks may differ a little). */
function serviceOrder(roots, group) {
  const bySpan = new Map(), out = new Set(), seen = new Set(), at = (d) => d.startedAt || 0;
  for (const d of group) if (d.parentSpan) { if (!bySpan.has(d.parentSpan)) bySpan.set(d.parentSpan, []); bySpan.get(d.parentSpan).push(d); }
  const go = (d) => { if (seen.has(d)) return; seen.add(d); out.add(d.service || "service"); for (const h of d.hops || []) for (const c of hopSpans(h).flatMap((s) => bySpan.get(s) || [])) go(c); };
  roots.forEach(go);
  [...group].sort((a, b) => at(a) - at(b)).forEach(go);
  return [...out];
}
export function summarizeRecordings(input) {
  const docs = linkOutbox((Array.isArray(input) ? input : [input]).filter((d) => d && d.format === "untangle-code-trace" && d.trace));
  const groups = new Map();
  for (const d of docs) { if (!groups.has(d.trace)) groups.set(d.trace, []); groups.get(d.trace).push(d); }
  const out = [];
  for (const [trace, group] of groups) {
    const hops = new Set(group.flatMap((d) => (d.hops || []).map((h) => h.span)));
    const roots = group.filter((d) => !d.parentSpan || !hops.has(d.parentSpan)).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
    const root = roots[0] || group[0];
    const end = Math.max(...group.map((d) => (d.startedAt || 0) + (d.duration || 0)));
    out.push({ trace, title: root.summary ? root.title : hitTitle(root), startedAt: root.startedAt || 0, duration: Math.max(0, end - (root.startedAt || 0)),
      services: serviceOrder(roots.length ? roots : [root], group), recordings: group.length,
      ...(root.request && root.request.status != null ? { status: root.request.status } : {}),
      calls: group.reduce((t, d) => t + callCount(d), 0), errors: group.reduce((t, d) => t + errorCount(d), 0) });
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

/* What the Recorded page needs of one recording, so the recordings store reads the recording itself only when
   it's opened: where it sits in its trace, its title and counts, the hops other recordings can join (summarizeRecordings
   and linkOutbox work on it as on the recording), and each method that ran ([qualname, file, line, count, errors,
   total ms, last ran at]). SQL hops are left out, but those that wrote outbox events: nothing else joins them, and
   a request can make hundreds. */
export function recordingSummary(d) {
  const methods = new Map();
  for (const c of d.calls || []) {
    if (!c || c.name === "<script>") continue;
    const k = `${c.qualname || c.name}|${c.file}|${c.line}`;
    let m = methods.get(k);
    if (!m) methods.set(k, (m = [c.qualname || c.name, c.file, c.line, 0, 0, 0, 0]));
    m[3]++;
    if (c.error) m[4]++;
    m[5] += Math.max(0, (c.end || 0) - (c.start || 0));
    m[6] = Math.max(m[6], (d.startedAt || 0) + (c.start || 0));
  }
  const hops = (d.hops || []).filter((h) => h.kind !== "sql" || h.outbox).map((h) => ({ span: h.span,
    ...(h.outbox ? { outbox: { events: ((h.outbox && h.outbox.events) || []).map((e) => ({ id: e.id, span: e.span })) } } : {}),
    ...(h.kind === "message" ? { kind: h.kind, system: h.system, topic: h.topic, messageId: h.messageId } : {}) }));
  const m = d.messaging || null, r = d.request || null;
  return { format: "untangle-code-trace", summary: true, trace: d.trace, span: d.span, parentSpan: d.parentSpan || null,
    service: d.service || "service", root: d.root || null, startedAt: d.startedAt || 0, duration: d.duration || 0,
    title: hitTitle(d), nCalls: callCount(d), nErrors: errorCount(d), hops, ...(d.light ? { light: true } : {}),
    messaging: m ? { system: m.system, topic: m.topic, messageId: m.messageId, eventId: m.eventId } : null,
    request: r ? { method: r.method, path: r.path, ...(r.route ? { route: r.route } : {}), ...(r.view ? { view: r.view } : {}), status: r.status } : null, methods: [...methods.values()] };
}

/* ---------- shared by single runs and stitched runs ---------- */
function childrenOf(calls) {
  const byId = new Map(calls.map((c) => [c.id, c])), kids = new Map();
  for (const c of calls) { const p = c.parent != null && byId.has(c.parent) ? c.parent : null; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(c); }
  for (const list of kids.values()) list.sort((a, b) => a.start - b.start || a.id - b.id);
  return kids;
}
const scriptName = (doc) => String((doc.command || []).find((a) => !String(a).startsWith("-")) || "script").split(/[\\/]/).pop();
const argText = (c) => {
  let t = (c.args || []).map(([n, v]) => (v == null ? n : `${n}=${v}`)).join(", "); // null: the value was left out (untangled docs)
  if (t.length > 70) t = (c.args || []).map(([n, v]) => v ?? n).join(", ");
  return t.length > 70 ? t.slice(0, 67) + "…" : t;
};
/* "/shop.Inventory/Reserve" → "Inventory/Reserve": a gRPC method without its package. */
const rpcName = (path) => { const [svc, method] = String(path || "").replace(/^\//, "").split("/"); return method ? `${svc.split(".").pop()}/${method}` : svc || "?"; };
/* A query in a few words: "SELECT tasks", "INSERT time_entries", "UPDATE tasks", "BEGIN". */
export function sqlSummary(statement) {
  const t = String(statement || "").trim().replace(/\s+/g, " ");
  const verb = (t.match(/^\(?\s*(\w+)/) || [, "SQL"])[1].toUpperCase();
  const name = "([\"`\\[]?[\\w.$]+[\"`\\]]?)";
  const pick = (re) => { const m = t.match(re); return m ? m[1].replace(/["`[\]]/g, "") : ""; };
  const table = verb === "SELECT" || verb === "WITH" ? pick(new RegExp(`\\bFROM\\s+${name}`, "i"))
    : verb === "INSERT" ? pick(new RegExp(`\\bINTO\\s+${name}`, "i"))
    : verb === "UPDATE" ? pick(new RegExp(`^UPDATE\\s+(?:ONLY\\s+)?${name}`, "i"))
    : verb === "DELETE" ? pick(new RegExp(`\\bFROM\\s+${name}`, "i"))
    : verb === "CREATE" || verb === "DROP" || verb === "ALTER" ? pick(new RegExp(`^\\w+\\s+(?:\\w+\\s+)*?(?:TABLE|INDEX|VIEW|SEQUENCE)\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?${name}`, "i")) : "";
  if (verb === "SELECT" && !table) { const f = t.match(/^SELECT\s+([\w.]+)\s*\(/i); return f ? `SELECT ${f[1]}()` : "SELECT"; }
  return table ? `${verb} ${table.split(".").pop()}` : verb;
}
/* A MongoDB command (recorded as `find users {"filter": ...}`) in a few words: "find users", "insert orders". */
export function mongoSummary(statement) {
  const [name, coll] = String(statement || "").split(" ", 2);
  return coll && !coll.startsWith("{") ? `${name} ${coll}` : name || "command";
}
/* MongoDB's `find users {...}` as the command and collection, then the rest indented. */
export const mongoPretty = (statement) => {
  const t = String(statement || ""), i = t.indexOf(" {");
  if (i < 0) return t;
  try { return `${t.slice(0, i)}\n${JSON.stringify(JSON.parse(t.slice(i + 1)), null, 2)}`; } catch { return t; }
};
/* A query as a message to its database: "SELECT tasks", answered "3 rows · 2.1 ms". Identical queries from
   the same line in a row fold into a loop. MongoDB commands are drawn the same way ("find users"). */
function sqlNode(h, from, to, callAt) {
  const took = h.end != null && h.at != null ? ` · ${ms(h.end - h.at)}` : "";
  const label = h.mongo ? mongoSummary(h.statement) : sqlSummary(h.statement);
  const n = { from, to, label, error: !!h.error, callAt, retAt: null, quiet: !!h.quiet && !h.error, kids: [],
    reply: h.error ? `failed: ${h.error}` : h.rows != null ? `${h.rows} row${h.rows === 1 ? "" : "s"}${took}` : `done${took}` };
  n.sql = { q: h.statement || "", ...(h.mongo ? { mg: 1 } : {}), ...(h.params ? { p: h.params } : {}), ...(h.db ? { db: h.db } : {}), ...(h.rows != null ? { rows: h.rows } : {}),
    ...(h.end != null && h.at != null ? { ms: ms(h.end - h.at) } : {}), ...(h.error ? { e: h.error } : {}) };
  n.sig = `${from}>${to}:sql:${h.statement}:${callAt}`;
  return n;
}
const dbName = (h) => `${h.db || "database"}`;
/* A Redis command as a message to the Redis server: "GET tasks:ws1" answered "'[1, 2, 3]' · 0.2 ms" ("(nil)" for
   nothing); a pipeline is one message, "pipeline: INCRBY, EXPIRE". */
const redisReply = (r) => (r == null || r === "None" ? "(nil)" : r.length > 60 ? r.slice(0, 59) + "…" : r);
function redisNode(h, from, to, callAt) {
  const took = h.end != null && h.at != null ? ` · ${ms(h.end - h.at)}` : "";
  const label = h.command === "PIPELINE" ? `pipeline: ${[...new Set(String(h.args || "").split("; ").map((c) => c.split(" ")[0]))].slice(0, 6).join(", ")}`
    : `${h.command}${h.args ? ` ${String(h.args).split(" ")[0]}` : ""}`;
  const n = { from, to, label, error: !!h.error, callAt, retAt: null, quiet: !!h.quiet && !h.error, kids: [],
    reply: h.error ? `failed: ${h.error}` : `${redisReply(h.result)}${took}` };
  n.sql = { k: "redis", q: `${h.command} ${h.args || ""}`.trim(), db: h.db, ...(h.result != null ? { r: h.result } : {}),
    ...(h.end != null && h.at != null ? { ms: ms(h.end - h.at) } : {}), ...(h.error ? { e: h.error } : {}) };
  n.sig = `${from}>${to}:redis:${h.command} ${h.args}:${callAt}`;
  return n;
}
/* An HTTP or gRPC call as a message: "POST /v1/charges" answered "reply 200 · 84 ms" (or "failed: ..."). Click it
   for the whole URL. */
/* Answered with server-sent events (h.events): "reply 200, event stream · 3 ms", and its events are drawn after it,
   among the code that read them (sseHopEvents). */
function httpNode(h, from, to, callAt, kids = []) {
  const took = h.end != null && h.at != null ? ` · ${ms(h.end - h.at)}` : "";
  const grpc = h.kind === "grpc"; // status is a gRPC code name ("OK", "NOT_FOUND"), not an HTTP number
  const failed = !!h.error || (grpc ? !!h.status && h.status !== "OK" : h.status >= 500);
  const sse = Array.isArray(h.events) && !h.error, gs = sse && gqlSse(h.requestBody, h.events, h.path);
  const label = grpc ? `${rpcName(h.path)} (gRPC${h.streaming ? `, ${h.streaming}` : ""})` : gs ? gqlSseLabel(h.path, gs, h.multipart) : `${h.method} ${shortPath(h.path)}`;
  const reply = h.error ? `failed: ${h.error}` : grpc && h.status ? `${h.status}${h.detail && h.status !== "OK" ? `: ${h.detail}` : ""}${took}`
    : sse ? `reply ${h.status}, ${h.multipart ? "multipart" : "event"} stream${h.headersMs != null ? ` · ${ms(h.headersMs)}` : ""}${h.open ? ` · still being read when the recording ended (${countOf(h.eventCount || 0, partWord(h))})` : ""}`
    : h.status ? `reply ${h.status}${took}` : `no reply${took}`;
  const n = { from, to, label, reply, error: failed, callAt, retAt: null, quiet: false, kids };
  const detail = grpc ? (h.detail ? { e: `${h.status}: ${h.detail}` } : {}) : {};
  if (!grpc || h.requestBody || h.responseBody || h.requestHeaders) n.sql = { k: grpc ? "grpc" : "http", q: grpc ? `${h.host || ""}${h.path || ""}` : `${h.method} ${h.scheme ? `${h.scheme}://` : ""}${h.host || ""}${h.path || "/"}`,
    ...(h.status != null ? { s: h.status } : {}), ...(h.end != null && h.at != null ? { ms: ms(h.end - h.at) } : {}), ...(h.error ? { e: h.error } : detail),
    ...(h.requestHeaders ? { rh: h.requestHeaders } : {}), ...(h.requestBody ? { rb: h.requestBody } : {}),
    ...(h.responseHeaders ? { sh: h.responseHeaders } : {}), ...(h.responseBody ? { sb: h.responseBody } : {}),
    ...(sse ? { ev: h.eventCount || 0, ...(h.ended ? { end: h.ended } : {}), ...(h.open ? { open: true } : {}) } : {}) };
  n.sig = `${from}>${to}:http:${h.method} ${h.path}:${callAt}`;
  return n;
}
/* Task queues and message brokers, as diagrams name them. A hop is {kind: "celery"} or {kind: "kafka"}, or
   {kind: "task" | "message", system}. */
export const TASK_SYSTEMS = { celery: "Celery", rq: "RQ", dramatiq: "Dramatiq", arq: "arq", pool: "Process pool" };
export const MESSAGE_SYSTEMS = { kafka: "Kafka", rabbitmq: "RabbitMQ", sqs: "SQS", nats: "NATS", redis: "Redis Streams", pubsub: "Pub/Sub", servicebus: "Service Bus" };
export const hopSystem = (h) => (h.kind === "celery" || h.kind === "kafka" ? h.kind : h.kind === "task" || h.kind === "message" ? h.system || null : null);
const KEY_WORD = { rabbitmq: "routing key ", sqs: "group " };
const placeWhere = (sys, where) => (sys === "rabbitmq" || sys === "servicebus" ? where || "queue" : sys === "pubsub" ? where || "topic" : "");
/* Where a message goes: "RabbitMQ exchange", "RabbitMQ queue", "SQS queue", "NATS subject", "Redis stream",
   "Pub/Sub topic", "Service Bus queue" or "topic", "Kafka topic". */
export const placeName = (sys, where) => (sys === "rabbitmq" ? `RabbitMQ ${placeWhere(sys, where)}` : sys === "servicebus" ? `Service Bus ${placeWhere(sys, where)}`
  : sys === "pubsub" ? `Pub/Sub ${placeWhere(sys, where)}` : sys === "nats" ? "NATS subject" : sys === "sqs" ? "SQS queue" : sys === "redis" ? "Redis stream" : `${MESSAGE_SYSTEMS[sys] || sys} topic`);
const taskName = (t) => String(t || "task").split(".").pop();
/* A task's details for the editor: the task, its id, queue and arguments; where it ran, its result or error.
   Celery's are {k: "celery"}; other task queues' {k: "task", sys}. */
function taskDetail(t, dir, sys) {
  const other = sys && sys !== "celery";
  return { k: other ? "task" : "celery", ...(other ? { sys } : {}), q: String(t.task || ""), d: dir, ...(t.id ? { id: t.id } : {}), ...(t.queue ? { queue: t.queue } : {}),
    ...(t.args ? { a: t.args } : {}), ...(t.eta ? { eta: t.eta } : {}), ...(t.retries ? { retries: t.retries } : {}),
    ...(t.state ? { st: t.state } : {}), ...(t.result != null ? { r: t.result } : {}), ...(t.error ? { e: t.error } : {}) };
}
/* A message's details for the editor: topic, key, headers and payload ("%% sql: N {k: "kafka", ...}"). Kafka's
   are {k: "kafka"}; other brokers' {k: "msg", sys, w: where it went (RabbitMQ: "exchange" or "queue")}. */
function messageDetail(m, dir, sys) {
  const other = sys && sys !== "kafka";
  return { k: other ? "msg" : "kafka", ...(other ? { sys } : {}), q: String(m.topic || ""), d: dir, ...(other && m.where ? { w: m.where } : {}),
    ...(m.key != null ? { key: m.key } : {}), ...(m.partition != null ? { part: m.partition } : {}),
    ...(m.offset != null ? { off: m.offset } : {}), ...(m.exchange ? { ex: m.exchange } : {}), ...(m.redelivered ? { re: true } : {}),
    ...(m.messageId ? { id: m.messageId } : {}), ...(m.count > 1 ? { n: m.count } : {}), ...(m.headers ? { h: m.headers } : {}), ...(m.payload ? { pl: m.payload } : {}) };
}
/* The path without its query string, which the message's details show in full. */
const shortPath = (p) => { const t = String(p || "/").split("?")[0]; return t.length > 60 ? t.slice(0, 59) + "…" : t; };
/* A host nobody recorded (an outside API): [participant key, name]. */
const outsideOf = (h) => [`ext|${h.host}`, h.host || "outside service"];
const isHttp = (h) => !h.kind || h.kind === "grpc";
/* Where a store call (SQL, outbox, Redis) goes: [participant key, name]. */
const storeOf = (h) => (h.kind === "redis" ? [`redis|${h.db}`, h.db || "redis"] : h.outbox ? [`outbox|${h.db}|${h.outbox.table}`, outboxName(h)] : [`db|${dbName(h)}`, dbName(h)]);
const outboxName = (h) => `${h.outbox.table} (${String(h.db || "database").split(" (")[0]})`;
/* The events of an outbox insert, each an async message "event TimeEntryLogged → time.entries" with no reply
   (unless the insert failed); kidsOf(event) gives what consumed it. The insert's SQL goes with the first. */
function eventNodes(h, from, to, callAt, kidsOf = () => []) {
  return h.outbox.events.map((e, i) => {
    const n = sqlNode(h, from, to, callAt);
    Object.assign(n, { arrow: "-)", quiet: !h.error, kids: kidsOf(e), label: `event ${e.type || "?"}${e.topic ? ` → ${e.topic}` : ""}` });
    const { span, ...ev } = e;
    n.sql = { ...n.sql, ev };
    if (i > 0) delete n.sql.q; // the statement once
    n.sig = `outbox:${e.span}`;
    return n;
  });
}
const whereAt = (file, line, src) => (file && line ? `${file}:${line}${src ? " " + clean(src) : ""}` : null);
/* A message for one recorded call: { from, to, label, reply, error, callAt, retAt, quiet (no reply line), kids, sig };
   arrow is optional ("->>" by default; Kafka uses "-)", an async message). */
function callNode(c, from, to, kids) {
  const hasValue = c.returns && c.returns !== "None", cancelled = !!c.error && CANCELLED.test(c.error);
  const n = { from, to, kids, error: !!c.error && !cancelled,
    label: c.name === "__init__" || (c.name === "constructor" && c.cls) ? `new ${c.cls || "object"}(${argText(c)})` : `${c.name}(${argText(c)})`,
    reply: cancelled ? "cancelled" : c.error ? `raises ${c.error}` : hasValue ? `returns ${c.returns}` : "returns",
    callAt: whereAt(c.callFile, c.callLine, c.callCode) || whereAt(c.file, c.line, c.defCode),
    retAt: whereAt(c.file, c.returnLine, c.returnCode),
    quiet: (from === to || !!c.quiet) && !c.error && !hasValue }; // a call to itself that returns nothing: no reply line
  n.sig = `${from}>${to}:${n.label}:${n.reply}(${kids.map((k) => k.sig).join(",")})`;
  return n;
}
/* Colours for participant boxes: one per service (picked from its name, so a service keeps its colour from one
   diagram to the next), and fixed ones for data stores, messaging and outside services. Mid tones, used at low
   opacity, so they read on light and dark backgrounds alike. */
const SERVICE_RGB = ["59,111,224", "15,148,136", "139,92,246", "219,39,119", "22,163,74", "8,145,178", "234,88,12", "79,70,229"];
const KIND_RGB = { "#stores": "202,138,4", "#messaging": "192,38,211", "#outside": "100,116,139" };
const KIND_LABEL = { "#stores": "Data stores", "#messaging": "Messaging", "#outside": "Outside services" };
const hashOf = (t) => [...String(t)].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7);
/* What a participant key belongs to: a service's name, "#stores", "#messaging", "#outside", or null (the client). */
function groupOfKey(k, services) {
  const [pre, rest] = [k.split("|")[0], k.slice(k.indexOf("|") + 1)];
  if (!k.includes("|")) return null;
  if (pre === "svc") return rest;
  if (pre === "db" || pre === "redis" || pre === "outbox") return "#stores";
  if (pre === "topic" || pre === "queue") return "#messaging";
  if (pre === "ext") return "#outside";
  return services && services.has(pre) ? pre : null;
}
/* The participant lines, in Mermaid boxes ("box rgba(...) orders" ... "end") when there are two groups or more:
   members of a group next to each other, groups in the order they first appear. */
function participantLines(order, decl, groupOf) {
  const groups = new Map();
  for (const k of order) { const g = groupOf(k); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(k); }
  if ([...groups.keys()].filter((g) => g !== null).length < 2) return order.map((k) => `    ${decl(k)}`);
  const used = new Set(), colour = new Map();
  for (const g of groups.keys()) {
    if (g === null || KIND_RGB[g]) continue;
    let i = hashOf(g) % SERVICE_RGB.length;
    for (let n = 0; n < SERVICE_RGB.length && used.has(i); n++) i = (i + 1) % SERVICE_RGB.length;
    used.add(i); colour.set(g, SERVICE_RGB[i]);
  }
  const out = [];
  for (const [g, keys] of groups) {
    if (g === null) { out.push(...keys.map((k) => `    ${decl(k)}`)); continue; }
    out.push(`    box rgba(${KIND_RGB[g] || colour.get(g)},0.08) ${clean(KIND_LABEL[g] || g)}`, ...keys.map((k) => `        ${decl(k)}`), "    end");
  }
  return out;
}
/* Writes a tree of messages as a Mermaid sequence diagram with "%% code:" locations. names: key → { name, actor }.
   o.groupOf(key) puts participants in coloured boxes; a call that failed where the error started (none of the
   calls under it failed) is drawn on a red background. */
function emitSequence(top, o) {
  const order = [], ids = new Map(), used = new Set();
  const see = (k) => {
    if (!ids.has(k)) { let id = ((o.names.get(k) || {}).name || k).replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1") || "p"; while (used.has(id)) id += "_"; used.add(id); ids.set(k, id); order.push(k); }
    return ids.get(k);
  };
  (o.first || []).forEach(see);
  const max = o.max || 600, L = [], code = [];
  let msgs = 0, shown = 0, errors = 0, truncated = false;
  const ind = (d) => "    ".repeat(d + 1);
  const lbl = (t) => clean(t).replace(/</g, "‹").replace(/>/g, "›"); // Mermaid would read <Thing> as an HTML tag
  function emit(n, d) {
    if (shown >= max) { truncated = true; return; }
    shown++;
    const a = see(n.from), b = see(n.to);
    const origin = n.error && !n.quiet && !(n.kids || []).some((k) => k.error);
    if (origin) L.push(`${ind(d)}rect rgba(220,38,38,0.08)`);
    const dd = origin ? d + 1 : d;
    L.push(`${ind(dd)}${a}${n.arrow || "->>"}${b}: ${lbl(n.label)}`);
    if (n.callAt) code.push(`%% code: ${msgs} ${n.callAt}`);
    if (n.sql) code.push(`%% sql: ${msgs} ${JSON.stringify(n.sql)}`);
    msgs++;
    list(n.kids, dd);
    if (n.error) errors++;
    if (!n.quiet) {
      L.push(`${ind(dd)}${b}${n.error ? "--x" : "-->>"}${a}: ${lbl(n.reply)}`);
      if (n.retAt) code.push(`%% code: ${msgs} ${n.retAt}`);
      msgs++;
    }
    if (origin) L.push(`${ind(d)}end`);
  }
  function list(nodes, d) {
    for (let i = 0; i < nodes.length; i++) {
      if (o.minLoop === 2) { // the same few messages one after another, again and again: one loop of them (untangled docs)
        const same = (a, b) => nodes[a] && nodes[b] && nodes[a].sig === nodes[b].sig;
        let len = 2, times = 0;
        for (; len <= 6 && !times; len++) {
          const block = (k) => { for (let x = 0; x < len; x++) if (!same(i + x, k + x)) return false; return true; };
          let n = 1;
          while (block(i + n * len)) n++;
          if (n > 1 && !same(i, i + 1)) times = n;
          if (times) break;
        }
        if (times) { L.push(`${ind(d)}loop ${times} times`); for (let x = 0; x < len; x++) emit(nodes[i + x], d + 1); L.push(`${ind(d)}end`); i += times * len - 1; continue; }
      }
      let j = i;
      while (j + 1 < nodes.length && nodes[j + 1].sig === nodes[i].sig) j++;
      if (j - i + 1 >= (o.minLoop || 3)) { L.push(`${ind(d)}loop ${j - i + 1} times`); emit(nodes[i], d + 1); L.push(`${ind(d)}end`); i = j; }
      else emit(nodes[i], d);
    }
  }
  list(top, 0);
  const firstId = ids.get(order[0]);
  if (truncated) L.push(`    Note over ${firstId}: Only the first ${max} calls are shown.`);
  for (const t of o.notes || []) L.push(`    Note over ${firstId}: ${clean(t)}`);
  const decl = (k) => { const v = o.names.get(k) || { name: k }; return `${v.actor ? "actor" : "participant"} ${ids.get(k)}${ids.get(k) !== v.name ? ` as ${clean(v.name)}` : ""}`; };
  const head = [o.comment, "sequenceDiagram", `    title ${clean(o.title)}`, ...(o.groupOf ? participantLines(order, decl, o.groupOf) : order.map((k) => `    ${decl(k)}`))];
  const tail = code.length ? ["%% Code locations, shown while stepping through. Mermaid ignores these lines.", ...code] : [];
  return { source: head.concat(L, tail).join("\n") + "\n", shown, errors, truncated, participants: order.length };
}
/* Folder helpers that work in the browser too ("/" or "\" separators). */
const segs = (p) => String(p).replace(/\\/g, "/").replace(/\/+$/, "").split("/");
function commonDir(paths) {
  if (!paths.length) return "";
  let common = segs(paths[0]);
  for (const p of paths.slice(1)) { const s = segs(p); let i = 0; while (i < common.length && i < s.length && common[i] === s[i]) i++; common = common.slice(0, i); }
  return common.join("/");
}
const under = (dir, base) => { const b = segs(base), d = segs(dir); return b.length <= d.length && b.every((x, i) => x === d[i]); };
const relDir = (base, dir) => segs(dir).slice(segs(base).length).join("/");
