/* `untangled up` (server/up.js) and the "Recorded" page's API (server/local.js, server/runs.js). Run with: npm test */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { splitCommand, recorderArgs, detectServices, readConfig, winQuote, describeService, asInFile } from "../server/up.js";
import { createLocalApp, createIngestApp } from "../server/local.js";
import { RecordingStore, storeDir } from "../server/store.js";
import { runsThisCode } from "../server/compose.js";

const root = path.join(import.meta.dirname, "..");
const win = process.platform === "win32", PY3 = win ? "python" : "python3";
const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `untangle-${name}-`)));
process.env.UNTANGLE_HOME = tmp("home"); // the recordings stores of these tests, not the real ~/.untangled
const write = (dir, files) => { for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); } };

test("on Windows, a service that isn't Python gets one command line, each argument quoted as programs read it back", () => {
  const line = (tokens) => tokens.map(winQuote).join(" ");
  assert.equal(line(["C:\\Program Files\\nodejs\\node.exe", "-e", "setInterval(()=>{},1000);console.log('up')"]),
    `"C:\\Program Files\\nodejs\\node.exe" -e "setInterval(()=>{},1000);console.log('up')"`);
  assert.equal(line(["npm", "run", "dev"]), "npm run dev", "nothing to quote");
  assert.equal(line(["echo", 'say "hi"', "", "a&b", "C:\\dir with space\\"]), 'echo "say \\"hi\\"" "" "a&b" "C:\\dir with space\\\\"');
});

test("a service's run command becomes the recorder's arguments", () => {
  assert.deepEqual(splitCommand(`PORT=8001 DEBUG="a b" python app.py --name 'x y'`), { tokens: ["python", "app.py", "--name", "x y"], env: { PORT: "8001", DEBUG: "a b" } });
  assert.deepEqual(recorderArgs("python3 -u app.py --port 1").args, ["app.py", "--port", "1"]);
  assert.deepEqual(recorderArgs("/opt/venv/bin/python -m myapp.worker").args, ["-m", "myapp.worker"]);
  assert.deepEqual(recorderArgs("worker.py").args, ["worker.py"]);
  const uv = recorderArgs("uvicorn app.main:app --reload --reload-dir src --port 8000 --workers 4");
  assert.deepEqual(uv, { args: ["-m", "uvicorn", "app.main:app", "--reload", "--reload-dir", "src", "--port", "8000", "--workers", "4"], env: {}, notes: [] },
    "uvicorn's reloaded server and its workers are spawned with the recorder in them");
  assert.deepEqual(recorderArgs("flask run --reload --port 8000"), { args: ["-m", "flask", "run", "--reload", "--port", "8000"], env: {}, notes: [] },
    "the recorder puts itself in the command line Flask's reloader starts the server with");
  assert.deepEqual(recorderArgs("python manage.py runserver 8000"), { args: ["manage.py", "runserver", "8000"], env: {}, notes: [] }, "and Django's");
  assert.match(recorderArgs("granian --interface asgi app:app --reload").notes[0], /--reload left out/, "a reloader the recorder doesn't follow");
  assert.match(recorderArgs("granian --interface asgi app:app --workers 4").notes[0], /several workers/, "workers the recorder doesn't follow");
  assert.deepEqual(recorderArgs("hypercorn app:app --workers 4").notes, [], "hypercorn's workers are spawned with the recorder in them");
  assert.deepEqual(recorderArgs("rq worker --url redis://redis:6379 emails").args, ["-m", "rq.cli", "worker", "--url", "redis://redis:6379", "emails"], "rq's command is the module rq.cli");
  assert.deepEqual(recorderArgs("dramatiq tasks --processes 2").args, ["-m", "dramatiq", "tasks", "--processes", "2"]);
  assert.deepEqual(recorderArgs("gunicorn -k gevent app:app --workers 4").notes, [], "gunicorn's workers are forked: all recorded");
  const uw = recorderArgs("uwsgi --http :8000 --wsgi-file app.py --workers 4");
  assert.deepEqual(uw, { args: ["uwsgi", "--http", ":8000", "--wsgi-file", "app.py", "--workers", "4"], env: {}, notes: [] },
    "uWSGI (in C) is handed to the recorder as it is, which starts it with the recorder loaded in it; its workers are all recorded");
  assert.deepEqual(recorderArgs("/srv/venv/bin/uwsgi --ini app.ini").args, ["/srv/venv/bin/uwsgi", "--ini", "app.ini"]);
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

test("the Recorded page lists requests and methods (an old untangled-runs folder read into the store), draws one, pins and clears", async () => {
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
    assert.deepEqual({ ...list.hits[0], startedAt: undefined }, { trace: "a".repeat(32), title: "POST /checkout", startedAt: undefined, duration: 34, services: ["orders", "payments"], recordings: 2, calls: 3, errors: 1, pinned: false },
      "services in the order the request reached them; a half-written file is skipped");
    assert.equal(list.store.count, 2);
    assert.ok(list.store.dir.includes(path.join("projects", "untangle-recorded-")), "kept in the project's own store, outside it");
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
    assert.match(whole.body.path, /^untangled-diagrams\/\d{8}-\d{6}-POST-checkout\.mmd$/);
    const opened = await get(`/api/diagrams/${encodeURIComponent(whole.body.path)}`);
    assert.match(opened.diagram.source, /Client->>orders: POST \/checkout/, "the drawn request opens in the editor like any file");
    const one = await post("/api/runs/open", { trace: "a".repeat(32), span: "o1", call: 2 });
    const src = (await get(`/api/diagrams/${encodeURIComponent(one.body.path)}`)).diagram.source;
    assert.match(src, /title PaymentsClient\.charge in POST \/checkout/);
    assert.match(src, /orders__app->>orders__PaymentsClient: charge\(amount=240\)\n\s+orders__PaymentsClient->>payments: POST \/charge\n(\s+rect .*\n)?\s+payments->>payments__Charges: charge\(\)/,
      "one call, from the function that made it, and into the next service");
    assert.doesNotMatch(src, /^\s+Client->>/m, "only that call, not the whole request");
    assert.equal((await post("/api/runs/open", { trace: "a".repeat(32), span: "o1", call: 99 })).status, 400);

    assert.equal((await post("/api/runs/pin", { trace: "a".repeat(32) })).status, 200);
    assert.equal((await get("/api/runs")).hits[0].pinned, true);
    assert.equal((await post("/api/runs/pin", { trace: "a".repeat(32), pinned: false })).status, 200);
    assert.equal((await get("/api/runs")).hits[0].pinned, false);
    assert.equal((await post("/api/runs/clear", {})).status, 200);
    assert.deepEqual([(await get("/api/runs")).hits, (await get("/api/runs")).store.count], [[], 0], "cleared; the old folder's files aren't read in again");
    assert.equal(fs.readdirSync(runs).length, 3, "the old folder is left as it was");
    assert.equal((await fetch(base + "/api/ingest", { method: "POST", body: "{}" })).status, 403, "no ingest without a token (untangled . alone)");
  } finally { server.close(); }
});

/* The real thing: untangled up on a copy of examples/microservices (plain Python, no packages needed). */
const python = spawnSync(PY3, ["--version"]).status === 0;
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
    assert.deepEqual(status.map((s) => [s.name, s.state, s.recorded !== false]), [["payments", "running", true], ["orders", "running", true], ["gateway", "running", true]],
      "a Node service is started and recorded too, by the Node recorder");
    assert.match(out, /gateway +\| gateway up/);
    assert.match(out, /payments \| /, "each service's output, labelled");
    const page = await fetch(`http://localhost:${ui}/runs`);
    assert.match(await page.text(), /Requests and methods/);
  } finally {
    // Windows has no Ctrl+C to send to another process: there it and the services it started are stopped, and how
    // it stops them itself isn't checked
    if (win) spawnSync("taskkill", ["/pid", String(up.pid), "/T", "/F"], { stdio: "ignore" });
    else up.kill("SIGINT");
    await new Promise((r) => (up.exitCode !== null ? r() : up.on("exit", r)));
  }
  if (!win) {
    assert.equal(up.exitCode, 0, out);
    assert.match(out, /Stopping the services/);
    assert.match(out, /\d+ recordings? kept in .*projects/);
    assert.match(out, /orders +\| untangled: \d+ requests? sent to Untangle/, "sent to the server, not written to files");
  }
  for (const port of [pay, ord]) await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "the services were stopped too");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["orders", "payments", "untangled.json"], "nothing written into the project");
  const store = new RecordingStore(storeDir(dir));
  try {
    assert.deepEqual(fs.readdirSync(store.inbox), [], "every recording reached the server (none fell back to the inbox)");
    const docs = store.summaries().map((s) => store.doc(s.rowId));
    assert.ok(docs.length >= 3, "the readiness checks and the checkout, from both services");
    assert.ok(docs.every((d) => d.root === dir), "recorded with the whole folder as the root, so shared code counts");
    const checkout = docs.find((d) => d.service === "orders" && d.request.path === "/checkout");
    assert.ok(checkout.calls.some((c) => c.file === "orders/app.py"));
    assert.ok(!docs.some((d) => (d.hops || []).some((h) => h.path === "/api/ingest")), "sending a recording is never recorded");
  } finally { store.close(); }
});

/* ---- Docker Compose (server/compose.js) ---- */
import { planCompose, dockerfileInfo, findComposeFile } from "../server/compose.js";

test("Compose: the compose file is found in a folder below (deploy/compose/), and `uv run` services are recorded through uv", () => {
  const dir = tmp("compose-deep");
  write(dir, { "deploy/compose/docker-compose.yml": "services: {}\n", "docs/old/compose.yaml": "services: {}\n", "node_modules/compose.yaml": "" });
  assert.equal(findComposeFile(dir), "deploy/compose/docker-compose.yml", "the first in name order at the shallowest level");
  write(dir, { "compose.yaml": "services: {}\n" });
  assert.equal(findComposeFile(dir), "compose.yaml", "the folder's own first");
  const plan = planCompose({ name: "platform", services: {
    time: { build: { context: dir }, working_dir: "/app", command: ["uv", "run", "--no-sync", "--package", "time-service", "uvicorn", "time_service.main:app", "--port", "8000"] },
    views: { build: { context: dir }, working_dir: "/app", entrypoint: ["uv", "run"], command: ["-m", "uvicorn", "views_service.main:app"] },
    tool: { build: { context: dir }, working_dir: "/app", command: ["uv", "run", "node", "x.js"] },
  } }, { runs: "/r", tracer: "/t/flowtrace.py" });
  const by = Object.fromEntries(plan.services.map((s) => [s.name, s]));
  assert.deepEqual(by.time.command.slice(0, 6), ["uv", "run", "--no-sync", "--package", "time-service", "python"]);
  assert.deepEqual(by.time.command.slice(-5), ["-m", "uvicorn", "time_service.main:app", "--port", "8000"]);
  assert.deepEqual(by.views.command.slice(0, 3), ["uv", "run", "python"]);
  assert.deepEqual(by.views.command.slice(-3), ["-m", "uvicorn", "views_service.main:app"]);
  assert.deepEqual(plan.override.services.views.entrypoint, [], "the uv entrypoint is folded into the command");
  assert.deepEqual([by.tool.recorded, plan.override.services.tool.command, plan.override.services.tool.environment.NODE_OPTIONS.includes("untangle-node.cjs")], [true, undefined, true],
    "uv run node: Node, recorded through NODE_OPTIONS, its command as it was");
});

test("Compose: Python services get the recorder in their container; databases and the rest run as they are", () => {
  const dir = tmp("compose");
  write(dir, { "app/Dockerfile": "FROM python:3.12-slim AS base\nWORKDIR /tmp\nFROM base\nWORKDIR /srv\nWORKDIR app\nCMD [\"uvicorn\", \"main:app\", \"--host\", \"0.0.0.0\"]\n",
    "docker-compose.yml": "services: {}\n" });
  assert.equal(findComposeFile(dir), "docker-compose.yml");
  assert.deepEqual(dockerfileInfo({ build: { context: path.join(dir, "app") } }), { cmd: ["uvicorn", "main:app", "--host", "0.0.0.0"], entrypoint: [], workdir: "/srv/app" });
  const config = { name: "shop", services: {
    api: { build: { context: path.join(dir, "app") }, volumes: [{ type: "bind", source: path.join(dir, "app"), target: "/srv/app" }],
      command: ["uvicorn", "main:app", "--reload", "--port", "8000"], environment: { DB: "postgres://db/shop" } },
    worker: { image: "shop-worker", command: "celery -A tasks worker -c 2" },
    scheduler: { image: "shop-scheduler" },
    entry: { image: "py-entry", working_dir: "/code", entrypoint: ["python", "-m", "jobs.run"] },
    script: { image: "scripted" },
    venv: { image: "venv-app", command: ["/opt/venv/bin/python", "app.py"] },
    db: { image: "postgres:16" },
    cache: { image: "redis:7", command: ["redis-server", "--appendonly", "yes"] },
    rooted: { image: "rooted", command: ["python", "-m", "http.server"] },
  } };
  const images = {
    "shop-worker": { cmd: [], entrypoint: [], workdir: "/app" },
    "shop-scheduler": { cmd: ["celery", "-A", "tasks", "beat"], entrypoint: [], workdir: "/app" },
    "py-entry": { cmd: ["--fast"], entrypoint: ["/bin/sh"], workdir: "/" },
    scripted: { cmd: ["gunicorn", "app:app"], entrypoint: ["docker-entrypoint.sh"], workdir: "/srv" },
    "venv-app": { cmd: [], entrypoint: [], workdir: "/opt/app" },
    "postgres:16": { cmd: ["postgres"], entrypoint: ["docker-entrypoint.sh"], workdir: "/" },
    rooted: { cmd: [], entrypoint: [], workdir: "" },
  };
  const { services, override } = planCompose(config, { runs: "/runs", images, tracer: "/u/flowtrace.py" });
  const by = Object.fromEntries(services.map((s) => [s.name, s]));
  assert.deepEqual(services.filter((s) => s.recorded).map((s) => s.name), ["api", "worker", "scheduler", "entry", "script", "venv"]);
  assert.match(by.db.why, /docker-entrypoint\.sh|postgres isn't a Python program/);
  assert.equal(by.cache.why, "redis-server isn't a Python program");
  assert.match(by.rooted.why, /working directory is \//);
  const api = override.services.api;
  assert.deepEqual(api.command.slice(0, 4), ["sh", "-c", 'exec "$(command -v python || command -v python3)" "$@"', "untangled"]);
  assert.deepEqual(api.command.slice(4), ["/untangled/flowtrace.py", "--requests", "--lines", "--runs", "/untangled/runs", "--service", "api", "--root", "/srv/app",
    "--host-root", path.join(dir, "app"), "-m", "uvicorn", "main:app", "--reload", "--port", "8000"]);
  assert.deepEqual(api.volumes, ["/u/flowtrace.py:/untangled/flowtrace.py:ro", "/runs:/untangled/runs"]);
  assert.equal(api.environment.PYTHONUNBUFFERED, "1");
  assert.equal(api.entrypoint, undefined, "no entrypoint to replace");
  assert.ok(!by.api.notes.some((n) => /--reload/.test(n)), "uvicorn's reloader spawns the server with the recorder in it");
  assert.equal(by.api.hostRoot, path.join(dir, "app"), "the bind mount says where the code is here");
  assert.deepEqual(override.services.worker.command.slice(-7), ["-m", "celery", "-A", "tasks", "worker", "-c", "2"]);
  assert.deepEqual(override.services.scheduler.command.slice(-5), ["-m", "celery", "-A", "tasks", "beat"], "the image's CMD is used");
  assert.equal(by.worker.hostRoot, null);
  assert.match(by.worker.notes.at(-1), /isn't mounted/);
  // A Python entrypoint is folded into the command (and replaced); a shell-script entrypoint stays and runs ours.
  assert.deepEqual(override.services.entry.entrypoint, []);
  assert.deepEqual(override.services.entry.command.slice(-2), ["-m", "jobs.run"], "a compose entrypoint drops the image's CMD");
  assert.equal(override.services.script.entrypoint, undefined);
  assert.deepEqual(override.services.script.command.slice(-3), ["-m", "gunicorn", "app:app"]);
  assert.equal(override.services.venv.command[0], "/opt/venv/bin/python", "an explicit interpreter is kept");
  assert.deepEqual(override.services.venv.command.slice(-1), ["app.py"]);
  assert.ok(!override.services.db && !override.services.cache && !override.services.rooted);

  const picked = planCompose(config, { runs: "/runs", images, only: ["api"], skip: ["api"], record: ["cache"] });
  assert.equal(picked.services.find((s) => s.name === "api").why, "left out");
  assert.deepEqual(Object.keys(planCompose(config, { runs: "/runs", images, only: ["api", "worker"] }).override.services), ["api", "worker"]);
  const unbuilt = planCompose({ name: "x", services: { web: { image: "nothing-here" } } }, { runs: "/runs" });
  assert.match(unbuilt.services[0].why, /isn't here yet/);
});

/* With Docker running (UNTANGLE_TEST_DOCKER=1; CI's docker job): the example shop in examples/compose, for real, with
   a Node gateway container in front, so one request goes Node → Python → Redis → Celery. Its images are
   built from mirror.gcr.io, so Docker Hub's pull limit doesn't apply; a CA file for a proxy can be given in
   UNTANGLE_TEST_DOCKER_CA. */
const docker = process.env.UNTANGLE_TEST_DOCKER === "1";
test("Compose for real: an order is followed from a Node container to the API's, through Redis, into the Celery worker's, and sent to Untangle's store", { skip: !docker && "set UNTANGLE_TEST_DOCKER=1 to run it", timeout: 600000 }, async () => {
  const dir = tmp("compose-real");
  fs.cpSync(path.join(root, "examples/compose"), dir, { recursive: true });
  let dockerfile = fs.readFileSync(path.join(dir, "app/Dockerfile"), "utf8").replace("FROM python:3.12-slim", "FROM mirror.gcr.io/library/python:3.12-slim");
  if (process.env.UNTANGLE_TEST_DOCKER_CA) {
    fs.copyFileSync(process.env.UNTANGLE_TEST_DOCKER_CA, path.join(dir, "app/ca.crt"));
    dockerfile = dockerfile.replace(/^(FROM .*)$/m, "$1\nCOPY ca.crt /ca.crt\nENV PIP_CERT=/ca.crt");
  }
  fs.writeFileSync(path.join(dir, "app/Dockerfile"), dockerfile);
  const port = 18000 + Math.floor(Math.random() * 1000);
  write(dir, { "gateway/server.cjs": `const http = require("node:http");
async function order(query) {
  const res = await fetch("http://api:8000/orders" + query, { method: "POST" });
  return res.json();
}
http.createServer(async (req, res) => {
  const out = await order(req.url.slice(req.url.indexOf("?")));
  res.end(JSON.stringify(out));
}).listen(3000, () => console.log("gateway ready"));
` });
  fs.writeFileSync(path.join(dir, "docker-compose.yml"), fs.readFileSync(path.join(dir, "docker-compose.yml"), "utf8")
    .replace("image: redis:7-alpine", "image: mirror.gcr.io/library/redis:7-alpine").replaceAll("build: ./app", process.env.UNTANGLE_TEST_DOCKER_CA ? "build: {context: ./app, network: host}" : "build: ./app") // the host's network, for a proxy there
    .replace('    ports:\n      - "8000:8000"\n', "") + `
  gateway:
    image: mirror.gcr.io/library/node:22-slim
    command: node server.cjs
    working_dir: /srv/gateway
    init: true
    ports:
      - "${port}:3000"
    volumes:
      - ./gateway:/srv/gateway
    depends_on: [api]
`);
  const up = spawn(process.execPath, [path.join(root, "bin/untangle.js"), "up", "--no-open", "--port", String(port + 1000)], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  up.stdout.on("data", (d) => { log += d; }); up.stderr.on("data", (d) => { log += d; });
  const until = async (ok, what, secs = 300) => { for (let i = 0; i < secs * 2 && up.exitCode === null && !(await ok()); i++) await new Promise((r) => setTimeout(r, 500)); if (up.exitCode !== null || !(await ok())) throw new Error(`${what}:\n${log.slice(-1500)}`); };
  const page = async () => (await fetch(`http://localhost:${port + 1000}/api/runs`)).json();
  try {
    await until(() => /celery@\S+ ready/.test(log) && /Uvicorn running/.test(log) && /gateway ready/.test(log), "the containers didn't start");
    assert.match(log, /api\s+recorded \(code in \/app, here app\)/);
    assert.match(log, /gateway\s+recorded \(code in \/srv\/gateway, here gateway\)/);
    assert.match(log, /redis\s+runs as usual: redis-server isn't a Python program/);
    const res = await fetch(`http://localhost:${port}/buy?item=mug&qty=5`, { method: "POST" });
    assert.equal((await res.json()).total, 6000);
    let hit;
    await until(async () => { hit = (await page()).hits.find((h) => h.title === "POST /buy?item=mug&qty=5"); return hit && hit.recordings === 4; }, "not every container's recording arrived", 40);
    assert.deepEqual((await page()).services.map((s) => [s.name, s.recorded]).sort(), [["api", true], ["gateway", true], ["redis", false], ["worker", true]]);
    assert.deepEqual([hit.services, hit.errors], [["gateway", "api", "worker"], 1], "one error, though it went up through two functions");
    assert.doesNotMatch(log, /couldn't send a recording/, "sent to Untangle, not left in the fallback folder");
    assert.ok(!fs.existsSync(path.join(dir, "untangled-runs")), "nothing written into the project");
    const dbg = await (await fetch(`http://localhost:${port + 1000}/api/debug?trace=${hit.trace}`)).json();
    const gw = dbg.recordings.map((r) => r.doc).find((d) => d.service === "gateway");
    assert.ok(gw.steps.length >= 4 && gw.calls.some((c) => c.name === "order"), "the Node container too, line by line");
    const opened = await (await fetch(`http://localhost:${port + 1000}/api/runs/open`, { method: "POST", headers: { "content-type": "application/json", "X-Requested-With": "untangle" }, body: JSON.stringify({ trace: hit.trace }) })).json();
    const src = fs.readFileSync(path.join(dir, opened.path), "utf8");
    assert.match(src, /api__OrderService-\)celery__Celery_queue_: send task reserve_stock/);
    assert.match(src, /worker--xcelery__Celery_queue_: FAILURE: OutOfStock: no mug left/);
    assert.match(src, /%% code: \d+ app\/tasks\.py:\d+ raise OutOfStock/, "code locations are paths in this folder");
  } finally {
    const exited = new Promise((r) => (up.exitCode !== null ? r() : up.on("exit", r)));
    up.kill("SIGINT");
    await exited;
  }
  const states = spawnSync("docker", ["compose", "ps", "--all", "--format", "{{.Service}} {{.ExitCode}}"], { cwd: dir, encoding: "utf8" }).stdout.trim().split("\n").sort();
  assert.deepEqual(states.map((s) => s.split(" ")[0]), ["api", "gateway", "redis", "worker"]);
  assert.deepEqual(states.filter((s) => !s.startsWith("gateway")), ["api 0", "redis 0", "worker 0"], "every container stopped cleanly");
  spawnSync("docker", ["compose", "down", "--rmi", "local"], { cwd: dir });
});

/* ---- recordings sent to the server (POST /api/ingest) instead of written to files ---- */
import http from "node:http";
import zlib from "node:zlib";

test("POST /api/ingest takes a recording only with the token, whatever the Host (a container's host.docker.internal), and the ingest-only app nothing else", async () => {
  const dir = tmp("ingest"), store = new RecordingStore(path.join(tmp("ingest-store"), "s")), token = "t".repeat(48);
  const doc = { ...recording("api", "x1", null, { method: "GET", path: "/hello" }, [call(1, null, "hello", null)]), trace: "c".repeat(32) };
  const app = createLocalApp({ root: dir, store, token });
  const servers = await Promise.all([app, createIngestApp(store, token)].map((a) => new Promise((r) => { const s = http.createServer(a).listen(0, "127.0.0.1", () => r(s)); })));
  const send = (server, { tok = token, host = "host.docker.internal:4747", body = zlib.gzipSync(JSON.stringify(doc)), path: p = "/api/ingest", method = "POST" } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, path: p, method, headers: { Host: host, "Content-Type": "application/x-untangle-recording+gzip", ...(tok ? { "X-Untangle-Token": tok } : {}) } }, (res) => {
      let text = ""; res.on("data", (d) => { text += d; }); res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject); req.end(body);
  });
  try {
    for (const server of servers) {
      assert.equal((await send(server, { tok: null })).status, 401);
      assert.equal((await send(server, { tok: "x".repeat(48) })).status, 401);
      assert.equal((await send(server, { body: "not json" })).status, 400);
    }
    assert.deepEqual(JSON.parse((await send(servers[0])).text), { ok: true, added: true });
    assert.deepEqual(JSON.parse((await send(servers[1])).text), { ok: true, added: false }, "the same store, the same recording");
    assert.equal(store.hits()[0].title, "GET /hello");
    assert.equal((await send(servers[0], { p: "/api/runs", method: "GET", body: "" })).status, 403, "everything else answers on localhost only");
    assert.equal((await send(servers[1], { p: "/api/runs", method: "GET", body: "" })).status, 404, "the ingest-only app has nothing else");
  } finally { for (const s of servers) s.close(); store.close(); }
});

test("the recorder sends to the collector, and when it can't reach it writes the file instead", { skip: !python && "python3 isn't installed", timeout: 60000 }, async () => {
  const dir = tmp("fallback"), runs = path.join(dir, "inbox");
  fs.cpSync(path.join(root, "examples/microservices/payments"), path.join(dir, "payments"), { recursive: true });
  fs.mkdirSync(runs);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const srv = spawn(PY3, [path.join(root, "bin/flowtrace.py"), "--requests", "--runs", runs, "--service", "payments", "--root", dir, "payments/app.py"],
    { cwd: dir, env: { ...process.env, PORT: String(port), UNTANGLE_COLLECTOR: "http://127.0.0.1:9/api/ingest", UNTANGLE_TOKEN: "abc" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  srv.stdout.on("data", (d) => { out += d; }); srv.stderr.on("data", (d) => { out += d; });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    await fetch(`http://127.0.0.1:${port}/charge`, { method: "POST", body: JSON.stringify({ amount: 5 }), headers: { "content-type": "application/json" } });
    for (let i = 0; i < 50 && (fs.readdirSync(runs).filter((f) => f.endsWith(".json")).length < 2 || !out.includes("couldn't send")); i++) await new Promise((r) => setTimeout(r, 100));
    const files = fs.readdirSync(runs).filter((f) => f.endsWith(".json"));
    assert.ok(files.length >= 2, `written to the folder instead: ${out}`);
    assert.match(out, /couldn't send a recording to Untangle at http:\/\/127\.0\.0\.1:9\/api\/ingest/);
    assert.equal(out.match(/couldn't send a recording/g).length, 1, "said once");
  } finally { srv.kill("SIGKILL"); }
});

test("Compose: each recorded service sends its recordings to the server, as host.docker.internal (told where that is on Linux)", () => {
  const config = { name: "p", services: { api: { image: "python:3.12", command: ["uvicorn", "main:app"], working_dir: "/app" }, db: { image: "postgres:16" } } };
  const collector = { url: "http://host.docker.internal:4747/api/ingest", token: "tok" };
  const linux = planCompose(config, { runs: "/inbox", tracer: "/t.py", collector, hostGateway: true }).override.services;
  assert.deepEqual(Object.keys(linux), ["api"]);
  assert.equal(linux.api.environment.UNTANGLE_COLLECTOR, collector.url);
  assert.equal(linux.api.environment.UNTANGLE_TOKEN, "tok");
  assert.deepEqual(linux.api.extra_hosts, ["host.docker.internal:host-gateway"]);
  assert.deepEqual(linux.api.volumes, ["/t.py:/untangled/flowtrace.py:ro", "/inbox:/untangled/runs"], "the inbox, for when it can't reach the server");
  const desktop = planCompose(config, { runs: "/inbox", tracer: "/t.py", collector }).override.services;
  assert.equal(desktop.api.extra_hosts, undefined, "Docker Desktop knows host.docker.internal");
});

test("Node services are found (a start script, or a file that starts a server) and recorded: with untangled up, and with Compose", async () => {
  const { looksNode } = await import("../server/up.js");
  const dir = tmp("detect-node");
  write(dir, {
    "gateway/package.json": JSON.stringify({ scripts: { start: "node src/server.js" } }),
    "web/package.json": JSON.stringify({ scripts: { start: "vite --port 5173" } }),
    "hooks/index.mjs": "import express from 'express';\nconst app = express();\napp.listen(3000);\n",
    "scripts/tool.js": "console.log('not a server');\n",
  });
  assert.deepEqual(detectServices(dir).map(({ name, run }) => [name, run]), [["gateway", "npm start"], ["hooks", "node index.mjs"]],
    "a frontend's dev server (vite) isn't one; nor is a script that serves nothing");
  assert.deepEqual([["npm", "start"], ["node", "a.js"], ["C:\\nodejs\\npx.cmd", "x"], ["nodemon"], ["python3", "a.py"], ["bun", "a.ts"]].map(looksNode), [true, true, true, true, false, false]);

  const config = { name: "p", services: { web: { image: "node:22", command: ["npm", "start"], working_dir: "/srv/web", volumes: [], environment: { NODE_OPTIONS: "--max-old-space-size=512" } },
    api: { image: "python:3.12", command: ["python", "app.py"], working_dir: "/app" } } };
  const plan = planCompose(config, { runs: "/inbox", tracer: "/t.py", nodeRecorder: "/u/untangle-node.mjs", collector: { url: "http://host.docker.internal:1/api/ingest", token: "t" }, hostGateway: true });
  const web = plan.override.services.web;
  assert.equal(web.command, undefined, "its own command, as it is");
  assert.equal(web.environment.NODE_OPTIONS, "--max-old-space-size=512 --require /untangled/untangle-node.cjs", "the service's own NODE_OPTIONS kept");
  assert.deepEqual([web.environment.UNTANGLE_SERVICE, web.environment.UNTANGLE_ROOT, web.environment.UNTANGLE_COLLECTOR], ["web", "/srv/web", "http://host.docker.internal:1/api/ingest"]);
  assert.deepEqual(web.volumes.map((v) => v.replace(/^.*?:(?=\/untangled)/, "")), ["/untangled/untangle-node.mjs:ro", "/untangled/untangle-node.cjs:ro", "/untangled/node_modules/acorn:ro", "/untangled/runs"]);
  assert.ok(plan.services.find((s) => s.name === "web").recorded);
  assert.equal(web.environment.UNTANGLE_LINES, "1", "line by line, unless --no-lines");
  const callsOnly = planCompose(config, { runs: "/inbox", tracer: "/t.py", nodeRecorder: "/u/untangle-node.mjs", lines: false });
  assert.equal(callsOnly.override.services.web.environment.UNTANGLE_LINES, "", "--no-lines, whatever the service's own environment says");
  assert.ok(plan.override.services.api.command.includes("/untangled/flowtrace.py"), "the Python one as before");
});

test("up --dry-run says how each service would start and whether it's recorded, a Node one included", () => {
  const dir = tmp("dry");
  const line = (s) => describeService(dir, { name: "x", dir: ".", ...s });
  assert.match(line({ run: "python app.py", python: "py" }), /^x: in \., \S+ flowtrace\.py app\.py$/);
  assert.equal(line({ run: "PORT=1 npm start" }), "x: in ., PORT=1 npm start\n  note: Node: recorded by the Node recorder");
  assert.match(line({ run: "node a.js", record: false }), /note: not recorded \("record": false\)/);
  assert.match(line({ run: "redis-server" }), /note: not recorded: started as it is/);
  assert.match(line({ run: "python" }), /^x: can't be started: /);
});

test("services are found where they have to be run from: a package's relative imports, a folder shared by services, create_app(), Celery", () => {
  const found = (files) => { const dir = tmp("home"); write(dir, files); return { dir, list: detectServices(dir).map((s) => [s.name, s.dir, s.run]) }; };
  const shop = found({ "app/__init__.py": "", "app/main.py": "from fastapi import FastAPI\nfrom . import models\nfrom .routers import books\n\napp = FastAPI()\n", "app/models.py": "", "app/routers/books.py": "" });
  assert.deepEqual(shop.list, [[path.basename(shop.dir), ".", "uvicorn app.main:app --port 8000"]], "from . import: run from the folder the package is in, and it's the project itself");
  const win = process.platform === "win32" ? " --pool=solo" : "";
  assert.deepEqual(found({
    "api/app.py": "from flask import Flask\nfrom common.db import connect\nfrom api.routes.orders import bp\n\ndef create_app():\n    app = Flask(__name__)\n    return app\n", "api/routes/orders.py": "bp = 1\n", "common/db.py": "",
    "worker/celery_app.py": "from celery import Celery\ncelery = Celery('worker')\n", "worker/tasks.py": "from worker.celery_app import celery\nfrom common.db import connect\n\n@celery.task\ndef send(): pass\n",
  }).list, [["api", ".", "flask --app api.app:create_app run --port 8000"], ["worker", ".", `celery -A worker.tasks worker --loglevel=info${win}`]], "the worker starts with the file that has the tasks");
  assert.deepEqual(found({ "shop/__init__.py": "from flask import Flask\n\ndef create_app(config=None):\n    return Flask(__name__)\n" }).list.map((s) => s.slice(1)), [[".", "flask --app shop:create_app run --port 8000"]]);
  assert.deepEqual(found({ "api/main.py": "from fastapi import FastAPI\ndef create_app(db):\n    return FastAPI()\n" }).list, [], "one that needs arguments can't be started by name");
  assert.deepEqual(found({ "api/main.py": "import redis\nfrom fastapi import FastAPI\napp = FastAPI()\n", "redis/redis.conf": "" }).list, [["api", "api", "uvicorn main:app --port 8000"]], "a folder of settings isn't the redis it imports");
  assert.deepEqual(found({ "proj/celery.py": "from celery import Celery\napp = Celery('proj', include=['proj.tasks'])\n", "proj/tasks.py": "from .celery import app\n@app.task\ndef a(): pass\n" }).list.map((s) => s.slice(1)), [[".", `celery -A proj.celery worker --loglevel=info${win}`]]);
});

test("where Node shows the line an error came from, it's the one in the file, not what the recorder made of it", () => {
  const dir = tmp("as-in-file"), file = path.join(dir, "server.js");
  fs.writeFileSync(file, "function start() {\n  throw new Error('no database');\n}\n");
  const clean = asInFile();
  assert.deepEqual([`${file}:2`, "  __untangle$f&&__untangle$f.l(2,{});throw new Error('no database');", "      ^", "", "Error: no database", "    at start"].map(clean), [`${file}:2`, "  throw new Error('no database');", null, "", "Error: no database", "    at start"]);
  assert.deepEqual([`${file}:2`, "  throw 1", "  ^"].map(asInFile()), [`${file}:2`, "  throw 1", "  ^"], "other output stays as it is");
});

test("untangled up: options before the folder, what a stopped service says, and Ctrl+C stops what npm started too", { skip: process.platform === "win32" && "signals", timeout: 60000 }, async () => {
  const dir = tmp("up-stop"), cli = path.join(import.meta.dirname, "..", "bin", "untangle.js");
  const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  write(dir, { "web/package.json": JSON.stringify({ scripts: { start: "node server.js" } }), "web/server.js": `require("http").createServer((q, s) => s.end("hi")).listen(${port}, "127.0.0.1");\n`,
    "broken/package.json": JSON.stringify({ scripts: { start: "node server.js" } }), "broken/server.js": "function start() {\n  throw new Error('no database');\n}\nstart();\n" });
  const env = { ...process.env, UNTANGLE_HOME: tmp("up-stop-home") }, run = (...args) => spawnSync(process.execPath, [cli, "up", ...args], { cwd: dir, env, encoding: "utf8" });
  assert.match(run("--no-lines", "--dry-run").stdout, /web/, "--no-lines isn't the folder's name");
  assert.match(run("--nope").stderr, /Unknown option --nope/);
  const up = spawn(process.execPath, [cli, "up", "--no-open", "--no-lines", "--port", String(port + 1)], { cwd: dir, env });
  let out = ""; up.stdout.on("data", (d) => { out += d; }); up.stderr.on("data", (d) => { out += d; });
  const answers = async () => { try { return await (await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: "close" } })).text(); } catch { return null; } };
  const until = async (ok) => { for (let i = 0; i < 200; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 100)); } throw new Error(out); };
  await until(async () => (await answers()) === "hi" && /broken \| ended by itself/.test(out));
  assert.match(out, /broken \| ended by itself \(exit code 1\)/);
  assert.match(out, /broken \| {3}throw new Error\('no database'\);/, "the line as it's in the file");
  const t = Date.now();
  up.kill("SIGINT"); // only Untangle's own process, as an editor's stop button does
  await new Promise((r) => up.once("exit", r));
  assert.equal(await answers(), null, "npm, its shell and the server have all stopped");
  assert.ok(Date.now() - t < 9000, "without waiting to be killed");
});

test("a compose file that only runs the published image doesn't stand for the code in the folder; a server in a part of a Node project is run from its top", () => {
  const dir = tmp("published");
  write(dir, { "package.json": JSON.stringify({ scripts: { build: "x" } }), "server/server.js": "require('http').createServer(() => {}).listen(1)\n", "data/app.db": "", "api/main.py": "", "install/package.json": JSON.stringify({ scripts: { start: "node setup.js" } }) });
  assert.deepEqual(detectServices(dir).map((s) => [s.dir, s.run]), [[".", "node server/server.js"]], "nor is install/ a service");
  const bind = (source) => ({ image: "x/app:2", volumes: [{ type: "bind", source: path.join(dir, source), target: "/data" }] });
  assert.equal(runsThisCode({ services: { app: bind("data"), db: { image: "postgres" } } }, dir), false, "a folder of data isn't code");
  assert.equal(runsThisCode({ services: { app: bind("api") } }, dir), true);
  assert.equal(runsThisCode({ services: { app: { build: { context: path.join(dir, "api") } } } }, dir), true);
});

test("a damaged store is set aside, and a full disk is said, not hidden", () => {
  const dir = path.join(tmp("damaged"), "s"), rec = (i) => ({ format: "untangle-code-trace", version: 2, service: "a", trace: String(i).padStart(32, "0"), span: String(i).padStart(16, "0"), request: { method: "GET", path: `/${i}`, status: 200 }, startedAt: Date.now(), duration: 1, hops: [], calls: [{ id: 1, name: "f", qualname: "f", file: "a.py", line: 1, args: [["x", "y".repeat(3000) + i]], start: 0, end: 1 }] });
  let store = new RecordingStore(dir);
  for (let i = 1; i <= 60; i++) store.add(rec(i));
  store.close();
  const file = path.join(dir, "recordings.db");
  assert.ok(!fs.existsSync(`${file}-wal`), "closed: nothing left beside it");
  assert.ok(fs.statSync(file).size < 400_000);
  fs.truncateSync(file, Math.floor(fs.statSync(file).size / 2));
  const said = [], write_ = process.stderr.write;
  process.stderr.write = (t) => { said.push(t); return true; };
  try { store = new RecordingStore(dir); } finally { process.stderr.write = write_; }
  assert.match(said.join(""), /damaged[\s\S]*a new, empty one was started/);
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes("damaged-")).length, 1, "kept, for whoever wants to try and save it");
  assert.equal(store.add(rec(99)).added, true);
  assert.deepEqual([store.stats().count, store.stats().onDisk > 0, store.stats().full], [1, true, undefined]);
  store.q.insert = { run() { throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 }); } };
  assert.throws(() => store.add(rec(100)), (e) => e.status === 507 && /disk is full/.test(e.message));
  assert.equal(store.stats().full, true);
  store.close();
});
