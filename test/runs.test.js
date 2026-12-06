/* Following one API hit through several services: recording each request (bin/flowtrace.py --requests),
   and joining the recordings (stitchRecordings in public/js/trace.js, server/runs.js). Run with: npm test */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { stitchRecordings } from "../public/js/trace.js";
import { writeStitched } from "../server/runs.js";

const root = path.join(import.meta.dirname, "..");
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
  assert.deepEqual(body, [
    "Client->>orders: POST /checkout",
    "orders->>orders__Orders: checkout()",
    "orders__Orders->>orders__Payments: pay()",
    "orders__Payments->>payments: POST /charge",
    "payments->>payments__Charges: charge()",
    "payments__Charges-->>payments: returns 'paid'",
    "payments-->>orders__Payments: reply 200 · 2.0 ms",
    "orders__Payments-->>orders__Orders: returns 'paid'",
    "orders__Orders->>api_example_com: GET /rates",
    "api_example_com--xorders__Orders: reply 503 · 4.0 ms",
    "orders__Orders-->>orders: returns 'ok'",
    "orders-->>Client: reply · 20 ms",
  ], "the hop to an unrecorded host goes to a participant named after it, and a 503 counts as failed");
  assert.match(r.source, /participant orders__Orders as orders: Orders/);
  assert.match(r.source, /%% code: 2 orders\/app\.py:7 self\.payments\.pay\(240\)/, "paths are relative to the services' common folder");
  assert.match(r.source, /%% code: 3 orders\/app\.py:12 urlopen\(req\)/, "the hop points at the line that made the HTTP call");
  assert.deepEqual({ services: r.stats.services, recordings: r.stats.recordings, errors: r.stats.errors }, { services: 2, recordings: 2, errors: 1 });
});

const python = spawnSync("python3", ["--version"]).status === 0;
const freePort = () => 20000 + Math.floor(Math.random() * 20000);
/* Ctrl+C, after the servers have finished the last request (wsgiref's request handler swallows a Ctrl+C that
   lands while it is still closing a request), with a hard stop if one still doesn't exit, so a test can't hang. */
const stopAll = async (procs) => {
  await new Promise((r) => setTimeout(r, 400));
  const exited = procs.map((p) => new Promise((r) => (p.exitCode !== null ? r() : p.on("exit", r))));
  for (const p of procs) p.kill("SIGINT");
  const timer = setTimeout(() => procs.forEach((p) => p.exitCode === null && p.kill("SIGKILL")), 8000);
  await Promise.all(exited);
  clearTimeout(timer);
};
const waitFor = async (url) => { for (let i = 0; i < 60; i++) { try { await fetch(url); return; } catch { await new Promise((r) => setTimeout(r, 100)); } } throw new Error(`${url} didn't start`); };

test("two real services: one checkout is followed from orders into payments, and secrets stay out", { skip: !python && "python3 isn't installed", timeout: 30000 }, async () => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-runs-"));
  const pay = freePort(), ord = pay + 1;
  const start = (svc, env) => spawn("python3", [path.join(root, "bin/flowtrace.py"), "--requests", "--runs", runs, "--service", svc, "app.py"],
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
});

/* FastAPI: asyncio, httpx, asyncio.gather and a sync endpoint in the thread pool. Needs fastapi, uvicorn and httpx
   in the Python used (CI installs them; locally: pip install fastapi uvicorn httpx, or set UNTANGLE_TEST_PYTHON). */
const py = process.env.UNTANGLE_TEST_PYTHON || "python3";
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
  }
  const health = docs.find((d) => d.request.path === "/health");
  assert.deepEqual(health.calls.map((c) => c.qualname), ["health"], "a sync endpoint, run in FastAPI's thread pool, is recorded");
  writeStitched(runs);
  const one = fs.readFileSync(path.join(runs, fs.readdirSync(runs).find((f) => /POST-checkout/.test(f) && f.endsWith(".mmd"))), "utf8");
  assert.match(one, /shop__PaymentsClient->>payments: POST \/charge\n\s+payments->>payments__app: charge\(body=Charge\(amount=\d+\)\)\n\s+payments__app->>payments__FraudCheck: score/);
});
