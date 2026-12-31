/* The "Recorded" page of local mode (/runs): every API hit and every method in the project's recordings store
   (server/store.js: what `untangled up` and `untangled attach` record, kept outside the project), searchable and
   refreshed while open. Picking a request or one call of a method draws it (POST /api/runs/open) and opens it in
   the editor. A pinned request is kept whatever the store's limits; Clear empties the store. */
import { api, esc } from "/js/api.js";
const $ = (id) => document.getElementById(id);
let tab = "hits", hits = [], methods = null, services = null, open = null, calls = [], busy = false;

function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
const ms = (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : v >= 10 ? `${Math.round(v)} ms` : `${Number(v).toFixed(1)} ms`);
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const failed = (n) => (n ? ` · <span class="bad">${n} failed</span>` : "");
/* How a request was answered: "200", "404"; an error it raised on the way is red only when that's why it failed. */
const answered = (h) => (h.status == null || h.status === "OK" || h.status === "SUCCESS" ? "" : `<span class="st${h.status >= 500 || !/^\d+$/.test(h.status) ? " bad" : h.status >= 400 ? " warn" : ""}" title="How it was answered">${esc(h.status)}</span> · `);
const raised = (h) => (!h.errors ? "" : typeof h.status === "number" && h.status < 500 ? ` · ${plural(h.errors, "error")} handled` : ` · <span class="bad">${plural(h.errors, "error")}</span>`);
const argText = (args) => args.map(([n, v]) => `${n}=${v}`).join(", ");
const size = (b) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(b >= 100 * 1024 * 1024 ? 0 : 1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
function storeText(st) {
  if (!st) return "";
  const { keep, days, maxMB } = st.limits;
  return `${st.full ? "The disk is full: new recordings aren't being kept. · " : ""}${plural(st.count, "recording")} · ${size(st.onDisk ?? st.bytes)} on disk · kept in ${st.dir}, the newest ${keep.toLocaleString()}` +
    `${days ? ` for ${plural(days, "day")}` : ""}, up to ${maxMB.toLocaleString()} MB${st.pinned ? ` (and ${plural(st.pinned, "pinned request")})` : ""}` +
    `${st.folded ? ` · ${st.folded.toLocaleString()} repeated ${st.folded === 1 ? "request" : "requests"} folded` : ""}`;
}
/* "· 182 more like it folded, about every 15 s": a request repeated as it was (polling), whose older ones were folded. */
function foldedText(f) {
  if (!f) return "";
  const every = f.every == null ? "" : f.every < 1500 ? ", about every second" : f.every < 90_000 ? `, about every ${Math.round(f.every / 1000)} s` : `, about every ${Math.round(f.every / 60_000)} min`;
  return ` · <span class="folded" title="The same request, answered the same way: only the newest are kept">${f.count.toLocaleString()} more like it folded${every}</span>`;
}

function render() {
  const q = $("search").value.trim().toLowerCase(), has = (...xs) => !q || xs.some((x) => String(x || "").toLowerCase().includes(q));
  const useful = hits.filter((h) => h.calls > 0), hidden = hits.length - useful.length; // /docs, health checks of the framework...
  $("tab-hits").textContent = `Requests (${useful.length})`;
  $("tab-methods").textContent = `Methods${methods ? ` (${methods.length})` : ""}`;
  for (const t of ["hits", "methods"]) { $(`tab-${t}`).classList.toggle("on", tab === t); $(`tab-${t}`).setAttribute("aria-selected", String(tab === t)); }
  $("svcs").innerHTML = (services || []).map((s) => `<span class="chip" title="${esc(s.error || s.run)}"><span class="dot ${esc(s.state)}"></span>${esc(s.name)}${s.recorded === false ? " · not recorded" : ""}${s.state === "exited" || s.state === "failed" ? ` · stopped${s.code != null ? ` (${esc(s.code)})` : ""}` : ""}</span>`).join("");
  const empty = !hits.length;
  $("empty").hidden = !empty; $("list").hidden = empty;
  if (empty) return;
  let rows;
  if (tab === "hits") {
    const list = useful.filter((h) => has(h.title, h.status, ...h.services));
    rows = list.map((h) => `<li class="with-dbg"><button class="row" data-trace="${esc(h.trace)}" title="Open its flow as a diagram"><span class="fname"><b>${esc(h.title)}</b><span class="svc">${esc(h.services.join(" → "))}</span></span>` +
      `<span class="fmeta">${answered(h)}${plural(h.calls, "call")}${raised(h)} · ${ms(h.duration)} · ${ago(h.startedAt)}${foldedText(h.folded)}</span></button>` +
      `<button class="dbg-link pin" data-pin="${esc(h.trace)}" aria-pressed="${!!h.pinned}" title="${h.pinned ? "Pinned: kept whatever the limits. Click to unpin" : "Keep it whatever the limits"}">${h.pinned ? "Pinned" : "Pin"}</button>` +
      `<a class="dbg-link" href="/debug?trace=${encodeURIComponent(h.trace)}" title="Step through it line by line">Debug</a></li>`);
  } else {
    const list = (methods || []).filter((m) => has(m.qualname, m.file, m.service));
    rows = list.map((m) => {
      let row = `<li><button class="row" data-key="${esc(m.key)}" aria-expanded="${open === m.key}"><span class="fname"><b>${esc(m.qualname)}</b><span class="svc">${esc(m.service)} · ${esc(m.file)}:${m.line}</span></span>` +
        `<span class="fmeta">ran ${m.count === 1 ? "once" : `${m.count} times`}${failed(m.errors)} · avg ${ms(m.avgMs)} · ${ago(m.lastAt)}</span></button></li>`;
      if (open === m.key) row += calls.map((c) => `<li class="sub with-dbg"><button class="row" data-trace="${esc(c.trace)}" data-span="${esc(c.span)}" data-call="${c.call}" title="Open the flow from this call as a diagram">` +
        `<span class="fname">${esc(m.qualname.split(".").pop())}(${esc(argText(c.args))})<span class="detail${c.error ? " bad" : ""}">${c.error ? `raised ${esc(c.error)}` : `returned ${esc(c.returns ?? "None")}`} · in ${esc(c.hit)}</span></span>` +
        `<span class="fmeta">${ms(c.ms)} · ${ago(c.at)}</span></button>` +
        `<a class="dbg-link" href="/debug?trace=${encodeURIComponent(c.trace)}&amp;span=${encodeURIComponent(c.span)}&amp;call=${c.call}" title="Step through this call line by line">Debug</a></li>`).join("");
      return row;
    });
  }
  if (tab === "hits" && hidden) rows.push(`<li class="none">${plural(hidden, "request")} that ran none of your code (like /docs) ${hidden === 1 ? "isn't" : "aren't"} shown.</li>`);
  $("list").innerHTML = rows.length ? rows.join("") : `<li class="none">Nothing matches "${esc(q)}".</li>`;
}

async function refresh() {
  if (busy || document.hidden) return;
  busy = true;
  try {
    const r = await api("/api/runs");
    hits = r.hits; services = r.services;
    $("where").textContent = `Recorded in ${r.name}`; $("dir").textContent = storeText(r.store);
    $("clear").hidden = !r.store || !r.store.count;
    document.title = `Recorded · ${r.name} · Untangle`;
    $("live").textContent = services && services.some((s) => s.state === "running") ? "Live: new requests appear as they happen" : "";
    if (tab === "methods" || methods) methods = (await api("/api/runs/methods")).methods;
    if (open) calls = (await api(`/api/runs/calls?key=${encodeURIComponent(open)}`)).calls;
    $("msg").textContent = "";
    render();
  } catch (e) { $("msg").className = "msg err"; $("msg").textContent = e.message; }
  busy = false;
}

$("list").addEventListener("click", async (e) => {
  const pin = e.target.closest("button.pin");
  if (pin) {
    const on = pin.getAttribute("aria-pressed") !== "true";
    try { await api("/api/runs/pin", { method: "POST", body: { trace: pin.dataset.pin, pinned: on } }); await refresh(); }
    catch (err) { $("msg").className = "msg err"; $("msg").textContent = err.message; }
    return;
  }
  const b = e.target.closest("button.row");
  if (!b) return;
  if (b.dataset.key) { // a method: show (or hide) each time it ran
    open = open === b.dataset.key ? null : b.dataset.key;
    calls = open ? (await api(`/api/runs/calls?key=${encodeURIComponent(open)}`)).calls : [];
    render();
    return;
  }
  $("msg").className = "msg"; $("msg").textContent = "Drawing it…";
  try {
    const body = { trace: b.dataset.trace, ...(b.dataset.call ? { span: b.dataset.span, call: Number(b.dataset.call) } : {}) };
    const { path } = await api("/api/runs/open", { method: "POST", body });
    location.href = "/f/" + path.split("/").map(encodeURIComponent).join("/");
  } catch (err) { $("msg").className = "msg err"; $("msg").textContent = err.message; }
});
$("tab-hits").onclick = () => { tab = "hits"; render(); };
$("tab-methods").onclick = async () => { tab = "methods"; render(); if (!methods) await refresh(); };
$("search").oninput = render;
$("clear").onclick = async () => {
  if (!confirm("Remove every recording of this project, pinned ones too?")) return;
  try { await api("/api/runs/clear", { method: "POST", body: {} }); methods = null; open = null; await refresh(); }
  catch (err) { $("msg").className = "msg err"; $("msg").textContent = err.message; }
};
document.addEventListener("visibilitychange", refresh);
setInterval(refresh, 2000);
refresh();
