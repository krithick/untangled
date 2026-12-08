/* The debugger page (/debug?file=recording.json, or /debug?trace=<id> for every recording of one API hit).
   Steps through a recording as a debugger would: the source with the line about to run, the variables of the
   function (changed ones marked), the call stack, the calls it made into other services, breakpoints.
   The model (steps, stepping, variables) is in debugmodel.js. Source files come from GET /api/source; when a
   file isn't in this folder, the lines the recording kept are shown instead. */
import { api, esc } from "/js/api.js";
import { TASK_SYSTEMS, gqlLabels, gqlSse, hitTitle, hopSpans, hopSystem, mongoPretty } from "/js/trace.js";
import * as D from "/js/debugmodel.js";

const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);
let recs = [], cur = null, idx = 0, frame = 0, shownFile = null, trail = [];
const breakpoints = new Set(); // "base|file:line"
const srcCache = new Map();

async function load() {
  try {
    const r = await api(`/api/debug?${q.get("trace") ? `trace=${encodeURIComponent(q.get("trace"))}` : `file=${encodeURIComponent(q.get("file") || "")}`}`);
    recs = r.recordings.map((x, n) => ({ ...x, n, m: D.prepare(x.doc) }));
    $("where").textContent = `Debugger · ${r.name}`;
    const root = recs.find((x) => !recs.some((y) => (y.doc.hops || []).some((h) => hopSpans(h).includes(x.doc.parentSpan)))) || recs[0];
    $("title").textContent = hitTitle(root.doc);
    document.title = `${hitTitle(root.doc)} · Debugger · Untangle`;
    let start = root, at = 0;
    const span = q.get("span"), call = Number(q.get("call"));
    if (span) { const hit = recs.find((x) => x.doc.span === span); if (hit) { start = hit; const i = hit.m.byCall.get(call); if (i) at = i[0]; } }
    drawRecs();
    $("bar").hidden = $("main").hidden = $("keys").hidden = false;
    open(start, at);
  } catch (e) { $("title").textContent = "Couldn't open this recording"; msg(e.message, true); }
}
const msg = (text, err) => { $("msg").className = `msg${err ? " err" : ""}`; $("msg").textContent = text || ""; };
const recName = (x) => `${x.doc.service || "service"} · ${hitTitle(x.doc)}`;

function drawRecs() {
  $("recs").innerHTML = recs.length > 1 ? recs.map((x) => `<button class="chip${x === cur ? " on" : ""}" data-n="${x.n}">${esc(recName(x))}</button>`).join("") : "";
  $("recs").querySelectorAll("button").forEach((b) => (b.onclick = () => { trail = []; open(recs[+b.dataset.n], 0); }));
  $("crumbs").hidden = !trail.length;
  $("crumbs").innerHTML = trail.length ? `${trail.map((t) => esc(t.rec.doc.service || "service")).join(" › ")} › <b>${esc(cur.doc.service || "service")}</b> · Step out at its end goes back` : "";
}

function open(rec, at) {
  cur = rec; shownFile = null;
  const n = rec.m.steps.length;
  $("scrub").max = Math.max(0, n - 1);
  drawRecs();
  const notes = [];
  if (!n) notes.push("This recording ran none of your code.");
  else if (rec.m.callsOnly) notes.push("This recording has calls only, so it steps from call to call. Record with lines (untangled debug, or untangled up) to stop at every line with its variables.");
  if (rec.doc.stepsTruncated) notes.push("Recording stopped early (too many steps; see --max-steps).");
  msg(notes.join(" "));
  drawCalls();
  drawSql();
  go(Math.min(at, Math.max(0, n - 1)));
}

function go(i) {
  if (i == null) return;
  idx = i; frame = 0;
  draw();
}

/* ---- moving ---- */
function back() {
  const j = D.stepBack(cur.m, idx);
  if (j !== null) return go(j);
  if (trail.length) { const t = trail.pop(); open(t.rec, t.at); }
}
function out() {
  const j = D.stepOut(cur.m, idx);
  if (j !== null) return go(j);
  if (trail.length) { const t = trail.pop(); open(t.rec, t.at); const k = D.stepOver(cur.m, idx); if (k !== null) go(k); return; }
  go(cur.m.steps.length - 1);
}
const atEnd = (j) => { if (j === null) { go(cur.m.steps.length - 1); msg("That's the end of this recording."); } else go(j); };
function cont() {
  const keys = new Set([...breakpoints].filter((b) => b.startsWith(`${cur.base}|`)).map((b) => b.slice(b.indexOf("|") + 1)));
  atEnd(D.nextStop(cur.m, idx, keys, $("stop-err").checked));
}
function into() {
  const hops = D.hopsAt(cur.m, idx);
  const to = hops.length ? recs.find((x) => hops.some((h) => hopSpans(h).includes(x.doc.parentSpan))) : null;
  if (to && to.m.steps.length) { trail.push({ rec: cur, at: idx }); return open(to, 0); } // into the service this line calls
  atEnd(D.stepInto(cur.m, idx));
}

$("b-restart").onclick = () => go(0);
$("b-back").onclick = back;
$("b-over").onclick = () => atEnd(D.stepOver(cur.m, idx));
$("b-into").onclick = into;
$("b-out").onclick = out;
$("b-cont").onclick = cont;
$("scrub").oninput = () => go(+$("scrub").value);
document.addEventListener("keydown", (e) => {
  if (!cur || e.target.closest("input:not([type=range]),textarea,select") || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key;
  const act = k === "ArrowDown" || k === "F10" ? () => atEnd(D.stepOver(cur.m, idx))
    : (k === "F11" && e.shiftKey) || k === "ArrowUp" ? out
    : k === "ArrowRight" || k === "F11" ? into
    : k === "ArrowLeft" ? back
    : k === "F5" || k === "c" ? cont
    : k === "Home" ? () => go(0) : k === "End" ? () => go(cur.m.steps.length - 1) : null;
  if (act) { e.preventDefault(); msg(""); act(); }
});

/* ---- drawing ---- */
function draw() {
  const m = cur.m, s = m.steps[idx];
  $("scrub").value = idx;
  $("pos").textContent = m.steps.length ? `step ${idx + 1} of ${m.steps.length}` : "no steps";
  if (!s) { $("now").innerHTML = ""; $("vars").innerHTML = ""; $("stack").innerHTML = ""; $("src").innerHTML = ""; return; }
  const stack = D.stackAt(m, idx), f = stack[Math.min(frame, stack.length - 1)];
  const ev = D.eventAt(m, idx);
  const evHtml = ev.kind === "raise" ? `<div class="event err">raises ${esc(ev.text)}</div>`
    : ev.kind === "leave" ? `<div class="event err">leaves with ${esc(ev.text)}</div>`
    : ev.kind === "return" ? `<div class="event ok">returns ${esc(ev.text ?? "")}</div>`
    : ev.kind === "pause" ? `<div class="event">paused (await or yield)${ev.text && ev.text !== "None" ? `: ${esc(ev.text)}` : ""}</div>` : "";
  $("now").innerHTML = `<div class="fn">${esc(D.callText(f.call))}</div><div class="sub">${esc(f.call.file)}, line ${f.line ?? "?"}${frame ? " · a caller of the current step" : ""}${m.callsOnly ? (ev.kind ? " · its end" : " · its start") : ""}</div>${frame ? "" : evHtml}`;
  // variables of the selected frame
  const { vars, changed } = D.variablesAt(m, idx, f.call.id);
  const names = Object.keys(vars).sort((a, b) => (a === "self" ? -1 : b === "self" ? 1 : 0) || (a.startsWith("self.") - b.startsWith("self.")) || 0);
  const ordered = [...names.filter((n) => n === "self"), ...names.filter((n) => n.startsWith("self.")), ...names.filter((n) => n !== "self" && !n.startsWith("self."))];
  $("vars-of").textContent = f.call.qualname || f.call.name;
  $("vars").innerHTML = ordered.length ? ordered.map((k) => `<li class="${k.startsWith("self.") ? "self " : ""}${changed.has(k) ? "changed" : ""}"><span class="k">${esc(k.startsWith("self.") ? "." + k.slice(5) : k)}</span><span class="v">${esc(vars[k])}</span></li>`).join("")
    : `<li><span class="none">${m.callsOnly ? "No variables recorded (calls only)." : "No variables yet."}</span></li>`;
  // call stack
  $("stack").innerHTML = stack.map((x, n) => `<li><button data-n="${n}" class="${n === frame ? "on" : ""}"><span class="m">${esc(x.call.qualname || x.call.name)}</span><small>${esc(x.call.file)}:${x.line ?? "?"}</small></button></li>`).join("");
  $("stack").querySelectorAll("button").forEach((b) => (b.onclick = () => { frame = +b.dataset.n; draw(); }));
  drawHops();
  markSql();
  markCalls(stack);
  drawSource(f, ev, stack);
}

function drawHops() {
  const m = cur.m, hops = D.hopsAt(m, idx), parts = [];
  for (const h of hops) {
    if ((h.kind === "sql" && !h.outbox) || h.kind === "redis") { parts.push(sqlHtml(h)); continue; }
    const to = recs.filter((x) => hopSpans(h).includes(x.doc.parentSpan));
    if (h.outbox) { parts.push(sqlHtml(h).replace(/<\/div>$/, `${to.map((x) => `<br><button class="btn" data-go="${x.n}">Step into ${esc(recName(x))}</button>`).join("")}</div>`)); continue; }
    const outside = !to.length && (!h.kind || h.kind === "grpc" || h.kind === "ws") ? `<br><small>${esc([took(h), `${h.host || "That service"} wasn't recorded (an outside API, or a service not started with Untangle)`].filter(Boolean).join(" · "))}</small>` : "";
    parts.push(`<div class="hop${hasHttpDetail(h) ? " sql" : ""}">${esc(D.hopText(h))}${outside}${!hopSystem(h) ? bodiesHtml(h) : TASK_SYSTEMS[hopSystem(h)] ? taskHtml(h) : messageHtml(h)}${to.map((x) => `<br><button class="btn" data-go="${x.n}">Step into ${esc(recName(x))}</button>`).join("")}</div>`);
  }
  // reached from another recording: a way back to the line that called it
  const from = recs.map((x) => ({ x, h: (x.doc.hops || []).find((h) => hopSpans(h).includes(cur.doc.parentSpan)) })).find((y) => y.h);
  if (from && idx === 0) parts.push(`<div class="hop">Called by ${esc(from.x.doc.service || "service")}: ${esc(D.hopText(from.h))}<br><button class="btn" data-back="${from.x.n}">Go to the caller</button></div>`);
  const msg = cur.doc.messaging, isTask = !!(msg && TASK_SYSTEMS[msg.system]); // the message or task this recording processed, at the first step
  if (msg && !isTask && idx === 0 && (msg.payload || msg.headers)) parts.push(`<div class="hop sql">${esc(`Message from ${msg.topic}${msg.key != null ? `, key ${msg.key}` : ""}${msg.count > 1 ? ` (the first of ${msg.count})` : ""}`)}${messageHtml(msg)}</div>`);
  if (isTask && idx === 0 && (msg.args || msg.result != null)) parts.push(`<div class="hop sql">${esc(`Task ${msg.task}${cur.doc.request && cur.doc.request.status ? ` → ${cur.doc.request.status}` : ""}`)}${taskHtml(msg)}</div>`);
  const q = cur.doc.request; // the request this recording answered, with its bodies, at the first step
  if (q && idx === 0 && hasHttpDetail(q)) parts.push(`<div class="hop sql">${esc(`${q.method === "GRPC" ? "" : `${q.method || ""} `}${q.path || ""}${q.status != null ? ` → ${q.status}` : ""}`)}${bodiesHtml(q, q.method === "GRPC")}</div>`);
  $("hops-panel").hidden = !parts.length;
  $("hops-title").textContent = !hops.length ? (from ? "Called by" : msg ? (isTask ? "The task" : "The message") : "The request") : hops.every((h) => h.kind === "sql" || h.kind === "redis") ? "This line ran" : "This line calls";
  $("hops").innerHTML = parts.join("");
  $("hops").querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => { trail.push({ rec: cur, at: idx }); open(recs[+b.dataset.go], 0); }));
  $("hops").querySelectorAll("[data-back]").forEach((b) => (b.onclick = () => { const x = recs[+b.dataset.back]; trail = []; open(x, D.stepOfHop(x.m, from.h)); }));
}

/* The request and response bodies of an HTTP call (JSON indented). */
const pretty = (t) => { t = String(t); if (!/^\s*[[{]/.test(t)) return t; const m = t.match(/^([\s\S]*?)( \(\d+ (?:messages?|events?)(?:, the first \d+ shown)?\)(?: … \(.*\))?)$/); // a gRPC stream, server-sent events
  try { return m ? `${JSON.stringify(JSON.parse(m[1]), null, 2)}\n${m[2].trim()}` : JSON.stringify(JSON.parse(t), null, 2); } catch { return t; } };
const headersHtml = (title, list) => (Array.isArray(list) && list.length
  ? `<details class="hdrs"><summary>${esc(title)} (${list.length})</summary><table>${list.map((p) => `<tr><th>${esc(p[0])}</th><td>${esc(p[1])}</td></tr>`).join("")}</table></details>` : "");
const bodiesHtml = (h, grpc = h.kind === "grpc") => { const hd = grpc ? "metadata" : "headers", bd = grpc ? "message" : "body";
  return headersHtml(`Request ${hd}`, h.requestHeaders) + (h.requestBody ? `<small>Request ${bd}</small><pre class="body">${esc(pretty(h.requestBody))}</pre>` : "")
    + headersHtml(`Response ${hd}`, h.responseHeaders) + (h.responseBody && !(h.events && h.events.length) ? `<small>Response ${bd}${streamText(h)}</small><pre class="body">${esc(pretty(h.responseBody))}</pre>` : "")
    + (h.disconnected ? `<small class="err">The client went away before the response was finished.</small>` : "") + wsHtml(h) + eventsHtml(h); };
/* A WebSocket connection's messages, in order: → received, ← sent, with when; and how it closed. */
const wsHtml = (h, gq = h.method === "WS" && gqlLabels(h.messages, h.protocol)) => (h.method !== "WS" ? "" : `<small>${gq ? "GraphQL messages" : "Messages"} (${h.messageCount ?? (h.messages || []).length}${(h.messages || []).length < (h.messageCount || 0) ? `, the first ${h.messages.length} kept` : ""})${h.protocol ? ` · ${esc(h.protocol)}` : ""}</small>`
  + (h.messages || []).map((m, i) => `<pre class="body${gq && gq[i] && gq[i].error ? " err" : ""}">${m.d === "in" ? "→ received" : "← sent"} at ${esc(Math.round(m.t))} ms${gq && gq[i] ? ` · ${esc(gq[i].label)}` : ""}\n${esc(pretty(m.m))}</pre>`).join("")
  + (h.close ? `<small>Closed ${esc(h.close.code)}${h.close.by ? ` by the ${esc(h.close.by)}` : " (the connection was lost)"}${h.close.reason ? `: ${esc(h.close.reason)}` : ""}</small>` : "")
  + (h.open ? `<small>Still open when the recording ended.</small>` : ""));
/* Server-sent events an outgoing call read (or a request sent: no kind), each with when, read as GraphQL when they
   answer a GraphQL operation, and how the stream ended. */
const eventsHtml = (h, gs = Array.isArray(h.events) && gqlSse(h.requestBody, h.events, h.path)) => (!Array.isArray(h.events) ? "" : `<small>${gs ? `GraphQL ${h.multipart ? "parts" : "events"} · ${esc(gs.op)}` : h.multipart ? "Parts" : "Events"} (${h.eventCount ?? h.events.length}${h.events.length < (h.eventCount || 0) ? `, the first ${h.events.length} kept` : ""})</small>`
  + h.events.map((e, i) => { const g = gs && gs.labels[i]; return `<pre class="body${g && g.error ? " err" : ""}">${h.at != null ? "→" : "←"} ${h.multipart ? "part" : "event"}${h.at != null ? "" : " sent"} at ${esc(Math.round(e.t))} ms${g ? ` · ${esc(g.label)}` : ""}\n${esc(pretty(e.m))}</pre>`; }).join("")
  + (h.ended ? `<small>${h.ended === "server" ? "The server ended the stream" : "This program stopped reading"}${h.end != null && h.at != null ? ` after ${esc(took(h))}` : ""}.</small>` : h.open ? `<small>Still being read when the recording ended.</small>` : ""));
/* A streamed response: " · streamed in 8 parts, the first after 12 ms". */
const streamText = (h) => (h.responseParts > 1 ? ` · streamed in ${h.responseParts} parts${h.firstPartMs != null ? `, the first after ${h.firstPartMs < 1000 ? `${h.firstPartMs} ms` : `${(h.firstPartMs / 1000).toFixed(2)} s`}` : ""}` : "");
const hasHttpDetail = (h) => !!(h.requestBody || h.responseBody || h.requestHeaders || h.responseHeaders || h.messages || h.payload || (h.headers && hopSystem(h)) || (h.args && TASK_SYSTEMS[hopSystem(h)]));
/* A task's arguments (and, where it ran, what it returned). */
const taskHtml = (t) => (Array.isArray(t.args) && t.args.length ? `<small>Arguments</small><pre class="body">${esc(t.args.map((p) => `${p[0]} = ${p[1]}`).join("\n"))}</pre>` : "")
  + (t.result != null ? `<small>Returned: ${esc(t.result)}</small>` : "");
/* A message's headers and payload. */
const messageHtml = (m) => headersHtml("Headers", m.headers) + (m.payload ? `<small>Payload</small><pre class="body">${esc(pretty(m.payload))}</pre>` : "");
/* A query in full: the statement a clause a line, its parameters, rows, time, error. */
const SQL_BREAK = /\s+(?=(?:FROM|WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|OFFSET|RETURNING|VALUES|SET|ON CONFLICT|(?:LEFT |RIGHT |INNER |FULL |CROSS )?(?:OUTER )?JOIN|UNION(?: ALL)?)\b)/g;
const took = (h) => (h.end != null && h.at != null ? `${(h.end - h.at).toFixed(h.end - h.at >= 10 ? 0 : 1)} ms` : "");
function sqlHtml(h) {
  if (h.kind === "redis") {
    const facts = [h.db, h.command === "PIPELINE" ? `${h.count} commands` : "", took(h)].filter(Boolean).join(" · ");
    return `<div class="hop sql"><small>${esc(facts)}</small><pre>${esc(h.command === "PIPELINE" ? String(h.args || "").split("; ").join("\n") : `${h.command} ${h.args || ""}`)}</pre>${h.result != null ? `<small>Result: ${esc(h.result === "None" ? "(nil)" : h.result)}</small>` : ""}${h.error ? `<div class="bad">${esc(h.error)}</div>` : ""}</div>`;
  }
  const facts = [h.db, h.rows != null ? `${h.rows} ${h.mongo ? "document" : "row"}${h.rows === 1 ? "" : "s"}` : "", took(h)].filter(Boolean).join(" · ");
  const events = ((h.outbox && h.outbox.events) || []).map((e) => `<div class="event-row"><b>event ${esc(e.type || "?")}</b>${e.topic ? ` → ${esc(e.topic)}` : ""}${e.key ? ` · key ${esc(e.key)}` : ""}${e.payload ? `<pre>${esc(e.payload)}</pre>` : ""}</div>`).join("");
  return `<div class="hop sql">${events ? `<small>Written to the outbox table ${esc(h.outbox.table)}:</small>${events}` : ""}<small>${esc(facts)}</small><pre>${esc(h.mongo ? mongoPretty(h.statement) : String(h.statement || "").replace(SQL_BREAK, "\n  "))}</pre>${h.params ? `<small>Parameters: ${esc(h.params)}</small>` : ""}${h.error ? `<div class="bad">${esc(h.error)}</div>` : ""}</div>`;
}
/* Every query, Redis command and HTTP call of this recording, in order: click one to go to the line that made it. */
const listed = (h) => h.kind === "sql" || h.kind === "redis" || !h.kind || h.kind === "grpc" || h.kind === "ws";
function drawSql() {
  const m = cur.m, list = (cur.doc.hops || []).filter(listed);
  $("sql-panel").hidden = !list.length;
  $("sql-count").textContent = `${list.length}${cur.doc.sqlSkipped ? ` (+${cur.doc.sqlSkipped} not kept)` : ""}`;
  $("sql").innerHTML = list.map((h, n) => `<li><button data-n="${n}" title="${esc(h.statement || "")}"><span class="m${h.error ? " bad" : ""}">${esc(D.hopText(h))}</span><small>${esc([h.rows != null ? `${h.rows} row${h.rows === 1 ? "" : "s"}` : "", took(h), h.callFile ? `${h.callFile}:${h.callLine}` : ""].filter(Boolean).join(" · "))}</small></button></li>`).join("");
  $("sql").querySelectorAll("button").forEach((b) => (b.onclick = () => go(D.stepOfHop(m, list[+b.dataset.n]))));
}
function markSql() {
  const list = (cur.doc.hops || []).filter(listed), here = new Set(D.hopsAt(cur.m, idx));
  $("sql").querySelectorAll("button").forEach((b) => b.classList.toggle("on", here.has(list[+b.dataset.n])));
}

function drawCalls() {
  const m = cur.m, list = [...m.calls.values()].filter((c) => c.name !== "<script>").sort((a, b) => a.id - b.id);
  const MAX = 800;
  $("calls-count").textContent = `${list.length}`;
  $("calls").innerHTML = list.slice(0, MAX).map((c) => `<li><button data-c="${c.id}" style="padding-left:${14 + Math.min(m.depthOf(c.id), 12) * 12}px" title="${esc(D.callText(c))}"><span class="m${c.error ? " bad" : ""}">${esc(D.callText(c))}</span></button></li>`).join("")
    + (list.length > MAX ? `<li><span class="none">…and ${list.length - MAX} more</span></li>` : "");
  $("calls").querySelectorAll("button").forEach((b) => (b.onclick = () => { const i = m.byCall.get(+b.dataset.c); if (i) go(i[0]); }));
}
function markCalls(stack) {
  const ids = new Set(stack.map((x) => x.call.id));
  let on = null;
  $("calls").querySelectorAll("button").forEach((b) => { const hit = ids.has(+b.dataset.c); b.classList.toggle("on", hit); if (hit) on = b; });
  if (on) { const box = $("calls"), r = on.getBoundingClientRect(), br = box.getBoundingClientRect(); if (r.top < br.top || r.bottom > br.bottom) box.scrollTop += r.top - br.top - br.height / 2; }
}

/* ---- source ---- */
async function sourceOf(rec, file) {
  const key = `${rec.base}|${file}`;
  if (!srcCache.has(key)) {
    srcCache.set(key, (async () => {
      if (rec.base !== null) {
        try { const r = await api(`/api/source/${encodeURIComponent(rec.base ? `${rec.base}/${file}` : file)}`); return { lines: r.lines, full: true, abs: r.abs }; } catch { /* not here: use what was recorded */ }
      }
      const kept = rec.m.sources[file] || {}, max = Math.max(0, ...Object.keys(kept).map(Number));
      return { lines: Array.from({ length: max }, (_, n) => kept[n + 1] ?? null), full: false };
    })());
  }
  return srcCache.get(key);
}

async function drawSource(f, ev, stack) {
  const rec = cur, file = f.call.file, line = f.line;
  const { lines, full, abs } = await sourceOf(rec, file);
  if (rec !== cur) return;
  const ext = $("vscode"); // the same line in VS Code on this computer
  ext.hidden = !abs;
  if (abs) ext.href = `vscode://file/${String(abs).replace(/\\/g, "/").replace(/^\/+/, "")}:${line || 1}`;
  const box = $("src"), counts = rec.m.counts[file] || {};
  if (shownFile !== `${rec.n}|${file}`) {
    shownFile = `${rec.n}|${file}`;
    $("file").textContent = file + (full ? "" : " (the lines that ran: the file isn't in this folder)");
    const hl = highlighter();
    box.innerHTML = lines.map((t, n) => {
      const l = n + 1, hits = counts[l];
      if (t === null) { hl.reset(); return `<div class="ln gap" data-l="${l}"><button class="gut" tabindex="-1">${l}</button><span class="hits"></span><code></code></div>`; }
      return `<div class="ln${hits ? " ran" : ""}" data-l="${l}"><button class="gut" title="Breakpoint on line ${l}" aria-label="Breakpoint on line ${l}">${l}</button><span class="hits">${hits ? `×${hits}` : ""}</span><code>${hl.line(t)}</code></div>`;
    }).join("");
    box.querySelectorAll(".ln").forEach((el) => {
      const l = +el.dataset.l;
      el.querySelector(".gut").onclick = () => { const k = `${rec.base}|${file}:${l}`; breakpoints.has(k) ? breakpoints.delete(k) : breakpoints.add(k); el.classList.toggle("bp", breakpoints.has(k)); };
      el.querySelector("code").onclick = () => { const j = D.nextRunOf(rec.m, idx, file, l); if (j === null) msg(`Line ${l} didn't run in this recording.`); else { msg(""); go(j); } };
      el.classList.toggle("bp", breakpoints.has(`${rec.base}|${file}:${l}`));
    });
  }
  box.querySelectorAll(".now,.caller").forEach((el) => el.classList.remove("now", "caller", "err"));
  const el = box.querySelector(`.ln[data-l="${line}"]`);
  if (el) {
    el.classList.add(frame ? "caller" : "now");
    if (!frame && (ev.kind === "raise" || ev.kind === "leave")) el.classList.add("err");
    const r = el.getBoundingClientRect(), br = box.getBoundingClientRect();
    if (r.top < br.top + 20 || r.bottom > br.bottom - 20) box.scrollTop += r.top - br.top - br.height / 3;
  }
}

/* A light Python highlighter: keywords, strings, comments, numbers, decorators. Line by line. */
const KW = new Set("False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case self".split(" "));
/* Line by line, carrying a triple-quoted string (a docstring) that doesn't close on its line over to the next. */
function highlighter() {
  let open = null; // the quotes of a string still open from an earlier line
  return {
    reset() { open = null; },
    line(text) {
      let pre = "";
      if (open) {
        const end = text.indexOf(open);
        if (end < 0) return `<span class="tk-s">${esc(text)}</span>` || " ";
        pre = `<span class="tk-s">${esc(text.slice(0, end + 3))}</span>`;
        text = text.slice(end + 3);
        open = null;
      }
      const r = highlight(text);
      open = r.open;
      return pre + r.html;
    },
  };
}
function highlight(text) {
  let out = "", m, open = null;
  const re = /(#.*$)|([rbfu]{0,2}("""(?:.*?"""|.*$)|'''(?:.*?'''|.*$)|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?))|(@[\w.]+)|(\b\d[\d_.]*\b)|([A-Za-z_]\w*)|([\s\S])/gy;
  while ((m = re.exec(text))) {
    const [all, com, str, quote, dec, num, word] = m;
    if (com) out += `<span class="tk-c">${esc(com)}</span>`;
    else if (str) {
      out += `<span class="tk-s">${esc(str)}</span>`;
      const q3 = quote.slice(0, 3);
      if ((q3 === '"""' || q3 === "'''") && (quote.length < 6 || !quote.endsWith(q3))) open = q3; // not closed on this line
    }
    else if (dec) out += `<span class="tk-d">${esc(dec)}</span>`;
    else if (num) out += `<span class="tk-n">${esc(num)}</span>`;
    else if (word) out += KW.has(word) ? `<span class="tk-k">${esc(word)}</span>` : esc(word);
    else out += esc(all);
  }
  return { html: out || " ", open };
}

load();
