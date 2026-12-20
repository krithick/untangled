/* The Node.js recorder (bin/untangle-node.mjs): the transform that wraps each function, and a Node service recorded
   with the Python ones (examples/microservices: the gateway in front of orders and payments). */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import vm from "node:vm";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { transform, inside } from "../bin/untangle-node.mjs";
import { createLocalApp } from "../server/local.js";
import { RecordingStore } from "../server/store.js";

const root = path.join(import.meta.dirname, "..");
const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `untangle-${name}-`)));
process.env.UNTANGLE_HOME = tmp("home");
const win = process.platform === "win32", PY3 = win ? "python" : "python3";
const python = spawnSync(PY3, ["--version"]).status === 0;

test("each function is wrapped without changing what the code does, on the lines it was on", async () => {
  const src = [
    "function add(a, b = 2) { return a + b; }",
    "const mul = (a, b) => a * b;",
    "const obj = { name: 'o', greet() { return 'hi ' + this.name; }, get upper() { return this.name.toUpperCase(); }, set nm(v) { this.name = v; } };",
    "class Base { constructor(x) { this.x = x; } who() { return 'base' + this.x; } }",
    "class Kid extends Base {",
    "  constructor(x) { super(x * 2); this.k = true; }",
    "  who() { return 'kid:' + super.who(); }",
    "  static make() { return new Kid(1); }",
    "  field = () => this.x;",
    "}",
    "function strict() { 'use strict'; return this === undefined; }",
    "function count() { return arguments.length; }",
    "function destr({ a, b: [c] }, ...rest) { return a + c + rest.length; }",
    "async function later(v) { await null; return v * 10; }",
    "async function fails() { await null; throw new RangeError('later'); }",
    "const objArrow = () => ({ ok: 1 });",
    "function* gen() { yield 1; yield 2; }",
    "function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }",
    "const curried = (a) => (b) => (c) => a + b + c;",
    "async function main() {",
    "  const out = [add(1), mul(3, 4), obj.greet(), obj.upper];",
    "  obj.nm = 'x'; out.push(obj.name);",
    "  const k = new Kid(5); out.push(k.who(), k.k, Kid.make().x, k.field());",
    "  out.push(strict(), count(1, 2, 3), destr({ a: 1, b: [2] }, 9, 9), await later(4), JSON.stringify(objArrow()), [...gen()].join(), fact(5), curried(1)(2)(3));",
    "  try { await fails(); } catch (e) { out.push(e.name + ':' + e.message); }",
    "  return out;",
    "}",
    "main();"].join("\n");
  const wrapped = transform(src, "/project/app.js", "script");
  assert.equal(wrapped.split("\n").length, src.split("\n").length, "no lines added");
  const calls = [];
  const hooks = { f: (file, fns) => ({ file, fns }), c: (h, i, args, fn) => { calls.push(`${h.fns[i][1]}:${h.fns[i][3]}(${args.length})`); return fn(); } };
  const run = (code) => vm.runInNewContext(code, { __untangle: hooks });
  const plain = await run(src), recorded = await run(wrapped);
  assert.equal(JSON.stringify(recorded), JSON.stringify(plain), "the same results: this, arguments, super, getters and setters, defaults, async, \"use strict\"");
  assert.ok(calls.includes("Kid.constructor:6(1)") && calls.includes("Base.constructor:4(1)") && calls.includes("destr:13(3)") && calls.includes("later:14(1)"), calls.join(" "));
  assert.equal(calls.filter((c) => c.startsWith("fact:")).length, 5, "each call, recursion too");
  assert.ok(!calls.some((c) => c.startsWith("gen")), "generators are left as they are");
  assert.equal(transform("const x: number = 1;\nfunction f(a: string) { return a; }", "/p/a.ts", "module"), null, "TypeScript (as tsx loads it): left as it is");
  assert.equal(transform("const x = 1;", "/p/a.js", "module"), null, "nothing to wrap");
  const named = transform("app.get('/users/:id', async (req, res) => { res.end(); });\nexports.handler = function () {};\n", "/p/r.js", "script");
  assert.match(named, /\["get \/users\/:id","get \/users\/:id",null,1,\["req","res"\]/, "a route's callback is named after its route");
  assert.match(named, /\["handler","handler",null,2,\[\]/);
});

test("only the program's own files are wrapped: not node_modules, not other folders", () => {
  const r = path.join(os.tmpdir(), "proj");
  assert.equal(inside(path.join(r, "src", "app.js"), r), true);
  assert.equal(inside(path.join(r, "dist", "main.cjs"), r), true);
  assert.equal(inside(path.join(r, "node_modules", "express", "index.js"), r), false);
  assert.equal(inside(path.join(r, "src", "data.json"), r), false);
  assert.equal(inside(path.join(os.tmpdir(), "other", "app.js"), r), false);
});

/* Starts the example's three services, recorded and sending to a collector (null: writing into runs), and gives
   their ports. */
async function startExample(dir, { collector = null, token = "", recorder = path.join(root, "bin/untangle-node.mjs"), runs }) {
  const base = 20000 + Math.floor(Math.random() * 20000), [pay, ord, gw] = [base, base + 1, base + 2];
  const send = collector ? { UNTANGLE_COLLECTOR: collector, UNTANGLE_TOKEN: token } : {};
  const procs = [
    spawn(PY3, [path.join(root, "bin/flowtrace.py"), "--requests", "--runs", runs, "--service", "payments", "--root", dir, "payments/app.py"], { cwd: dir, env: { ...process.env, ...send, PORT: String(pay) } }),
    spawn(PY3, [path.join(root, "bin/flowtrace.py"), "--requests", "--runs", runs, "--service", "orders", "--root", dir, "orders/app.py"], { cwd: dir, env: { ...process.env, ...send, PORT: String(ord), PAYMENTS_URL: `http://127.0.0.1:${pay}` } }),
    spawn(process.execPath, ["server.mjs"], { cwd: path.join(dir, "gateway"), env: { ...process.env, ...send, PORT: String(gw), ORDERS_URL: `http://127.0.0.1:${ord}`, PAYMENTS_URL: `http://127.0.0.1:${pay}`,
      NODE_OPTIONS: `--import=${pathToFileURL(recorder).href}`, UNTANGLE_SERVICE: "gateway", UNTANGLE_ROOT: dir, UNTANGLE_RUNS: runs } }),
  ];
  let out = "";
  for (const p of procs) { p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; }); }
  for (const port of [pay, ord, gw]) {
    for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  }
  return { gw, procs, log: () => out, stop: () => { for (const p of procs) p.kill("SIGKILL"); } };
}
const copyExample = (dir) => { for (const s of ["gateway", "orders", "payments"]) fs.cpSync(path.join(root, "examples/microservices", s), path.join(dir, s), { recursive: true }); };

test("a Node service is recorded with the Python ones: one checkout from the Node gateway through orders into payments", { skip: !python && "python3 isn't installed", timeout: 60000 }, async () => {
  const dir = tmp("node-up"), store = new RecordingStore(path.join(tmp("node-store"), "s")), token = "k".repeat(48);
  copyExample(dir);
  const server = await new Promise((r) => { const s = http.createServer(createLocalApp({ root: dir, store, token })).listen(0, "127.0.0.1", () => r(s)); });
  const ex = await startExample(dir, { collector: `http://127.0.0.1:${server.address().port}/api/ingest`, token, runs: store.inbox });
  try {
    const res = await (await fetch(`http://127.0.0.1:${ex.gw}/checkout`, { method: "POST" })).json();
    assert.equal(res.payment.status, "paid");
    assert.equal((await (await fetch(`http://127.0.0.1:${ex.gw}/status`)).json()).payments, true);
    await fetch(`http://127.0.0.1:${ex.gw}/healthz`);
    let hit;
    for (let i = 0; i < 50 && !(hit = store.hits().find((h) => h.title === "POST /checkout" && h.recordings === 3)); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(hit, ex.log());
    assert.deepEqual(hit.services, ["gateway", "orders", "payments"], "one request across Node and Python");
    const docs = store.docsOf(hit.trace), gw = docs.find((d) => d.service === "gateway");
    assert.equal(gw.language, "javascript");
    assert.equal(gw.root, dir);
    const calls = gw.calls.map((c) => [c.qualname, c.file, c.parent === null ? null : gw.calls.find((p) => p.id === c.parent).qualname]);
    assert.deepEqual(calls, [["createServer callback", "gateway/server.mjs", null], ["checkout", "gateway/server.mjs", "createServer callback"],
      ["Cart.constructor", "gateway/cart.cjs", "checkout"], ["Cart.add", "gateway/cart.cjs", "checkout"], ["Cart.add", "gateway/cart.cjs", "checkout"],
      ["Cart.valid", "gateway/cart.cjs", "checkout"]], "ES module and CommonJS functions, and who called them");
    const add = gw.calls.find((c) => c.qualname === "Cart.add");
    assert.deepEqual([add.args, add.returns, add.line], [[["name", '"tea"'], ["qty", "2"]], "1", 7]);
    assert.equal(gw.calls.find((c) => c.name === "checkout").returns.includes("status: 200"), true, "what an async function's promise gave");
    assert.deepEqual(gw.calls[0].args, [["req", "<IncomingMessage POST /checkout>"], ["res", "<ServerResponse 200>"]]);
    const hop = gw.hops.find((h) => h.path === "/checkout");
    assert.deepEqual([hop.method, hop.status, gw.calls.find((c) => c.id === hop.caller).name], ["POST", 200, "checkout"], "fetch: a call out, from the function that made it");
    assert.equal(docs.find((d) => d.service === "orders").parentSpan, hop.span, "orders continues the gateway's call (traceparent)");
    assert.match(gw.request.responseBody, /"auth":"<hidden>"/, "the response body, secrets hidden");
    assert.deepEqual(gw.request.responseHeaders, [["content-type", "application/json"]], "headers given to writeHead");
    let status;
    for (let i = 0; i < 50 && !(status = store.hits().find((h) => h.title === "GET /status" && h.recordings === 2)); i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(status.services, ["gateway", "payments"], "http.get: a call out too");
    assert.ok(!store.hits().some((h) => h.title === "GET /healthz"), "health checks aren't recorded");
    assert.deepEqual(fs.readdirSync(store.inbox), [], "all sent, none written");
  } finally { ex.stop(); server.close(); store.close(); }
});

test("the recorder works as it's mounted into a container (beside its own acorn), and writes files when it can't send", { skip: !python && "python3 isn't installed", timeout: 60000 }, async () => {
  const dir = tmp("node-alone"), mount = tmp("node-mount"), runs = tmp("node-runs");
  copyExample(dir);
  fs.copyFileSync(path.join(root, "bin/untangle-node.mjs"), path.join(mount, "untangle-node.mjs"));
  fs.cpSync(path.dirname(path.join(root, "node_modules/acorn/package.json")), path.join(mount, "node_modules/acorn"), { recursive: true });
  const ex = await startExample(dir, { collector: "http://127.0.0.1:9/api/ingest", token: "x", recorder: path.join(mount, "untangle-node.mjs"), runs });
  try {
    await fetch(`http://127.0.0.1:${ex.gw}/checkout`, { method: "POST" });
    const checkout = () => fs.readdirSync(runs).filter((f) => f.includes("-gateway-") && f.endsWith(".json"))
      .map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8"))).find((d) => d.request.path === "/checkout");
    let doc;
    for (let i = 0; i < 50 && !(doc = checkout()); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(doc, ex.log());
    assert.ok(doc.calls.some((c) => c.qualname === "Cart.valid"), "its functions recorded, with the acorn beside it");
    assert.match(ex.log(), /couldn't send a recording to Untangle at http:\/\/127\.0\.0\.1:9\/api\/ingest/);
  } finally { ex.stop(); }
});

/* ---- database calls: test/node-db/server.mjs, one route per driver, each run when its server is listening ---- */
import net from "node:net";
const listening = (port) => new Promise((resolve) => { const s = net.connect(port, "127.0.0.1"); s.once("connect", () => { s.destroy(); resolve(true); }); s.once("error", () => resolve(false)); s.setTimeout(500, () => { s.destroy(); resolve(false); }); });

test("a Node service's database calls are recorded: pg, ioredis, node:sqlite, MongoDB and mysql2 (those whose server is running)", { timeout: 90000 }, async (t) => {
  const runs = tmp("node-db-runs"), port = 20000 + Math.floor(Math.random() * 20000), dir = path.join(root, "test/node-db");
  const srv = spawn(process.execPath, ["server.mjs"], { cwd: dir, env: { ...process.env, PORT: String(port), NODE_OPTIONS: `--import=${pathToFileURL(path.join(root, "bin/untangle-node.mjs")).href}`,
    UNTANGLE_SERVICE: "db", UNTANGLE_ROOT: dir, UNTANGLE_RUNS: runs, UNTANGLE_COLLECTOR: "" } });
  let log = "";
  srv.stdout.on("data", (d) => { log += d; }); srv.stderr.on("data", (d) => { log += d; });
  const ask = async (route) => {
    const body = await (await fetch(`http://127.0.0.1:${port}${route}`)).json();
    let doc;
    for (let i = 0; i < 50 && !doc; i++) {
      doc = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8"))).find((d) => d.request.path === route);
      if (!doc) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(doc, `${route} was recorded: ${log}`);
    return { body, doc, hops: doc.hops.map(({ kind, db, statement, params, rows, error, command, args, result }) => ({ kind, db, statement, params, rows, error, command, args, result })) };
  };
  const caller = (doc, hop) => doc.calls.find((c) => c.id === hop.caller).qualname;
  try {
    for (let i = 0; i < 100 && !log.includes("ready"); i++) await new Promise((r) => setTimeout(r, 100));
    await t.test("node:sqlite", async () => {
      const { body, hops } = await ask("/sqlite");
      assert.equal(body.rows, 2);
      assert.deepEqual(hops.map((h) => [h.statement, h.params, h.rows]), [["CREATE TABLE items (name TEXT, qty INTEGER)", undefined, undefined],
        ["INSERT INTO items VALUES (?, ?)", "[ 'tea', 2 ]", 1], ["INSERT INTO items VALUES (?, ?)", "[ 'milk', 1 ]", 1], ["SELECT * FROM items WHERE qty > ?", "0", 2]]);
    });
    await t.test("pg", { skip: !(await listening(5432)) && "Postgres isn't running here" }, async () => {
      const { body, doc, hops } = await ask("/pg");
      assert.equal(body.sum, 3);
      assert.deepEqual(hops.map((h) => [h.db, h.statement, h.params, h.rows, h.error]), [
        ["postgres (postgresql)", "SELECT $1::int + $2::int AS sum", "[ 1, 2 ]", 1, undefined],
        ["postgres (postgresql)", "SELECT 'tea' AS name UNION ALL SELECT 'milk'", undefined, 2, undefined],
        ["postgres (postgresql)", "SELEC nothing", undefined, undefined, 'DatabaseError: syntax error at or near "SELEC"']], "a pool's query, a client's with a callback, and one that failed");
      assert.equal(caller(doc, doc.hops[0]), "withPg", "on the function that ran it");
    });
    await t.test("ioredis", { skip: !(await listening(6379)) && "Redis isn't running here" }, async () => {
      const { body, hops } = await ask("/redis");
      assert.equal(body.value, "hello");
      assert.deepEqual(hops.map((h) => [h.kind, h.db, h.command, h.args, h.result]), [
        ["redis", "redis (127.0.0.1:6379/0)", "SET", "untangle:test hello", "OK"], ["redis", "redis (127.0.0.1:6379/0)", "GET", "untangle:test", "hello"],
        ["redis", "redis (127.0.0.1:6379/0)", "SET", "session:abc <hidden>", "<hidden>"], ["redis", "redis (127.0.0.1:6379/0)", "DEL", "untangle:test session:abc", "2"]],
        "its commands, not its own while it connects; a secret-looking key's values hidden");
    });
    await t.test("MongoDB", { skip: !(await listening(27017)) && "MongoDB isn't running here" }, async () => {
      const { body, hops } = await ask("/mongo");
      assert.deepEqual([body.found, body.duplicate], [1, 11000]);
      assert.ok(hops.every((h) => h.db === "untangle_test (mongodb)"), JSON.stringify(hops));
      const insert = hops.find((h) => h.statement.startsWith("insert things") && !h.error);
      assert.match(insert.statement, /"name":"tea","password":"<hidden>"/, "secrets hidden in what's written");
      assert.equal(insert.rows, 1);
      assert.deepEqual([hops.find((h) => h.statement.startsWith("find things")).statement, hops.find((h) => h.statement.startsWith("find things")).rows], ['find things {"filter":{"name":"tea"}}', 1]);
      assert.match(hops.find((h) => h.error).error, /^DuplicateKeyError: /);
    });
    await t.test("mysql2", { skip: !(await listening(3306)) && "MySQL isn't running here" }, async () => {
      const { body, hops } = await ask("/mysql");
      assert.deepEqual([body.sum, body.name], [3, "tea"]);
      assert.deepEqual(hops.map((h) => [h.db, h.statement, h.params, h.rows]), [["untangle (mysql)", "SELECT ? + ? AS sum", "[ 1, 2 ]", 1], ["untangle (mysql)", "SELECT ? AS name", "[ 'tea' ]", 1]],
        "query and execute, through mysql2/promise");
    });
  } finally { srv.kill("SIGKILL"); }
});
