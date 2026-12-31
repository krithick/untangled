/* The debugger page (/debug?file=recording.json, or /debug?trace=<id> for every recording of one API hit).
   Steps through a recording as a debugger would: the source with the line about to run, the variables of the
   function (changed ones marked), what the calls on the line before returned, the call stack, the calls it made
   into other services, breakpoints; the source focused on the function that's running. The Trace view shows the
   whole request at once: every call in every service, nested, with what it returned and how long it took; a call
   opens in the Panel view at that point. The model (steps, stepping, variables, the trace tree) is in debugmodel.js. Source files come from GET /api/source; when a
   file isn't in this folder, or isn't as it was recorded, what the recording kept of it (each function that ran) is shown instead. */
import { api, esc } from "/js/api.js";
import { TASK_SYSTEMS, gqlLabels, gqlSse, hitTitle, hopSpans, hopSystem, mongoPretty } from "/js/trace.js";
import * as D from "/js/debugmodel.js";

const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);
let recs = [], cur = null, idx = 0, frame = 0, shownFile = null, shownRange = null, trail = [];
let view = "panel", tree = null, nodes = new Map(), active = null, find = "", T0 = 0, T1 = 1;
const shut = new Set(), opened = new Set(); // trace rows folded, and rows showing their details
const stored = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const store = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } };
let focusOn = stored("untangle-debug-focus", "1") !== "0";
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
    $("views").hidden = $("keys").hidden = false;
    buildTrace([root, ...recs.filter((x) => x !== root)]);
    open(start, at);
    setView(q.get("view") === "trace" || (!q.get("view") && !span && stored("untangle-debug-view", "panel") === "trace") ? "trace" : "panel");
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
  if (rec.doc.truncated) notes.push(`Only this request's first ${(rec.doc.calls || []).length.toLocaleString()} calls were recorded (untangled up --max-calls 10000 for more).`);
  if (rec.doc.light) notes.push("Recorded without its lines: recording was slowing the app down just then.");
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
  if (k === "t" || k === "T") { e.preventDefault(); return setView(view === "panel" ? "trace" : "panel"); }
  if (view !== "panel") return; // the tree has keys of its own
  if (k === "f" || k === "F") { e.preventDefault(); return setFocus(!focusOn); }
  const act = k === "ArrowDown" || k === "F10" ? () => atEnd(D.stepOver(cur.m, idx))
    : (k === "F11" && e.shiftKey) || k === "ArrowUp" ? out
    : k === "ArrowRight" || k === "F11" ? into
    : k === "ArrowLeft" ? back
    : k === "F5" || k === "c" ? cont
    : k === "Home" ? () => go(0) : k === "End" ? () => go(cur.m.steps.length - 1) : null;
  if (act) { e.preventDefault(); msg(""); act(); }
});

/* ---- the two views ---- */
const KEYS = {
  panel: "Keys: <kbd>↓</kbd> step over · <kbd>→</kbd> step into · <kbd>↑</kbd> step out · <kbd>←</kbd> back · <kbd>F5</kbd> continue · <kbd>Home</kbd> restart · <kbd>F</kbd> focus on the function · <kbd>T</kbd> trace. Click a line number for a breakpoint, or a line to jump to the next time it ran.",
  trace: "Keys: <kbd>↑</kbd> <kbd>↓</kbd> move · <kbd>→</kbd> open · <kbd>←</kbd> close · <kbd>Enter</kbd> details · <kbd>T</kbd> back to the panel. Click a row for what it was called with and returned; double-click a call to step through it from there.",
};
function setView(v, redraw = true) {
  view = v;
  $("v-panel").setAttribute("aria-pressed", String(v === "panel"));
  $("v-trace").setAttribute("aria-pressed", String(v === "trace"));
  $("bar").hidden = $("main").hidden = $("recs").hidden = v !== "panel";
  $("crumbs").hidden = v !== "panel" || !trail.length;
  $("trace").hidden = v !== "trace";
  $("keys").innerHTML = KEYS[v];
  store("untangle-debug-view", v);
  const u = new URL(location.href);
  if (v === "trace") u.searchParams.set("view", "trace"); else u.searchParams.delete("view");
  history.replaceState(null, "", u);
  if (!redraw) return;
  if (v === "trace") { active = keyOfHere() || active; drawTrace(true); } else draw();
}
$("v-panel").onclick = () => setView("panel");
$("v-trace").onclick = () => setView("trace");
function setFocus(on) {
  focusOn = on;
  $("focus").checked = on;
  store("untangle-debug-focus", on ? "1" : "0");
  shownRange = null;
  if (cur) draw();
}
$("focus").checked = focusOn;
$("focus").onchange = () => setFocus($("focus").checked);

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
    : ev.kind === "pause" ? `<div class="event">paused (await or yield)${ev.text && ev.text !== D.nothing(m.doc) ? `: ${esc(ev.text)}` : ""}</div>` : "";
  $("now").innerHTML = `<div class="fn">${esc(D.callText(f.call))}</div><div class="sub">${esc(f.call.file)}, line ${f.line ?? "?"}${frame ? " · a caller of the current step" : ""}${m.callsOnly ? (ev.kind ? " · its end" : " · its start") : ""}</div>${frame ? "" : returnedHtml(D.returnedBefore(m, idx)) + evHtml}`;
  // variables of the selected frame
  const { vars, changed, stale } = D.variablesAt(m, idx, f.call.id);
  const isSelf = (n) => n === "self" || n === "this", ofSelf = (n) => /^(self|this)\./.test(n); // Python's self and its attributes, JavaScript's this
  const names = Object.keys(vars);
  const ordered = [...names.filter(isSelf), ...names.filter(ofSelf), ...names.filter((n) => !isSelf(n) && !ofSelf(n))];
  $("vars-of").textContent = f.call.qualname || f.call.name;
  $("vars").innerHTML = ordered.length ? ordered.map((k) => `<li class="${ofSelf(k) ? "self " : ""}${changed.has(k) ? "changed" : ""}"><span class="k">${esc(ofSelf(k) ? k.slice(4) : k)}</span><span class="v">${esc(vars[k])}</span></li>`).join("")
    : `<li><span class="none">${m.callsOnly ? "No variables recorded (calls only)." : "No variables yet."}</span></li>`;
  $("vars").classList.toggle("stale", !!stale);
  if (stale) $("vars").insertAdjacentHTML("afterbegin", `<li class="note">Line ${stale.line} ran more than ${esc(String(cur.doc.varsPerLine || 50))} times in this request (a loop, or a function called in one), so its later runs were recorded without variables. ${stale.since >= 0 ? `These are from step ${stale.since + 1}. <button class="link" data-goto="${stale.since}">Go there</button>` : ""}<br><small>Record more turns: <code>--vars-per-line 500</code> (0: every turn)</small></li>`);
  $("vars").querySelectorAll("[data-goto]").forEach((b) => (b.onclick = () => go(+b.dataset.goto)));
  // call stack
  $("stack").innerHTML = stack.map((x, n) => `<li><button data-n="${n}" class="${n === frame ? "on" : ""}"><span class="m">${esc(x.call.qualname || x.call.name)}</span><small>${esc(x.call.file)}:${x.line ?? "?"}</small></button></li>`).join("");
  $("stack").querySelectorAll("button").forEach((b) => (b.onclick = () => { frame = +b.dataset.n; draw(); }));
  drawHops();
  markSql();
  markCalls(stack);
  drawSource(f, ev, stack);
}

/* What a call returned or raised, as one line ("→ 3000", "raised ValueError: no stock"); "" while it hadn't ended. */
const outcome = (c) => (c.error ? `raised ${c.error}` : c.returns != null ? `→ ${c.returns}` : "");
const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
/* The calls the line before made, each with what it returned: what Step over or Step out just ran. */
function returnedHtml(calls) {
  if (!calls.length) return "";
  const MAX = 8, line = calls[0].callLine;
  return `<div class="returned"><small>${line ? `Line ${line} called` : "Called"}</small>${calls.slice(0, MAX).map((c) => `<div>${esc(cut(D.callText(c), 80))} ${c.error ? `<span class="rx">raised ${esc(c.error)}</span>` : `→ <span class="rv">${esc(c.returns ?? D.nothing(cur.doc))}</span>`}</div>`).join("")}${calls.length > MAX ? `<div class="sub">…and ${calls.length - MAX} more (Trace lists them all)</div>` : ""}</div>`;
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
  $("calls").innerHTML = list.slice(0, MAX).map((c) => `<li><button data-c="${c.id}" style="padding-left:${14 + Math.min(m.depthOf(c.id), 12) * 12}px" title="${esc(`${D.callText(c)}${outcome(c) ? `\n${outcome(c)}` : ""}`)}"><span class="m${c.error ? " bad" : ""}">${esc(D.callText(c))}</span>${outcome(c) ? `<small class="${c.error ? "bad" : ""}">${esc(outcome(c))}</small>` : ""}</button></li>`).join("")
    + (list.length > MAX ? `<li><span class="none">…and ${list.length - MAX} more</span></li>` : "");
  $("calls").querySelectorAll("button").forEach((b) => (b.onclick = () => { const i = m.byCall.get(+b.dataset.c); if (i) go(i[0]); }));
}
function markCalls(stack) {
  const ids = new Set(stack.map((x) => x.call.id));
  let on = null;
  $("calls").querySelectorAll("button").forEach((b) => { const hit = ids.has(+b.dataset.c); b.classList.toggle("on", hit); if (hit) on = b; });
  if (on) { const box = $("calls"), r = on.getBoundingClientRect(), br = box.getBoundingClientRect(); if (r.top < br.top || r.bottom > br.bottom) box.scrollTop += r.top - br.top - br.height / 2; }
}

/* ---- the trace: the whole request as one tree ---- */
const keyOf = (n) => (n.kind === "rec" ? `r${n.rec.n}` : n.kind === "call" ? `${n.rec.n}:c${n.call.id}` : `${n.rec.n}:h${n.i}`);
function buildTrace(ordered) {
  tree = D.traceTree(ordered, hopSpans);
  nodes = new Map();
  let lo = Infinity, hi = -Infinity, count = 0;
  const walk = (n, parent, depth) => {
    n.key = keyOf(n); n.parent = parent; n.depth = depth; count++;
    nodes.set(n.key, n);
    if (n.start < lo) lo = n.start;
    if (n.end > hi) hi = n.end;
    n.children.forEach((c) => walk(c, n, depth + 1));
  };
  tree.forEach((r) => walk(r, null, 0));
  T0 = lo; T1 = Math.max(hi, lo + 0.001);
  // a big request starts folded below its first few levels of calls
  if (count > 300) for (const n of nodes.values()) if (n.kind === "call" && n.children.length && n.depth >= 4) shut.add(n.key);
}
/* The row for where the Panel view is: the current step's call. */
const keyOfHere = () => (cur && cur.m.steps[idx] ? `${cur.n}:c${cur.m.steps[idx].c}` : null);
const ms = (t) => (t >= 1000 ? `${(t / 1000).toFixed(2)} s` : `${t >= 10 ? Math.round(t) : t.toFixed(t >= 1 ? 1 : 2)} ms`);
const argsText = (c) => (c.args || []).map(([k, v]) => `${k}=${v}`).join(", ");
function rowFacts(n) { // { label (html), ret (text), bad, none }
  if (n.kind === "rec") {
    const q = n.rec.doc.request || {}, bad = !!q.error || Number(q.status) >= 500;
    return { label: `<b>${esc(n.rec.doc.service || "service")}</b> · ${esc(hitTitle(n.rec.doc))}`, ret: q.error ? q.error : q.status != null ? `→ ${q.status}` : "", bad };
  }
  if (n.kind === "call") {
    const c = n.call, top = c.name === "<script>";
    return { label: top ? "<b>the script's top level</b>" : `<b>${esc(c.qualname || c.name)}</b><span class="tr-args">(${esc(argsText(c))})</span>`,
      ret: outcome(c), bad: !!c.error, none: c.returns === "None" };
  }
  const h = n.hop, bad = !!h.error || Number(h.status) >= 500 || (h.kind === "grpc" && h.status && h.status !== "OK");
  const ret = h.error ? h.error : h.kind === "sql" ? (h.rows != null ? `${h.rows} ${h.mongo ? "document" : "row"}${h.rows === 1 ? "" : "s"}` : "")
    : h.kind === "redis" ? (h.result != null ? String(h.result) : "") : h.responseBody ? String(h.responseBody).replace(/\s+/g, " ") : "";
  return { label: esc(D.hopText(h)), ret, bad };
}
/* What the rows show, with find: the rows that match and the rows above them. */
function shownRows() {
  const out = [], f = find.trim().toLowerCase(), keep = new Set();
  if (f) {
    const text = (n) => (n.kind === "call" ? `${D.callText(n.call)} ${outcome(n.call)}` : n.kind === "hop" ? `${D.hopText(n.hop)} ${n.hop.statement || ""}` : `${n.rec.doc.service} ${hitTitle(n.rec.doc)}`).toLowerCase();
    const mark = (n) => { let k = text(n).includes(f); for (const c of n.children) if (mark(c)) k = true; if (k) keep.add(n); return k; };
    tree.forEach(mark);
  }
  const walk = (n) => {
    if (f && !keep.has(n)) return;
    out.push(n);
    if (f || !shut.has(n.key)) n.children.forEach(walk);
  };
  tree.forEach(walk);
  return out;
}
function drawTrace(scroll) {
  if (!tree) return;
  const rows = shownRows(), here = keyOfHere(), span = T1 - T0;
  if (!rows.some((n) => n.key === active)) active = rows.length ? rows[0].key : null;
  $("tree").innerHTML = rows.length ? rows.map((n) => {
    const { label, ret, bad, none } = rowFacts(n), kids = n.children.length, isOpen = !!find.trim() || !shut.has(n.key), dur = Math.max(0, n.end - n.start);
    const left = ((n.start - T0) / span) * 100, width = Math.max(0.4, (dur / span) * 100);
    return `<div class="tr-row k-${n.kind}${bad ? " err" : ""}${n.key === here ? " here" : ""}" role="treeitem" aria-level="${n.depth + 1}"${kids ? ` aria-expanded="${isOpen}"` : ""} aria-selected="${opened.has(n.key)}" tabindex="${n.key === active ? 0 : -1}" data-k="${esc(n.key)}" style="--d:${n.depth}">`
      + `<span class="tr-name"><button type="button" class="tr-caret${kids ? "" : " leaf"}" tabindex="-1" aria-label="${isOpen ? "Close" : "Open"}" aria-expanded="${isOpen}">▼</button><span class="tr-label">${label}</span></span>`
      + `<span class="tr-ret${none ? " none" : ""}" title="${esc(ret)}">${esc(cut(ret, 160))}</span>`
      + `<span class="tr-time"><span class="tr-bar"><i style="left:${left.toFixed(2)}%;width:${Math.min(width, 100 - left).toFixed(2)}%"></i></span><span class="tr-ms">${n.kind === "hop" && n.hop.end == null ? "" : ms(dur)}</span></span></div>`
      + (opened.has(n.key) ? `<div class="tr-detail" style="--d:${n.depth}">${detailHtml(n)}</div>` : "");
  }).join("") : `<p class="tr-none">${find.trim() ? "No call matches." : "This request ran none of your code."}</p>`;
  if (scroll) { const el = $("tree").querySelector(".tr-row.here") || $("tree").querySelector(`[data-k="${CSS.escape(active || "")}"]`); if (el) el.scrollIntoView({ block: "center" }); }
}
function detailHtml(n) {
  if (n.kind === "call") {
    const c = n.call, args = c.args || [];
    return `<small>${esc(c.file)}, line ${c.line}${c.callFile ? ` · called from ${esc(c.callFile)}, line ${c.callLine}` : ""}${c.end != null ? ` · ${ms(c.end - (c.start || 0))}` : ""}</small>`
      + (args.length ? `<small>Called with</small><pre>${esc(args.map(([k, v]) => `${k} = ${v}`).join("\n"))}</pre>` : "")
      + (c.error ? `<small>Raised</small><pre class="bad">${esc(c.error)}</pre>` : c.returns != null ? `<small>Returned</small><pre>${esc(pretty(c.returns))}</pre>` : `<small>It hadn't returned when the recording ended.</small>`)
      + `<button class="btn" type="button" data-jump="${esc(n.key)}">Step through from here</button>`;
  }
  if (n.kind === "hop") {
    const h = n.hop;
    const facts = [took(h), !hopSystem(h) && !recs.some((x) => hopSpans(h).includes(x.doc.parentSpan)) && (!h.kind || h.kind === "grpc" || h.kind === "ws") ? `${h.host || "That service"} wasn't recorded` : ""].filter(Boolean).join(" · ");
    const body = (h.kind === "sql" || h.kind === "redis") ? sqlHtml(h) : `<div class="hop sql">${facts ? `<small>${esc(facts)}</small>` : ""}${!hopSystem(h) ? bodiesHtml(h) : TASK_SYSTEMS[hopSystem(h)] ? taskHtml(h) : messageHtml(h)}</div>`;
    return `${body}${h.callFile ? `<small>${esc(h.callFile)}, line ${h.callLine}${h.callCode ? `: ${esc(h.callCode)}` : ""}</small>` : ""}<button class="btn" type="button" data-jump="${esc(n.key)}">Go to the line that made it</button>`;
  }
  const doc = n.rec.doc, q = doc.request, msgd = doc.messaging;
  return (q && hasHttpDetail(q) ? `<div class="hop sql">${bodiesHtml(q, q.method === "GRPC")}</div>` : "")
    + (msgd && (msgd.payload || msgd.headers) && !TASK_SYSTEMS[msgd.system] ? `<div class="hop sql">${messageHtml(msgd)}</div>` : "")
    + (msgd && TASK_SYSTEMS[msgd.system] ? `<div class="hop sql">${taskHtml(msgd)}</div>` : "")
    + `<small>${esc(doc.service || "service")} · ${doc.calls ? doc.calls.length : 0} calls · ${ms(doc.duration || 0)}</small>`
    + `<button class="btn" type="button" data-jump="${esc(n.key)}">Step through ${esc(doc.service || "it")}</button>`;
}
function jump(n) {
  const x = n.rec, at = n.kind === "call" ? (x.m.byCall.get(n.call.id) || [0])[0] : n.kind === "hop" ? D.stepOfHop(x.m, n.hop) : 0;
  trail = [];
  setView("panel", false);
  open(x, at);
}
const focusRow = (key) => { active = key; drawTrace(false); const el = $("tree").querySelector(`[data-k="${CSS.escape(key)}"]`); if (el) { el.focus(); el.scrollIntoView({ block: "nearest" }); } };
$("tree").addEventListener("click", (e) => {
  const j = e.target.closest("[data-jump]");
  if (j) return jump(nodes.get(j.dataset.jump));
  const row = e.target.closest(".tr-row");
  if (!row) return;
  const k = row.dataset.k;
  if (e.target.closest(".tr-caret")) { shut.has(k) ? shut.delete(k) : shut.add(k); }
  else if (opened.has(k)) opened.delete(k); else opened.add(k);
  focusRow(k);
});
$("tree").addEventListener("dblclick", (e) => { const row = e.target.closest(".tr-row"); if (row && !e.target.closest(".tr-caret")) { const n = nodes.get(row.dataset.k); if (n.kind === "call") jump(n); } });
$("tree").addEventListener("keydown", (e) => {
  const row = e.target.closest(".tr-row");
  if (!row || e.metaKey || e.ctrlKey || e.altKey) return;
  const rows = [...$("tree").querySelectorAll(".tr-row")], at = rows.indexOf(row), n = nodes.get(row.dataset.k), k = e.key;
  const go = (el) => { if (el) focusRow(el.dataset.k); };
  if (k === "ArrowDown") go(rows[at + 1]);
  else if (k === "ArrowUp") go(rows[at - 1]);
  else if (k === "Home") go(rows[0]);
  else if (k === "End") go(rows[rows.length - 1]);
  else if (k === "ArrowRight") { if (n.children.length && shut.has(n.key)) { shut.delete(n.key); focusRow(n.key); } else go(rows[at + 1] && nodes.get(rows[at + 1].dataset.k).parent === n ? rows[at + 1] : null); }
  else if (k === "ArrowLeft") { if (n.children.length && !shut.has(n.key) && !find.trim()) { shut.add(n.key); focusRow(n.key); } else if (n.parent) focusRow(n.parent.key); }
  else if (k === "Enter" || k === " ") { opened.has(n.key) ? opened.delete(n.key) : opened.add(n.key); focusRow(n.key); }
  else return;
  e.preventDefault();
});
$("tr-find").oninput = () => { find = $("tr-find").value; drawTrace(false); };
$("tr-open").onclick = () => { shut.clear(); drawTrace(false); };
$("tr-close").onclick = () => { for (const n of nodes.values()) if (n.children.length && n.kind !== "rec") shut.add(n.key); drawTrace(false); };

/* ---- source ---- */
async function sourceOf(rec, file) {
  const key = `${rec.base}|${file}`;
  if (!srcCache.has(key)) {
    srcCache.set(key, (async () => {
      let changed = false;
      if (rec.base !== null) {
        try {
          const r = await api(`/api/source/${encodeURIComponent(rec.base ? `${rec.base}/${file}` : file)}`);
          // only the file as it was recorded: a line out of place would point at the wrong code
          const kept = rec.m.sources[file] || {};
          if (Object.entries(kept).every(([n, t]) => (r.lines[n - 1] ?? "").slice(0, 240) === t)) return { lines: r.lines, full: true, abs: r.abs };
          changed = true;
        } catch { /* not here: use what was recorded */ }
      }
      const kept = rec.m.sources[file] || {}, max = Math.max(0, ...Object.keys(kept).map(Number));
      return { lines: Array.from({ length: max }, (_, n) => kept[n + 1] ?? null), full: false, changed };
    })());
  }
  return srcCache.get(key);
}

async function drawSource(f, ev, stack) {
  const rec = cur, file = f.call.file, line = f.line;
  const { lines, full, abs, changed } = await sourceOf(rec, file);
  if (rec !== cur) return;
  const ext = $("vscode"); // the same line in VS Code on this computer
  ext.hidden = !abs;
  if (abs) ext.href = `vscode://file/${String(abs).replace(/\\/g, "/").replace(/^\/+/, "")}:${line || 1}`;
  const box = $("src"), counts = rec.m.counts[file] || {};
  if (shownFile !== `${rec.n}|${file}`) {
    shownFile = `${rec.n}|${file}`;
    $("file").textContent = file + (full ? "" : changed ? " (as recorded: the file here has changed since)" : " (as recorded: the file isn't in this folder)");
    const hl = JS_FILE.test(file) ? jsHighlighter() : highlighter(), rows = [];
    for (let n = 0; n < lines.length; n++) {
      const l = n + 1, t = lines[n], hits = counts[l];
      if (t === null) { // lines the recording doesn't have: one row for the lot
        let e = n;
        while (e + 1 < lines.length && lines[e + 1] === null) e++;
        hl.reset();
        rows.push(`<div class="skip">⋯ ${e > n ? `lines ${l}–${e + 1}` : `line ${l}`} not in the recording</div>`);
        n = e;
        continue;
      }
      rows.push(`<div class="ln${hits ? " ran" : ""}" data-l="${l}"><button class="gut" title="Breakpoint on line ${l}" aria-label="Breakpoint on line ${l}">${l}</button><span class="hits">${hits ? `×${hits}` : ""}</span><code>${hl.line(t)}</code></div>`);
    }
    box.innerHTML = rows.join("");
    box.querySelectorAll(".ln").forEach((el) => {
      const l = +el.dataset.l;
      el.querySelector(".gut").onclick = () => { const k = `${rec.base}|${file}:${l}`; breakpoints.has(k) ? breakpoints.delete(k) : breakpoints.add(k); el.classList.toggle("bp", breakpoints.has(k)); };
      el.querySelector("code").onclick = () => { const j = D.nextRunOf(rec.m, idx, file, l); if (j === null) msg(`Line ${l} didn't run in this recording.`); else { msg(""); go(j); } };
      el.classList.toggle("bp", breakpoints.has(`${rec.base}|${file}:${l}`));
    });
    shownRange = null;
  }
  // focus: only the function that's running (or the caller picked in the call stack), the rest folded
  let range = focusOn ? D.fnRange(lines, f.call.line, f.call.endLine) : null;
  if (range && !(line >= range[0] && line <= range[1])) range = null;
  const rk = range ? range.join("-") : "all";
  if (rk !== shownRange) { shownRange = rk; fold(box, range, lines, full, f.call.endLine != null ? f.call.cls : null); }
  box.querySelectorAll(".now,.caller").forEach((el) => el.classList.remove("now", "caller", "err"));
  const el = box.querySelector(`.ln[data-l="${line}"]`);
  if (el) {
    el.classList.add(frame ? "caller" : "now");
    if (!frame && (ev.kind === "raise" || ev.kind === "leave")) el.classList.add("err");
    // keep the line in the middle part of the pane
    const r = el.getBoundingClientRect(), br = box.getBoundingClientRect();
    if (r.top < br.top + br.height * 0.2 || r.bottom > br.bottom - br.height * 0.2) box.scrollTop += r.top - br.top - br.height * 0.4;
  }
}

/* Hides the lines outside range ([first, last], or null for the whole file), with a row above and below saying
   how many are folded (and in which class) that shows the whole file (all that was recorded of it) when clicked. */
function fold(box, range, lines, full, ofClass = null) {
  box.querySelectorAll(".ln").forEach((el) => { const l = +el.dataset.l; el.classList.toggle("out", !!range && (l < range[0] || l > range[1])); });
  box.querySelectorAll(".skip").forEach((el) => el.classList.toggle("out", !!range)); // a range has every line of its function
  let top = box.querySelector(".fold.top"), bot = box.querySelector(".fold.bot");
  if (!top) {
    top = Object.assign(document.createElement("button"), { className: "fold top", type: "button" });
    bot = Object.assign(document.createElement("button"), { className: "fold bot", type: "button" });
    box.prepend(top); box.append(bot);
    top.onclick = bot.onclick = () => setFocus(false);
  }
  const known = (a, b) => lines.slice(a, b).filter((t) => t !== null).length; // lines the recording has, without the file
  const above = range ? (full ? range[0] - 1 : known(0, range[0] - 1)) : 0, below = range ? (full ? lines.length - range[1] : known(range[1])) : 0;
  const all = full ? "show the whole file" : "show all that was recorded";
  let cls = ofClass || "";
  if (range && !cls) {
    const indent = (t) => t.length - t.trimStart().length, def = lines.slice(range[0] - 1).find((t) => /^\s*(async\s+)?def\s/.test(t)) || "";
    for (let j = range[0] - 2; j >= 0; j--) { const t = lines[j]; if (t == null || !t.trim()) continue; if (indent(t) < indent(def)) { const mm = t.match(/^\s*class\s+(\w+)/); cls = mm ? mm[1] : ""; if (mm || indent(t) === 0) break; } }
  }
  top.hidden = !above; bot.hidden = !below;
  top.textContent = `⋯ ${above} line${above === 1 ? "" : "s"} above${cls ? ` · in class ${cls}` : ""} · ${all}`;
  bot.textContent = `⋯ ${below} line${below === 1 ? "" : "s"} below · ${all}`;
  box.scrollTop = 0;
}

/* A light highlighter: keywords, strings, comments, numbers, decorators. Line by line; Python, or JavaScript and
   TypeScript (by the file's name). */
const JS_FILE = /\.([cm]?[jt]s|[jt]sx)$/i;
const JS_KW = new Set("async await break case catch class const continue debugger default delete do else export extends false finally for from function get if import in instanceof let new null of return set static super switch this throw true try typeof undefined var void while with yield interface type enum implements private public protected readonly".split(" "));
/* As highlighter(), for JavaScript: carries an unclosed block comment or template string over to the next line. */
function jsHighlighter() {
  let open = null; // "*/" or "`"
  return {
    reset() { open = null; },
    line(text) {
      let out = "";
      if (open) {
        const end = text.indexOf(open), cls = open === "`" ? "tk-s" : "tk-c";
        if (end < 0) return `<span class="${cls}">${esc(text)}</span>` || " ";
        out = `<span class="${cls}">${esc(text.slice(0, end + open.length))}</span>`;
        text = text.slice(end + open.length);
        open = null;
      }
      const re = /(\/\/.*$)|(\/\*(?:.*?\*\/|.*$))|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?)|(`(?:\\.|[^`\\])*`?)|(@[\w.]+)|(\b\d[\w.]*\b)|([A-Za-z_$#][\w$]*)|([\s\S])/gy;
      for (let m; (m = re.exec(text)); ) {
        const [all, com, block, str, tpl, dec, num, word] = m;
        const cls = com || block ? "tk-c" : str || tpl ? "tk-s" : dec ? "tk-d" : num ? "tk-n" : word && JS_KW.has(word) ? "tk-k" : "";
        out += cls ? `<span class="${cls}">${esc(all)}</span>` : esc(all);
        if (block && !block.endsWith("*/")) open = "*/";
        if (tpl && (tpl.length < 2 || !tpl.endsWith("`"))) open = "`";
      }
      return out || " ";
    },
  };
}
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
