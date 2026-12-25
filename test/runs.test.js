/* Following one API hit through several services: recording each request (bin/flowtrace.py --requests),
   and joining the recordings (stitchRecordings in public/js/trace.js, server/runs.js). Run with: npm test */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { stitchRecordings, codeFlowToMermaid, gqlLabels, gqlSse } from "../public/js/trace.js";
import { writeStitched, placeRoot, withRoot } from "../server/runs.js";

const root = path.join(import.meta.dirname, "..");
const win = process.platform === "win32";
const PY3 = win ? "python" : "python3"; // the system's Python, for the tests that need nothing installed
const rec = (service, span, parentSpan, request, calls, hops = [], extra = {}) => ({
  format: "untangle-code-trace", version: 2, language: "python", service, root: `/repo/${service}`, command: ["app.py"],
  trace: "t".repeat(32), span, parentSpan, request, startedAt: 1000, duration: 20, hops, calls, ...extra });
const c = (id, parent, o) => ({ id, parent, module: "__main__", cls: null, args: [], start: id, end: id + 0.5, file: "app.py", line: id, ...o });

test("recordings of one trace are joined: each service's code sits under the HTTP call that reached it", () => {
  const orders = rec("orders", "a1", null, { method: "POST", path: "/checkout" }, [
    c(1, null, { name: "checkout", cls: "Orders", qualname: "Orders.checkout", returns: "'ok'" }),
    c(2, 1, { name: "pay", cls: "Payments", qualname: "Payments.pay", returns: "'paid'", callFile: "app.py", callLine: 7, callCode: "self.payments.pay(240)" }),
  ], [
    { span: "h1", method: "POST", host: "payments:80", path: "/charge", caller: 2, at: 2.2, end: 4.2, status: 200, callFile: "app.py", callLine: 12, callCode: "urlopen(req)" },
    { span: "h2", method: "GET", host: "api.example.com", path: "/rates", caller: 1, at: 5, end: 9, status: 503 },
  ]);
  const payments = rec("payments", "b1", "h1", { method: "POST", path: "/charge" }, [
    c(1, null, { name: "charge", cls: "Charges", qualname: "Charges.charge", returns: "'paid'" }),
  ]);
  const [r] = stitchRecordings([payments, orders]);
  assert.equal(r.name, "001-POST-checkout");
  const body = r.source.split("\n").filter((l) => l.startsWith("    ") && !l.trim().startsWith("participant") && !l.trim().startsWith("actor") && !l.trim().startsWith("title")).map((l) => l.trim());
  assert.deepEqual(body.slice(0, 6), ["box rgba(22,163,74,0.08) orders", "end", "box rgba(8,145,178,0.08) payments", "end", "box rgba(100,116,139,0.08) Outside services", "end"],
    "each service in a box of its own colour (picked from its name), outside hosts in one more");
  assert.match(r.source, /box rgba\(22,163,74,0\.08\) orders\n\s+participant orders\n\s+participant orders__Orders as orders: Orders\n\s+participant orders__Payments as orders: Payments\n\s+end/,
    "a service's participants side by side in its box");
  assert.deepEqual(body.slice(6), [
    "Client->>orders: POST /checkout",
    "orders->>orders__Orders: checkout()",
    "orders__Orders->>orders__Payments: pay()",
    "orders__Payments->>payments: POST /charge",
    "payments->>payments__Charges: charge()",
    "payments__Charges-->>payments: returns 'paid'",
    "payments-->>orders__Payments: reply 200 · 2.0 ms",
    "orders__Payments-->>orders__Orders: returns 'paid'",
    "rect rgba(220,38,38,0.08)",
    "orders__Orders->>api_example_com: GET /rates",
    "api_example_com--xorders__Orders: reply 503 · 4.0 ms",
    "end",
    "orders__Orders-->>orders: returns 'ok'",
    "orders-->>Client: reply · 20 ms",
  ], "the hop to an unrecorded host goes to a participant named after it, and a 503 counts as failed, on a red background");
  assert.match(r.source, /participant orders__Orders as orders: Orders/);
  assert.match(r.source, /%% code: 2 orders\/app\.py:7 self\.payments\.pay\(240\)/, "paths are relative to the services' common folder");
  assert.match(r.source, /%% code: 3 orders\/app\.py:12 urlopen\(req\)/, "the hop points at the line that made the HTTP call");
  assert.deepEqual({ services: r.stats.services, recordings: r.stats.recordings, errors: r.stats.errors }, { services: 2, recordings: 2, errors: 1 });
});

const python = spawnSync(PY3, ["--version"]).status === 0;
const freePort = () => 20000 + Math.floor(Math.random() * 12000); // below the ports Linux hands out for outgoing connections (32768 up)
/* Ctrl+C, after the servers have finished the last request (wsgiref's request handler swallows a Ctrl+C that
   lands while it is still closing a request), with a hard stop if one still doesn't exit, so a test can't hang.
   Windows has no Ctrl+C to send to another process (kill ends it on the spot, and not the worker processes it
   started), so there each process is stopped with those it started. */
const stopAll = async (procs) => {
  await new Promise((r) => setTimeout(r, 400));
  const exited = procs.map((p) => new Promise((r) => (p.exitCode !== null ? r() : p.on("exit", r))));
  for (const p of procs) {
    if (p.exitCode !== null || p.signalCode !== null) continue; // (its pid may belong to another process by now)
    if (win) spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore" });
    else p.kill("SIGINT");
  }
  const timer = setTimeout(() => procs.forEach((p) => p.exitCode === null && p.kill("SIGKILL")), 8000);
  await Promise.all(exited);
  clearTimeout(timer);
};
const waitFor = async (url) => { for (let i = 0; i < 60; i++) { try { await fetch(url); return; } catch { await new Promise((r) => setTimeout(r, 100)); } } throw new Error(`${url} didn't start`); };

test("two real services: one checkout is followed from orders into payments, and secrets stay out", { skip: !python && "python3 isn't installed", timeout: 30000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-runs-"));
  const pay = freePort(), ord = pay + 1;
  const start = (svc, env) => spawn(PY3, [path.join(root, "bin/flowtrace.py"), "--requests", "--runs", runs, "--service", svc, "app.py"],
    { cwd: path.join(root, "examples/microservices", svc), env: { ...process.env, ...env, UNTANGLE_TEST_SECRET: "s3cr3t-value" }, stdio: ["ignore", "ignore", "pipe"] });
  const procs = [start("payments", { PORT: String(pay) }), start("orders", { PORT: String(ord), PAYMENTS_URL: `http://127.0.0.1:${pay}` })];
  try {
    await waitFor(`http://127.0.0.1:${pay}/`); await waitFor(`http://127.0.0.1:${ord}/`);
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`http://127.0.0.1:${ord}/checkout`, { method: "POST" });
      assert.equal((await res.json()).payment.status, "paid");
    }
  } finally {
    await stopAll(procs);
  }
  const files = fs.readdirSync(runs).filter((f) => f.endsWith(".json"));
  const raw = files.map((f) => fs.readFileSync(path.join(runs, f), "utf8")).join("\n");
  const seen = files.map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8"))).map((d) => `${d.service} ${d.request.method} ${d.request.path}`).sort();
  assert.deepEqual(seen, ["orders GET /", "orders POST /checkout", "orders POST /checkout", "payments GET /", "payments POST /charge", "payments POST /charge"],
    "one recording per request, the readiness checks (GET /) included");
  assert.doesNotMatch(raw, /s3cr3t-value|UNTANGLE_TEST_SECRET/, "environment variables never reach a recording");
  const lines = writeStitched(runs);
  assert.match(lines.at(-1), /^4 API hits\./);
  const checkout = fs.readdirSync(runs).filter((f) => /^\d{3}-POST-checkout\.mmd$/.test(f));
  assert.equal(checkout.length, 2);
  const src = fs.readFileSync(path.join(runs, checkout[0]), "utf8");
  assert.match(src, /^%% Recorded by Untangle across 2 services \(orders, payments\)/);
  assert.match(src, /orders__PaymentsClient->>payments: POST \/charge\n\s+payments->>payments__Handler: do_POST\(\)\n\s+payments__Handler->>payments__ChargeService: charge\(amount=240\)/);
  assert.match(src, /app\(environ=‹WSGI request›/, "the WSGI environ is never shown");
  assert.match(src, /%% code: \d+ orders\/app\.py:30 with urllib\.request\.urlopen\(req\) as resp:/);
  assert.match(src, /%% code: \d+ payments\/app\.py:36 result = charges\.charge/);
  // bodies: the payments service is http.server, the orders service a WSGI app
  const docs = files.map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  const charge = docs.find((d) => d.service === "payments" && d.request.path === "/charge");
  assert.equal(charge.request.status, 200);
  assert.match(charge.request.requestBody, /"amount": 240/);
  assert.match(charge.request.responseBody, /"status": "paid"/);
  const placed = docs.find((d) => d.service === "orders" && d.request.path === "/checkout");
  assert.equal(placed.request.status, 200);
  assert.match(placed.request.responseBody, /"payment": \{"status": "paid"/);
  assert.ok(docs.filter((d) => d.service === "orders" && d.request.path === "/checkout").some((o) => o.hops[0].responseBody === charge.request.responseBody),
    "what payments answered is what orders got back");
});

/* FastAPI: asyncio, httpx, asyncio.gather and a sync endpoint in the thread pool. Needs fastapi, uvicorn and httpx
   in the Python used (CI installs them; locally: pip install fastapi uvicorn httpx, or set UNTANGLE_TEST_PYTHON). */
const py = process.env.UNTANGLE_TEST_PYTHON || PY3;
const hdrOf = (list, name) => ((list || []).find((p) => p[0].toLowerCase() === name) || [])[1];
const hasFastapi = spawnSync(py, ["-c", "import fastapi, uvicorn, httpx"]).status === 0;
test("FastAPI: five concurrent checkouts stay separate, each linked to its own payment", { skip: !hasFastapi && "fastapi, uvicorn and httpx aren't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-fastapi-"));
  const pay = freePort(), shop = pay + 1;
  const start = (svc, port, env = {}) => spawn(py, [path.join(root, "bin/flowtrace.py"), "--requests", "--runs", runs, "--service", svc,
    "-m", "uvicorn", "app:app", "--port", String(port), "--log-level", "warning"],
    { cwd: path.join(root, "examples/fastapi", svc), env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  const procs = [start("payments", pay), start("shop", shop, { PAYMENTS_URL: `http://127.0.0.1:${pay}` })];
  try {
    await waitFor(`http://127.0.0.1:${pay}/docs`); await waitFor(`http://127.0.0.1:${shop}/docs`);
    const amounts = [101, 202, 303, 404, 505];
    const results = await Promise.all(amounts.map((a) => fetch(`http://127.0.0.1:${shop}/checkout?amount=${a}`, { method: "POST" }).then((r) => r.json())));
    assert.deepEqual(results.map((r) => r.payment.amount), amounts.map((a) => a * 2));
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${shop}/menu`)).json(), { items: ["tea", "milk"] });
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${shop}/health`)).json(), { ok: true });
  } finally {
    await stopAll(procs);
  }
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  const checkouts = docs.filter((d) => d.service === "shop" && d.request.path.startsWith("/checkout"));
  const charges = new Map(docs.filter((d) => d.service === "payments" && d.request.path === "/charge").map((d) => [d.parentSpan, d]));
  assert.equal(checkouts.length, 5);
  for (const d of checkouts) {
    const amount = Number(d.request.path.split("=")[1]);
    const byId = new Map(d.calls.map((c) => [c.id, c]));
    const tree = d.calls.map((c) => `${c.qualname}<${c.parent ? byId.get(c.parent).qualname : "-"}`).sort();
    assert.deepEqual(tree, ["Inventory.check<checkout", "PaymentsClient.charge<checkout", "Pricing.quote<checkout", "checkout<-", "get_cart<-"],
      "only this request's calls; the gathered coroutines belong to checkout");
    assert.equal(d.calls.find((c) => c.qualname === "Pricing.quote").returns, String(amount * 2), "a coroutine's result, not the None of its pauses");
    assert.equal(d.hops.length, 1);
    assert.equal(byId.get(d.hops[0].caller).qualname, "PaymentsClient.charge", "the httpx call is attributed to the method that made it");
    const charge = charges.get(d.hops[0].span);
    assert.ok(charge, "the payments recording continues this request's trace");
    assert.equal(charge.trace, d.trace);
    assert.equal(charge.calls.find((c) => c.qualname === "CardNetwork.authorize").args[0][1], String(amount * 2), "and is the one that charged this amount");
    // bodies, each request's own though five ran at once: the call out, and both ends of each request
    assert.equal(d.hops[0].requestBody, `{"amount": ${amount * 2}}`);
    assert.equal(charge.request.requestBody, `{"amount": ${amount * 2}}`);
    assert.equal(charge.request.status, 200);
    assert.equal(d.hops[0].responseBody, charge.request.responseBody);
    assert.equal(d.request.status, 200);
    assert.equal(JSON.parse(d.request.responseBody).payment.amount, amount * 2);
    const hdr = (list, name) => ((list || []).find((p) => p[0].toLowerCase() === name) || [])[1];
    assert.equal(hdr(charge.request.requestHeaders, "traceparent"), `00-${d.trace}-${d.hops[0].span}-01`, "the headers the request came with");
    assert.equal(hdr(charge.request.responseHeaders, "content-type"), "application/json");
    assert.equal(hdr(d.hops[0].responseHeaders, "content-length"), hdr(charge.request.responseHeaders, "content-length"));
    assert.match(hdr(d.hops[0].requestHeaders, "user-agent"), /python-httpx/);
  }
  const menu = docs.find((d) => d.request.path === "/menu");
  assert.deepEqual(menu.calls.map((c) => c.qualname), ["menu"], "a sync endpoint, run in FastAPI's thread pool, is recorded");
  assert.ok(!docs.some((d) => d.request.path === "/health"), "health checks aren't recorded");
  writeStitched(runs);
  const one = fs.readFileSync(path.join(runs, fs.readdirSync(runs).find((f) => /POST-checkout/.test(f) && f.endsWith(".mmd"))), "utf8");
  assert.match(one, /shop__PaymentsClient->>payments: POST \/charge\n\s+payments->>payments__app: charge\(body=Charge\(amount=\d+\)\)\n\s+payments__app->>payments__FraudCheck: score/);
});

/* ---- Kafka ----
   No broker here: test/kafka-standins holds stand-ins for aiokafka, kafka-python and confluent_kafka with the same
   classes, method signatures and record fields, passing messages (with headers) between processes through a file.
   The recorder patches them exactly as it patches the real clients. The last test checks the stand-ins still match
   the real libraries, when those are installed (CI installs them). */
const standins = path.join(root, "test/kafka-standins");
const runPy = (python, args, opts) => spawn(python, [path.join(root, "bin/flowtrace.py"), ...args], { stdio: ["ignore", "ignore", "pipe"], ...opts });
const waitForFiles = async (dir, test, n) => { for (let i = 0; i < 150; i++) { if (fs.readdirSync(dir).filter(test).length >= n) return; await new Promise((r) => setTimeout(r, 100)); } throw new Error("recordings didn't appear"); };

test("Kafka (kafka-python): a published message is followed into the consumer that processed it", { skip: !python && "python3 isn't installed", timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-kafka-"));
  const runs = path.join(dir, "runs");
  for (const svc of ["producer", "audit"]) fs.mkdirSync(path.join(dir, svc));
  fs.writeFileSync(path.join(dir, "producer/send.py"), `from kafka import KafkaProducer
producer = KafkaProducer(bootstrap_servers="localhost:9092")

def publish(event_id):
    producer.send("events", b"payload-%d" % event_id, key=b"%d" % event_id, headers=[("source", b"cli"), ("api_token", b"t0k")])

for i in (1, 2):
    publish(i)
`);
  fs.writeFileSync(path.join(dir, "audit/consume.py"), `from kafka import KafkaConsumer

class AuditLog:
    def write(self, key):
        return "logged " + key

def handle(msg):
    return AuditLog().write(msg.key.decode())

for msg in KafkaConsumer("events", group_id="audit"):
    handle(msg)
`);
  const env = { ...process.env, PYTHONPATH: standins, UNTANGLE_TEST_BROKER: path.join(dir, "broker.jsonl") };
  const consumer = runPy(PY3, ["--requests", "--runs", runs, "--service", "audit", "consume.py"], { cwd: path.join(dir, "audit"), env });
  const producer = runPy(PY3, ["--out", path.join(dir, "run.json"), "--runs", runs, "--service", "producer", "send.py"], { cwd: path.join(dir, "producer"), env });
  await new Promise((r) => producer.on("exit", r));
  try { await waitForFiles(runs, (f) => f.includes("-audit-"), 1); await new Promise((r) => setTimeout(r, 300)); }
  finally { await stopAll([consumer]); } // Ctrl+C ends the second message's recording too
  const audit = fs.readdirSync(runs).filter((f) => f.includes("-audit-")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  assert.equal(audit.length, 2, "one recording per message");
  assert.deepEqual(audit.map((d) => [d.request.method, d.request.path, d.messaging.group, d.messaging.key]).sort(), [["CONSUME", "events", "audit", "1"], ["CONSUME", "events", "audit", "2"]]);
  for (const d of audit) assert.deepEqual(d.calls.map((c) => c.qualname), ["handle", "AuditLog.write"]);
  // the payload and headers, as sent and as received; a secret-looking header's value hidden
  const sent = JSON.parse(fs.readFileSync(path.join(dir, "run.json"), "utf8")).hops;
  assert.deepEqual(sent.map((h) => [h.payload, h.headers.filter(([k]) => k !== "traceparent")]), [1, 2].map((i) => [`payload-${i}`, [["source", "cli"], ["api_token", "<hidden>"]]]));
  assert.ok(sent.every((h) => h.headers.some(([k, v]) => k === "traceparent" && v.includes(h.span))));
  for (const d of audit) {
    assert.equal(d.messaging.payload, `payload-${d.messaging.key}`);
    assert.deepEqual(d.messaging.headers.filter(([k]) => k !== "traceparent"), [["source", "cli"], ["api_token", "<hidden>"]]);
  }
  const [r] = stitchRecordings(fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8"))));
  assert.match(r.source, /producer__send_py-\)events__Kafka_topic_: publish key=1\n[\s\S]* +events__Kafka_topic_-\)audit: consume \(group audit\)( · [\d.]+ m?s later)?\n\s+audit->>audit__consume_py: handle\(msg=/,
    "the script publishes (it's the start of the trace), the topic delivers, and the consumer's code follows");
  assert.match(r.source, /%% code: \d+ producer\/send\.py:5 producer\.send\("events"/, "the publish points at the line that sent it");
});

/* Streaming responses from FastAPI: each kept as it was sent, with how many parts and how soon the first went
   out; server-sent events as a list; gzip undone; a client that stops reading noted. */
test("FastAPI streaming: generators, server-sent events, gzip, and a client that goes away", { skip: !hasFastapi && "fastapi, uvicorn and httpx aren't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-asgi-stream-"));
  const port = freePort();
  const server = runPy(py, ["--requests", "--runs", runs, "--service", "streams", "stream.py", String(port)], { cwd: path.join(root, "test/asgi"), stdio: ["ignore", "pipe", "pipe"] });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitForLine(server, "listening");
    for (let i = 0; i < 50; i++) { try { await fetch(base + "/sync"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    assert.equal(await (await fetch(base + "/async", { headers: { "Accept-Encoding": "identity" } })).text(), "line 0\nline 1\nline 2\n");
    assert.equal(await (await fetch(base + "/sync", { headers: { "Accept-Encoding": "gzip" } })).text(), "line 0\nline 1\nline 2\n", "gzip, undone by fetch");
    assert.match(await (await fetch(base + "/sse")).text(), /data: \[DONE\]/);
    await new Promise((resolve, reject) => { // read two parts, then hang up (fetch's abort can leave the connection open)
      let n = 0;
      http.get(base + "/forever", (res) => res.on("data", () => { if (++n === 2) { res.destroy(); resolve(); } })).on("error", reject);
    });
    await waitForFiles(runs, (f) => f.endsWith(".json"), 5);
  } finally { await stopAll([server]); }
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  const by = (p) => docs.filter((d) => d.request.path === p).map((d) => d.request);
  const a = by("/async")[0]; // not gzipped: gzip may merge parts, and the parts counted are those sent
  assert.equal(a.responseBody, "line 0\nline 1\nline 2\n");
  assert.equal(a.responseParts, 3, "three parts");
  assert.ok(a.firstPartMs > 0 && a.firstPartMs < 5000);
  assert.equal(a.disconnected, undefined, "a stream that ended isn't a client going away");
  assert.equal(docs.find((d) => d.request.path === "/async").calls.filter((c) => c.name === "line").length, 3, "the generator's calls are part of the request");
  const gz = by("/sync").find((q) => hdrOf(q.responseHeaders, "content-encoding") === "gzip");
  assert.equal(gz.responseBody, "line 0\nline 1\nline 2\n", "a gzipped stream is undone");
  assert.equal(by("/sse")[0].responseBody, '[{"n": 0, "token": "<hidden>"}, {"n": 1, "token": "<hidden>"}, {"event": "done", "data": "[DONE]"}] (3 events)', "server-sent events as a list, secrets hidden");
  const sse = by("/sse")[0];
  assert.deepEqual(sse.events.map((e) => e.m), ['{"n": 0, "token": "<hidden>"}', '{"n": 1, "token": "<hidden>"}', '{"event": "done", "data": "[DONE]"}'], "and each as it went out");
  assert.ok(sse.eventCount === 3 && sse.events.every((e, i) => e.t > 0 && (i === 0 || e.t >= sse.events[i - 1].t)), "with when");
  const sseHit = stitchRecordings(docs.filter((d) => d.request.path === "/sse"))[0].source;
  assert.match(sseHit, /--\)Client: event \{"n": 0, "token": "‹hidden›"\}[\s\S]*--\)Client: event \{"event": "done"[\s\S]*streams-->>Client: reply 200, event stream · 3 events · /, "drawn among the code that sent them");
  const f = by("/forever")[0];
  assert.equal(f.disconnected, true, "the client went away");
  assert.ok(f.responseParts >= 2);
  const [r] = stitchRecordings(docs.filter((d) => d.request.path === "/forever"));
  assert.match(r.source, /streams-->>Client: reply 200, streamed in \d+ parts · [\d.]+ (ms|s) · client went away/);
  assert.match(r.source, /%% sql: 0 .*"np":\d+.*"dc":true/);
});

/* WebSockets with FastAPI: each connection is a recording with its messages both ways (secrets hidden), the
   handshake, and how it closed; in the diagram the messages sit among the code they led to. */
const hasWs = hasFastapi && spawnSync(py, ["-c", "import websockets"]).status === 0;
test("FastAPI WebSockets: messages both ways, how each connection closed, and a refused one", { skip: !hasWs && "fastapi, uvicorn and websockets aren't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-ws-"));
  const port = freePort();
  const server = runPy(py, ["--requests", "--runs", runs, "--service", "chat", "ws.py", String(port)], { cwd: path.join(root, "test/asgi"), stdio: ["ignore", "pipe", "pipe"] });
  // Node's WebSocket doesn't always report a connection that was refused, so each conversation has a time limit
  const talk = (p, msgs, closeAfter) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${p}`), got = [];
    const timer = setTimeout(() => { resolve({ got, code: "timeout" }); try { ws.close(); } catch {} }, 5000);
    ws.onopen = () => msgs.forEach((m) => ws.send(JSON.stringify(m)));
    ws.onmessage = (e) => { got.push(JSON.parse(e.data)); if (got.length === closeAfter) ws.close(1000); };
    ws.onclose = (e) => { clearTimeout(timer); resolve({ got, code: e.code }); };
    ws.onerror = () => {};
  });
  try {
    await waitForLine(server, "listening");
    await waitFor(`http://127.0.0.1:${port}/docs`);
    const first = await talk("/ws/lobby", [{ op: "join", password: "pw" }, { op: "say", text: "hi" }], 2);
    assert.deepEqual(first.got.map((m) => m.echo.op), ["join", "say"], "the app works as before");
    const second = await talk("/ws/lobby", [{ op: "say", text: "x" }, { op: "bye" }]);
    assert.equal(second.code, 4000);
    await talk("/closed", []);
    await waitForFiles(runs, (f) => f.endsWith(".json"), 3);
  } finally { await stopAll([server]); }
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  const lobby = docs.filter((d) => d.request.path === "/ws/lobby").sort((a, b) => a.startedAt - b.startedAt);
  const q = lobby[0].request;
  assert.equal(q.method, "WS");
  assert.equal(q.status, 101);
  assert.deepEqual(q.messages.map((m) => [m.d, m.m]), [
    ["in", '{"op": "join", "password": "<hidden>"}'], ["out", '{"echo": {"op": "join", "password": "<hidden>"}, "token": "<hidden>"}'],
    ["in", '{"op": "say", "text": "hi"}'], ["out", '{"echo": {"op": "say", "text": "hi"}, "token": "<hidden>"}']], "messages both ways, in order, secrets hidden");
  assert.equal(q.messageCount, 4);
  assert.deepEqual(q.close, { code: 1000, by: "client" });
  assert.ok(q.requestHeaders.some(([k]) => k.toLowerCase() === "sec-websocket-version"), "the handshake headers");
  assert.deepEqual(lobby[1].request.close, { code: 4000, by: "server", reason: "bye now" });
  const refused = docs.find((d) => d.request.path === "/closed").request;
  assert.deepEqual([refused.status, refused.close], [403, { code: 1008, by: "server" }], "closed before accepting: refused");
  assert.doesNotMatch(JSON.stringify(docs), /tok-123|"pw"/);
  const [r] = stitchRecordings([lobby[0]]);
  assert.match(r.source, /title WebSocket \/ws\/lobby/);
  assert.match(r.source, /Client-\)chat__ws_py: message \{"op": "join", "password": "‹hidden›"\}\n\s+chat__ws_py->>chat__ws_py: reply_to\(.*\n.*\n\s+chat__ws_py--\)Client: message \{"echo"/,
    "a message, the code it ran, and the answer");
  assert.match(r.source, /chat-->>Client: closed 1000 by the client · 4 messages · /);
  assert.match(r.source, /%% sql: \d+ \{"k":"ws","d":"received","m":"\{\\"op\\": \\"join\\"/);
});

const hasWsClients = hasWs && spawnSync(py, ["-c", "import aiohttp, websocket"]).status === 0;
test("WebSocket clients: websockets (asyncio, sync, legacy), aiohttp and websocket-client, joined with the server they talk to", { skip: !hasWsClients && "websockets, aiohttp and websocket-client aren't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-wsc-"));
  const port = freePort(), cwd = path.join(root, "test/asgi");
  const server = runPy(py, ["--requests", "--runs", runs, "--service", "chat", "ws.py", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let ran;
  try {
    await waitForLine(server, "listening");
    await waitFor(`http://127.0.0.1:${port}/docs`);
    ran = await runToEnd(runPy(py, ["--out", path.join(runs, "bot.json"), "--service", "bot", "ws_client.py", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] }));
    await waitForFiles(runs, (f) => f.endsWith(".json") && f !== "bot.json", 7); // six connections and /docs
  } finally { await stopAll([server]); }
  assert.equal(ran.code, 0, "the client program works as before");
  const bot = JSON.parse(fs.readFileSync(path.join(runs, "bot.json"), "utf8"));
  const hops = Object.fromEntries(bot.hops.filter((h) => h.kind === "ws").map((h) => [h.path, h]));
  assert.deepEqual(Object.keys(hops), ["/ws/asyncio", "/ws/sync", "/ws/legacy", "/ws/aiohttp", "/ws/wsclient", "/closed"]);
  const a = hops["/ws/asyncio"];
  assert.deepEqual([a.method, a.scheme, a.status, a.messageCount], ["WS", "ws", 101, 3]);
  assert.deepEqual(a.messages.map((m) => [m.d, m.m]), [["out", '{"op": "join", "password": "<hidden>"}'],
    ["in", '{"echo": {"op": "join", "password": "<hidden>"}, "token": "<hidden>"}'], ["out", '{"op": "bye"}']], "both ways, in order, secrets hidden");
  assert.ok(a.end > a.at + a.connectMs, "the hop lasts until the connection closed");
  const closes = Object.fromEntries(Object.entries(hops).map(([p, h]) => [p, h.close]));
  assert.deepEqual(closes, { "/ws/asyncio": { code: 4000, by: "server", reason: "bye now" }, "/ws/sync": { code: 1000, by: "client" },
    "/ws/legacy": { code: 1001, by: "client", reason: "going away" }, "/ws/aiohttp": { code: 4000, by: "server", reason: "bye now" },
    "/ws/wsclient": { code: 1000, by: "client" }, "/closed": undefined }, "who closed each, with which code");
  assert.deepEqual(["/ws/sync", "/ws/legacy", "/ws/aiohttp", "/ws/wsclient"].map((p) => hops[p].messages.map((m) => m.d).join(" ")), ["out in", "out in", "out in out", "out in"]);
  assert.deepEqual([hops["/closed"].status, /403/.test(hops["/closed"].error)], [403, true], "a refused handshake");
  assert.deepEqual(hops["/ws/wsclient"].requestHeaders.find(([k]) => k === "X-Api-Key"), ["X-Api-Key", "<hidden>"]);
  // every connection carried the trace: the server's recording of it continues the client's
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json") && f !== "bot.json").map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  for (const [p, h] of Object.entries(hops)) assert.ok(docs.some((d) => d.request.path === p && d.parentSpan === h.span && d.trace === bot.trace), `${p} joined the trace`);
  assert.doesNotMatch(JSON.stringify([bot, docs]), /tok-123|"pw"|k-999/);
  // the client's recording alone: the server is an outside host
  const alone = codeFlowToMermaid(bot).source;
  assert.match(alone, new RegExp(String.raw`ws_client_py->>(_127_0_0_1_${port}): WebSocket /ws/asyncio\n\s+\1-->>ws_client_py: connected · .*\n\s+ws_client_py-\)\1: message \{"op": "join", "password": "‹hidden›"\}\n\s+\1--\)ws_client_py: message \{"echo".*\n\s+ws_client_py->>ws_client_py: handle\(`),
    "connect, the messages among the code that sent and handled them");
  assert.match(alone, /--\)ws_client_py: closed 4000: bye now · 3 messages · /);
  assert.match(alone, /ws_client_py-\)_127_0_0_1_\d+: close 1001: going away · 2 messages/);
  assert.match(alone, /--xws_client_py: failed: InvalidStatus: server rejected WebSocket connection: HTTP 403/);
  // joined with the server: its code inside the connection, the messages between the two
  const [r, ...more] = stitchRecordings([bot, ...docs.filter((d) => d.request.method === "WS")]);
  assert.equal(more.length, 0, "one diagram");
  assert.match(r.source, /bot__ws_client_py->>chat: WebSocket \/ws\/asyncio\n\s+chat->>chat__ws_py: chat\(websocket=‹WebSocket›, room='asyncio'\)\n\s+bot__ws_client_py-\)chat__ws_py: message \{"op": "join"/);
  assert.match(r.source, /chat__ws_py--\)bot__ws_client_py: message \{"echo"/);
  assert.match(r.source, /chat-->>bot__ws_client_py: closed 4000 by the server: bye now · 3 messages/);
  assert.doesNotMatch(r.source, /actor Client/, "nobody else connected");
});

const hasSseClients = hasFastapi && spawnSync(py, ["-c", "import aiohttp, requests, httpx_sse, sseclient"]).status === 0;
test("Server-sent event clients: httpx, httpx-sse, requests, sseclient and aiohttp, each event as it was read, and who ended the stream", { skip: !hasSseClients && "aiohttp, requests, httpx-sse and sseclient-py aren't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-sse-"));
  const port = freePort(), cwd = path.join(root, "test/asgi");
  const server = runPy(py, ["--requests", "--runs", runs, "--service", "feed", "sse.py", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let ran;
  try {
    await waitForLine(server, "listening");
    await waitFor(`http://127.0.0.1:${port}/docs`);
    ran = await runToEnd(runPy(py, ["--out", path.join(runs, "reader.json"), "--service", "reader", "sse_client.py", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] }));
    await waitForFiles(runs, (f) => f.endsWith(".json") && f !== "reader.json", 8); // seven streams and /docs
  } finally { await stopAll([server]); }
  assert.equal(ran.code, 0, "the client program works as before");
  const reader = JSON.parse(fs.readFileSync(path.join(runs, "reader.json"), "utf8"));
  const hops = reader.hops.filter((h) => Array.isArray(h.events));
  assert.deepEqual(hops.map((h) => `${h.callLine} ${h.path} ${h.eventCount} ${h.ended}`), [
    "21 /sse 3 server", "28 /sse/ticks 3 client", "36 /sse 3 server", "42 /sse 3 server", "49 /sse/ticks 2 client", "59 /sse 3 server", "63 /sse/ticks 1 client"],
    "every client: how many events it read, and whether the server ended the stream or the program stopped reading");
  for (const h of hops.filter((x) => x.path === "/sse")) {
    assert.deepEqual(h.events.map((e) => e.m), ['{"n": 0, "token": "<hidden>"}', '{"n": 1, "token": "<hidden>"}', '{"event": "done", "data": "[DONE]"}'], `line ${h.callLine}`);
    assert.ok(h.events[1].t - h.events[0].t >= 5, "each when it was read (the server waits 30 ms between them)");
    assert.ok(h.headersMs < h.end - h.at && h.end >= h.events[2].t, "the call lasts until the stream ended");
  }
  assert.deepEqual(hops[1].events.map((e) => e.m), [0, 1, 2].map((n) => `{"id": "${n}", "event": "tick", "data": {"n": ${n}}}`));
  // the server's recordings continue the client's trace; those it streamed to a client that stopped say so
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json") && f !== "reader.json").map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  for (const h of hops) assert.ok(docs.some((d) => d.parentSpan === h.span && d.trace === reader.trace && d.request.path === h.path), `${h.path} at line ${h.callLine} joined the trace`);
  assert.equal(docs.filter((d) => d.request.path === "/sse/ticks" && d.request.disconnected).length, 3);
  assert.doesNotMatch(JSON.stringify([reader, docs]), /t-777/, "the token in every event, and in the arguments of the code that handled it, is hidden");
  // alone: events from the host, among the code that read them, then how the stream ended
  const alone = codeFlowToMermaid(reader).source;
  assert.match(alone, new RegExp(String.raw`sse_client_py->>(_127_0_0_1_${port}): GET /sse\n\s+\1-->>sse_client_py: reply 200, event stream · .*\n\s+\1--\)sse_client_py: event \{"n": 0, "token": "‹hidden›"\}\n\s+sse_client_py->>sse_client_py: handle\(data='\{"n": 0, "token": "‹hidden›"\}'\)`));
  assert.match(alone, /--\)sse_client_py: stream ended · 3 events · /);
  assert.match(alone, /sse_client_py-\)_127_0_0_1_\d+: stopped reading · 2 events · /);
  // joined: the service's code inside the call, the events coming from it
  const [r] = stitchRecordings([reader, ...docs.filter((d) => d.request.path !== "/docs")]);
  assert.match(r.source, /reader__sse_client_py->>feed: GET \/sse\n\s+feed->>feed__sse_py: sse\(\)[\s\S]*?feed-->>reader__sse_client_py: reply 200, event stream · .*\n\s+feed--\)reader__sse_client_py: event \{"n": 0/);
  assert.match(r.source, /reader__sse_client_py-\)feed: stopped reading · 3 events/);
  assert.match(r.source, /%% sql: \d+ \{"k":"sse","m":"\{\\"n\\": 0, \\"token\\": \\"<hidden>\\"\}"/);
});

const hasGql = hasFastapi && spawnSync(py, ["-c", "import strawberry, gql, websockets"]).status === 0;
test("GraphQL subscriptions: Strawberry served, the gql client subscribing over both WebSocket protocols, each message read as GraphQL", { skip: !hasGql && "strawberry-graphql and gql aren't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-gql-"));
  const port = freePort(), cwd = path.join(root, "test/asgi");
  const server = runPy(py, ["--requests", "--runs", runs, "--service", "api", "gql_server.py", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let ran;
  try {
    await waitForLine(server, "listening");
    await waitFor(`http://127.0.0.1:${port}/docs`);
    ran = await runToEnd(runPy(py, ["--out", path.join(runs, "app.json"), "--service", "app", "gql_client.py", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] }));
    await waitForFiles(runs, (f) => f.endsWith(".json") && f !== "app.json", 3); // two subscriptions and /docs
  } finally { await stopAll([server]); }
  assert.equal(ran.code, 0, "the client program works as before");
  const app = JSON.parse(fs.readFileSync(path.join(runs, "app.json"), "utf8"));
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json") && f !== "app.json").map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")))
    .filter((d) => d.request.method === "WS");
  assert.deepEqual(app.hops.filter((h) => h.method === "WS").map((h) => h.protocol), ["graphql-transport-ws", "graphql-ws"], "the subprotocol each connection agreed on, client side");
  assert.deepEqual(docs.map((d) => d.request.protocol).sort(), ["graphql-transport-ws", "graphql-ws"], "and server side");
  const start = docs.find((d) => d.request.protocol === "graphql-ws").request.messages[2].m;
  assert.match(start, /"type": "start", "payload": \{"query": "subscription OnTicks\(\$count: Int!\)/);
  assert.doesNotMatch(JSON.stringify([app, docs]), /tk-555|k-31337/, "the token in each result, in the code that made it (its repr too) and the key in connection_init are hidden");
  // the labels, for each protocol
  const labels = (d) => gqlLabels(d.request.messages, d.request.protocol).map((l) => l && l.label.replace(/ \{.*/, " {…}"));
  assert.deepEqual(labels(docs.find((d) => d.request.protocol === "graphql-transport-ws")), ["connection_init", "connection_ack", "subscribe OnTicks(count: 3)",
    "next OnTicks {…}", "next OnTicks {…}", "next OnTicks {…}", "complete OnTicks", "subscribe Broken", "next Broken {…}", "errors in Broken: the feed went away", "complete Broken", "complete Broken"]);
  assert.deepEqual(labels(docs.find((d) => d.request.protocol === "graphql-ws")).slice(-5), ["data Broken {…}", "errors in Broken: the feed went away", "complete Broken", "stop Broken", "connection_terminate"]);
  // joined: the resolver's code between the messages it caused, the failing subscription in red
  const [r] = stitchRecordings([app, ...docs]);
  assert.match(r.source, /app__gql_client_py->>api: GraphQL over WebSocket \/graphql \(graphql-transport-ws\)\n\s+app__gql_client_py-\)api: connection_init\n\s+api--\)app__gql_client_py: connection_ack\n\s+app__gql_client_py-\)api: subscribe OnTicks\(count: 3\)\n\s+api->>api__gql_server_py: ticks\(count=3\)/);
  assert.match(r.source, /api__gql_server_py-->>api__gql_server_py: returns Tick\(n=0, token='‹hidden›'\)\n\s+api__gql_server_py--\)app__gql_client_py: next OnTicks \{"ticks":\{"n":0,"token":"‹hidden›"\}\}/);
  assert.match(r.source, /api__gql_server_py--\)app__gql_client_py: data OnTicks/, "the older protocol's names");
  assert.match(r.source, /rect rgba\(220,38,38,0\.08\)\n\s+api->>api__gql_server_py: broken\(\)[\s\S]*?raises ValueError: the feed went away\n\s+end\n\s+api--x?\)app__gql_client_py: errors in Broken: the feed went away/);
  assert.match(r.source, /app__gql_client_py-\)api: stop Broken\n\s+app__gql_client_py-\)api: connection_terminate\n\s+api-->>app__gql_client_py: closed 1000 by the server · 13 messages/);
  assert.match(r.source, /%% sql: \d+ \{"k":"ws",[^\n]*"g":"subscribe OnTicks\(count: 3\)"/, "the editor's box gets the label");
  // literal arguments in a document are hidden like values, and a repr's name=value pairs too
  const unit = spawnSync(py, ["-c", String.raw`import sys; sys.path.insert(0, "bin"); import flowtrace as f
print(f.hide_secrets({"query": 'mutation { login(user: "ann", password: "pw1") { token } }'})["query"])
class C:
    def __repr__(self): return "C(n=1, token='x')"
print(f.SafeRepr().repr(C()))`], { cwd: root, encoding: "utf8" });
  assert.equal(unit.stdout.replace(/\r\n/g, "\n"), 'mutation { login(user: "ann", password: "<hidden>") { token } }\nC(n=1, token=\'<hidden>\')\n', unit.stderr);
});

const hasGqlSse = hasFastapi && spawnSync(py, ["-c", "import ariadne.contrib.sse, requests, httpx_sse, sseclient"]).status === 0;
test("GraphQL subscriptions over server-sent events: Ariadne served, read with httpx-sse and sseclient, each event read as GraphQL on both sides", { skip: !hasGqlSse && "ariadne, httpx-sse and sseclient-py aren't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-gql-sse-"));
  const port = freePort(), cwd = path.join(root, "test/asgi");
  const server = runPy(py, ["--requests", "--runs", runs, "--service", "api", "gql_sse_server.py", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let ran;
  try {
    await waitForLine(server, "listening");
    await waitFor(`http://127.0.0.1:${port}/docs`);
    ran = await runToEnd(runPy(py, ["--out", path.join(runs, "app.json"), "--service", "app", "gql_sse_client.py", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] }));
    await waitForFiles(runs, (f) => f.endsWith(".json") && f !== "app.json", 4); // three subscriptions and /docs
  } finally { await stopAll([server]); }
  assert.equal(ran.code, 0, "the client program works as before");
  const app = JSON.parse(fs.readFileSync(path.join(runs, "app.json"), "utf8"));
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json") && f !== "app.json").map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")))
    .filter((d) => d.request.path === "/graphql/");
  assert.doesNotMatch(JSON.stringify([app, docs]), /tk-808|k-4242/, "the token in each result and the key in the Authorization header are hidden");
  // the server keeps each event as it sent it, with when
  const served = (name) => docs.find((d) => d.request.requestBody.includes(name)).request;
  assert.deepEqual(docs.map((d) => d.request.eventCount).sort(), [2, 3, 4]);
  const ticks = served("OnTicks");
  assert.deepEqual(ticks.events.map((e) => JSON.parse(e.m).event), ["next", "next", "next", "complete"]);
  assert.ok(ticks.events[1].t - ticks.events[0].t >= 5, "each when it went out (the resolver waits 30 ms between ticks)");
  assert.equal(served("forever").disconnected, true, "the client stopped reading the endless one");
  // labels, for the client's events and the server's
  for (const h of app.hops) assert.ok(gqlSse(h.requestBody, h.events, h.path), `line ${h.callLine} is GraphQL`);
  assert.deepEqual(gqlSse(served("Broken").requestBody, served("Broken").events).labels.map((l) => l.label + (l.error ? " (error)" : "")),
    ['next Broken {"broken":1}', "errors in Broken: the feed went away (error)", "complete Broken"]);
  // joined: the client's call is the subscription; its events among the code that read them; no second client
  const [r] = stitchRecordings([app, ...docs]);
  assert.match(r.source, /app__gql_sse_client_py->>api: GraphQL over SSE \/graphql\/: subscribe OnTicks\(count: 3\)\n\s+api->>api__gql_sse_server_py: ticks\(/);
  assert.match(r.source, /api--\)app__gql_sse_client_py: next OnTicks \{"ticks":\{"n":0,"token":"‹hidden›"\}\}\n\s+app__gql_sse_client_py->>app__gql_sse_client_py: handle\(/);
  assert.match(r.source, /api--\)app__gql_sse_client_py: complete OnTicks\n\s+api--\)app__gql_sse_client_py: stream ended · 4 events/);
  assert.match(r.source, /api--\)app__gql_sse_client_py: errors in Broken: the feed went away/);
  assert.match(r.source, /GraphQL over SSE \/graphql\/: subscription \{ forever \}[\s\S]*app__gql_sse_client_py-\)api: stopped reading · 2 events/);
  assert.doesNotMatch(r.source, /actor Client/, "the server's events aren't drawn twice");
  assert.match(r.source, /%% sql: \d+ \{"k":"sse",[^\n]*"g":"next OnTicks/, "the editor's box gets the label");
  // the server alone (a browser subscribed): each event goes out right after the code that made it
  const alone = stitchRecordings(docs).map((x) => x.source).join("\n");
  assert.match(alone, /title GraphQL over SSE \/graphql\/: subscribe OnTicks\(count: 3\)/);
  assert.match(alone, /returns \{'n': 0, 'token': '‹hidden›'\}\n\s+api__gql_sse_server_py--\)Client: next OnTicks \{"ticks":\{"n":0/);
  assert.match(alone, /api--\)Client: complete OnTicks\n\s+api-->>Client: reply 200, event stream · 4 events · /);
  assert.match(alone, /api-->>Client: reply 200, event stream · 2 events · .* · client went away/);
  assert.match(alone, /rect rgba\(220,38,38,0\.08\)\n\s+api->>api__gql_sse_server_py: broken\(/);
  // other shapes: a GET with ?query=, and servers that send bare results
  const get = gqlSse(null, [{ m: '{"data": {"ticks": {"n": 0}}}' }, { m: '{"errors": [{"message": "no"}]}' }], "/graphql?query=subscription%20S%20%7B%20ticks%20%7B%20n%20%7D%20%7D");
  assert.equal(get.op, "subscribe S");
  assert.deepEqual(get.labels.map((l) => l.label), ['next S {"ticks":{"n":0}}', "errors in S: no"]);
  assert.equal(gqlSse('{"n": 1}', [{ m: "{}" }]), null, "not GraphQL");
});

test("GraphQL multipart subscriptions: Strawberry served, read with httpx, aiohttp and requests, each part as it arrived, read as GraphQL", { skip: !hasGql && "strawberry-graphql and gql aren't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-gql-multipart-"));
  const port = freePort(), cwd = path.join(root, "test/asgi");
  const server = runPy(py, ["--requests", "--runs", runs, "--service", "api", "gql_server.py", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let ran;
  try {
    await waitForLine(server, "listening");
    await waitFor(`http://127.0.0.1:${port}/docs`);
    ran = await runToEnd(runPy(py, ["--out", path.join(runs, "app.json"), "--service", "app", "gql_multipart_client.py", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] }));
    await waitForFiles(runs, (f) => f.endsWith(".json") && f !== "app.json", 4); // three subscriptions and /docs
  } finally { await stopAll([server]); }
  assert.equal(ran.code, 0, "the client program works as before");
  const app = JSON.parse(fs.readFileSync(path.join(runs, "app.json"), "utf8"));
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json") && f !== "app.json").map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")))
    .filter((d) => d.request.path === "/graphql");
  assert.doesNotMatch(JSON.stringify([app, docs]), /tk-555|k-6060/, "the token in each part (and in the bytes the client's code handled) and the key in the Authorization header are hidden");
  assert.deepEqual(app.hops.map((h) => `${h.callLine} ${h.multipart} ${h.eventCount} ${h.ended}`), ["30 true 3 server", "40 true 2 server", "49 true 2 client"],
    "httpx, aiohttp, requests: each part (heartbeats left out), and who ended the stream");
  assert.deepEqual(app.hops[0].events.map((e) => JSON.parse(e.m).payload.data.ticks.n), [0, 1, 2]);
  const served = (name) => docs.find((d) => d.request.requestBody.includes(name)).request;
  assert.deepEqual(["OnTicks", "Broken", "Forever"].map((n) => `${served(n).multipart} ${served(n).eventCount}`), ["true 3", "true 2", `true ${served("Forever").eventCount}`]);
  assert.ok(served("OnTicks").events[1].t - served("OnTicks").events[0].t >= 5, "each when it went out");
  assert.equal(served("Forever").disconnected, true);
  assert.deepEqual(gqlSse(served("Broken").requestBody, served("Broken").events).labels.map((l) => l.label + (l.error ? " (error)" : "")),
    ['next Broken {"broken":1}', "errors in Broken: the feed went away (error)"]);
  // joined: each part arrives before the client's code that handled it
  const [r] = stitchRecordings([app, ...docs]);
  assert.match(r.source, /app__gql_multipart_client_py->>api: GraphQL over multipart \/graphql: subscribe OnTicks\(count: 3\)\n\s+api->>api__gql_server_py: ticks\(count=3\)/);
  assert.match(r.source, /api-->>app__gql_multipart_client_py: reply 200, multipart stream · /);
  assert.match(r.source, /api--\)app__gql_multipart_client_py: next OnTicks \{"ticks":\{"n":0,"token":"‹hidden›"\}\}\n\s+app__gql_multipart_client_py->>app__gql_multipart_client_py: results\(buffer=b'', chunk=b'\\r\\nContent-Type\.\.\."\}\}\}\}\\r\\n--graphql'\)\n\s+[^\n]*returns \(\[b'\{"payload":\{"dat\.\.\.en":"‹hidden›"\}\}\}\}'\]/);
  assert.match(r.source, /api--\)app__gql_multipart_client_py: stream ended · 3 parts · /);
  assert.match(r.source, /api--\)app__gql_multipart_client_py: errors in Broken: the feed went away/);
  assert.match(r.source, /app__gql_multipart_client_py-\)api: stopped reading · 2 parts · /);
  assert.doesNotMatch(r.source, /actor Client/);
  assert.match(r.source, /%% sql: \d+ \{"k":"sse",[^\n]*"g":"next OnTicks[^\n]*"mp":true\}/, "the editor's box gets the label");
  // the server alone (a browser subscribed): each part goes out right after the code that made it
  const alone = stitchRecordings(docs).map((x) => x.source).join("\n");
  assert.match(alone, /title GraphQL over multipart \/graphql: subscribe OnTicks\(count: 3\)/);
  assert.match(alone, /returns Tick\(n=0, token='‹hidden›'\)\n\s+api__gql_server_py--\)Client: next OnTicks \{"ticks":\{"n":0/);
  assert.match(alone, /api-->>Client: reply 200, multipart stream · 3 parts · /);
  assert.match(alone, /reply 200, multipart stream · \d+ parts? · .* · client went away/);
  // @defer's incremental delivery, a transport error, and the other shapes
  const shapes = gqlSse('{"query": "query Q { a ... @defer { b } }"}', [{ m: '{"data": {"a": 1}, "hasNext": true}' }, { m: '{"incremental": [{"data": {"b": 2}, "path": []}], "hasNext": false}' }, { m: '{"payload": null, "errors": [{"message": "upstream down"}]}' }, { m: '{"hasNext": false}' }]);
  assert.deepEqual(shapes.labels.map((l) => l.label + (l.error ? " (error)" : "")), ['next Q {"a":1}', 'incremental Q [{"b":2}]', "error in Q: upstream down (error)", "complete Q"]);
  const unit = spawnSync(py, ["-c", String.raw`import sys, json; sys.path.insert(0, "bin"); import flowtrace as f
class R:
    done = False
    def since(self, t): return 1.0
hop = {"at": 0}; tap = f.EventTap((R(), hop), 'multipart/mixed; boundary="-"')
for chunk in (b'---\r\ncontent-type: application/json\r\n\r\n{"data":{"a":1},"hasNext":true}\r\n---', b'\r\ncontent-type: application/json\r\n\r\n{}\r\n---\r\ncontent-type: application/json\r\n\r\n{"incremental":[{"data":{"token":"s"}}],"hasNext":false}\r\n---', b'--\r\n'):
    tap.add(chunk)
print(json.dumps([hop["eventCount"], hop["multipart"], [e["m"] for e in hop["events"]]]))
print(f.hide_in_text('{"x":{"token":"s"},"credentials":{"user":"u","p":[1,"}"]},"n":1}'))
print(f._var_repr.repr(b'{"payload":{"token":"s"}}'), f._var_repr.repr(bytearray(b"a=1&password=s")))`], { cwd: root, encoding: "utf8" });
  assert.equal(unit.stdout.replace(/\r\n/g, "\n"), '[2, true, ["{\\"data\\": {\\"a\\": 1}, \\"hasNext\\": true}", "{\\"incremental\\": [{\\"data\\": {\\"token\\": \\"<hidden>\\"}}], \\"hasNext\\": false}"]]\n'
    + '{"x":{"token":"<hidden>"},"credentials":"<hidden>","n":1}\n'
    + "b'{\"payload\":{\"token\":\"<hidden>\"}}' bytearray(b'a=1&password=<hidden>')\n", unit.stderr);
});

test("Kafka with FastAPI: each order reaches both consumer groups (aiokafka and confluent-kafka)", { skip: !hasFastapi && "fastapi, uvicorn and httpx aren't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-kafka-fastapi-"));
  const env = { ...process.env, PYTHONPATH: standins, UNTANGLE_TEST_BROKER: path.join(runs, "broker.jsonl") };
  const port = freePort();
  const start = (svc, args) => runPy(py, ["--requests", "--runs", runs, "--service", svc, ...args], { cwd: path.join(root, "examples/kafka", svc), env });
  const procs = [start("fulfillment", ["worker.py"]), start("notifications", ["worker.py"]),
    start("orders", ["-m", "uvicorn", "app:app", "--port", String(port), "--log-level", "warning"])];
  try {
    await waitFor(`http://127.0.0.1:${port}/docs`);
    for (const item of ["tea", "milk", "bread"]) await fetch(`http://127.0.0.1:${port}/orders?item=${item}&qty=2`, { method: "POST" });
    await waitForFiles(runs, (f) => f.includes("-fulfillment-"), 2);
    await waitForFiles(runs, (f) => f.includes("-notifications-"), 2);
  } finally { await stopAll(procs); }
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  const hits = stitchRecordings(docs).filter((r) => /POST-orders/.test(r.name));
  assert.equal(hits.length, 3);
  for (const [i, h] of hits.entries()) {
    const id = i + 1;
    assert.match(h.source, new RegExp(`orders__OrderService-\\)order_events__Kafka_topic_: publish key=${id}\\n`));
    assert.match(h.source, /order_events__Kafka_topic_-\)fulfillment: consume \(group fulfillment\)/);
    assert.match(h.source, /order_events__Kafka_topic_-\)notifications: consume \(group notifications\)/);
    assert.match(h.source, new RegExp(`fulfillment__worker_py->>fulfillment__Courier: book\\(order_id=${id},`), "each consumer handled this order, not another");
    assert.match(h.source, new RegExp(`notifications__worker_py->>notifications__Mailer: send\\(to='customer-${id}@example.com'`));
    assert.doesNotMatch(h.source, /main\(\)/, "the consumer loop, started before any message, isn't part of one");
  }
  // each order's payload, as published and as each group received it
  const items = ["tea", "milk", "bread"];
  for (const d of docs.filter((x) => x.service === "orders" && x.hops.some((h) => h.kind === "kafka"))) {
    const hop = d.hops.find((h) => h.kind === "kafka"), id = Number(hop.key);
    assert.equal(hop.payload, JSON.stringify({ id, item: items[id - 1], qty: 2 }).replace(/,/g, ", ").replace(/:/g, ": "));
    const got = docs.filter((x) => x.trace === d.trace && x.messaging);
    assert.deepEqual(got.map((x) => x.service).sort(), ["fulfillment", "notifications"]);
    for (const x of got) assert.equal(x.messaging.payload, hop.payload, "aiokafka and confluent-kafka both");
  }
  const hit = hits[0].source;
  assert.match(hit, /%% sql: \d+ \{"k":"kafka","q":"order-events","d":"sent","key":"1","h":\[\["traceparent",[^\n]*"pl":"\{\\"id\\": 1, \\"item\\": \\"tea\\"/);
  assert.match(hit, /%% sql: \d+ \{"k":"kafka","q":"order-events","d":"received","key":"1",/);
});

/* The stand-ins must keep matching the real clients, or the tests above prove nothing. */
const realPy = process.env.UNTANGLE_TEST_PYTHON || PY3;
const hasRealKafka = spawnSync(realPy, ["-c", "import aiokafka, kafka, confluent_kafka"]).status === 0;
test("the Kafka stand-ins match the real aiokafka, kafka-python and confluent-kafka", { skip: !hasRealKafka && "the real Kafka clients aren't installed", timeout: 30000 }, () => {
  const probe = `
import inspect, json, sys
def describe():
    import aiokafka, kafka, confluent_kafka
    from aiokafka.structs import ConsumerRecord as ARec
    from kafka.consumer.fetcher import ConsumerRecord as KRec
    sig = lambda f: [[p.name, str(p.kind), repr(p.default)] for p in inspect.signature(f).parameters.values()]  # names, kinds, defaults (not type hints)
    return {
        "aiokafka.send": sig(aiokafka.AIOKafkaProducer.send),
        "aiokafka.getone": sig(aiokafka.AIOKafkaConsumer.getone),
        "aiokafka.getmany": sig(aiokafka.AIOKafkaConsumer.getmany),
        "aiokafka.record": list(getattr(ARec, "__dataclass_fields__", {}) or ARec._fields),
        "kafka.send": sig(kafka.KafkaProducer.send),
        "kafka.record": list(KRec._fields),
        "kafka.consumer": [m for m in ("__next__", "poll", "close") if hasattr(kafka.KafkaConsumer, m)],
        "confluent.consumer": [m for m in ("poll", "consume", "close", "subscribe") if hasattr(confluent_kafka.Consumer, m)],
        "confluent.message": [m for m in ("topic", "partition", "offset", "key", "value", "headers", "error") if hasattr(confluent_kafka.Message, m)],
    }
print(json.dumps(describe()))
`;
  const real = JSON.parse(spawnSync(realPy, ["-c", probe], { encoding: "utf8", env: { ...process.env, PYTHONPATH: "" } }).stdout);
  const stand = JSON.parse(spawnSync(realPy, ["-c", probe.replace("import inspect, json, sys", "import inspect, json, sys, os\nos.environ['UNTANGLE_TEST_BROKER'] = os.devnull")], { encoding: "utf8", env: { ...process.env, PYTHONPATH: standins } }).stdout);
  assert.deepEqual(stand, real);
});

/* ---- gRPC ----
   Real grpcio servers and clients (no broker needed), skipped when grpcio isn't installed in the Python used
   (CI installs it; locally: pip install grpcio, or set UNTANGLE_TEST_PYTHON). */
const hasGrpc = spawnSync(py, ["-c", "import grpc"]).status === 0;
const waitForLine = (proc, text) => new Promise((resolve, reject) => {
  let seen = "";
  const timer = setTimeout(() => reject(new Error(`no "${text}" from the server: ${seen.slice(-300)}`)), 15000);
  const look = (d) => { seen += d; if (seen.includes(text)) { clearTimeout(timer); resolve(); } };
  proc.stdout.on("data", look);
  proc.stderr.on("data", look);
});
const waitForPort = async (port) => { // a server that prints nothing once it listens
  for (let i = 0; i < 150; i++) {
    if (await new Promise((r) => { const c = net.connect(port, "127.0.0.1", () => { c.end(); r(true); }); c.on("error", () => r(false)); })) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`nothing listens on ${port}`);
};
const runToEnd = (proc) => new Promise((resolve) => { let out = ""; proc.stdout.on("data", (d) => { out += d; }); proc.on("exit", (code) => resolve({ code, out })); });

test("gRPC: three clients at once, each followed through inventory (asyncio) into catalog (sync), statuses included", { skip: !hasGrpc && "grpcio isn't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-grpc-"));
  const cat = freePort(), inv = cat + 1;
  const env = { ...process.env, CATALOG_PORT: String(cat), INVENTORY_PORT: String(inv), CATALOG_ADDR: `127.0.0.1:${cat}`, INVENTORY_ADDR: `127.0.0.1:${inv}` };
  const start = (svc) => runPy(py, ["--requests", "--runs", runs, "--service", svc, "server.py"], { cwd: path.join(root, "examples/grpc", svc), env, stdio: ["ignore", "pipe", "pipe"] });
  const procs = [start("catalog"), start("inventory")];
  try {
    await Promise.all(procs.map((p) => waitForLine(p, "listening")));
    const clients = await Promise.all([1, 2, 3].map(() => runToEnd(runPy(py, ["--out", path.join(runs, `client-${Math.random()}.out`), "--runs", runs, "--service", "client", "client.py"],
      { cwd: path.join(root, "examples/grpc"), env, stdio: ["ignore", "pipe", "pipe"] }))));
    for (const r of clients) {
      assert.equal(r.code, 0);
      assert.match(r.out, /'error': 'NOT_FOUND', 'detail': 'no item sku-404'/, "the catalog's NOT_FOUND reaches the client through inventory");
    }
  } finally {
    await stopAll(procs);
  }
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  const of = (svc) => docs.filter((d) => d.service === svc);
  assert.equal(of("client").length, 3); assert.equal(of("inventory").length, 9); assert.equal(of("catalog").length, 6);
  const bySpan = new Map(docs.map((d) => [d.span, d]));
  const spanOfHop = new Map(docs.flatMap((d) => d.hops.map((h) => [h.span, { doc: d, hop: h }])));
  for (const client of of("client")) {
    assert.deepEqual(client.hops.map((h) => [h.kind, h.path, h.streaming || null, h.status]), [
      ["grpc", "/shop.Inventory/Reserve", null, "OK"], ["grpc", "/shop.Inventory/Reserve", null, "NOT_FOUND"], ["grpc", "/shop.Inventory/WatchStock", "server stream", "OK"]]);
    assert.equal(client.hops[1].detail, "no item sku-404");
    assert.ok(client.hops.every((h) => h.callFile === "client.py" && h.end >= h.at), "each hop has the line that made it, and its timing");
  }
  for (const d of [...of("inventory"), ...of("catalog")]) {
    const from = spanOfHop.get(d.parentSpan);
    assert.ok(from, `${d.service} ${d.request.path} continues the trace of the call that reached it`);
    assert.equal(from.doc.trace, d.trace);
    assert.equal(from.hop.path, d.request.path);
    assert.equal(from.hop.status, d.request.status, "the client saw the status the server ended with");
    assert.equal(from.hop.requestBody, d.request.requestBody, "the message the client sent is the one this server got, though three clients ran at once");
    if (d.request.status === "OK") assert.equal(from.hop.responseBody, d.request.responseBody);
  }
  const failed = of("catalog").find((d) => d.request.status === "NOT_FOUND");
  assert.equal(failed.calls.find((c) => c.qualname === "Catalog.get_item").error, "context.abort NOT_FOUND: no item sku-404");
  const reserve = of("inventory").find((d) => d.request.status === "OK" && d.request.path.endsWith("/Reserve"));
  assert.deepEqual(reserve.calls.map((c) => c.qualname).sort(), ["CatalogClient.get_item", "Inventory.reserve", "Inventory.take"]);
  const line = fs.readFileSync(path.join(root, "examples/grpc/inventory/server.py"), "utf8").split("\n").findIndex((l) => l.includes("return await self.get_item_rpc")) + 1;
  assert.deepEqual([reserve.hops[0].callFile, reserve.hops[0].callLine], ["server.py", line], "an asyncio client call points at the line that awaits it");
  assert.equal(reserve.calls.find((c) => c.id === reserve.hops[0].caller).qualname, "CatalogClient.get_item");
  assert.ok(bySpan.size === docs.length);

  const lines = writeStitched(runs);
  assert.match(lines.at(-1), /^3 API hits\./);
  const src = fs.readFileSync(path.join(runs, fs.readdirSync(runs).find((f) => f.endsWith(".mmd"))), "utf8");
  assert.match(src, /^%% Recorded by Untangle across 3 services \(catalog, client, inventory\)/);
  assert.match(src, /client__client_py->>inventory: Inventory\/Reserve \(gRPC\)\n\s+inventory->>inventory__Inventory: reserve\(/);
  assert.match(src, /inventory__CatalogClient->>catalog: Catalog\/GetItem \(gRPC\)/);
  assert.match(src, /catalog--xinventory__CatalogClient: NOT_FOUND: no item sku-404 · /);
  assert.match(src, /inventory--xclient__client_py: NOT_FOUND: no item sku-404 · /);
  assert.match(src, /client__client_py->>inventory: Inventory\/WatchStock \(gRPC, server stream\)/);
  assert.match(src, /%% sql: \d+ \{"k":"grpc","q":"127\.0\.0\.1:\d+\/shop\.Inventory\/Reserve","s":"NOT_FOUND","ms":"[^"]+","e":"NOT_FOUND: no item sku-404","rh":\[[^\n]*"rb":"\{\\"sku\\": \\"sku-404\\", \\"quantity\\": 1\}"/);
  assert.match(src, new RegExp(`%% code: \\d+ inventory/server\\.py:${line} return await self\\.get_item_rpc`));
});

test("gRPC: all four call shapes, on a sync and an asyncio server, called by sync and asyncio clients", { skip: !hasGrpc && "grpcio isn't installed", timeout: 60000 }, async () => {
  const dir = path.join(root, "test/grpc-shapes");
  for (const mode of ["sync", "aio"]) {
    const runs = fs.mkdtempSync(path.join(os.tmpdir(), `untangle-grpc-${mode}-`));
    const port = String(freePort());
    const server = runPy(py, ["--requests", "--runs", runs, "--service", "shapes", "server.py", mode, port], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let client;
    try {
      await waitForLine(server, "listening");
      client = await runToEnd(runPy(py, ["--out", path.join(runs, "client.out"), "--service", "caller", "client.py", port, mode], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }));
    } finally {
      await stopAll([server]);
    }
    assert.equal(client.code, 0);
    const expected = [{ n: 2 }, [0, 2, 4], { n: 6 }, [10, 12]];
    assert.deepEqual(JSON.parse(client.out).slice(0, 4), expected, `${mode}: the program's results are unchanged`);
    const run = JSON.parse(fs.readFileSync(path.join(runs, "client.out"), "utf8"));
    const last = mode === "aio" ? ["INVALID_ARGUMENT", "negative"] : ["OK", undefined];
    assert.deepEqual(run.hops.map((h) => [h.path.split("/").pop(), h.streaming || null, h.status, h.detail]), [
      ["One", null, "OK", undefined], ["Many", "server stream", "OK", undefined], ["Total", "client stream", "OK", undefined],
      ["Echo", "bidi stream", "OK", undefined], ["One", null, ...last]], `${mode} client`);
    const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
    const byParent = new Map(docs.map((d) => [d.parentSpan, d]));
    const served = run.hops.map((h) => byParent.get(h.span));
    assert.ok(served.every(Boolean), `${mode}: every call was recorded by the server, continuing the client's trace`);
    const doubles = served.map((d) => d.calls.filter((c) => c.qualname === "double").length);
    assert.deepEqual(doubles.slice(0, 4), [1, 3, 2, 2], `${mode}: each recording has the calls made while serving it, streams included`);
    assert.deepEqual(served.map((d) => d.request.status), ["OK", "OK", "OK", "OK", last[0]]);
    // the messages, as the client sent and got them and as the server got and sent them: streams as lists, counted
    const messages = [['{"n": 1}', '{"n": 2}'], ['{"n": 3}', '[{"n": 0}, {"n": 2}, {"n": 4}] (3 messages)'],
      ['[{"n": 1}, {"n": 2}] (2 messages)', '{"n": 6}'], ['[{"n": 5}, {"n": 6}] (2 messages)', '[{"n": 10}, {"n": 12}] (2 messages)'],
      ['{"n": -1}', mode === "aio" ? null : '{"n": -2}']];
    assert.deepEqual(run.hops.map((h) => [h.requestBody, h.responseBody ?? null]), messages, `${mode} client messages`);
    assert.deepEqual(served.map((d) => [d.request.requestBody, d.request.responseBody ?? null]), messages, `${mode} server messages`);
    assert.deepEqual(run.hops[0].responseHeaders, [["x-cost", "3"], ["auth-token", "<hidden>"]], `${mode}: trailing metadata, a secret-looking key hidden`);
    assert.ok(run.hops.every((h) => h.requestHeaders.some(([k, v]) => k === "traceparent" && v.includes(h.span))));
    assert.ok(served.every((d) => d.request.requestHeaders.some(([k]) => k === "traceparent")), `${mode}: the metadata the server got`);
    // the metadata the server sent back: trailing (also on an abort), and initial from send_initial_metadata
    const trailing = [["x-cost", "3"], ["auth-token", "<hidden>"]];
    assert.deepEqual(served.map((d) => d.request.responseHeaders ?? null), [trailing, [["x-shard", "s1"]], null, null, trailing], `${mode}: the metadata the server sent`);
    assert.deepEqual(run.hops[1].responseHeaders, [["x-shard", "s1"]], `${mode}: the client got the initial metadata`);
  }
});

test("gRPC recordings are labelled by method and status, and a non-OK status counts as failed", () => {
  const catalog = rec("catalog", "s1", null, { method: "GRPC", path: "/shop.Catalog/GetItem", status: "NOT_FOUND", error: "no item x" }, [
    c(1, null, { name: "get_item", cls: "Catalog", qualname: "Catalog.get_item", error: "context.abort NOT_FOUND: no item x" }),
  ], [{ span: "h1", kind: "grpc", method: "GRPC", host: "prices:50051", path: "/prices.v1.Prices/Watch", streaming: "server stream", caller: 1, at: 1, end: 3, status: "UNAVAILABLE", detail: "connection refused" }]);
  const [r] = stitchRecordings([catalog]);
  assert.equal(r.name, "001-GRPC-shop-Catalog-GetItem");
  assert.match(r.source, /title gRPC shop\.Catalog\/GetItem/);
  assert.match(r.source, /Client->>catalog: Catalog\/GetItem \(gRPC\)/);
  assert.match(r.source, /catalog__Catalog->>prices_50051: Prices\/Watch \(gRPC, server stream\)\n\s+prices_50051--xcatalog__Catalog: UNAVAILABLE: connection refused · 2\.0 ms/);
  assert.match(r.source, /catalog--xClient: NOT_FOUND: no item x · 20 ms/);
  assert.equal(r.stats.errors, 3, "the call to prices, the handler and the reply to the client");
});

/* ---- Celery ----
   The example shop's real tasks (examples/compose/app/tasks.py) on a real prefork worker (threads on Windows, where
   prefork doesn't run), with a folder as the queue (no Redis). Skipped when celery isn't installed in the Python
   used (CI installs it). */
const hasCelery = spawnSync(py, ["-c", "import celery"]).status === 0;
test("Celery: each task sent is followed into the worker process that ran it, failures included", { skip: !hasCelery && "celery isn't installed", timeout: 60000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-celery-"));
  const env = { ...process.env, CELERY_BROKER_URL: "filesystem://", CELERY_QUEUE_DIR: path.join(runs, "queue") };
  const worker = runPy(py, ["--requests", "--runs", runs, "--service", "worker", "-m", "celery", "-A", "tasks", "worker", "-P", process.platform === "win32" ? "threads" : "prefork", "-c", "2", "--loglevel=info"],
    { cwd: path.join(root, "examples/compose/app"), env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  worker.stdout.on("data", (d) => { log += d; }); worker.stderr.on("data", (d) => { log += d; });
  const until = async (ok, what) => { for (let i = 0; i < 150 && !ok(); i++) await new Promise((r) => setTimeout(r, 100)); if (!ok()) throw new Error(`${what}: ${log.slice(-600)}`); };
  const tasks = () => fs.readdirSync(runs).filter((f) => f.endsWith(".json") && f.includes("-worker-"));
  try {
    await until(() => /ready\./.test(log), "the worker didn't start");
    const sent = spawnSync(py, [path.join(root, "bin/flowtrace.py"), "--out", path.join(runs, "send.out"), "--runs", runs, "--service", "api", "send.py"],
      { cwd: path.join(root, "test/celery"), env, encoding: "utf8" });
    assert.equal(sent.status, 0, sent.stderr);
    await until(() => tasks().length === 4, "the worker didn't record 4 tasks");
  } finally {
    await stopAll([worker]);
  }
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  const [api] = docs.filter((d) => d.service === "api"), work = docs.filter((d) => d.service === "worker");
  assert.deepEqual(api.hops.map((h) => [h.kind, h.task, h.queue]), [["celery", "tasks.reserve_stock", "celery"], ["celery", "tasks.send_receipt", "celery"],
    ["celery", "tasks.reserve_stock", "celery"], ["celery", "tasks.send_receipt", "celery"]]);
  assert.ok(api.hops.every((h) => h.callFile === "send.py" && api.calls.find((c) => c.id === h.caller).qualname === "place"), "each send points at its line in place()");
  for (const d of work) {
    const hop = api.hops.find((h) => h.span === d.parentSpan);
    assert.ok(hop, "each task continues the trace of the send that queued it");
    assert.equal(d.trace, api.trace);
    assert.deepEqual([d.request.method, d.request.path, d.messaging.task, d.messaging.id], ["TASK", hop.task, hop.task, hop.id]);
  }
  const failed = work.filter((d) => d.request.status === "FAILURE");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].request.error, "OutOfStock: no mug left");
  assert.equal(failed[0].calls.find((c) => c.qualname === "Warehouse.reserve").error, "OutOfStock: no mug left");
  assert.deepEqual(work.map((d) => d.request.status).sort(), ["FAILURE", "SUCCESS", "SUCCESS", "SUCCESS"]);
  // the arguments each task was sent with, named after its parameters, as sent and as run; and what it returned
  assert.deepEqual(api.hops.map((h) => h.args), [
    [["order_id", "1001"], ["item", "'tea'"], ["qty", "2"]], [["order_id", "1001"], ["email", "'sam@example.com'"]],
    [["order_id", "1002"], ["item", "'mug'"], ["qty", "5"]], [["order_id", "1002"], ["email", "'sam@example.com'"]]]);
  for (const d of work) assert.deepEqual(d.messaging.args, api.hops.find((h) => h.span === d.parentSpan).args);
  assert.deepEqual(work.map((d) => [d.messaging.task.split(".").pop(), d.messaging.args[0][1], d.messaging.result ?? null]).sort(),
    [["reserve_stock", "1001", "8"], ["reserve_stock", "1002", null], ["send_receipt", "1001", "'sent'"], ["send_receipt", "1002", "'sent'"]]);

  const [r] = stitchRecordings(docs);
  assert.match(r.source, /api__send_py-\)celery__Celery_queue_: send task reserve_stock\n[\s\S]* +celery__Celery_queue_-\)worker: run reserve_stock · [\d.]+ ms later\n\s+worker->>worker__tasks: reserve_stock\(order_id=1001, item='tea', qty=2\)/);
  assert.match(r.source, /worker--xcelery__Celery_queue_: FAILURE: OutOfStock: no mug left/);
  assert.match(r.source, /worker-->>celery__Celery_queue_: SUCCESS · returns 8\n/);
  assert.match(r.source, /%% sql: \d+ \{"k":"celery","q":"tasks\.reserve_stock","d":"sent","id":"[^"]+","queue":"celery","a":\[\["order_id","1001"\],\["item","'tea'"\],\["qty","2"\]\]\}/);
  assert.match(r.source, /%% sql: \d+ \{"k":"celery","q":"tasks\.reserve_stock","d":"ran",[^\n]*"st":"FAILURE","e":"OutOfStock: no mug left"\}/);
  assert.match(r.source, /participant celery__Celery_queue_ as celery \(Celery queue\)/);
});

/* WSGI: a plain app, Flask and Django (when installed; CI installs them), served by wsgiref; by uWSGI (a server
   written in C, when installed in the Python used: flowtrace.py starts it with the recorder loaded in it), with a
   master and two worker processes of two threads each; and by gunicorn, with two sync workers, and with two gevent
   workers, and with two eventlet workers (each serving many requests at once in one thread, switching between them
   while they wait; gunicorn 26 dropped the eventlet worker, so that test uses UNTANGLE_TEST_EVENTLET_PYTHON, a
   Python with gunicorn 25 and eventlet, when set; CI sets it). Each request
   keeps its headers and body, and the response its status, headers and body, secrets hidden; a streamed body its
   parts, and server-sent events each as it went out, and whether the client went away; and a call it makes to
   another service, though others were waiting on theirs at the same time. */
const hasWsgi = { plain: !!python, flask: spawnSync(py, ["-c", "import flask"]).status === 0, django: spawnSync(py, ["-c", "import django"]).status === 0 };
const uwsgi = (() => {
  const r = spawnSync(py, ["-c", "import os, sys, sysconfig; print(os.path.join(sysconfig.get_path('scripts'), 'uwsgi')); print(sys.version_info >= (3, 12))"], { encoding: "utf8" });
  const [bin, threads] = r.status === 0 ? r.stdout.trim().split("\n") : [];
  return bin && fs.existsSync(bin) ? { threads: threads === "True" } : null; // its threads are followed from Python 3.12 (sys.monitoring)
})();
const canImport = (python, modules) => spawnSync(python, ["-c", `import ${modules}`]).status === 0;
const hasGunicorn = canImport(py, "gunicorn"), hasGevent = hasGunicorn && canImport(py, "gevent"), hasGranian = canImport(py, "granian");
const py312 = spawnSync(py, ["-c", "import sys; sys.exit(sys.version_info < (3, 12))"]).status === 0;
const evPy = process.env.UNTANGLE_TEST_EVENTLET_PYTHON || py, hasEventlet = canImport(evPy, "gunicorn.workers.geventlet, eventlet");
const wsgiServers = { // how each is started (after flowtrace.py's own arguments), the line it prints once it listens, requests sent at once,
  // and whether a worker serves them all in one thread (green: gevent, eventlet)
  wsgiref: { args: (kind, port) => ["serve.py", kind, String(port)], ready: "listening", together: 0 },
  uwsgi: { title: ", under uWSGI", skip: !uwsgi && "uWSGI isn't installed in the Python used", ready: "spawned uWSGI worker 2", together: 4,
    args: (kind, port) => ["uwsgi", "--http", `127.0.0.1:${port}`, "--wsgi-file", "serve.py", "--master", "--processes", "2", "--threads", uwsgi.threads ? "2" : "1", "--disable-logging"] },
  gunicorn: { title: ", under gunicorn", skip: !hasGunicorn && "gunicorn isn't installed", ready: "Listening at:", together: 4,
    args: (kind, port) => ["-m", "gunicorn", "-w", "2", "-b", `127.0.0.1:${port}`, "serve:application"] },
  gevent: { title: ", under gunicorn's gevent workers", skip: !hasGevent && "gunicorn or gevent isn't installed", ready: "Listening at:", together: 4, green: true,
    args: (kind, port) => ["-m", "gunicorn", "-k", "gevent", "-w", "2", "-b", `127.0.0.1:${port}`, "serve:application"] },
  eventlet: { title: ", under gunicorn's eventlet workers", skip: !hasEventlet && "gunicorn 25 (or older) and eventlet aren't installed: set UNTANGLE_TEST_EVENTLET_PYTHON",
    python: evPy, ready: "Listening at:", together: 4, green: true,
    args: (kind, port) => ["-m", "gunicorn", "-k", "eventlet", "-w", "2", "-b", `127.0.0.1:${port}`, "serve:application"] },
  // granian calls the app from threads Rust starts (followed from Python 3.12, sys.monitoring), and sends a streamed body from another
  // (on Windows granian runs one worker, whatever --workers says)
  granian: { title: ", under granian", skip: !(hasGranian && py312) && "granian isn't installed, or Python is older than 3.12", ready: win ? "Started worker-1" : "Started worker-2", together: 4,
    args: (kind, port) => ["-m", "granian", "--interface", "wsgi", "--workers", "2", "--host", "127.0.0.1", "--port", String(port), "serve:application"] },
  waitress: { title: ", under waitress", skip: !canImport(py, "waitress") && "waitress isn't installed", ready: "Serving on", together: 4,
    args: (kind, port) => ["-m", "waitress", "--listen", `127.0.0.1:${port}`, "serve:application"] },
  cheroot: { title: ", under cheroot (CherryPy's server)", skip: !canImport(py, "cheroot") && "cheroot isn't installed", ready: null, together: 4,
    args: (kind, port) => ["-m", "cheroot", "--bind", `127.0.0.1:${port}`, "serve:application"] },
};
/* The same checks for any server: o.kind names the service (and the X-Kind its /login answers with), o.args how
   it's started after flowtrace.py's own arguments, o.ready the line it prints once it listens (or null), o.together
   requests sent at once, o.green whether a worker serves them all in one thread, o.app the participant the
   endpoints' module is drawn as. */
const serverChecks = async (o) => {
  const { kind, python, together } = o;
  {
    const runs = fs.mkdtempSync(path.join(os.tmpdir(), `untangle-server-${kind}-`));
    const port = freePort(), cwd = o.cwd;
    // another service, which answers /quote?n=N after 40 ms
    const upstream = http.createServer((q, r) => setTimeout(() => r.writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ n: new URL(q.url, "http://x").searchParams.get("n"), price: 5 })), 40));
    await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
    const server = runPy(python, ["--requests", "--runs", runs, "--service", kind, ...o.args(port)],
      { cwd, env: { ...process.env, ...o.env, UPSTREAM: `http://127.0.0.1:${upstream.address().port}` }, stdio: ["ignore", "pipe", "pipe"] });
    const relays = [0, 1, 2, 3, 4, 5]; // requests at once, served in each worker's threads, greenlets or tasks
    try {
      if (o.ready) await waitForLine(server, o.ready);
      else await waitForPort(port); // prints nothing once it listens
      // a server's "ready" line can come before each worker takes connections (granian's "Started worker-2"): a
      // connection refused or dropped then is tried again, for a few seconds
      const settled = async (url, tries = 25) => { try { return await fetch(url); } catch (e) { if (tries <= 1) throw e; await new Promise((r) => setTimeout(r, 200)); return settled(url, tries - 1); } };
      const quotes = await Promise.all(relays.map((n) => settled(`http://127.0.0.1:${port}/relay?n=${n}`).then((r) => r.json())));
      assert.deepEqual(quotes.map((q) => q.n), relays.map(String), "each relay gets its own quote");
      const at = await Promise.all(Array.from({ length: together }, () => fetch(`http://127.0.0.1:${port}/stream`).then((r) => r.text())));
      assert.ok(at.every((t) => t === "line 0\nline 1\nline 2\n"));
      const res = await fetch(`http://127.0.0.1:${port}/login`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer s3cr3t", "X-Request-Id": "r-1" },
        body: JSON.stringify({ user: "ana", password: "pw" }) });
      assert.equal(res.status, 201);
      assert.deepEqual(await res.json(), { user: "ana", token: "tok_ana", ok: true }, "the app works as before");
      const streamed = await fetch(`http://127.0.0.1:${port}/stream`);
      assert.equal(await streamed.text(), "line 0\nline 1\nline 2\n", "a streamed body arrives as before");
      assert.equal((await (await fetch(`http://127.0.0.1:${port}/events`)).text()).match(/^data: /gm).length, 3, "server-sent events arrive as before");
      const stop = new AbortController(), endless = (await fetch(`http://127.0.0.1:${port}/events/forever`, { signal: stop.signal })).body.getReader();
      for (let got = ""; (got.match(/\n\n/g) || []).length < 2;) got += new TextDecoder().decode((await endless.read()).value);
      stop.abort(); // this client stops reading an endless stream
      await waitForFiles(runs, (f) => f.endsWith(".json"), 4 + together + relays.length);
    } finally { await stopAll([server]); upstream.close(); }
    const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
    assert.equal(docs.filter((x) => x.request.path === "/stream").length, 1 + together, `${kind}: every request recorded, whichever process and thread served it`);
    // a call to another service, in the request that made it, though others were waiting on theirs at the same time
    const relayed = docs.filter((x) => x.request.path.startsWith("/relay?"));
    assert.equal(relayed.length, relays.length);
    for (const r of relayed) {
      const n = r.request.path.split("=")[1];
      assert.deepEqual(r.hops.map((h) => h.path), [`/quote?n=${n}`], `${kind}: /relay?n=${n} made one call, its own`);
      assert.equal(JSON.parse(r.hops[0].responseBody).n, n);
      assert.equal(r.calls.find((c) => c.id === r.hops[0].caller).name, "quote", "made by quote()");
    }
    if (o.green) { // more relays waited at once than the two workers could have served one by one
      const edges = relayed.flatMap((r) => [[r.startedAt, 1], [r.startedAt + r.duration, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      let now = 0, most = 0;
      for (const [, step] of edges) most = Math.max(most, (now += step));
      assert.ok(most > 2, `${kind}: ${most} relays at once`);
    }
    const d = docs.find((x) => x.request.path === "/login"), s = docs.find((x) => x.request.path === "/stream");
    // the streamed response: kept as the server sent it, and the request lasts until it was sent, the code making it included
    assert.equal(s.request.status, 200);
    assert.equal(s.request.responseBody, "line 0\nline 1\nline 2\n", `${kind}: the streamed body`);
    assert.equal(s.request.responseParts, 3, `${kind}: sent in three parts`);
    assert.equal(s.calls.filter((c) => c.name === "chunk").length, 3, `${kind}: the calls made while streaming are part of the request`);
    // server-sent events: each as it went out, among the code that made it; and a client that went away
    const ev = docs.find((x) => x.request.path === "/events").request, gone = docs.find((x) => x.request.path === "/events/forever").request;
    assert.deepEqual(ev.events.map((e) => e.m), [0, 1, 2].map((n) => `{"n": ${n}, "token": "<hidden>"}`), `${kind}: each event, the token hidden`);
    assert.ok(ev.eventCount === 3 && ev.events[2].t - ev.events[0].t >= 10, `${kind}: with when it went out (30 ms apart)`);
    assert.equal(gone.disconnected, true, `${kind}: the client went away`);
    assert.ok(gone.eventCount >= 2 && gone.eventCount === gone.events.length, `${kind}: the events sent before it did (not the one whose write failed)`);
    assert.doesNotMatch(JSON.stringify(docs), /tk-909/);
    const hit = stitchRecordings(docs.filter((x) => x.request.path === "/events"))[0].source;
    const app = o.app;
    assert.match(hit, new RegExp(String.raw`returns \{'n': 0, 'token': '‹hidden›'\}\n\s+${app}--\)Client: event \{"n": 0, "token": "‹hidden›"\}`), `${kind}: drawn right after the code that made it`);
    assert.doesNotMatch(hit, /uwsgi_file/);
    assert.match(hit, new RegExp(`${kind}-->>Client: reply 200, event stream · 3 events · `));
    assert.match(stitchRecordings(docs.filter((x) => x.request.path === "/events/forever"))[0].source, /reply 200, event stream · \d+ events · .* · client went away/);
    const q = d.request, hdr = (list, name) => ((list || []).find((p) => p[0].toLowerCase() === name) || [])[1];
    assert.equal(q.status, 201);
    assert.equal(q.requestBody, '{"user": "ana", "password": "<hidden>"}');
    assert.deepEqual(JSON.parse(q.responseBody), { user: "ana", token: "<hidden>", ok: true });
    assert.equal(hdr(q.requestHeaders, "authorization"), "Bearer <hidden>");
    assert.equal(hdr(q.requestHeaders, "x-request-id"), "r-1");
    assert.equal(hdr(q.responseHeaders, "x-kind"), kind);
    assert.equal(hdr(s.request.responseHeaders, "x-kind"), "stream");
    assert.equal(hdr(q.responseHeaders, "set-cookie"), "<hidden>");
    assert.doesNotMatch(JSON.stringify(q), /s3cr3t|"pw"|tok_ana|sid=abc/);
  }
};
for (const [under, srv] of Object.entries(wsgiServers)) for (const kind of ["plain", "flask", "django"]) {
  const python = srv.python || py;
  const skip = srv.skip || (!(python === py ? hasWsgi[kind] : kind === "plain" || canImport(python, kind)) && `${kind} isn't installed`) || false;
  test(`WSGI (${kind}${srv.title || ""}): the request's headers and body, the response's status, headers and body, server-sent events as they went out, and its calls out`, { skip, timeout: 30000 },
    () => serverChecks({ kind, python, cwd: path.join(root, "test/wsgi"), env: { WSGI_KIND: kind }, args: (port) => srv.args(kind, port), ready: srv.ready, together: srv.together, green: srv.green,
      app: under === "wsgiref" ? `${kind}__serve_py` : `${kind}__serve` })); // run as a script (serve.py), or imported as the module serve (uWSGI's uwsgi_file_serve shown as serve)
}

/* Servers that are neither ASGI nor WSGI (aiohttp.web, Tornado, Sanic): each request is the method that runs it,
   and the response is noted where the framework sends it. Their /relay calls the other service with httpx. */
const ownServers = [ // the service, how it's started, the line it prints once it listens, the module the endpoints are drawn as, and what it needs
  ["aiohttp", (port) => ["app.py", "aiohttp", String(port)], "listening", "aiohttp__app_py", "aiohttp, httpx"],
  ["tornado", (port) => ["app.py", "tornado", String(port)], "listening", "tornado__Events", "tornado"], // its endpoints are methods of handler classes; its /relay uses Tornado's own client
  ["sanic", (port) => ["-m", "sanic", "app:sanic_app", "--factory", "--host", "127.0.0.1", "--port", String(port), "--single-process"], "Worker ready", "sanic__app", "sanic, httpx"],
  ["sanic", (port) => ["-m", "sanic", "app:sanic_app", "--factory", "--host", "127.0.0.1", "--port", String(port), "--workers", "2"], "Worker ready", "sanic__app", "sanic, httpx", " with 2 worker processes"],
];
for (const [kind, args, ready, app, needs, title = ""] of ownServers) {
  test(`${kind}${title}: the request's headers and body, the response's status, headers and body, server-sent events as they went out, and its calls out`,
    { skip: (kind === "sanic" && win && "Sanic 25.12's command line imports grp, which Windows doesn't have") || (!canImport(py, needs) && `${needs} isn't installed`), timeout: 30000 },
    () => serverChecks({ kind, python: py, cwd: path.join(root, "test/servers"), env: {}, args, ready, together: 4, green: true, app }));
}

/* ASGI worker processes: hypercorn runs the app in worker processes even by default (one), and uvicorn with --workers
   or --reload; both start them with multiprocessing's spawn, as new interpreters. The recorder starts in each before
   it runs (follow_spawned), so every worker's requests are recorded, and so is the server the reloader restarts. */
const spawnedBy = (pid) => { // Linux: the worker processes a server spawned, and whether each started the recorder
  if (process.platform !== "linux") return null;
  const kids = [];
  for (const d of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    try {
      if (Number(fs.readFileSync(`/proc/${d}/stat`, "utf8").split(") ")[1].split(" ")[1]) !== pid) continue;
      const cmd = fs.readFileSync(`/proc/${d}/cmdline`, "utf8");
      if (cmd.includes("spawn_main")) kids.push({ pid: Number(d), recorded: cmd.includes("start_attached") });
    } catch { /* gone */ }
  }
  return kids;
};
const asgiWorkers = [ // name, how it's started after flowtrace.py's arguments, its spawned worker processes, the line a ready worker prints, the server's module
  ["hypercorn, its one worker by default", (port) => ["-m", "hypercorn", "-b", `127.0.0.1:${port}`, "sse:app"], 1, "Running on", "hypercorn"],
  ["hypercorn --workers 2", (port) => ["-m", "hypercorn", "-b", `127.0.0.1:${port}`, "--workers", "2", "sse:app"], 2, "Running on", "hypercorn"],
  ["uvicorn --workers 2", (port) => ["-m", "uvicorn", "sse:app", "--host", "127.0.0.1", "--port", String(port), "--workers", "2"], 2, "Application startup complete", "uvicorn"],
  // the receive and send these two hand the app aren't Python functions (Rust; a functools.partial): the app gets Python ones around them
  ["granian --workers 2", (port) => ["-m", "granian", "--interface", "asgi", "--workers", "2", "--host", "127.0.0.1", "--port", String(port), "sse:app"], 0, win ? "Started worker-1" : "Started worker-2", "granian"], // one on Windows
  ["daphne", (port) => ["-m", "daphne", "-b", "127.0.0.1", "-p", String(port), "sse:app"], 0, "Listening on TCP address", "daphne"],
  ["gunicorn's uvicorn worker", (port) => ["-m", "gunicorn", "-k", "uvicorn_worker.UvicornWorker", "-w", "2", "--graceful-timeout", "1", "-b", `127.0.0.1:${port}`, "sse:app"], 0, "Booting worker", "uvicorn_worker"],
];
for (const [name, args, workers, ready, mod] of asgiWorkers) {
  const skip = !(hasFastapi && canImport(py, mod)) && `fastapi and ${mod} aren't installed`;
  test(`ASGI workers (${name}): every worker's requests are recorded, server-sent events and all`, { skip, timeout: 30000 }, async () => {
    const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-asgi-workers-")), port = freePort(), base = `http://127.0.0.1:${port}`;
    const server = runPy(py, ["--requests", "--runs", runs, "--service", "feed", ...args(port)], { cwd: path.join(root, "test/asgi"), stdio: ["ignore", "pipe", "pipe"] });
    try {
      await waitForLine(server, ready);
      await waitForPort(port);
      const kids = spawnedBy(server.pid);
      if (kids) assert.deepEqual(kids.map((k) => k.recorded), Array(workers).fill(true), "each worker process started the recorder");
      const texts = await Promise.all(Array.from({ length: 6 }, () => fetch(`${base}/sse`).then((r) => r.text())));
      assert.ok(texts.every((t) => /data: \[DONE\]/.test(t)), "the app works as before");
      const stop = new AbortController(), ticks = (await fetch(`${base}/sse/ticks`, { signal: stop.signal })).body.getReader();
      for (let got = ""; (got.match(/\n\n/g) || []).length < 2;) got += new TextDecoder().decode((await ticks.read()).value);
      stop.abort();
      await waitForFiles(runs, (f) => f.endsWith(".json"), 7);
    } finally { await stopAll([server]); }
    const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
    const sse = docs.filter((d) => d.request.path === "/sse");
    assert.equal(sse.length, 6, "every request recorded, whichever worker served it");
    for (const d of sse) assert.deepEqual(d.request.events.map((e) => e.m), ['{"n": 0, "token": "<hidden>"}', '{"n": 1, "token": "<hidden>"}', '{"event": "done", "data": "[DONE]"}']);
    assert.equal(docs.find((d) => d.request.path === "/sse/ticks").request.disconnected, true, "the client that went away");
    assert.ok(sse.every((d) => d.command.includes("sse:app")), "the command is the server's, not the worker's -c program");
    assert.doesNotMatch(JSON.stringify(docs), /t-777/);
  });
}

test("ASGI reload (uvicorn --reload): the server the reloader starts again after an edit is recorded too", { skip: !hasFastapi && "fastapi and uvicorn aren't installed", timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-reload-")), runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-reload-runs-"));
  fs.copyFileSync(path.join(root, "test/asgi/sse.py"), path.join(dir, "sse.py"));
  const port = freePort(), base = `http://127.0.0.1:${port}`;
  const server = runPy(py, ["--requests", "--runs", runs, "--service", "feed", "-m", "uvicorn", "sse:app", "--host", "127.0.0.1", "--port", String(port), "--reload"],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  server.stdout.on("data", (d) => { log += d; }); server.stderr.on("data", (d) => { log += d; });
  const started = (n) => (log.match(/Application startup complete/g) || []).length >= n;
  const until = async (ok, what) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 100)); if (!ok()) throw new Error(`${what}: ${log.slice(-400)}`); };
  // uvicorn's server prints that it started before it listens on the socket the reloader made, and on a slow
  // machine a request can come in between; the server started again takes the socket over too
  const sse = async () => { for (let i = 0; ; i++) { try { return await (await fetch(`${base}/sse`)).text(); } catch (e) { if (i >= 30) throw e; await new Promise((r) => setTimeout(r, 100)); } } };
  try {
    await until(() => started(1), "the server didn't start");
    const before = spawnedBy(server.pid);
    await sse();
    fs.appendFileSync(path.join(dir, "sse.py"), "\n# edited\n");
    await until(() => started(2), "the server wasn't started again"); // (on Windows, with the recorder in it, that takes a while)
    if (before) { // until the server it started again has replaced the first one
      for (let i = 0; i < 100; i++) {
        const now = spawnedBy(server.pid);
        if (now.length === 1 && now[0].pid !== before[0].pid) { assert.ok(now[0].recorded, "the new server process started the recorder"); break; }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.match(await sse(), /data: \[DONE\]/);
    await waitForFiles(runs, (f) => f.endsWith(".json"), 2);
  } finally { await stopAll([server]); }
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  assert.equal(docs.filter((d) => d.request.path === "/sse" && d.request.eventCount === 3).length, 2, "before the edit and after it");
});

/* Flask's reloader (werkzeug's) and Django's runserver run the server in a new process, started with the program's
   own command line, and start it again after each edit: the recorder puts itself in that command line. */
const reloaders = [
  ["Flask (app.run(debug=True))", "flask", "app.py", (port) => ["app.py", String(port)], /Restarting with stat/g, {
    "app.py": `import os
import sys

from flask import Flask

app = Flask(__name__)


def greeting(name):
    return "hello " + name


@app.get("/hello/<name>")
def hello(name):
    return {"msg": greeting(name), "pid": os.getpid()}


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(sys.argv[1]), debug=True)
` }],
  ["Django (manage.py runserver)", "django", "views.py", (port) => ["manage.py", "runserver", `127.0.0.1:${port}`], /Watching for file changes/g, {
    "manage.py": `import os
import sys

from django.core.management import execute_from_command_line

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "settings")
execute_from_command_line(sys.argv)
`,
    "settings.py": `SECRET_KEY = "not-secret"
DEBUG = True
ALLOWED_HOSTS = ["*"]
ROOT_URLCONF = "views"
INSTALLED_APPS = []
DATABASES = {}
USE_TZ = True
`,
    "views.py": `import os

from django.http import JsonResponse
from django.urls import path


def greeting(name):
    return "hello " + name


def hello(request, name):
    return JsonResponse({"msg": greeting(name), "pid": os.getpid()})


urlpatterns = [path("hello/<name>", hello)]
` }],
];
for (const [name, mod, edited, args, started, files] of reloaders) {
  test(`${name} with its reloader: the server it runs in a new process, and starts again after an edit, is recorded`, { skip: !canImport(py, mod) && `${mod} isn't installed`, timeout: 40000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-reloader-")), runs = path.join(dir, "runs");
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
    const port = freePort(), base = `http://127.0.0.1:${port}`, url = "/hello/sam";
    const server = runPy(py, ["--requests", "--runs", runs, "--service", "web", ...args(port)], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    server.stdout.on("data", (d) => { log += d; }); server.stderr.on("data", (d) => { log += d; });
    const hello = async (not) => { // the answer of a server process other than `not`
      for (let i = 0; i < 150; i++) {
        try { const got = await (await fetch(base + url)).json(); if (got.pid !== not) return got; } catch { /* (re)starting */ }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`no answer from a new server: ${log.slice(-600)}`);
    };
    let first, second;
    try {
      first = await hello();
      assert.notEqual(first.pid, server.pid, "the reloader runs the server in a process of its own");
      await waitForFiles(runs, (f) => f.endsWith(".json"), 1);
      await new Promise((r) => setTimeout(r, 1100)); // a later modification time than the one the reloader saw
      fs.appendFileSync(path.join(dir, edited), "\n# edited\n");
      for (let i = 0; i < 150 && (log.match(started) || []).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
      second = await hello(first.pid); // the first server has exited by now
      await waitForFiles(runs, (f) => f.endsWith(".json"), 2);
    } finally { await stopAll([server]); }
    const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
    assert.deepEqual(docs.map((d) => [d.request.method, d.request.path, d.request.status]), [["GET", url, 200], ["GET", url, 200]], "before the edit and after it");
    assert.notEqual(first.pid, second.pid, "the server was started again");
    for (const d of docs) assert.ok(d.calls.some((c) => c.name === "greeting" && c.returns === "'hello sam'"), "the app's own calls");
  });
}

test("SQL queries are messages to their database, with the query, parameters and line kept for the editor", () => {
  const sql = (at, statement, o = {}) => ({ kind: "sql", db: "time (postgresql)", statement, caller: 2, at, end: at + 1.5, callFile: "repo.py", callLine: 9, callCode: "conn.execute(q)", ...o });
  const time = rec("time", "a1", null, { method: "POST", path: "/weeks/submit" }, [
    c(1, null, { name: "submit", cls: "Weeks", qualname: "Weeks.submit", returns: "'ok'" }),
    c(2, 1, { name: "entries", cls: "EntryRepo", qualname: "EntryRepo.entries", returns: "[]", callFile: "app.py", callLine: 4 }),
  ], [
    sql(2.1, "SELECT time_entries.id, time_entries.minutes FROM time_entries WHERE time_entries.week = %(week_1)s", { params: "{'week_1': 12}", rows: 3 }),
    ...[3, 4, 5].map((t) => sql(t, "SELECT set_config(%(name)s, %(value)s, true)", { rows: 1 })),
    sql(6, "UPDATE weeks SET state=%(state)s", { error: "UniqueViolation: duplicate key" }),
  ]);
  const [r] = stitchRecordings([time]);
  const lines = r.source.split("\n").map((l) => l.trim());
  assert.ok(lines.includes("participant time__postgresql_ as time (postgresql)"), r.source);
  assert.ok(lines.includes("time__EntryRepo->>time__postgresql_: SELECT time_entries"));
  assert.ok(lines.includes("time__postgresql_-->>time__EntryRepo: 3 rows · 1.5 ms"));
  assert.ok(lines.includes("loop 3 times"), "the same query from the same line, three times in a row");
  assert.ok(lines.includes("time__postgresql_--xtime__EntryRepo: failed: UniqueViolation: duplicate key"));
  const meta = lines.filter((l) => l.startsWith("%% sql:")).map((l) => JSON.parse(l.replace(/^%% sql: \d+ /, "")));
  assert.equal(meta[0].q, "SELECT time_entries.id, time_entries.minutes FROM time_entries WHERE time_entries.week = %(week_1)s");
  assert.equal(meta[0].p, "{'week_1': 12}");
  assert.equal(meta[0].rows, 3);
  assert.equal(meta.at(-1).e, "UniqueViolation: duplicate key");
});

/* The outbox pattern: the request writes its event to an outbox table in its own transaction; a relay outside
   any recorded program (Debezium in production; here a plain script) publishes it to Kafka with the event's id
   in an "id" header, as Debezium's outbox router does; the consumer is recorded. Its recording joins the
   request's trace under that event, though no traceparent travelled with it. */
const hasSql = spawnSync(py, ["-c", "import sqlalchemy"]).status === 0;
test("Outbox: an event written to the outbox table is followed through a relay into the consumer that handled it", { skip: !hasSql && "sqlalchemy isn't installed", timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-outbox-"));
  const runs = path.join(dir, "runs"), db = path.join(dir, "time.db");
  for (const svc of ["time", "billing"]) fs.mkdirSync(path.join(dir, svc));
  fs.writeFileSync(path.join(dir, "time/submit.py"), `import json, uuid
from sqlalchemy import create_engine, MetaData, Table, Column, String, insert
meta = MetaData()
outbox = Table("event_outbox", meta, Column("id", String), Column("topic", String), Column("event_type", String), Column("aggregate_id", String), Column("payload", String))
engine = create_engine("sqlite:///${db.replace(/\\/g, "/")}")
meta.create_all(engine)

class Weeks:
    def submit(self, week):
        with engine.begin() as conn:
            conn.execute(insert(outbox).values(id=str(uuid.uuid4()), topic="time.weeks", event_type="WeekSubmitted",
                                               aggregate_id=week, payload=json.dumps({"week": week, "minutes": 135})))

Weeks().submit("2026-W49")
`);
  fs.writeFileSync(path.join(dir, "relay.py"), `import sqlite3
from kafka import KafkaProducer
producer = KafkaProducer(bootstrap_servers="localhost:9092")
for id_, topic, key, payload in sqlite3.connect(${JSON.stringify(db)}).execute("SELECT id, topic, aggregate_id, payload FROM event_outbox"):
    producer.send(topic, payload.encode(), key=key.encode(), headers=[("id", id_.encode())])
`);
  fs.writeFileSync(path.join(dir, "billing/consume.py"), `from kafka import KafkaConsumer

class Invoices:
    def add_week(self, payload):
        return "invoiced " + payload

for msg in KafkaConsumer("time.weeks", group_id="billing"):
    Invoices().add_week(msg.value.decode())
`);
  const env = { ...process.env, PYTHONPATH: standins, UNTANGLE_TEST_BROKER: path.join(dir, "broker.jsonl") };
  const consumer = runPy(py, ["--requests", "--runs", runs, "--service", "billing", "consume.py"], { cwd: path.join(dir, "billing"), env });
  const producer = runPy(py, ["--out", path.join(dir, "run.json"), "--runs", runs, "--service", "time", "submit.py"], { cwd: path.join(dir, "time"), env });
  await new Promise((r) => producer.on("exit", r));
  assert.equal(spawnSync(py, ["relay.py"], { cwd: dir, env }).status, 0, "the relay isn't recorded");
  try { await waitForFiles(runs, (f) => f.includes("-billing-"), 1); await new Promise((r) => setTimeout(r, 300)); }
  finally { await stopAll([consumer]); }
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  const time = docs.find((d) => d.service === "time"), billing = docs.find((d) => d.service === "billing");
  const [ev] = time.hops.find((h) => h.outbox).outbox.events;
  assert.deepEqual({ type: ev.type, topic: ev.topic, key: ev.key, payload: ev.payload }, { type: "WeekSubmitted", topic: "time.weeks", key: "2026-W49", payload: "{'minutes': 135, 'week': '2026-W49'}" });
  assert.equal(billing.messaging.eventId, ev.id, "the consumer read the event's id from the id header");
  assert.notEqual(billing.trace, time.trace, "no traceparent travelled with it");
  const all = stitchRecordings(docs);
  assert.equal(all.length, 1, "one flow: the request and its consumer");
  assert.match(all[0].source, /time__Weeks-\)event_outbox__time_db_: event WeekSubmitted → time\.weeks\n[\s\S]* +event_outbox__time_db_-\)billing: consume from time\.weeks \(group billing\)( · [\d.]+ m?s later)?\n\s+billing->>billing__Invoices: add_week\(payload=/);
});

test("a recording made where its code isn't in this folder (a container's /app) finds the same files here, unchanged", () => {
  const served = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "untangle-place-")));
  const code = "def charge(amount):\n    if amount <= 0:\n        raise ValueError(amount)\n    return 'paid'\n";
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(served, rel)), { recursive: true }); fs.writeFileSync(path.join(served, rel), text); };
  put("old/src/payments/api.py", code.replace("'paid'", "'ok'"));      // nearer, but not as recorded
  put("node_modules/x/src/payments/api.py", code);                     // dependencies aren't looked in
  put(".git/x/src/payments/api.py", code);                             // nor hidden folders
  put("services/payments/src/payments/api.py", code.replace(/\n/g, "\r\n")); // Windows line endings are the same lines
  const doc = { root: "/app", calls: [{ file: "src/payments/api.py" }], sources: { "src/payments/api.py": { 1: "def charge(amount):", 4: "    return 'paid'" } } };
  assert.equal(placeRoot(served, doc), path.join(served, "services/payments"));
  const moved = withRoot(served, doc);
  assert.equal(moved.root, path.join(served, "services/payments"));
  assert.equal(moved.recordedRoot, "/app");
  assert.equal(doc.root, "/app", "the recording itself isn't changed");
  assert.equal(placeRoot(served, { ...doc, sources: { "src/payments/api.py": { 4: "    return 'declined'" } } }), null, "no copy as it was recorded");
  assert.equal(placeRoot(served, { root: "/app", calls: [{ file: "src/nowhere.py" }] }), null);
  const inside = { root: path.join(served, "old"), calls: [{ file: "src/payments/api.py" }], sources: {} };
  assert.equal(placeRoot(served, inside), inside.root, "a root in this folder is kept");
  assert.equal(withRoot(served, inside), inside);
  // without --lines there's nothing to compare: the first folder holding the files
  assert.equal(placeRoot(served, { root: "/app", calls: [{ file: "src/payments/api.py" }] }), path.join(served, "old"));
});
