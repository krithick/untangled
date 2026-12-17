/* The debugger: recording lines and variables (bin/flowtrace.py --lines), stepping through them
   (public/js/debugmodel.js), `untangled debug`, and attaching to a running program (Python 3.14+). Run with: npm test */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import * as D from "../public/js/debugmodel.js";

const root = path.join(import.meta.dirname, "..");
const tracer = path.join(root, "bin/flowtrace.py");
const py = process.env.UNTANGLE_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
const python = spawnSync(py, ["--version"]).status === 0;
const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `untangle-${name}-`)));
process.env.UNTANGLE_HOME = tmp("home"); // the recordings stores of these tests, not the real ~/.untangled

function recordShop() {
  const dir = tmp("lines"), out = path.join(dir, "run.json");
  const r = spawnSync(py, [tracer, "--out", out, "--lines", "--root", path.join(root, "examples/codeflow"), path.join(root, "examples/codeflow/shop.py")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(fs.readFileSync(out, "utf8"));
}

test("--lines records every line of your functions, with the variables that changed, raises and returns", { skip: !python && "python3 isn't installed" }, () => {
  const doc = recordShop();
  const calls = new Map(doc.calls.map((c) => [c.id, c]));
  const of = (name) => doc.steps.filter((s) => calls.get(s.c).qualname === name);
  assert.equal(doc.stepsTruncated, false);
  assert.match(doc.sources["shop.py"]["62"], /^\s+for name, qty in cart\.items:$/, "the source of each line that ran, indentation kept");
  assert.equal(doc.sources["shop.py"]["79"], '        raise CardDeclined("gave up")', "each function that ran is kept whole, so it can be read without the file");
  assert.ok(!doc.steps.some((s) => s.l === 79), "a line kept that never ran");
  // Inventory.reserve: called three times; the stock goes down, and biscuits raise
  const reserve = of("Inventory.reserve");
  assert.deepEqual(reserve.filter((s) => s.v && s.v["self.stock"]).map((s) => s.v["self.stock"]), [
    "{'biscuits': 0, 'milk': 9, 'tea': 5}", "{'biscuits': 0, 'milk': 9, 'tea': 3}", "{'biscuits': 0, 'milk': 9, 'tea': 3}",
    "{'biscuits': 0, 'milk': 9, 'tea': 3}", "{'biscuits': 0, 'milk': 8, 'tea': 3}"], "self's attributes are variables too; a change made by a function's last line is on its return step");
  assert.ok(reserve.some((s) => s.x === "OutOfStock: biscuits"), "where it raised");
  assert.ok(reserve.some((s) => s.e === "OutOfStock: biscuits"), "and that it left with the exception");
  const all = of("OrderService.reserve_all");
  assert.deepEqual(all.filter((s) => s.v && "reserved" in s.v).map((s) => s.v.reserved), ["[]", "['tea']", "['tea', 'milk']"]);
  assert.equal(all.at(-1).r, "['tea', 'milk']");
  const pay = of("OrderService.pay");
  assert.deepEqual(pay.filter((s) => s.v && "attempt" in s.v).map((s) => s.v.attempt), ["1", "2"]);
  assert.ok(pay.some((s) => s.v && s.v.e === null), "a variable that goes away (except ... as e) is marked deleted");
  for (const c of doc.calls) assert.ok(!("_vars" in c), "no internal state in the recording");
});

test("--lines still sees a change inside a value it remembered: an attribute set, a list item replaced or added", { skip: !python && "python3 isn't installed" }, () => {
  const dir = tmp("changes"), out = path.join(dir, "run.json");
  fs.writeFileSync(path.join(dir, "app.py"), [
    "from dataclasses import dataclass, field", "", "", "@dataclass", "class Box:", "    n: int = 0", "    tags: list = field(default_factory=list)", "", "",
    "def main():", "    b = Box()", "    items = [1, 2]", "    b.n = 5", "    b.tags.append('x')", "    items[0] = 9", "    items.append(3)", "    same = 1", "    return b, items", "", "", "main()", ""].join("\n"));
  const r = spawnSync(py, [tracer, "--out", out, "--lines", "--root", dir, path.join(dir, "app.py")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(fs.readFileSync(out, "utf8"));
  const main = doc.calls.find((c) => c.name === "main");
  const vs = doc.steps.filter((x) => x.c === main.id && x.v).map((x) => x.v);
  assert.deepEqual(vs.filter((v) => "b" in v).map((v) => v.b), ["Box(n=0, tags=[])", "Box(n=5, tags=[])", "Box(n=5, tags=['x'])"]);
  assert.deepEqual(vs.filter((v) => "items" in v).map((v) => v.items), ["[1, 2]", "[9, 2]", "[9, 2, 3]"]);
});

test("--lines sees a change deep inside a value, made through another variable, in a function called again", { skip: !python && "python3 isn't installed" }, () => {
  const dir = tmp("deep"), out = path.join(dir, "run.json");
  fs.writeFileSync(path.join(dir, "app.py"), [
    "def grant(nodes, node, cap):", "    here = nodes.setdefault(node, {})", "    here[cap] = 'all'", "    return len(nodes)", "", "",
    "def main():", "    nodes = {}", "    grant(nodes, 'n1', 'read')", "    here = nodes['n1']", "    here['read'] = 'own'", "    here['write'] = 'team'",
    "    grant(nodes, 'n1', 'admin')", "    done = True", "    return nodes", "", "", "main()", ""].join("\n"));
  const r = spawnSync(py, [tracer, "--out", out, "--lines", "--root", dir, path.join(dir, "app.py")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(fs.readFileSync(out, "utf8"));
  const main = doc.calls.find((c) => c.name === "main");
  const nodesIn = (c) => doc.steps.filter((x) => x.c === c.id && x.v && "nodes" in x.v).map((x) => x.v.nodes);
  assert.deepEqual(nodesIn(main), ["{}", "{'n1': {'read': 'all'}}", "{'n1': {'read': 'own'}}", "{'n1': {'read': 'own', 'write': 'team'}}",
    "{'n1': {'admin': 'all', 'read': 'own', 'write': 'team'}}"], "changes to the inner dict, through here or another call, show in nodes");
  const second = doc.calls.filter((c) => c.name === "grant")[1];
  assert.equal(nodesIn(second)[0], "{'n1': {'read': 'own', 'write': 'team'}}", "a second call of grant starts from the value as it is then");
});

test("--lines takes a line's variables at most --vars-per-line times a request; later turns are steps without them", { skip: !python && "python3 isn't installed" }, () => {
  const dir = tmp("loops"), out = path.join(dir, "run.json");
  fs.writeFileSync(path.join(dir, "app.py"), [
    "def double(n):", "    return n * 2", "", "", "def main():", "    total = 0", "    for i in range(30):", "        total += double(i)", "    after = total", "    return after", "", "", "main()", ""].join("\n"));
  const r = spawnSync(py, [tracer, "--out", out, "--lines", "--vars-per-line", "5", "--root", dir, path.join(dir, "app.py")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(doc.varsPerLine, 5);
  const main = doc.calls.find((c) => c.name === "main"), doubles = doc.calls.filter((c) => c.name === "double");
  assert.equal(doubles.length, 30, "every call is still recorded");
  const loop = doc.steps.filter((x) => x.c === main.id && x.l === 8);
  assert.equal(loop.length, 30, "every turn is still a step");
  assert.deepEqual([loop.filter((x) => !x.q).length, loop.filter((x) => x.q && !x.v).length], [5, 25], "variables at the first 5 turns only");
  assert.equal(doc.steps.filter((x) => x.c === doubles[29].id && !x.q).length, 0, "the 30th call of double: no variables (its lines ran 5 times already)");
  const after = doc.steps.find((x) => x.c === main.id && x.l === 9);
  assert.deepEqual([after.q, after.v], [undefined, { total: "870", i: "29" }], "after the loop: everything that changed since they were last taken");
  // the debugger model: at a turn without variables, the values from when they were last taken, and where
  const m = D.prepare(doc), i = m.steps.indexOf(loop[20]);
  const { vars, stale } = D.variablesAt(m, i, main.id);
  assert.equal(stale.line, 8);
  assert.equal(m.steps[stale.since].q, undefined);
  assert.equal(vars.i, m.steps.slice(0, stale.since + 1).filter((x) => x.c === main.id && x.v && "i" in x.v).pop().v.i);
  assert.equal(D.variablesAt(m, m.steps.indexOf(after), main.id).stale, null);
});

test("the debugger model steps over, into and out, back, to breakpoints and exceptions, with variables and the call stack", { skip: !python && "python3 isn't installed" }, () => {
  const m = D.prepare(recordShop());
  assert.equal(m.callsOnly, false);
  const at = (i) => `${m.calls.get(m.steps[i].c).qualname}:${m.steps[i].l}`;
  const first = (name, line) => m.steps.findIndex((s) => m.calls.get(s.c).qualname === name && s.l === line && D.isLine(s));
  const i = first("OrderService.checkout", 55); // reserved = self.reserve_all(cart)
  assert.equal(at(D.stepInto(m, i)), "OrderService.reserve_all:61");
  assert.equal(at(D.stepOver(m, i)), "OrderService.checkout:56", "step over runs reserve_all and everything it calls");
  const inside = first("Inventory.reserve", 33);
  assert.equal(at(D.stepOut(m, inside)), "OrderService.reserve_all:65", "step out: back in the caller, after the call");
  assert.equal(D.stepBack(m, i + 1), i);
  assert.deepEqual(D.stackAt(m, inside).map((f) => `${f.call.qualname}:${f.line}`), ["Inventory.reserve:33", "OrderService.reserve_all:64", "OrderService.checkout:55", "main:92", "<module>:97"]);
  const { vars, changed } = D.variablesAt(m, D.stepOver(m, i), m.steps[D.stepOver(m, i)].c);
  assert.equal(vars.reserved, "['tea', 'milk']");
  assert.ok(changed.has("reserved"), "the variable the previous step changed is marked");
  // breakpoints, exceptions
  const bp = D.nextStop(m, 0, new Set(["shop.py:76"]), false);
  assert.equal(at(bp), "OrderService.pay:76");
  assert.equal(at(D.nextStop(m, bp, new Set(["shop.py:76"]), false)), "OrderService.pay:76", "again, the second attempt");
  const raise = D.nextStop(m, 0, new Set(), true);
  assert.deepEqual([at(raise), D.eventAt(m, raise)], ["Inventory.reserve:34", { kind: "raise", text: "OutOfStock: biscuits" }]);
  assert.equal(at(D.nextRunOf(m, 0, "shop.py", 67)), "OrderService.reserve_all:67");
  assert.equal(D.nextRunOf(m, 0, "shop.py", 79), null, "a line that never ran");
  assert.equal(m.counts["shop.py"][62], 4, "how many times each line ran");
  assert.equal(D.eventAt(m, m.steps.length - 1).kind, "return");
});

test("the debugger says what the line before returned, and finds the function to focus on", { skip: !python && "python3 isn't installed" }, () => {
  const m = D.prepare(recordShop());
  const first = (name, line) => m.steps.findIndex((s) => m.calls.get(s.c).qualname === name && s.l === line && D.isLine(s));
  const start = first("OrderService.checkout", 55);
  assert.deepEqual(D.returnedBefore(m, start), [], "nothing before a function's first line");
  assert.deepEqual(D.returnedBefore(m, D.stepOver(m, start)).map((c) => [c.qualname, c.returns, c.callLine]), [["OrderService.reserve_all", "['tea', 'milk']", 55]],
    "after Step over: the call line 55 made, and what it returned");
  const raised = m.steps.findIndex((s) => m.calls.get(s.c).qualname === "OrderService.reserve_all" && "x" in s); // the exception reaching line 64
  assert.deepEqual(D.returnedBefore(m, raised).map((c) => [c.qualname, c.error]), [["Inventory.reserve", "OutOfStock: biscuits"]], "a call that raised, where it reached its caller");
  const lines = fs.readFileSync(path.join(root, "examples/codeflow/shop.py"), "utf8").split("\n");
  assert.deepEqual(D.fnRange(lines, 54), [54, 58]);
  assert.deepEqual(D.fnRange(lines, 60), [60, 68], "through its last line, past blank lines and nested blocks");
  assert.equal(D.fnRange(lines, 49), null, "a class isn't a function");
  assert.deepEqual(D.fnRange(["@app.get('/x')", "@cached", "async def x(", "    a,", ") -> int:", "    return a", "", "y = 1"], 1), [1, 6], "decorators, and a def over several lines");
});

test("the Trace view's tree: calls nested as they ran, their SQL and HTTP calls under them, and the services those reached", () => {
  const rec = (n, service, span, parentSpan, startedAt, calls, hops) => ({ n, doc: { service, span, parentSpan, startedAt, duration: 30, calls, hops } });
  const orders = rec(0, "orders", "o1", null, 1000, [
    { id: 1, parent: null, name: "checkout", start: 0, end: 30 },
    { id: 2, parent: 1, name: "charge", start: 10, end: 25, returns: "'paid'" },
    { id: 3, parent: 1, name: "total", start: 2, end: 4, returns: "240" },
  ], [{ span: "h1", caller: 2, at: 12, end: 20, method: "POST", path: "/charge" }, { kind: "sql", caller: 1, at: 5, end: 6, statement: "INSERT" }]);
  const payments = rec(1, "payments", "p1", "h1", 1013, [{ id: 1, parent: null, name: "charge", start: 0, end: 5 }], []);
  const audit = rec(2, "audit", "a1", "elsewhere", 1100, [], []);
  const roots = D.traceTree([orders, payments, audit], (h) => [h.span]);
  const show = (n, d = 0) => [`${"  ".repeat(d)}${n.kind === "rec" ? n.rec.doc.service : n.kind === "call" ? n.call.name : `hop ${n.hop.path || n.hop.statement}`}`, ...n.children.flatMap((c) => show(c, d + 1))];
  assert.deepEqual(roots.flatMap((r) => show(r)), ["orders", "  checkout", "    total", "    hop INSERT", "    charge", "      hop /charge", "        payments", "          charge", "audit"]);
  const charge = roots[0].children[0].children[2];
  assert.deepEqual([charge.start, charge.end, charge.children[0].i], [1010, 1025, 0], "wall-clock times, and each hop's index");
});

test("recordings without lines (calls only) still step, a call at a time", () => {
  const doc = { calls: [
    { id: 1, parent: null, name: "checkout", qualname: "checkout", file: "app.py", line: 10, args: [["cart", "[1, 2]"]], start: 0, end: 5, returnLine: 14, returns: "3", defCode: "def checkout(cart):" },
    { id: 2, parent: 1, name: "total", qualname: "total", file: "app.py", line: 20, args: [["items", "[1, 2]"]], start: 1, end: 2, returnLine: 21, error: "ValueError: bad", callFile: "app.py", callLine: 12, callCode: "t = total(cart)" },
  ], hops: [{ span: "s1", caller: 1, method: "POST", host: "pay:80", path: "/charge", status: 200 }] };
  const m = D.prepare(doc);
  assert.equal(m.callsOnly, true);
  assert.deepEqual(m.steps.map((s) => [s.c, s.l, s.r ?? s.e ?? null]), [[1, 10, null], [2, 20, null], [2, 21, "ValueError: bad"], [1, 14, "3"]]);
  assert.deepEqual(D.variablesAt(m, 1, 2).vars, { items: "[1, 2]" });
  assert.equal(D.stepOver(m, 0), 3);
  assert.equal(m.sources["app.py"][12], "t = total(cart)");
  assert.equal(D.hopText(D.hopsAt(m, 0)[0]), "POST pay:80/charge → 200");
});

test("untangled debug records a script line by line and serves it to the debugger page", { skip: !python && "python3 isn't installed", timeout: 30000 }, async () => {
  const dir = tmp("debug-cli");
  fs.copyFileSync(path.join(root, "examples/codeflow/shop.py"), path.join(dir, "shop.py"));
  const port = 21000 + Math.floor(Math.random() * 8000);
  const p = spawn(process.execPath, [path.join(root, "bin/untangle.js"), "debug", "--no-open", "--port", String(port), "--python", py, "shop.py"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
  try {
    for (let i = 0; i < 100 && !/localhost:\d+\/debug/.test(out); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(out, /Recorded \d+ steps in \d+ calls: untangled-runs[/\\]shop-\d{8}-\d{6}\.json/);
    const url = out.match(/http:\/\/localhost:\d+(\/debug\?file=\S+)/);
    const file = decodeURIComponent(url[1].split("file=")[1]);
    const r = await (await fetch(`http://localhost:${url[0].split(":")[2].split("/")[0]}/api/debug?file=${encodeURIComponent(file)}`)).json();
    assert.equal(r.recordings.length, 1);
    assert.equal(r.recordings[0].base, "", "its code is in the folder the debugger serves");
    assert.ok(r.recordings[0].doc.steps.length > 50);
    const page = await fetch(`http://localhost:${port}/debug?file=${encodeURIComponent(file)}`);
    assert.equal(page.status, 200);
    fs.writeFileSync(path.join(dir, "settings.json"), '{"password": "x"}');
    assert.equal((await fetch(`http://localhost:${port}/api/debug?file=settings.json`)).status, 400, "only recordings");
    assert.equal((await fetch(`http://localhost:${port}/api/debug?file=..%2Fother.json`)).status, 400, "only inside the folder");
  } finally {
    p.kill("SIGINT");
  }
});

/* Installed by npx, the package can sit under a path the URL of a module would spell differently: on Windows
   (file:///C:/...) and with spaces (%20). The recorder must still be found. Also: with no --python, the
   activated virtualenv's Python runs the program. */
test("untangled run finds its recorder from a folder with a space, and uses the activated virtualenv", { skip: (!python || process.platform === "win32") && "python3 isn't installed (or Windows)", timeout: 30000 }, () => {
  const pkg = path.join(tmp("pkg"), "npm cache", "untangle");
  for (const d of ["bin", "server", "public"]) fs.cpSync(path.join(root, d), path.join(pkg, d), { recursive: true });
  fs.copyFileSync(path.join(root, "package.json"), path.join(pkg, "package.json"));
  fs.symlinkSync(path.join(root, "node_modules"), path.join(pkg, "node_modules"));
  const dir = tmp("venv-run"), venv = path.join(dir, "elsewhere-env"), marker = path.join(dir, "used-venv");
  fs.copyFileSync(path.join(root, "examples/codeflow/shop.py"), path.join(dir, "shop.py"));
  fs.mkdirSync(path.join(venv, "bin"), { recursive: true });
  const real = spawnSync(py, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
  fs.writeFileSync(path.join(venv, "bin", "python"), `#!/bin/sh\ntouch '${marker}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [path.join(pkg, "bin/untangle.js"), "run", "shop.py"], { cwd: dir, encoding: "utf8", env: { ...process.env, VIRTUAL_ENV: venv, PYTHON: "" } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Wrote shop-flow\.mmd/);
  assert.ok(fs.existsSync(marker), "ran with $VIRTUAL_ENV/bin/python");
});

test("untangled debug on a script that isn't there says what could be run instead, and records nothing", () => {
  const dir = tmp("no-script");
  fs.mkdirSync(path.join(dir, "orders")); fs.mkdirSync(path.join(dir, "tests"));
  fs.writeFileSync(path.join(dir, "orders", "main.py"), 'def main():\n    print("hi")\n\nif __name__ == "__main__":\n    main()\n');
  const r = spawnSync(process.execPath, [path.join(root, "bin/untangle.js"), "debug", "app.py"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /There's no app\.py in /);
  assert.match(r.stderr, /cd orders\s+then\s+untangled debug main\.py/);
  assert.match(r.stderr, /untangled debug -m pytest tests -x/);
  assert.equal(fs.existsSync(path.join(dir, "untangled-runs")), false);
});

test("your package installed into site-packages (pip install . in an image) is recorded as its source in the project", { skip: !python && "python3 isn't installed" }, () => {
  const dir = tmp("installed"), site = path.join(dir, "venv-like", "lib", "site-packages");
  const logic = "def price(qty):\n    total = qty * 3\n    return total\n";
  for (const base of [path.join(dir, "services/shop/src/shop_service"), path.join(site, "shop_service")]) {
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, "__init__.py"), "");
    fs.writeFileSync(path.join(base, "logic.py"), logic);
  }
  fs.mkdirSync(path.join(site, "otherlib"));
  fs.writeFileSync(path.join(site, "otherlib", "__init__.py"), "def helper(x):\n    return x + 1\n");
  fs.writeFileSync(path.join(dir, "main.py"), `import sys\nsys.path.insert(0, ${JSON.stringify(site)})\nfrom shop_service.logic import price\nfrom otherlib import helper\nprint(helper(price(2)))\n`);
  const out = path.join(dir, "run.json");
  const r = spawnSync(py, [tracer, "--out", out, "--lines", "--root", dir, "main.py"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(fs.readFileSync(out, "utf8"));
  const names = doc.calls.map((c) => `${c.qualname} ${c.file}`);
  assert.ok(names.includes("price services/shop/src/shop_service/logic.py"), names.join(", "));
  assert.ok(!names.some((n) => n.startsWith("helper")), "an installed library is still left out");
  assert.equal(doc.sources["services/shop/src/shop_service/logic.py"]["2"], "    total = qty * 3");
});

/* SQLAlchemy (CI installs it with aiosqlite and greenlet): every query, sync and asyncio, on the line of your code
   that ran it, with named parameters (secrets hidden), rows and errors; drawn as messages to the database. */
const hasSqlalchemy = python && spawnSync(py, ["-c", "import sqlalchemy, aiosqlite, greenlet"]).status === 0;
test("SQL: SQLAlchemy queries are recorded on the line that ran them, with parameters, rows and errors", { skip: !hasSqlalchemy && "sqlalchemy, aiosqlite and greenlet aren't installed", timeout: 30000 }, async () => {
  const dir = tmp("sql");
  fs.copyFileSync(path.join(root, "test/sql/repo.py"), path.join(dir, "repo.py"));
  const out = path.join(dir, "run.json");
  const r = spawnSync(py, [tracer, "--out", out, "--lines", "--root", dir, "repo.py"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(fs.readFileSync(out, "utf8"));
  const sql = doc.hops.filter((h) => h.kind === "sql");
  const find = (s) => sql.find((h) => h.statement.startsWith(s));
  const insert = find("INSERT INTO users");
  assert.equal(insert.db, "shop.db (sqlite)");
  assert.equal(insert.params, "{'email': 'a@x', 'password_hash': '<hidden>'}", "positional parameters get their names, and secrets are hidden");
  assert.equal(insert.rows, 1);
  assert.equal(insert.callLine, 30);
  assert.equal(doc.calls.find((c) => c.id === insert.caller).name, "make_user");
  assert.ok(doc.steps[insert.step - 1] && doc.steps[insert.step - 1].l === 30, "the debugger shows it on line 30");
  assert.equal(find("SELECT nope").error, "OperationalError: no such column: nope");
  assert.equal(find("SELECT count(*)").callLine, 36, "an asyncio engine's query too");
  const { codeFlowToMermaid } = await import("../public/js/trace.js");
  const { source } = codeFlowToMermaid(doc);
  assert.match(source, /participant shop_db__sqlite_ as shop\.db \(sqlite\)/);
  assert.match(source, /repo_py->>shop_db__sqlite_: INSERT users/);
  assert.match(source, /%% sql: \d+ \{"q":"INSERT INTO users \(email, password_hash\) VALUES \(\?, \?\)"/);
});

/* Redis (redis-py; fakeredis stands in for the server and goes through redis-py's own Redis and Pipeline classes;
   CI installs both). Every command, sync and asyncio, and a pipeline as one call, with secrets hidden by key. */
const hasRedis = python && spawnSync(py, ["-c", "import redis, fakeredis"]).status === 0;
test("Redis: commands and pipelines are recorded on the line that ran them, session values hidden", { skip: !hasRedis && "redis and fakeredis aren't installed", timeout: 30000 }, async () => {
  const dir = tmp("redis");
  fs.copyFileSync(path.join(root, "test/redis/cache.py"), path.join(dir, "cache.py"));
  const out = path.join(dir, "run.json");
  const r = spawnSync(py, [tracer, "--out", out, "--lines", "--root", dir, "cache.py"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(fs.readFileSync(out, "utf8"));
  const hops = doc.hops.filter((h) => h.kind === "redis").map((h) => [h.command, h.args, h.result ?? null, h.error ?? null, h.callLine]);
  assert.deepEqual(hops, [
    ["PIPELINE", "INCRBY rate:ana 1; EXPIRE rate:ana 60", "[1, True]", null, 14],
    ["SET", "session:abc123 <hidden> <hidden> <hidden>", "<hidden>", null, 20],
    ["GET", "session:abc123", "<hidden>", null, 21],
    ["GET", "tasks:ws1", "None", null, 25],
    ["SET", "tasks:ws1 [1, 2, 3] EX 30", "True", null, 27],
    ["HGETALL", "ws:ws1", "{}", null, 28],
    ["INCRBY", "tasks:ws1 1", null, "ResponseError: value is not an integer or out of range", 41],
    ["INCRBY", "views:ws1 1", "1", null, 33],
  ]);
  assert.equal(doc.hops[0].db, "redis (cache:6379/0)");
  assert.equal(doc.calls.find((c) => c.id === doc.hops[0].caller).qualname, "RateLimiter.hit");
  const { codeFlowToMermaid } = await import("../public/js/trace.js");
  const { source } = codeFlowToMermaid(doc);
  assert.match(source, /RateLimiter->>redis__cache_6379_0_: pipeline: INCRBY, EXPIRE\n\s+redis__cache_6379_0_-->>RateLimiter: \[1, True\] · /);
  assert.match(source, /cache_py->>redis__cache_6379_0_: GET tasks:ws1\n\s+redis__cache_6379_0_-->>cache_py: \(nil\) · /);
  assert.match(source, /redis__cache_6379_0_--xcache_py: failed: ResponseError/);
});

/* Calls to outside APIs: urllib, requests, httpx (sync and async) and aiohttp, against a stand-in API in its own
   process. Each is a message to the host with its request and response bodies (gzip undone, secrets hidden), secret
   query values are hidden, and a refused connection is an error. */
const hasHttpLibs = python && spawnSync(py, ["-c", "import requests, httpx, aiohttp"]).status === 0;
test("HTTP: calls to outside APIs from every client library, with their bodies and secrets hidden", { skip: !hasHttpLibs && "requests, httpx and aiohttp aren't installed", timeout: 30000 }, async () => {
  const dir = tmp("http");
  for (const f of ["api.py", "client.py"]) fs.copyFileSync(path.join(root, "test/http", f), path.join(dir, f));
  const out = path.join(dir, "run.json");
  const r = spawnSync(py, [tracer, "--out", out, "--root", dir, "client.py"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /True 200 429 \(200, True\) down/); // the program worked as before, aiohttp's headers included
  const doc = JSON.parse(fs.readFileSync(out, "utf8"));
  const hops = doc.hops.map((h) => [h.method, h.host.replace(/:\d+$/, (p) => (p === ":9" ? p : ":PORT")), h.path, h.status ?? null, h.error ? h.error.split(":")[0] : null, h.callLine]);
  assert.deepEqual(hops, [
    ["GET", "localhost:PORT", "/v1/weather?q=Pune&appid=<hidden>&api_key=<hidden>", 200, null, 18], // urllib
    ["POST", "localhost:PORT", "/v1/charges?token=<hidden>", 200, null, 24], // requests
    ["GET", "localhost:PORT", "/v1/limited", 429, null, 28], // httpx
    ["GET", "localhost:PORT", "/v1/geocode?city=Pune", 200, null, 33], // httpx async, base_url
    ["POST", "localhost:PORT", "/v1/places?near=Pune&key=<hidden>", 200, null, 35], // aiohttp, params
    ["GET", "localhost:PORT", "/v1/logo", 200, null, 37],
    ["GET", "localhost:9", "/v1/down", null, "NewConnectionError", 44],
  ]);
  assert.ok(doc.hops.every((h) => h.end != null && h.scheme === "http"));
  const bodies = doc.hops.map((h) => [h.requestBody ?? null, (h.responseBody ?? "").replace(/"traceparent": "[^"]+"/, '"traceparent": "…"') || null]);
  const answer = (got, ok = true) => `{"ok": ${ok}, "traceparent": "…", "access_token": "<hidden>", "got": ${got}}`;
  assert.deepEqual(bodies, [
    [null, answer(0)],
    ['{"amount": 500, "card": {"last4": "4242", "password": "<hidden>"}}', answer(60)], // gzip, undone
    [null, answer(0, false)],
    [null, answer(0)],
    ["q=cafe&client_secret=<hidden>", answer(23)],
    [null, "<208 bytes, image/png>"],
    [null, null],
  ]);
  // headers, as sent and received: secret ones hidden, an Authorization header's scheme kept
  const charge = doc.hops[1], hdr = (list, name) => (list.find((p) => p[0].toLowerCase() === name) || [])[1];
  assert.equal(hdr(charge.requestHeaders, "authorization"), "Bearer <hidden>");
  assert.equal(hdr(charge.requestHeaders, "cookie"), "<hidden>");
  assert.equal(hdr(charge.requestHeaders, "idempotency-key"), "order-7");
  assert.equal(hdr(charge.requestHeaders, "traceparent"), `00-${doc.trace}-${charge.span}-01`);
  assert.equal(hdr(charge.responseHeaders, "set-cookie"), "<hidden>");
  assert.equal(hdr(charge.responseHeaders, "request-id"), "req_1");
  assert.equal(hdr(charge.responseHeaders, "content-encoding"), "gzip");
  for (const [i, ua] of [[0, /Python-urllib/], [1, /python-requests/], [2, /python-httpx/], [3, /python-httpx/], [4, /aiohttp/], [6, /python-requests/]]) assert.match(hdr(doc.hops[i].requestHeaders, "user-agent"), ua);
  assert.equal(hdr(doc.hops[4].requestHeaders, "x-client"), "app");
  assert.equal(doc.hops[6].responseHeaders, undefined, "no answer, no response headers");
  assert.doesNotMatch(JSON.stringify(doc.hops.map((h) => [h.path, h.requestBody, h.responseBody, h.requestHeaders, h.responseHeaders])), /s3cret|tok_123|AIza|at_999|"pw"|"cs"|sk_live|sid=abc|s_777/); // (callCode is the source line itself)
  const { codeFlowToMermaid } = await import("../public/js/trace.js");
  const { source } = codeFlowToMermaid(doc);
  assert.match(source, /Payments->>localhost_\d+: POST \/v1\/charges\n\s+localhost_\d+-->>Payments: reply 200 · /);
  assert.match(source, /localhost_9--xclient_py: failed: NewConnectionError/);
  assert.match(source, /%% sql: \d+ \{"k":"http","q":"POST http:\/\/localhost:\d+\/v1\/charges\?token=<hidden>","s":200,"ms":"[^"]+","rh":\[\["Host",[^\n]*"rb":"\{\\"amount\\": 500, [^\n]*"sh":\[/);
});

/* With UNTANGLE_BODIES=0 no body is kept; with UNTANGLE_HEADERS=0 no header. */
test("HTTP: UNTANGLE_BODIES=0 keeps bodies out, UNTANGLE_HEADERS=0 headers", { skip: !hasHttpLibs && "requests, httpx and aiohttp aren't installed", timeout: 30000 }, () => {
  const dir = tmp("http-nobody");
  for (const f of ["api.py", "client.py"]) fs.copyFileSync(path.join(root, "test/http", f), path.join(dir, f));
  const out = path.join(dir, "run.json");
  const r = spawnSync(py, [tracer, "--out", out, "--root", dir, "client.py"], { cwd: dir, encoding: "utf8", env: { ...process.env, UNTANGLE_BODIES: "0" } });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(doc.hops.length, 7);
  assert.ok(doc.hops.every((h) => h.requestBody == null && h.responseBody == null && h._body == null));
  assert.ok(doc.hops.slice(0, 6).every((h) => h.requestHeaders && h.responseHeaders), "headers are kept");
  const r2 = spawnSync(py, [tracer, "--out", out, "--root", dir, "client.py"], { cwd: dir, encoding: "utf8", env: { ...process.env, UNTANGLE_HEADERS: "0" } });
  assert.equal(r2.status, 0, r2.stderr);
  const doc2 = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.ok(doc2.hops.every((h) => h.requestHeaders == null && h.responseHeaders == null), "UNTANGLE_HEADERS=0 keeps headers out");
  assert.ok(doc2.hops[1].requestBody, "and bodies are still kept");
});

/* gRPC messages that are protobuf objects: field names as in the .proto (json_format), secrets hidden, a stream's
   first five kept and all counted. Needs protobuf (CI installs it). */
const hasProtobuf = python && spawnSync(py, ["-c", "import google.protobuf"]).status === 0;
test("gRPC: protobuf messages are shown as JSON, secrets hidden, long streams cut to the first five", { skip: !hasProtobuf && "protobuf isn't installed" }, () => {
  const r = spawnSync(py, ["-c", `
import sys; sys.path.insert(0, ${JSON.stringify(path.join(root, "bin"))})
import json, flowtrace as f
from google.protobuf import struct_pb2, wrappers_pb2
s = struct_pb2.Struct(); s.update({"user": "ana", "password": "pw"})
one = f.MessageTap(); one.add(s)
many = f.MessageTap(True)
for i in range(8): many.add(wrappers_pb2.StringValue(value="v%d" % i))
print(json.dumps([one.text(), many.text()]))`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const [one, many] = JSON.parse(r.stdout);
  assert.deepEqual(JSON.parse(one), { user: "ana", password: "<hidden>" }, "a Struct's keys come in no set order");
  assert.equal(many, '["v0", "v1", "v2", "v3", "v4"] (8 messages, the first 5 shown)');
});

/* Attaching needs a Python with sys.remote_exec (3.14+), and permission to attach (Linux: kernel.yama.ptrace_scope 0,
   or root). UNTANGLE_TEST_PY314 names one; otherwise python3.14, or the test Python itself, is tried. */
const py314 = [process.env.UNTANGLE_TEST_PY314, "python3.14", py].find((p) => p && spawnSync(p, ["-c", "import sys; assert hasattr(sys, 'remote_exec')"]).status === 0);
test("attach: a running server and its worker processes are recorded from then on, line by line, and detach stops it", { skip: !py314 && "no Python 3.14 (sys.remote_exec) to attach with", timeout: 60000 }, async () => {
  const dir = tmp("attach"), runs = path.join(dir, "runs");
  fs.copyFileSync(path.join(root, "test/attach/server.py"), path.join(dir, "server.py"));
  const port = 23000 + Math.floor(Math.random() * 8000);
  const server = spawn(py314, ["server.py", String(port), "2"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  server.stdout.on("data", (d) => { log += d; }); server.stderr.on("data", (d) => { log += d; });
  const workers = new Set();
  const get = async (w, p) => { const r = await (await fetch(`http://127.0.0.1:${port + w}/${p}`)).json(); workers.add(r.pid); return r; };
  const recordings = () => (fs.existsSync(runs) ? fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8"))) : []);
  try {
    for (let i = 0; i < 100 && !log.includes("listening"); i++) await new Promise((r) => setTimeout(r, 100));
    for (let i = 0; i < 50; i++) { try { await get(1, "tea/1"); await get(2, "tea/1"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const at = spawnSync(py314, [tracer, "attach", String(server.pid), "--runs", runs, "--children", "--lines", "--service", "shop"], { encoding: "utf8" });
    assert.equal(at.status, 0, at.stderr + at.stdout);
    assert.equal((at.stdout.match(/untangled: recording process \d+/g) || []).length, 3, "the parent and its two workers");
    const a = await get(1, "mug/2"), b = await get(2, "tea/3");
    assert.notEqual(a.pid, b.pid);
    for (let i = 0; i < 30 && recordings().length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    const docs = recordings();
    assert.deepEqual(docs.map((d) => d.request.path).sort(), ["/mug/2", "/tea/3"], "only what happened after attaching");
    const mug = docs.find((d) => d.request.path === "/mug/2");
    assert.equal(mug.service, "shop");
    assert.equal(mug.root, dir);
    const calls = new Map(mug.calls.map((c) => [c.id, c]));
    assert.deepEqual(mug.steps.filter((s) => calls.get(s.c).qualname === "Prices.quote" && s.v && s.v.total).map((s) => s.v.total), ["1800", "1620"], "variables, line by line");
    const de = spawnSync(py314, [tracer, "detach", String(server.pid), "--children"], { encoding: "utf8" });
    assert.equal(de.status, 0, de.stderr);
    await get(1, "tea/1"); await get(2, "tea/1");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(recordings().length, 2, "nothing is recorded after detaching");
    const again = spawnSync(py314, [tracer, "detach", String(server.pid)], { encoding: "utf8" });
    assert.match(again.stdout, /wasn't being recorded/);
  } finally {
    for (const pid of workers) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    server.kill("SIGKILL");
  }
});

/* With Docker running (UNTANGLE_TEST_DOCKER=1): untangled attach --container, on a Python 3.14 container whose code
   isn't mounted from this folder, so its recordings are copied out. */
const docker = process.env.UNTANGLE_TEST_DOCKER === "1";
test("attach --container: a running container is recorded, its recordings copied out, and Ctrl+C detaches", { skip: !docker && "set UNTANGLE_TEST_DOCKER=1 to run it", timeout: 180000 }, async () => {
  const code = tmp("attach-code"), here = tmp("attach-here"), name = `untangle-attach-${process.pid}`;
  fs.copyFileSync(path.join(root, "test/attach/server.py"), path.join(code, "server.py"));
  const port = 24000 + Math.floor(Math.random() * 8000);
  const run = spawnSync("docker", ["run", "-d", "--name", name, "-p", `127.0.0.1:${port}:${port}`, "-v", `${code}:/srv/shop`, "-w", "/srv/shop",
    "mirror.gcr.io/library/python:3.14-slim", "sh", "-c", `sed -i 's/127.0.0.1/0.0.0.0/' server.py && exec python server.py ${port}`], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const get = async (p) => (await fetch(`http://127.0.0.1:${port}/${p}`)).json();
  let up;
  try {
    for (let i = 0; i < 100; i++) { try { await get("tea/1"); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
    up = spawn(process.execPath, [path.join(root, "bin/untangle.js"), "attach", "--container", name, "--no-open", "--port", String(port + 1)], { cwd: here, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    up.stdout.on("data", (d) => { log += d; }); up.stderr.on("data", (d) => { log += d; });
    for (let i = 0; i < 100 && !log.includes("/runs"); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(log, /recording process 1 \(code in \/srv\/shop\)/);
    await get("mug/2");
    let hits = [];
    for (let i = 0; i < 50 && !hits.length; i++) { await new Promise((r) => setTimeout(r, 200)); hits = (await (await fetch(`http://localhost:${port + 1}/api/runs`)).json()).hits; }
    assert.deepEqual(hits.map((h) => h.title), ["GET /mug/2"]);
    const r = await (await fetch(`http://localhost:${port + 1}/api/debug?trace=${hits[0].trace}`)).json();
    assert.equal(r.recordings[0].doc.root, code, "the root is where the code is on this machine (its bind mount)");
    assert.ok(r.recordings[0].doc.steps.length > 5);
    const exited = new Promise((res) => up.on("exit", res));
    up.kill("SIGINT");
    await exited;
    assert.match(log, /stopped recording; it goes on running/);
    assert.equal((await get("tea/1")).total, 120, "the program goes on running");
  } finally {
    if (up && up.exitCode === null) up.kill("SIGKILL");
    spawnSync("docker", ["rm", "-f", name]);
  }
});
