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
import { transform, inside, written } from "../bin/untangle-node.mjs";
import { createLocalApp } from "../server/local.js";
import { RecordingStore } from "../server/store.js";
import * as D from "../public/js/debugmodel.js";
import { withNodeRecorder } from "../server/up.js";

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

test("code as people write it still runs once wrapped: empty functions, 'use strict' without a semicolon, and thousands of real files parse", () => {
  const run = (src) => { const m = { exports: {} }; vm.runInNewContext(transform(src, "/p/a.cjs", "script", { strict: true }), { module: m, __untangle: { f: () => ({}), c: (h, i, a, fn) => fn() } }); return m.exports; };
  const e = run("'use strict'\nconst noop = () => {}\nfunction nothing() {}\nclass A { constructor() {} go() {} static s() { /* only a comment */ } }\nfunction strict() { 'use strict'\n return this === undefined }\nfunction only() { 'use strict' }\nmodule.exports = [noop(), nothing(), new A().go(), A.s(), strict(), only()]");
  assert.equal(JSON.stringify(e), "[null,null,null,null,true,null]");
  // every file of Express and what it needs: a file that no longer parses once wrapped would crash the program
  let wrapped = 0;
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const full = path.join(d, f.name);
    if (f.isDirectory()) walk(full);
    else if (/\.(js|cjs)$/.test(f.name)) { const src = fs.readFileSync(full, "utf8"), out = transform(src, full, "script", { strict: true, lines: wrapped % 2 === 0 }); if (out != null) { wrapped++; assert.equal(out.split("\n").length, src.split("\n").length, full); } } } };
  for (const lib of ["express", "body-parser", "send", "qs", "debug", "finalhandler", "accepts", "pg", "ioredis", "mysql2"]) walk(path.join(root, "node_modules", lib));
  assert.ok(wrapped > 150, `${wrapped} files`);
});

test("with lines, every statement reports its line and only variables that can be read there: the code still gives the same results", async () => {
  const src = `'use strict'
function shadow(x) { let out = x
  { out += 1; let x = 10; out += x }
  for (let x of [1, 2]) out += x
  for (const x in { a: 1 }) { out += x.length }
  return out }
function sw(k) { let r = ''
  switch (k) { case 1: let a = 'one'; r = a; break
    case 2: { const a = 'two'; r = a } break
    default: r = typeof k }
  return r }
function nobraces(n) { let s = 0
  if (n > 1)
    s = 1
  else if (n > 0)
    s = 2
  else
    s = 3
  for (let i = 0; i < 3; i++)
    if (i % 2)
      s += i
    else
      s += 10
  do
    s++
  while (s < 5)
  return s }
function labels() { let n = 0
  outer: for (let i = 0; i < 4; i++) {
    for (;;) { if (i === 1) continue outer; if (i === 3) break outer; break }
    n += i
  }
  return n }
function tries() { const log = []
  try { throw new Error('a') } catch ({ message }) { log.push(message) } finally { log.push('f') }
  try { null.x } catch { log.push('no name') }
  return (() => { try { return 1 } finally { log.push('last') } })() + log.join() }
function hoisted() { const before = typeof later; var later = 1; return before + later + inner(); function inner() { return 'in' } }
function closures() { const fs = []; for (let i = 0; i < 3; i++) { const j = i * 2; fs.push(() => i + j) } return fs.map(f => f()).join() }
const { a: renamed = 5, ...others } = { b: 2 }
const pick = ({ a, b: [c = 3] = [] } = {}) => [a, c, renamed, others.b]
class P { #secret = 1; static made = 0; constructor(v) { this.v = v; P.made++ } get twice() { return this.v * 2 } bump(by = 1) { this.v += by; return this } peek() { return this.#secret } }
class Q extends P { constructor(v) { const w = v + 1; super(w); this.w = w } bump() { return super.bump(5) } }
async function later(ms) { for await (const v of [1, 2]) ms += v
  const [x, y] = await Promise.all([1, 2].map(async (v) => { await null; return v * ms })); return x + y }
function asi() { const a = 1
  ;[1, 2].forEach((v) => { a + v })
  const t = \`x\${a}\`
  let i = a
  i
  ++i
  return t + i }
async function main() { const q = new Q(1).bump(); return [shadow(1), sw(1), sw(2), sw({}), nobraces(2), nobraces(1), nobraces(0), labels(), tries(), hoisted(), closures(), pick({ a: 1 }), pick(), q.v, q.twice, q.peek(), P.made, await later(1), asi()] }
main()`;
  const run = async (code, frame) => JSON.stringify(await vm.runInNewContext(code, { __untangle: { f: (file, fns) => ({ fns }), c: (h, i, a, fn) => fn(frame) } }));
  const steps = [], wrapped = transform(src, "/p/a.js", "script", { lines: true, strict: true });
  assert.equal(wrapped.split("\n").length, src.split("\n").length);
  const frame = { l: (line, vars) => { steps.push([line, { ...vars }]); }, x: () => {}, z: () => {} };
  assert.equal(await run(wrapped, frame), await run(src), "recorded or not, the same results (and no variable read before its declaration)");
  assert.equal(await run(wrapped, undefined), await run(src), "wrapped, with nothing recording");
  assert.ok(steps.length > 100);
  assert.deepEqual(steps.filter(([l]) => l === 6).map(([, v]) => Object.keys(v)), [["x", "out"]], "after the loops, their variables are gone");
  assert.equal(steps.filter(([l]) => l === 23).length, 6, "the line of a statement without braces, each time it runs");
});

test("a Node service is recorded line by line: variables as they change, this, caught and thrown errors, call sites, the loop limit", { timeout: 30000 }, async () => {
  const dir = tmp("node-lines"), runs = tmp("node-line-runs"), port = 20000 + Math.floor(Math.random() * 20000);
  fs.writeFileSync(path.join(dir, "shop.mjs"), `import http from "node:http";
class Cart {
  constructor() { this.items = []; }
  add(name, qty) {
    const line = { name, qty };
    this.items.push(line);
  }
}
function price(name) {
  if (name === "milk") throw new RangeError("no price");
  return 5;
}
async function checkout(apiToken) {
  const cart = new Cart(), byName = { tea: {} };
  const tea = byName.tea;
  cart.add("tea", 2);
  tea.seen = true;
  await null;
  let total = price("tea");
  try {
    price("milk");
  } catch (err) {
    total += 1;
  }
  for (let i = 0; i < 80; i++) {
    total += i;
  }
  await fetch("http://127.0.0.1:${port}/other");
  return total;
}
http.createServer(async (req, res) => {
  if (req.url === "/other") return res.end("ok");
  res.end(String(await checkout("t0ken")));
}).listen(${port}, "127.0.0.1", () => console.log("ready"));
`);
  const srv = spawn(process.execPath, ["shop.mjs"], { cwd: dir, env: { ...process.env, NODE_OPTIONS: withNodeRecorder(), UNTANGLE_LINES: "1", UNTANGLE_ROOT: dir, UNTANGLE_RUNS: runs, UNTANGLE_COLLECTOR: "", UNTANGLE_VARS_PER_LINE: "" } });
  let log = "";
  srv.stdout.on("data", (d) => { log += d; }); srv.stderr.on("data", (d) => { log += d; });
  try {
    for (let i = 0; i < 100 && !log.includes("ready"); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/checkout`)).text(), String(6 + (79 * 80) / 2));
    let doc;
    for (let i = 0; i < 50 && !doc; i++) { doc = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8"))).find((d) => d.request.path === "/checkout"); if (!doc) await new Promise((r) => setTimeout(r, 50)); }
    const m = D.prepare(doc), id = (n) => doc.calls.find((c) => c.qualname === n).id;
    assert.equal(m.callsOnly, false);
    const at = (line, n = 0) => m.steps.map((s, i) => [s, i]).filter(([s]) => s.l === line && D.isLine(s))[n][1];
    const vars = (line, call = "checkout", n = 0) => D.variablesAt(m, at(line, n), id(call)).vars;
    assert.deepEqual(vars(6, "Cart.add"), { this: "Cart { items: [] }", "this.items": "[]", name: '"tea"', qty: "2", line: "{ name: 'tea', qty: 2 }" });
    assert.equal(vars(17).cart, "Cart { items: [ { name: 'tea', qty: 2 } ] }", "what add() did shows in its caller");
    assert.equal(vars(18).byName, "{ tea: { seen: true } }", "a change made through another variable");
    assert.equal(vars(18).apiToken, "<hidden>");
    assert.deepEqual([vars(23).err, vars(28).err, vars(28).i], ["<RangeError: no price>", undefined, undefined], "out of scope: gone");
    const raised = D.nextStop(m, 0, new Set(), true);
    assert.deepEqual([m.steps[raised].l, D.eventAt(m, raised)], [10, { kind: "raise", text: "RangeError: no price" }]);
    const caught = D.nextStop(m, raised, new Set(), true);
    assert.deepEqual([m.steps[caught].c, m.steps[caught].l], [id("checkout"), 21], "caught in checkout, on the line that called it");
    assert.equal(D.stackAt(m, at(6)).map((f) => `${f.call.qualname}:${f.line}`).join(" "), "Cart.add:6 checkout:16 createServer callback:33");
    assert.equal(m.steps[D.stepOver(m, at(16))].l, 17, "step over a call");
    assert.deepEqual(D.returnedBefore(m, D.stepOver(m, at(19))).map((c) => [c.name, c.returns]), [["price", "5"]]);
    const loop = doc.steps.filter((s) => s.l === 26 && s.c === id("checkout"));
    assert.deepEqual([loop.length, loop.filter((s) => s.q).length], [80, 30], "every turn is a step; after 50, without variables");
    assert.equal(D.eventAt(m, m.steps.findLastIndex((s) => s.c === id("checkout"))).text, String(6 + (79 * 80) / 2));
    const hop = doc.hops[0];
    assert.deepEqual([hop.callLine, m.steps[D.stepOfHop(m, hop)].l], [28, 28], "the call out, on the line that made it");
    assert.equal(doc.sources["shop.mjs"][14], '  const cart = new Cart(), byName = { tea: {} };');
    assert.deepEqual(D.fnRange(["", "", "", "  add(name, qty) {", "", "", "  }"], 4, doc.calls.find((c) => c.name === "add").endLine), [4, 7], "the function's own lines, for Focus");
  } finally { srv.kill("SIGKILL"); }
});

test("secrets stay out of a Node recording: in objects of a class, in JSON and form text, in URLs, headers and errors", { timeout: 30000 }, async () => {
  const dir = tmp("node-secrets"), runs = tmp("node-secret-runs"), port = 20000 + Math.floor(Math.random() * 20000);
  fs.writeFileSync(path.join(dir, "server.cjs"), [ // the password is put together as it runs: source code is shown as it is
    'const http = require("http"), P = ["hun", "ter2"].join("");',
    'class User { constructor(name, password) { this.name = name; this.password = password; } }',
    'function login(user, raw, form, url, map, nested) { return user.name; }',
    'function fail() { throw new Error(`connect postgres://app:${P}@db/x failed`); }',
    'http.createServer((req, res) => {',
    '  login(new User("bob", P), JSON.stringify({ user: { password: P }, n: 1 }), `name=bob&password=${P}`, `postgres://app:${P}@db/x`, new Map([["token", P]]), { list: [new User("al", P)] });',
    '  try { fail(); } catch {}',
    '  res.setHeader("location", `/next?token=${P}`);',
    '  res.end(JSON.stringify({ access_token: P, items: Array.from({ length: 30 }, (_, i) => i) }));',
    `}).listen(${port}, "127.0.0.1", () => console.log("ready"));`, ""].join("\n"));
  const srv = spawn(process.execPath, ["server.cjs"], { cwd: dir, env: { ...process.env, NODE_OPTIONS: withNodeRecorder(), UNTANGLE_ROOT: dir, UNTANGLE_RUNS: runs, UNTANGLE_COLLECTOR: "" } });
  let log = "";
  srv.stdout.on("data", (d) => { log += d; }); srv.stderr.on("data", (d) => { log += d; });
  try {
    for (let i = 0; i < 100 && !log.includes("ready"); i++) await new Promise((r) => setTimeout(r, 50));
    await fetch(`http://127.0.0.1:${port}/x?api_key=hunter2&page=2`, { headers: { authorization: "Bearer hunter2hunter2", "x-note": "password=hunter2" } });
    let file;
    for (let i = 0; i < 50 && !(file = fs.readdirSync(runs).find((f) => f.endsWith(".json"))); i++) await new Promise((r) => setTimeout(r, 50));
    const text = fs.readFileSync(path.join(runs, file), "utf8"), doc = JSON.parse(text);
    assert.ok(!text.includes("hunter2"), text.slice(Math.max(0, text.indexOf("hunter2") - 200), text.indexOf("hunter2") + 50));
    assert.equal(doc.request.path, "/x?api_key=<hidden>&page=2", "the rest of the address stays");
    assert.match(doc.calls.find((c) => c.name === "login").args[0][1], /^User \{ name: 'bob', password: '<hidden>' \}$/, "still shown as what it is");
    assert.equal(JSON.parse(doc.request.responseBody).items.length, 30, "a body isn't cut");
    assert.ok(!log.includes("hunter2"), "nor in what's printed");
  } finally { srv.kill("SIGKILL"); }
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
async function startExample(dir, { collector = null, token = "", recorder = path.join(root, "bin/untangle-node.cjs"), runs }) {
  const base = 20000 + Math.floor(Math.random() * 20000), [pay, ord, gw] = [base, base + 1, base + 2];
  const send = collector ? { UNTANGLE_COLLECTOR: collector, UNTANGLE_TOKEN: token } : {};
  const procs = [
    spawn(PY3, [path.join(root, "bin/flowtrace.py"), "--requests", "--runs", runs, "--service", "payments", "--root", dir, "payments/app.py"], { cwd: dir, env: { ...process.env, ...send, PORT: String(pay) } }),
    spawn(PY3, [path.join(root, "bin/flowtrace.py"), "--requests", "--runs", runs, "--service", "orders", "--root", dir, "orders/app.py"], { cwd: dir, env: { ...process.env, ...send, PORT: String(ord), PAYMENTS_URL: `http://127.0.0.1:${pay}` } }),
    spawn(process.execPath, ["server.mjs"], { cwd: path.join(dir, "gateway"), env: { ...process.env, ...send, PORT: String(gw), ORDERS_URL: `http://127.0.0.1:${ord}`, PAYMENTS_URL: `http://127.0.0.1:${pay}`,
      NODE_OPTIONS: withNodeRecorder("", recorder), UNTANGLE_SERVICE: "gateway", UNTANGLE_ROOT: dir, UNTANGLE_RUNS: runs } }),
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
  for (const f of ["untangle-node.mjs", "untangle-node.cjs"]) fs.copyFileSync(path.join(root, "bin", f), path.join(mount, f));
  fs.cpSync(path.dirname(path.join(root, "node_modules/acorn/package.json")), path.join(mount, "node_modules/acorn"), { recursive: true });
  const ex = await startExample(dir, { collector: "http://127.0.0.1:9/api/ingest", token: "x", recorder: path.join(mount, "untangle-node.cjs"), runs });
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
import nodeModule from "node:module";
const listening = (port) => new Promise((resolve) => { const s = net.connect(port, "127.0.0.1"); s.once("connect", () => { s.destroy(); resolve(true); }); s.once("error", () => resolve(false)); s.setTimeout(500, () => { s.destroy(); resolve(false); }); });

for (const attached of [false, true]) test(`a Node service's database calls are recorded${attached ? ", attached to while it runs" : ""}: pg, ioredis, node:sqlite, MongoDB and mysql2 (those whose server is running)`, { timeout: 90000 }, async (t) => {
  const runs = tmp("node-db-runs"), port = 20000 + Math.floor(Math.random() * 20000), dir = path.join(root, "test/node-db");
  const srv = spawn(process.execPath, ["server.mjs"], { cwd: dir, env: { ...process.env, PORT: String(port), ...(attached ? {} : { NODE_OPTIONS: withNodeRecorder(),
    UNTANGLE_SERVICE: "db", UNTANGLE_ROOT: dir, UNTANGLE_RUNS: runs, UNTANGLE_COLLECTOR: "" }) } });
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
    const mongo = await listening(27017);
    if (attached) { // the drivers loaded and used, one client connected and kept, before it's attached to
      for (const [route, p] of [["/pg", 5432], ["/redis", 6379], ["/mysql", 3306], ["/kept", 27017]]) if (await listening(p)) await (await fetch(`http://127.0.0.1:${port}${route}`)).text();
      const r = spawnSync(process.execPath, [path.join(root, "bin/node-attach.mjs"), String(srv.pid), JSON.stringify({ UNTANGLE_SERVICE: "db", UNTANGLE_RUNS: runs })], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      await new Promise((x) => setTimeout(x, 150));
    }
    await t.test("MongoDB, a client connected before", { skip: !mongo && "MongoDB isn't running here" }, async () => {
      const { doc, hops } = await ask("/kept");
      const count = hops.find((h) => h.statement.startsWith("aggregate others"));
      assert.deepEqual([count.db, caller(doc, doc.hops[hops.indexOf(count)])], ["untangle_test (mongodb)", "keptMongo"]);
    });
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

/* ---- TypeScript ---- */
const strip = nodeModule.stripTypeScriptTypes, quiet = (fn) => { const w = process.emitWarning; process.emitWarning = () => {}; try { return fn(); } finally { process.emitWarning = w; } };
const compiles = !!strip && quiet(() => { try { return !!strip("enum A { B }", { mode: "transform" }); } catch { return false; } }) || "this Node can't compile TypeScript"; // 22 and 24 can: 26 only strips types
const SHOP_TS = `enum Kind { Book = "book", Pen = "pen" }

interface Item { kind: Kind; qty: number }

export class Shop {
  constructor(private readonly prices: Record<string, number>) {}

  total(items: Item[]): number {
    let sum = 0;
    for (const item of items) {
      sum += this.priceOf(item);
    }
    return sum;
  }

  private priceOf(item: Item): number {
    const price: number = this.prices[item.kind];
    if (process.env.FAIL) throw new Error("no price");
    return [price].map((p) => p * item.qty)[0];
  }
}
`;
const lineOf = (text, part) => text.split("\n").findIndex((l) => l.includes(part)) + 1;

test("compiled TypeScript is recorded as what you wrote: its file and its lines", { skip: compiles !== true && compiles }, () => {
  const dir = tmp("node-ts"), at = (f) => path.join(dir, f);
  fs.mkdirSync(at("src")); fs.mkdirSync(at("dist"));
  fs.writeFileSync(at("src/shop.ts"), SHOP_TS);
  const js = quiet(() => strip(SHOP_TS, { mode: "transform", sourceMap: true, sourceUrl: "x" })), [, data] = /sourceMappingURL=data:[^,]*,(\S+)/.exec(js), map = JSON.parse(Buffer.from(data, "base64").toString());
  const seen = (out) => { const [, file, fns] = /\.f\((".*?"),(\[\[.*?\]\])\):null/.exec(out); return { file: JSON.parse(file), fns: JSON.parse(fns).map((f) => [f[1], f[3], f[5]]), steps: [...out.matchAll(/f\.l\((\d+)/g)].map((m) => Number(m[1])) }; };
  // as tsc writes it: a map in a file of its own
  fs.writeFileSync(at("dist/shop.js.map"), JSON.stringify({ ...map, sources: ["../src/shop.ts"] }));
  const code = js.replace(/\n*\/\/# sourceMappingURL=\S+\s*$/, "\n//# sourceMappingURL=shop.js.map\n");
  assert.notEqual(lineOf(code, "priceOf(item) {"), lineOf(SHOP_TS, "private priceOf"), "compiled, it's on another line");
  const from = written(code, at("dist/shop.js"), dir);
  assert.equal(from.file, at("src/shop.ts"));
  // the root is this process's own folder unless told: the transform is run where the project is
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `import fs from "node:fs"; const { transform } = await import(${JSON.stringify(pathToFileURL(path.join(root, "bin/untangle-node.mjs")).href)});
    const inline = process.argv[2].replace("shop.js.map", "data:application/json;base64," + Buffer.from(JSON.stringify({ ...JSON.parse(fs.readFileSync(process.argv[1] + ".map", "utf8")), sources: [process.argv[3]] })).toString("base64"));
    console.log(JSON.stringify([transform(process.argv[2], process.argv[1], "module", { lines: true, strict: true }), transform(inline, process.argv[3], "module", { lines: true, strict: true })]));`,
    "--", at("dist/shop.js"), code, at("src/shop.ts")], { encoding: "utf8", env: { ...process.env, UNTANGLE_ROOT: dir, NODE_OPTIONS: "" } });
  assert.equal(r.status, 0, r.stderr);
  for (const out of JSON.parse(r.stdout)) {
    const { file, fns, steps } = seen(out);
    assert.equal(file, at("src/shop.ts"));
    assert.deepEqual(fns.filter(([n]) => n !== "Shop.constructor" && n !== "anonymous"), [["Shop.total", 8, "total(items: Item[]): number {"], ["Shop.priceOf", 16, "private priceOf(item: Item): number {"], ["map callback", 19, "return [price].map((p) => p * item.qty)[0];"]]); // anonymous: what the compiler makes of the enum, run once as the file loads
    assert.ok([9, 10, 11, 13, 17, 18, 19].every((n) => steps.includes(n)) && steps.every((n) => n > 0 && n <= 21), String(steps));
  }
});

test("a program whose files are compiled as they're required (ts-node) starts as it does without the recorder, and is recorded; so is TypeScript that Node runs itself", { timeout: 60000 }, async () => {
  const dir = tmp("node-hooked"), file = (f, t) => fs.writeFileSync(path.join(dir, f), t);
  file("package.json", "{}");
  file("shop.ts", SHOP_TS.replace("export class", "exports.Shop = class") );
  // as ts-node/register does it: the extension is one that require() knows how to compile
  file("hook.cjs", `const m = require("node:module"), fs = require("node:fs"); process.emitWarning = () => {};
    m._extensions[".ts"] = (mod, f) => mod._compile(m.stripTypeScriptTypes(fs.readFileSync(f, "utf8"), { mode: "transform", sourceMap: true, sourceUrl: f }), f);`);
  file("app.ts", `const http = require("node:http");\nconst { Shop } = require("./shop");\ntype Reply = { end(t: string): void };\n\nconst shop = new Shop({ book: 5 });\nhttp.createServer(function handle(req: unknown, res: Reply): void {\n  res.end(String(shop.total([{ kind: "book", qty: 2 }])));\n}).listen(0, "127.0.0.1", function () { console.log("PORT " + this.address().port); });\n`);
  file("own.mts", `import http from "node:http";\n\ninterface Item { qty: number }\n\nfunction double(item: Item): number {\n  return item.qty * 2;\n}\nhttp.createServer(function handle(req, res: http.ServerResponse) {\n  res.end(String(double({ qty: 4 })));\n}).listen(0, "127.0.0.1", function () { console.log("PORT " + (this as any).address().port); });\n`);
  const ask = async (args) => {
    const runs = tmp("node-hooked-runs");
    const p = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, NODE_OPTIONS: withNodeRecorder(), UNTANGLE_ROOT: dir, UNTANGLE_RUNS: runs, UNTANGLE_LINES: "1", UNTANGLE_COLLECTOR: "" } });
    let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
    try {
      let port; for (let i = 0; i < 100 && !(port = /PORT (\d+)/.exec(out)) && p.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(port, out);
      const text = await (await fetch(`http://127.0.0.1:${port[1]}/`)).text();
      let doc; for (let i = 0; i < 60 && !doc; i++) { const f = fs.readdirSync(runs).find((x) => x.endsWith(".json")); if (f) doc = JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")); else await new Promise((r) => setTimeout(r, 50)); }
      assert.ok(doc, out);
      return { text, calls: doc.calls.map((c) => [c.qualname, c.file, c.line]), sources: doc.sources, out };
    } finally { p.kill("SIGKILL"); }
  };
  if (compiles === true) {
    const hooked = await ask(["-r", "./hook.cjs", "app.ts"]);
    assert.equal(hooked.text, "10");
    assert.deepEqual(hooked.calls, [["handle", "app.ts", 6], ["Shop.total", "shop.ts", 8], ["Shop.priceOf", "shop.ts", 16], ["map callback", "shop.ts", 19]]);
    assert.equal(hooked.sources["shop.ts"][16], "  private priceOf(item: Item): number {", "the source kept is the TypeScript");
  }
  if (!process.features.typescript) return;
  const own = await ask(["own.mts"]);
  assert.deepEqual([own.text, own.calls], ["8", [["handle", "own.mts", 8], ["double", "own.mts", 5]]]);
  assert.equal(own.sources["own.mts"][5], "function double(item: Item): number {");
});

test("a value seen under a secret name is hidden wherever else it turns up; a program with a circular require starts as it does without the recorder", { timeout: 60000 }, async () => {
  const dir = tmp("node-secrets"), runs = tmp("node-secrets-runs"), file = (f, t) => fs.writeFileSync(path.join(dir, f), t);
  file("package.json", "{}");
  // each needs the other, one of them at its end: it works, because of the order Node loads them in
  file("list.js", `class List { static all = {}; constructor() { List.all.group = new Group(); } static get() { return List.one || (List.one = new List()); } }\nmodule.exports = { List };\nconst { Group } = require("./group");\n`);
  file("group.js", `const { List } = require("./list");\nclass Group { name() { return typeof List; } }\nmodule.exports = { Group };\n`);
  file("app.js", `const http = require("node:http"), { List } = require("./list"); List.get();
function check(...args) { return args.length; }
const wrap = (k, v) => ({ k, v });
http.createServer(async (req, res) => {
  let body = ""; for await (const c of req) body += c;
  const { password, card } = JSON.parse(body);
  check(1, password); wrap("secret", password);
  let error; try { throw new Error("no such login: " + password); } catch (e) { error = e; }
  res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ token: "made-4f9a77c1", kind: "secretive" }));
}).listen(0, "127.0.0.1", function () { console.log("PORT " + this.address().port); });\n`);
  const p = spawn(process.execPath, ["app.js"], { cwd: dir, env: { ...process.env, NODE_OPTIONS: withNodeRecorder(), UNTANGLE_ROOT: dir, UNTANGLE_RUNS: runs, UNTANGLE_LINES: "1", UNTANGLE_COLLECTOR: "" } });
  let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
  try {
    let port; for (let i = 0; i < 100 && !(port = /PORT (\d+)/.exec(out)) && p.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(port, out);
    await (await fetch(`http://127.0.0.1:${port[1]}/login?api_key=QKEY-abc-123`, { method: "POST", headers: { authorization: "Bearer HDR-tok-4567", cookie: "sid=COOKIE0123456789ab" }, body: JSON.stringify({ password: "pass-ZQ12345", card: "4111 1111 1111 1111" }) })).text();
    let text; for (let i = 0; i < 60 && !text; i++) { const f = fs.readdirSync(runs).find((x) => x.endsWith(".json")); if (f) text = fs.readFileSync(path.join(runs, f), "utf8"); else await new Promise((r) => setTimeout(r, 50)); }
    for (const secret of ["QKEY-abc", "HDR-tok", "COOKIE0123", "pass-ZQ12345", "4111 1111"]) assert.ok(!text.includes(secret), secret);
    const doc = JSON.parse(text), { sources, ...rest } = doc;
    assert.ok(!JSON.stringify(rest.request).includes("made-4f9a77c1"), "what it answers under a secret name too");
    assert.deepEqual(doc.calls.find((c) => c.name === "check").args, [["args", "[ 1, '<hidden>' ]"]]);
    assert.match(JSON.stringify(doc.steps), /no such login: <hidden>/);
    assert.ok(doc.request.responseBody.includes("secretive"), "a word that only resembles one stays");
  } finally { p.kill("SIGKILL"); }
});
