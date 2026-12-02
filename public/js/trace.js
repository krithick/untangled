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
  throw new Error("This doesn't look like a trace. Supported: OpenTelemetry (OTLP JSON), Jaeger JSON and Zipkin v2 JSON.");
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
