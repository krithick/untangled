/* `untangled up` (server/up.js) and the "Recorded" page's API (server/local.js, server/runs.js). Run with: npm test */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { splitCommand, recorderArgs, detectServices, readConfig } from "../server/up.js";
import { createLocalApp } from "../server/local.js";

const root = path.join(import.meta.dirname, "..");
const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `untangle-${name}-`)));
const write = (dir, files) => { for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); } };

test("a service's run command becomes the recorder's arguments", () => {
  assert.deepEqual(splitCommand(`PORT=8001 DEBUG="a b" python app.py --name 'x y'`), { tokens: ["python", "app.py", "--name", "x y"], env: { PORT: "8001", DEBUG: "a b" } });
  assert.deepEqual(recorderArgs("python3 -u app.py --port 1").args, ["app.py", "--port", "1"]);
  assert.deepEqual(recorderArgs("/opt/venv/bin/python -m myapp.worker").args, ["-m", "myapp.worker"]);
  assert.deepEqual(recorderArgs("worker.py").args, ["worker.py"]);
  const uv = recorderArgs("uvicorn app.main:app --reload --reload-dir src --port 8000");
  assert.deepEqual(uv.args, ["-m", "uvicorn", "app.main:app", "--port", "8000"]);
  assert.match(uv.notes[0], /--reload left out/);
  const dj = recorderArgs("python manage.py runserver 8000");
  assert.deepEqual(dj.args, ["manage.py", "runserver", "8000", "--noreload"]);
  assert.match(recorderArgs("gunicorn app:app --workers 4").notes[0], /several workers/);
  assert.deepEqual(recorderArgs("grpc-gateway --x").args.slice(0, 2), ["-m", "grpc_gateway"]);
  assert.throws(() => recorderArgs("node server.js"), /isn't a Python program/);
  assert.throws(() => recorderArgs(""), /empty/);
});

test("services are found in a folder's folders: Procfile, a file that starts a server, FastAPI and Flask apps, Django", () => {
  const dir = tmp("detect");
  write(dir, {
    "api/Procfile": "web: uvicorn api:app --port 9000\nworker: python jobs.py\nrelease: ./migrate.sh\n",
    "orders/app/__init__.py": "", "orders/app/main.py": "from fastapi import FastAPI\n\napp = FastAPI(title='orders')\n",
    "payments/server.py": "import grpc\nif __name__ == '__main__':\n    serve()\n", "payments/helpers.py": "if __name__ == '__main__':\n    print(1)\n",
    "legacy/web.py": "from flask import Flask\nbackend = Flask(__name__)\n",
    "admin/manage.py": "import django\nif __name__ == '__main__':\n    main()\n",
    "notifications/consumer.py": "if __name__ == '__main__':\n    asyncio.run(main())\n",
    "docs/conf.py": "if __name__ == '__main__':\n    serve_forever()\n", "frontend/package.json": "{}", ".venv/bin/x.py": "",
  });
  const found = detectServices(dir).map(({ name, dir: d, run }) => ({ name, dir: d, run }));
  assert.deepEqual(found, [
    { name: "admin", dir: "admin", run: "python manage.py runserver 8000" },
    { name: "api-web", dir: "api", run: "uvicorn api:app --port 9000" },
    { name: "api-worker", dir: "api", run: "python jobs.py" },
    { name: "legacy", dir: "legacy", run: "flask --app web:backend run --port 8001" },
    { name: "notifications", dir: "notifications", run: "python consumer.py" },
    { name: "orders", dir: "orders", run: "uvicorn app.main:app --port 8002" },
    { name: "payments", dir: "payments", run: "python server.py" },
  ], "docs, frontends and hidden folders aren't services; a shell script in a Procfile can't be recorded");
  const single = tmp("single");
  write(single, { "main.py": "import uvicorn\nif __name__ == '__main__':\n    uvicorn.run(app)\n" });
  assert.deepEqual(detectServices(single).map((s) => [s.dir, s.run]), [[".", "python main.py"]], "a folder that is one app");
});

test("untangled.json is checked before anything starts", () => {
  const dir = tmp("config");
  assert.equal(readConfig(dir), null);
  const cfg = (c) => fs.writeFileSync(path.join(dir, "untangled.json"), typeof c === "string" ? c : JSON.stringify(c));
  cfg("{ nope"); assert.throws(() => readConfig(dir), /isn't valid JSON/);
  cfg({ runs: "r" }); assert.throws(() => readConfig(dir), /needs a "services" list/);
  cfg({ services: [{ name: "a" }] }); assert.throws(() => readConfig(dir), /needs a "run" command/);
  cfg({ services: [{ name: "a", dir: "missing", run: "python a.py" }] }); assert.throws(() => readConfig(dir), /"missing" of service "a" doesn't exist/);
  cfg({ services: [{ name: "a", run: "python a.py" }, { name: "a", run: "python b.py" }] }); assert.throws(() => readConfig(dir), /two services are named "a"/);
  cfg({ services: [{ dir: ".", run: "python a.py" }] }); assert.equal(readConfig(dir).services[0].name, ".");
});

/* Hand-made recordings: an HTTP request to orders that called payments. */
const recording = (service, span, parentSpan, request, calls, hops = [], startedAt = 1000) => ({ format: "untangle-code-trace", version: 2, language: "python",
  service, root: `/repo/${service}`, command: ["app.py"], trace: "a".repeat(32), span, parentSpan, request, startedAt, duration: 30, hops, calls });
const call = (id, parent, name, cls, o = {}) => ({ id, parent, module: "app", cls, name, qualname: cls ? `${cls}.${name}` : name, file: "app.py", line: id * 10, args: [], start: id, end: id + 2, ...o });

test("the Recorded page lists requests and methods, and draws a request or one call of a method", async () => {
  const dir = tmp("recorded"), runs = path.join(dir, "untangled-runs");
  write(dir, { "docs/flow.mmd": "flowchart TD\n  a --> b\n" });
  fs.mkdirSync(runs);
  const orders = recording("orders", "o1", null, { method: "POST", path: "/checkout" },
    [call(1, null, "checkout", null), call(2, 1, "charge", "PaymentsClient", { args: [["amount", "240"]], returns: "'paid'" })],
    [{ span: "h1", method: "POST", host: "payments:80", path: "/charge", caller: 2, at: 3, end: 9, status: 200 }]);
  const payments = recording("payments", "p1", "h1", { method: "POST", path: "/charge" }, [call(1, null, "charge", "Charges", { error: "CardDeclined: no funds" })], [], 1004);
  fs.writeFileSync(path.join(runs, "a-orders-o1.json"), JSON.stringify(orders));
  fs.writeFileSync(path.join(runs, "a-payments-p1.json"), JSON.stringify(payments));
  fs.writeFileSync(path.join(runs, "half.json"), "{ \"format\": ");
  const server = await new Promise((r) => { const s = createLocalApp({ root: dir, services: () => [{ name: "orders", state: "running" }] }).listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (u) => (await fetch(base + u)).json();
  const post = async (u, body, headers = { "X-Requested-With": "untangle" }) => { const r = await fetch(base + u, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  try {
    const list = await get("/api/runs");
    assert.deepEqual(list.services, [{ name: "orders", state: "running" }]);
    assert.equal(list.hits.length, 1);
    assert.deepEqual({ ...list.hits[0], startedAt: undefined }, { trace: "a".repeat(32), title: "POST /checkout", startedAt: undefined, duration: 34, services: ["orders", "payments"], recordings: 2, calls: 3, errors: 1 },
      "services in the order the request reached them; a half-written file is skipped");
    assert.equal((await get("/api/diagrams")).recordings, true);
    assert.ok(!(await get("/api/diagrams")).diagrams.some((d) => d.path.startsWith("untangled-runs/")), "drawn recordings stay out of the file list");

    const { methods } = await get("/api/runs/methods");
    assert.deepEqual(methods.map((m) => [m.qualname, m.service, m.file, m.count, m.errors]).sort(), [
      ["Charges.charge", "payments", "payments/app.py", 1, 1], ["PaymentsClient.charge", "orders", "orders/app.py", 1, 0], ["checkout", "orders", "orders/app.py", 1, 0]]);
    const key = methods.find((m) => m.qualname === "PaymentsClient.charge").key;
    const { calls } = await get(`/api/runs/calls?key=${encodeURIComponent(key)}`);
    assert.deepEqual(calls.map((c) => [c.span, c.call, c.hit, c.returns, c.args]), [["o1", 2, "POST /checkout", "'paid'", [["amount", "240"]]]]);

    assert.equal((await post("/api/runs/open", { trace: "a".repeat(32) }, {})).status, 403, "writes need the app's header");
    assert.equal((await post("/api/runs/open", { trace: "../../etc" })).status, 400);
    assert.equal((await post("/api/runs/open", { trace: "b".repeat(32) })).status, 404);
    const whole = await post("/api/runs/open", { trace: "a".repeat(32) });
    assert.match(whole.body.path, /^untangled-runs\/diagrams\/\d{8}-\d{6}-POST-checkout\.mmd$/);
    const opened = await get(`/api/diagrams/${encodeURIComponent(whole.body.path)}`);
    assert.match(opened.diagram.source, /Client->>orders: POST \/checkout/, "the drawn request opens in the editor like any file");
    const one = await post("/api/runs/open", { trace: "a".repeat(32), span: "o1", call: 2 });
    const src = (await get(`/api/diagrams/${encodeURIComponent(one.body.path)}`)).diagram.source;
    assert.match(src, /title PaymentsClient\.charge in POST \/checkout/);
    assert.match(src, /orders__app->>orders__PaymentsClient: charge\(amount=240\)\n\s+orders__PaymentsClient->>payments: POST \/charge\n\s+payments->>payments__Charges: charge\(\)/,
      "one call, from the function that made it, and into the next service");
    assert.doesNotMatch(src, /^\s+Client->>/m, "only that call, not the whole request");
    assert.equal((await post("/api/runs/open", { trace: "a".repeat(32), span: "o1", call: 99 })).status, 400);
  } finally { server.close(); }
});

/* The real thing: untangled up on a copy of examples/microservices (plain Python, no packages needed). */
const python = spawnSync("python3", ["--version"]).status === 0;
test("untangled up starts every service, records a checkout across them, and stops them all on Ctrl+C", { skip: !python && "python3 isn't installed", timeout: 60000 }, async () => {
  const dir = tmp("up");
  fs.cpSync(path.join(root, "examples/microservices/orders"), path.join(dir, "orders"), { recursive: true });
  fs.cpSync(path.join(root, "examples/microservices/payments"), path.join(dir, "payments"), { recursive: true });
  const pay = 20000 + Math.floor(Math.random() * 20000), ord = pay + 1, ui = ord + 1;
  fs.writeFileSync(path.join(dir, "untangled.json"), JSON.stringify({ services: [
    { name: "payments", dir: "payments", run: `PORT=${pay} python3 app.py` },
    { name: "orders", dir: "orders", run: "python3 app.py", env: { PORT: String(ord), PAYMENTS_URL: `http://127.0.0.1:${pay}` } },
    { name: "gateway", dir: ".", run: `"${process.execPath}" -e "setInterval(()=>{},1000);console.log('gateway up')"` }] }));
  const up = spawn(process.execPath, [path.join(root, "bin/untangle.js"), "up", "--no-open", "--port", String(ui)], { cwd: dir, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
  let out = "";
  up.stdout.on("data", (d) => { out += d; }); up.stderr.on("data", (d) => { out += d; });
  const waitFor = async (url, ok = () => true) => { for (let i = 0; i < 100; i++) { try { const r = await fetch(url); if (ok(r)) return r; } catch { /* not yet */ } await new Promise((r) => setTimeout(r, 100)); } throw new Error(`${url} didn't answer: ${out}`); };
  try {
    await waitFor(`http://127.0.0.1:${pay}/`); await waitFor(`http://127.0.0.1:${ord}/`);
    const res = await fetch(`http://127.0.0.1:${ord}/checkout`, { method: "POST" });
    assert.equal((await res.json()).payment.status, "paid");
    let hits = [];
    for (let i = 0; i < 50 && !hits.some((h) => h.title === "POST /checkout" && h.recordings === 2); i++) { await new Promise((r) => setTimeout(r, 100)); hits = (await (await waitFor(`http://localhost:${ui}/api/runs`)).json()).hits; }
    const checkout = hits.find((h) => h.title === "POST /checkout");
    assert.deepEqual(checkout.services, ["orders", "payments"]);
    const status = (await (await fetch(`http://localhost:${ui}/api/runs`)).json()).services;
    assert.deepEqual(status.map((s) => [s.name, s.state, s.recorded !== false]), [["payments", "running", true], ["orders", "running", true], ["gateway", "running", false]],
      "a service that isn't Python is started too, without recording");
    assert.match(out, /gateway +\| gateway up/);
    assert.match(out, /payments \| /, "each service's output, labelled");
    const page = await fetch(`http://localhost:${ui}/runs`);
    assert.match(await page.text(), /Requests and methods/);
  } finally {
    up.kill("SIGINT");
    await new Promise((r) => (up.exitCode !== null ? r() : up.on("exit", r)));
  }
  assert.equal(up.exitCode, 0, out);
  assert.match(out, /Stopping the services/);
  assert.match(out, /recordings? in untangled-runs/);
  for (const port of [pay, ord]) await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "the services were stopped too");
  const files = fs.readdirSync(path.join(dir, "untangled-runs")).filter((f) => f.endsWith(".json"));
  assert.ok(files.length >= 3, "the readiness checks and the checkout, from both services");
  const docs = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, "untangled-runs", f), "utf8")));
  assert.ok(docs.every((d) => d.root === dir), "recorded with the whole folder as the root, so shared code counts");
  assert.ok(docs.find((d) => d.service === "orders" && d.request.path === "/checkout").calls.some((c) => c.file === "orders/app.py"));
});
