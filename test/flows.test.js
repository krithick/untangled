/* `untangled docs` (server/docs.js): a diagram for each recorded route and an index page, without the values that went
   through; and the route each framework matched, which the recorders note for it. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { writeDocs, fromStore, maskSql, maskMongo, kindOf, errorKind, idLike, routeOf, tidy, servicesChart } from "../server/docs.js";
import { RecordingStore, storeDir } from "../server/store.js";
import { withNodeRecorder } from "../server/up.js";

const root = path.join(import.meta.dirname, ".."), win = process.platform === "win32", PY3 = process.env.UNTANGLE_TEST_PYTHON || (win ? "python" : "python3");
const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `untangle-${name}-`)));
process.env.UNTANGLE_HOME = tmp("home");
const has = (m) => spawnSync(PY3, ["-c", `import ${m}`]).status === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, what, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end;) { const r = await ok(); if (r) return r; await sleep(60); } throw new Error(what()); };
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
const recordings = (runs) => fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
const recorder = path.join(root, "bin/flowtrace.py"), nodeRecorder = withNodeRecorder();
const run = (cmd, args, options) => { const child = spawn(cmd, args, options); let log = ""; child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; }); return { child, log: () => log }; };
const docsCommand = (args, cwd) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(root, "bin/untangle.js"), "docs", ...args], { cwd, encoding: "utf8" });

/* ---- recordings made by hand ---- */
let ids = 0;
const hex = (n) => String(++ids).padStart(n, "0");
const call = (id, parent, name, more = {}) => ({ id, parent, module: "app", cls: null, name, qualname: name, file: "app.py", line: id, defCode: `def ${name}():`, args: [], start: id, end: id + 0.5, ...more });
const recording = (service, request, calls, more = {}) => ({ format: "untangle-code-trace", version: 2, language: "python", service, root: "/nowhere", trace: hex(32), span: hex(16), parentSpan: null, startedAt: 1000 + ids, duration: 5, messaging: null, hops: [], request, calls, ...more });
const write = (out, docs, more = {}) => writeDocs({ root: more.root || path.dirname(out), out, traces: function* () { for (const d of [...docs].reverse()) yield Array.isArray(d) ? d : [d]; }, ...more });

test("nothing that went through the app gets into what untangled docs writes: arguments, results, bodies, queries, headers, SQL, errors, paths", { skip: !(has("fastapi") && has("uvicorn")) && "fastapi and uvicorn aren't installed", timeout: 90000 }, async () => {
  const project = tmp("flows"), runs = path.join(project, "runs"), api = await freePort(), web = await freePort();
  fs.cpSync(path.join(root, "test/docs"), project, { recursive: true, filter: (f) => !f.includes("__pycache__") });
  fs.mkdirSync(runs);
  const outside = http.createServer((q, s) => { q.resume(); q.on("end", () => s.end('{"ok":"ZQanswer"}')); });
  await new Promise((r) => outside.listen(0, "127.0.0.1", r));
  const env = { ...process.env, UNTANGLE_COLLECTOR: "", OUTSIDE: `http://127.0.0.1:${outside.address().port}`, API_URL: `http://127.0.0.1:${api}`, PORT: String(web) };
  const a = run(PY3, [recorder, "--requests", "--lines", "--runs", runs, "--service", "api", "--root", path.join(project, "api"), "-m", "uvicorn", "app:app", "--port", String(api)], { cwd: path.join(project, "api"), env });
  const w = run(process.execPath, ["server.mjs"], { cwd: path.join(project, "web"), env: { ...env, NODE_OPTIONS: nodeRecorder, UNTANGLE_LINES: "1", UNTANGLE_SERVICE: "web", UNTANGLE_ROOT: path.join(project, "web"), UNTANGLE_RUNS: runs } });
  const logs = () => a.log() + w.log(), at = `http://127.0.0.1:${web}`;
  const visit = async (n) => { // n: other values each time
    const signup = await (await fetch(`${at}/signup`, { method: "POST", headers: { "X-Forwarded-User": "ZQfwd" }, body: JSON.stringify({ name: `ZQname${n}`, email: `ZQmail${n}@example.com`, tags: ["ZQtag"], token: "ZQtoken" }) })).json();
    assert.equal(signup.greeting, `hi ZQname${n}`, logs());
    await (await fetch(`${at}/profiles/ZQslug${n}/${signup.id}?q=ZQquery`)).text();
    await (await fetch(`${at}/signup`, { method: "POST", body: '{"nick":"ZQnick"}' })).text();
    await (await fetch(`${env.API_URL}/people/ZQpat/friends/ZQkim${n}`)).text();
    await (await fetch(`${env.API_URL}/users/7${n}`)).text();
  };
  try {
    await until(async () => fetch(`${env.API_URL}/nothing`).then(() => w.log().includes("ready"), () => false), logs);
    await visit(1);
    await until(() => recordings(runs).filter((d) => d.request.path !== "/nothing").length === 7, () => `${recordings(runs).map((d) => d.request.path)} ${logs()}`);
    const first = docsCommand([".", "--runs", "runs"], project), out = path.join(project, "docs/flows");
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /5 routes in 2 services: 5 new, 0 updated, 0 unchanged\./);
    const files = fs.readdirSync(out, { recursive: true }).map((f) => f.split(path.sep).join("/")).filter((f) => /\.(mmd|md)$/.test(f)).sort();
    assert.deepEqual(files, ["README.md", "api/GET-people-name-friends-friend.mmd", "api/GET-users-user-id.mmd", "api/POST-users.mmd", "web/GET-profiles-slug-id.mmd", "web/POST-signup.mmd"], "one for each route, its parameters named; none for the 404");
    const texts = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(out, f), "utf8")]));
    assert.ok(recordings(runs).filter((d) => JSON.stringify([d.request, d.calls, d.hops]).includes("ZQ")).length >= 7, "the recordings are full of them");
    for (const [f, text] of Object.entries(texts)) { // the lines of code it quotes are the project's own
      const found = text.split("\n").filter((l) => !l.startsWith("%% code: ") && l.includes("ZQ"));
      assert.deepEqual(found, [], `${f}: a value that went through`);
      assert.ok(!/\d+(\.\d+)? (ms|s)\b/.test(text.replace(/^%% code: .*$/gm, "")), `${f}: no times`);
    }
    const signup = texts["web/POST-signup.mmd"];
    for (const line of ["web__server->>api: POST /users", "api->>api__app: create_user(new, x_token)", "api__Users->>memory__sqlite_: INSERT users", "api__Users-->>api__app: returns User", "raises NoSuchUser", "/v1/people/{id}/notes",
      'update users set email = ? where name = ? and id < ?', "returns text"]) assert.ok(signup.includes(line), `${line}\n${signup}`);
    assert.match(texts["README.md"], /\| \[POST \/signup\]\(web\/POST-signup\.mmd\) \| \[`signUp`\]\(\.\.\/\.\.\/web\/server\.mjs\) \| api, memory \(sqlite\), 127/);
    assert.match(texts["README.md"], /```mermaid\nflowchart LR[\s\S]*web --> api[\s\S]*```/);

    await visit(2); // other values: the same diagrams
    await until(() => recordings(runs).filter((d) => d.request.path !== "/nothing").length === 14, logs);
    assert.match(docsCommand([".", "--runs", "runs"], project).stdout, /0 new, 0 updated, 5 unchanged\./);
    const full = docsCommand([".", "--runs", "runs", "-o", "full", "--values"], project);
    assert.match(full.stdout, /Look before you share them/);
    assert.match(fs.readFileSync(path.join(project, "full/web/POST-signup.mmd"), "utf8"), /ZQname/, "--values: as it was recorded");
  } finally { a.child.kill("SIGKILL"); w.child.kill("SIGKILL"); outside.close(); }
});

test("what's masked: literals in SQL and MongoDB commands, ids in paths and keys; a value becomes what kind of thing it is", () => {
  const sql = (s, db) => maskSql(s, db);
  assert.equal(sql("SELECT *  FROM t1 WHERE name = 'O''Brien' AND age > 41.5 AND x = $1 AND y = :who"), "SELECT * FROM t1 WHERE name = ? AND age > ? AND x = $1 AND y = :who");
  assert.equal(sql("INSERT INTO a (b, c) VALUES (1, 'x'), (2, 'y')"), "INSERT INTO a (b, c) VALUES (?, ?)", "one row, however many there were");
  assert.equal(sql("SELECT 1 FROM a WHERE id IN (%(id_1)s, %(id_2)s, %(id_3)s) LIMIT 10"), "SELECT 1 FROM a WHERE id IN (?) LIMIT ?");
  assert.equal(sql('UPDATE "users2" SET note = E\'it\\\'s Ann\' WHERE k = $tag$secret$tag$'), 'UPDATE "users2" SET note = ? WHERE k = ?');
  assert.equal(sql('SELECT `a` FROM b WHERE c = "Ann"', "shop (mysql)"), "SELECT `a` FROM b WHERE c = ?");
  assert.equal(sql("SELECT x FROM y WHERE z = 'cut off in the mid"), "SELECT x FROM y WHERE z = ?");
  assert.equal(maskMongo('find items {"filter":{"name":"Ann","n":{"$in":[1,2]}},"limit":5}'), 'find items {"filter":{"name":"?","n":{"$in":["?"]}},"limit":"?"}');
  assert.equal(maskMongo('insert items {"documents":[{"name":"An'), "insert items");
  assert.deepEqual(["42", "ws1", "9f3c2b1a", "ann@x.org", "v1", "users", "oauth2", "sha256"].map(idLike), [true, true, true, true, false, false, false, false]);
  const kinds = { "'Ann'": "text", '"Ann"': "text", "b'x'": "bytes", "[1, 2]": "a list", "('Ann',)": "a tuple", "{'a': 'Ann'}": "an object", "{ a: 'Ann' }": "an object", "12.5": "a number", True: "true or false", None: null, undefined: null,
    "Order(id=5, who='Ann')": "Order", "Cart { who: 'Ann' }": "Cart", "Map(2) { 'Ann' => 1 }": "Map", "<Response [200]>": "Response", "<shop.models.Order object at 0x7f>": "Order", "<Color.RED: 'Ann'>": "Color", "datetime.datetime(2026, 1, 2)": "datetime",
    "2026-01-02T03:04:05.000Z": "a date", "<function f at 0x1>": "a function", "[Function: f]": "a function", "<hidden>": "a hidden value", "Ann": "a value" };
  for (const [text, kind] of Object.entries(kinds)) assert.equal(kindOf(text), kind, text);
  assert.deepEqual([errorKind("shop.errors.OutOfStock: no mug for Ann"), errorKind("TypeError: x"), errorKind(null)], ["OutOfStock", "TypeError", null]);
  assert.equal(tidy('    a->>b: x\n    b-->>a: reply 200 · 1.2 s\n    loop 14 times\n    q-)w: run job · 340 ms later\n%% sql: 0 {"k":"http","q":"POST http://h/x","rb":"Ann"}\n%% sql: 1 {"q":"SELECT ?","p":"[Ann]","rows":3,"ms":"2 ms","db":"d"}'),
    '    a->>b: x\n    b-->>a: reply 200\n    loop repeated\n    q-)w: run job\n%% sql: 1 {"q":"SELECT ?","db":"d"}');
});

test("which recording of a route is drawn: one whose code is still there, that succeeded, that did the most, the shortest of those", () => {
  const dir = tmp("flows-pick"), out = path.join(dir, "flows");
  fs.writeFileSync(path.join(dir, "app.py"), "def order():\ndef find():\ndef stock():\ndef mail():\n");
  const get = (status, calls, more) => recording("shop", { method: "GET", path: "/orders/5", status }, calls, { root: dir, ...more });
  const all = [call(1, null, "order"), call(2, 1, "find"), call(3, 1, "stock")];
  const body = () => fs.readFileSync(path.join(out, "shop/GET-orders-id.mmd"), "utf8");
  let r = write(out, [get(500, all), get(200, [call(1, null, "order")])]);
  assert.deepEqual(r.results, [{ service: "shop", title: "GET /orders/{id}", file: "shop/GET-orders-id.mmd", state: "new", stale: false, failed: false }]);
  assert.ok(!body().includes("find("), "a success, though the failure did more");
  write(out, [get(200, all), get(200, [call(1, null, "order")]), get(200, [...all, call(4, 1, "stock", { line: 3, args: [["twice", "1"]] })])]);
  assert.ok(body().includes("find()") && body().includes("stock()") && !body().includes("twice"), `the one that did the most, and of two the shorter: ${body()}`);
  const old = [...all.slice(0, 2), call(3, 1, "gone"), call(4, 1, "mail")];
  r = write(out, [get(200, old), get(200, all)]);
  assert.ok(!body().includes("gone"), "not one whose code has changed since, though it did more");
  r = write(out, [get(200, old)]);
  assert.deepEqual([r.results[0].stale, r.results[0].state], [true, "updated"], "when there's nothing else, that one, and it says so");
  r = write(path.join(dir, "bad"), [get(403, all)]);
  assert.equal(r.results[0].failed, true);
  assert.match(fs.readFileSync(path.join(dir, "bad/README.md"), "utf8"), /\(so far it only failed: 403\)/);
});

test("run again: files are updated in place, routes not recorded this time are kept unless --clean, and a page someone wrote is left alone", () => {
  const dir = tmp("flows-again"), out = path.join(dir, "flows"), get = (p, more = {}) => recording("shop", { method: "GET", path: p, status: 200 }, [call(1, null, "a")], more);
  assert.deepEqual(write(out, [get("/a"), get("/b")]).results.map((r) => r.state), ["new", "new"]);
  const before = fs.statSync(path.join(out, "shop/GET-a.mmd")).mtimeMs, index = fs.readFileSync(path.join(out, "README.md"), "utf8");
  let r = write(out, [get("/a")]);
  assert.deepEqual([r.results.map((x) => x.state), r.total, fs.statSync(path.join(out, "shop/GET-a.mmd")).mtimeMs], [["unchanged"], 2, before]);
  assert.equal(fs.readFileSync(path.join(out, "README.md"), "utf8"), index, "the page still lists both");
  fs.writeFileSync(path.join(out, "shop/mine.mmd"), "flowchart TD\n  a --> b\n");
  r = write(out, [get("/a")], { clean: true });
  assert.deepEqual([r.removed, fs.existsSync(path.join(out, "shop/GET-b.mmd")), fs.existsSync(path.join(out, "shop/mine.mmd"))], [["shop/GET-b.mmd"], false, true], "--clean removes only what it made");
  // two routes with one file name, and paths that differ only in case (one file on Windows and macOS)
  r = write(path.join(dir, "same"), [get("/a-b"), get("/a/b"), get("/A/B")]);
  assert.deepEqual(r.results.map((x) => x.file).sort(), ["shop/GET-A-B.mmd", "shop/GET-a-b-2.mmd", "shop/GET-a-b-3.mmd"]);
  assert.deepEqual(write(path.join(dir, "same"), [get("/a/b")]).results.map((x) => x.state), ["unchanged"], "each keeps its own");
  fs.mkdirSync(path.join(dir, "own")); fs.writeFileSync(path.join(dir, "own/README.md"), "# Mine\n");
  assert.equal(path.basename(write(path.join(dir, "own"), [get("/a")]).index), "routes.md");
  assert.equal(fs.readFileSync(path.join(dir, "own/README.md"), "utf8"), "# Mine\n");
});

test("what's a route: every service's own, tasks, messages and jobs; not a 404, a preflight or a static file", () => {
  const of = (request, more = {}) => { const r = routeOf(recording("s", request, [call(1, null, "h", { args: more.args || [] })], more)); return r && r.title; };
  assert.equal(of({ method: "GET", path: "/users/7?x=1", route: "/users/{user_id}", status: 200 }), "GET /users/{user_id}");
  assert.equal(of({ method: "GET", path: "/users/7/files/b.txt", status: 200 }), "GET /users/{id}/files/b.txt");
  assert.equal(of({ method: "GET", path: "/hello/sam", status: 200 }, { args: [["name", "'sam'"]] }), "GET /hello/{name}", "a name, known from the function's argument");
  assert.equal(of({ method: "GET", path: "/go/New%20York", status: 200 }), "GET /go/{id}");
  assert.equal(of({ method: "POST", path: "/graphql", status: 200, requestBody: '{"query":"query Cart($id: ID) { cart(id: $id) { total } }","variables":{"id":"Ann"}}' }), "POST /graphql: Cart");
  assert.equal(of({ method: "WS", path: "/ws/12", status: 101 }), "WebSocket /ws/{id}");
  assert.equal(of({ method: "TASK", path: "x" }, { messaging: { system: "celery", task: "tasks.mail", queue: "celery" } }), "Task tasks.mail");
  assert.equal(of({ method: "CONSUME", path: "x" }, { messaging: { system: "kafka", topic: "orders" } }), "Message on orders");
  for (const r of [{ method: "GET", path: "/wp-admin", status: 404 }, { method: "OPTIONS", path: "/a", status: 200 }, { method: "GET", path: "/js/app.js", status: 200 }]) assert.equal(of(r), null, r.path);
  assert.equal(of({ method: "GET", path: "/users/7", route: "/users/{id}", status: 404 }), "GET /users/{id}", "no such user, but the route is there");
  assert.equal(servicesChart([{ service: "a", links: [["a", "b", "service"], ["b", "shop (postgresql)", "store"], ["a", "jobs (Celery queue)", "queue"], ["jobs (Celery queue)", "w", "service"], ["b", "api.stripe.com", "outside"]] }]),
    ['flowchart LR', '    a["a"]', '    api_stripe_com(["api.stripe.com"])', '    b["b"]', '    jobs_Celery_queue[["jobs (Celery queue)"]]', '    shop_postgresql[("shop (postgresql)")]', '    w["w"]',
      "    a --> b", "    a --> jobs_Celery_queue", "    b --> api_stripe_com", "    b --> shop_postgresql", "    jobs_Celery_queue --> w"].join("\n"));
});

test("a diagram stays readable: repeats become loops, the deepest calls go first, and those that lead to a query stay", () => {
  const out = path.join(tmp("flows-big"), "flows"), read = (f) => fs.readFileSync(path.join(out, "s", f), "utf8"), calls = [call(1, null, "handler")];
  for (let i = 0; i < 200; i++) calls.push(call(calls.length + 1, 1, `step${i % 97}`)), calls.push(call(calls.length + 1, calls.length, `inner${i % 89}`)), calls.push(call(calls.length + 1, calls.length, `deep${i % 83}`));
  const last = calls[calls.length - 1];
  const hop = { span: hex(16), kind: "sql", db: "shop (sqlite)", statement: "SELECT * FROM orders WHERE id = 7", caller: last.id, at: last.start + 0.1, end: last.start + 0.2 };
  write(out, [recording("s", { method: "GET", path: "/big", status: 200 }, calls, { hops: [hop] })]);
  const big = read("GET-big.mmd"), drawn = big.match(/^ +\w+-+>>\w+:/gm).length;
  assert.ok(drawn <= 120 && big.length < 45000, `${drawn} messages, ${big.length} characters`);
  assert.match(big, /Note over .*: (Only the first|Calls more than)/);
  const loop = [call(1, null, "handler"), ...[2, 3, 4, 5].flatMap((n) => [call(n * 2, 1, "find", { args: [["n", String(n)]] }), call(n * 2 + 1, 1, "save", { args: [["n", String(n)]] })])];
  write(out, [recording("s", { method: "GET", path: "/loop", status: 200 }, loop)]);
  assert.match(read("GET-loop.mmd"), /loop repeated\n\s+\w+->>\w+: find\(n\)\n\s+\w+->>\w+: save\(n\)\n\s+end/);
  // two calls at the same time, whichever starts first
  const both = (first, second) => recording("s", { method: "GET", path: "/both", status: 200 }, [call(1, null, "handler", { end: 9 }), call(2, 1, first, { start: 2, end: 6, callFile: "app.py", callLine: 4, callCode: "gather(prices(), stock())" }), call(3, 1, second, { start: 3, end: 5, callFile: "app.py", callLine: 4, callCode: "gather(prices(), stock())" })]);
  write(out, [both("prices", "stock")]);
  assert.equal(write(out, [both("stock", "prices")]).results[0].state, "unchanged");
});

test("untangled docs reads the project's store, and says what to do when there's nothing in it", () => {
  const dir = tmp("flows-store");
  const none = docsCommand([], dir);
  assert.deepEqual([none.status, /No routes recorded in .* yet\. Start your app with "untangled up"/.test(none.stderr)], [1, true], none.stderr);
  const store = new RecordingStore(storeDir(dir)), a = recording("web", { method: "POST", path: "/buy", status: 200 }, [call(1, null, "buy")]);
  a.hops.push({ span: hex(16), method: "POST", host: "x:1", path: "/charge", caller: 1, at: 1.2, end: 2, status: 200 });
  store.add(a); store.add({ ...recording("pay", { method: "POST", path: "/charge", status: 200 }, [call(1, null, "charge")]), trace: a.trace, parentSpan: a.hops[0].span });
  assert.equal([...fromStore(store)(() => false)].length, 1);
  store.db.close();
  const r = docsCommand(["--json", "--only", "web"], dir);
  assert.deepEqual(JSON.parse(r.stdout), { index: "docs/flows/README.md", diagrams: [{ service: "web", title: "POST /buy", file: "docs/flows/web/POST-buy.mmd", state: "new", stale: false, failed: false }], removed: [] }, r.stderr);
  assert.match(docsCommand([], dir).stdout, /new\s+docs\/flows\/pay\/POST-charge\.mmd {3}POST \/charge\n2 routes in 2 services: 1 new, 0 updated, 1 unchanged\.\nStart at docs\/flows\/README\.md/, "a route another service calls has its own");
  assert.match(docsCommand(["--nope"], dir).stderr, /Unknown option --nope/);
});

/* ---- the route each framework matched ---- */
const FRAMEWORKS = [
  ["FastAPI and Starlette", "fastapi_app.py", "fastapi", { "/": "/", "/api/users/5": "/api/users/{user_id}", "/api/users/5/orders/5": "/api/users/{user_id}/orders/{order_id}", "/api/files/a/b/c": "/api/files/{rest}", "/shop/items/tea%20cup?x=1": "/shop/items/{slug}",
    "/st/a/7": "/st/a/{n}", "/st/plain": "/st/plain", "/st/t/acme/x/9": "/st/t/{tenant}/x/{y}", "/nope": undefined }],
  ["Flask", "flask_app.py", "flask", { "/hi/bob": "/hi/{name}", "/v1/n/3/a/b": "/v1/n/{n}/{rest}", "/none": undefined }],
  ["Django", "django_app.py", "django", { "/p/3/": "/p/{pk}/", "/r/2024/": "/r/{year}/", "/in/deep/ab": "/in/deep/{s}" }],
  ["aiohttp", "aiohttp_app.py", "aiohttp", { "/a/1/b/2": "/a/{id}/b/{n}" }],
  ["Sanic", "sanic_app.py", "sanic", { "/a/3/b/bob": "/a/{n}/b/{name}" }],
  ["Express", "express_app.cjs", null, { "/": "/", "/u/7": "/u/{id}", "/n/12/x": "/n/{n}/x", "/shop/item/7": "/shop/item/{id}", "/none": undefined }],
];
for (const [name, file, module, paths] of FRAMEWORKS) test(`the route a request matched is recorded: ${name}`, { skip: !!module && !has(module) && `${module} isn't installed`, timeout: 60000 }, async () => {
  const runs = tmp("routes"), port = await freePort(), cwd = path.join(root, "test/routes"), env = { ...process.env, UNTANGLE_COLLECTOR: "" };
  const s = module ? run(PY3, [recorder, "--requests", "--runs", runs, "--root", cwd, file, String(port)], { cwd, env })
    : run(process.execPath, [file, String(port)], { cwd, env: { ...env, NODE_OPTIONS: nodeRecorder, UNTANGLE_ROOT: cwd, UNTANGLE_RUNS: runs } });
  try {
    await until(() => new Promise((r) => { const c = net.connect(port, "127.0.0.1"); c.once("connect", () => { c.destroy(); r(true); }); c.once("error", () => r(false)); }), s.log);
    for (const u of Object.keys(paths)) await (await fetch(`http://127.0.0.1:${port}${u}`)).text();
    const want = Object.entries(paths), of = (u) => recordings(runs).find((d) => decodeURI(d.request.path) === decodeURI(u));
    await until(() => want.every(([u, route]) => route === undefined || of(u)), () => `${recordings(runs).map((d) => d.request.path)} ${s.log()}`);
    for (const [u, route] of want) { const d = of(u); if (d) assert.equal(d.request.route, route, u); }
  } finally { s.child.kill("SIGKILL"); }
});

/** Starts a Python site under the recorder, gets the pages, and gives their recordings and the docs made of them. */
async function site(file, urls, args = []) {
  const runs = tmp("site"), port = await freePort(), cwd = path.join(root, "test/templates"), s = run(PY3, [recorder, "--requests", "--lines", "--runs", runs, "--root", cwd, file, String(port), ...args], { cwd, env: { ...process.env, UNTANGLE_COLLECTOR: "" } });
  try {
    await until(() => new Promise((r) => { const c = net.connect(port, "127.0.0.1"); c.once("connect", () => { c.destroy(); r(true); }); c.once("error", () => r(false)); }), s.log);
    for (const u of urls) await (await fetch(`http://127.0.0.1:${port}${u}`, { redirect: "manual" })).text();
    const of = (u) => recordings(runs).find((d) => d.request.path === u);
    await until(() => urls.every(of), s.log);
    const out = path.join(tmp("site-docs"), "flows"), docs = urls.map(of);
    write(out, docs, { root: cwd });
    return { docs, index: fs.readFileSync(path.join(out, "README.md"), "utf8") };
  } finally { s.child.kill("SIGKILL"); }
}

test("what a template asks for is on the template's line, and a route's function is the one the framework runs: Flask with Jinja", { skip: !has("flask") && "flask isn't installed", timeout: 60000 }, async () => {
  const { docs: [books, boom], index } = await site("flask_site.py", ["/books", "/boom"]);
  assert.deepEqual(books.calls.map((c) => [c.qualname, c.callFile, c.callLine]), [["books", undefined, undefined], ["author_of", "pages/books.html", 3], ["author_of", "pages/books.html", 3]], "no functions of the compiled template");
  assert.equal(books.calls[1].callCode, "<li>{{ author_of(book) }}</li>");
  assert.deepEqual(books.request.view, { name: "books", module: "__main__", file: "flask_site.py" });
  assert.deepEqual(boom.calls.map((c) => c.qualname), ["boom", "failed"]);
  assert.match(index, /GET \/boom\]\(.*\| \[`boom`\]/, "not the error handler that answered");
});

test("Django: a query a template makes is on its line there (N+1), and a view that runs no function of yours is still the route's", { skip: !has("django") && "django isn't installed", timeout: 60000 }, async () => {
  const { docs: [shelf, out], index } = await site("django_site.py", ["/shelf/", "/out/"], [path.join(tmp("site-db"), "site.db")]);
  assert.deepEqual(shelf.hops.map((h) => [h.callFile, h.callLine, h.db]), [["pages/shelf.html", 2, "site.db (sqlite)"], ["pages/shelf.html", 3, "site.db (sqlite)"], ["pages/shelf.html", 3, "site.db (sqlite)"]], "and the database without the folder it's in");
  assert.deepEqual([shelf.request.route, shelf.request.view], ["/shelf/", { name: "Shelf", module: "__main__", file: "django_site.py" }]);
  assert.equal(out.request.view.file, null, "a library's own view");
  assert.match(index, /GET \/shelf\/\]\(.*\| \[`Shelf`\]\(.*django_site\.py\)/);
});

test("Python: a value seen under a secret name is hidden wherever else it turns up, whatever the body calls itself; code that recurses to the limit still can", { skip: !has("flask") && "flask isn't installed", timeout: 60000 }, async () => {
  const dir = tmp("py-secrets"), runs = tmp("py-secrets-runs"), port = await freePort();
  fs.writeFileSync(path.join(dir, "app.py"), `import json, sys
from flask import Flask, request
app = Flask(__name__)
class Vault: pass
def check(*args): return len(args)
def down(n): return 0 if n == 0 else 1 + down(n - 1)
@app.post("/login")
def login():
    body = json.loads(request.get_data())
    check(1, body["password"])
    vault = Vault(); vault.kept = [body["password"]]; box = [vault]
    try: raise ValueError("no such login: " + body["password"])
    except ValueError as e: seen = str(e)
    return {"ok": True, "card": body["card"]}
@app.get("/deep")
def deep():
    try: return {"deep": down(int(request.args["n"]))}
    except RecursionError: return {"deep": "RecursionError"}
app.run(port=int(sys.argv[1]))
`);
  const s = run(PY3, [recorder, "--requests", "--lines", "--runs", runs, "--root", dir, "app.py", String(port)], { cwd: dir, env: { ...process.env, UNTANGLE_COLLECTOR: "" } });
  try {
    await until(() => new Promise((r) => { const c = net.connect(port, "127.0.0.1"); c.once("connect", () => { c.destroy(); r(true); }); c.once("error", () => r(false)); }), s.log);
    await (await fetch(`http://127.0.0.1:${port}/login?token=QTOK-abc-123&next=/home`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", referer: "http://x/?api_key=REF-abc-123" }, body: JSON.stringify({ password: "pass-ZQ12345", card: "5500 0000 0000 0004" }) })).text();
    await until(() => recordings(runs).length === 1, s.log);
    const [doc] = recordings(runs), text = JSON.stringify(doc);
    for (const secret of ["QTOK-abc", "REF-abc", "pass-ZQ12345", "5500 0000"]) assert.ok(!text.includes(secret), secret);
    assert.equal(doc.request.path, "/login?token=<hidden>&next=/home");
    assert.match(text, /no such login: <hidden>/);
    assert.ok(doc.steps.some((x) => x.v && x.v.args === "(1, '<hidden>')") && doc.steps.some((x) => x.v && x.v.box === "[<Vault>]"), "an object without a text of its own is shown as what it is");
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/deep?n=930`)).json()).deep, 930);
  } finally { s.child.kill("SIGKILL"); }
});

test("which function a route runs, and the order things came in", () => {
  const out = path.join(tmp("flows-runs"), "flows"), index = () => fs.readFileSync(path.join(out, "README.md"), "utf8"), read = (f) => fs.readFileSync(path.join(out, "s", f), "utf8");
  const req = (path, status = 200) => ({ method: "GET", path, route: path, status }), web = [["req", "<IncomingMessage>"], ["res", "<ServerResponse>"]];
  write(out, [
    recording("s", req("/js"), [call(1, null, "requestId", { args: [...web, ["next", "f"]] }), call(2, null, "show", { args: web }), call(3, 2, "find"), call(4, null, "sendJson", { args: [["res", "x"]] })]),
    recording("s", req("/plain"), [call(1, null, "createServer callback", { args: web, file: "server.js", line: 20 }), call(2, 1, "delay")]),
    recording("s", req("/nest"), [call(1, null, "use", { qualname: "IdMiddleware.use", args: [...web, ["next", "f"]] }), call(2, 1, "canActivate"), call(3, 1, "dashboard", { qualname: "Board.dashboard" }), call(4, 3, "count")]),
    // FastAPI's dependencies, then the function, all called from the middleware's line
    recording("s", req("/deps"), [call(1, null, "timing", { end: 9 }), ...["get_db", "customer", "create_order"].map((n, i) => call(i + 2, 1, n, { start: 2 + i, end: 8, callFile: "main.py", callLine: 3, callCode: "await call_next(request)" }))]),
    recording("s", { method: "POST", path: "/api/7/x", status: 401 }, [call(1, null, "auth")]), // turned away before its route was known
  ]);
  for (const [route, fn] of [["js", "show"], ["plain", "server.js:20"], ["nest", "Board.dashboard"]]) assert.match(index(), new RegExp(`GET /${route}\\]\\(.*\\| \`${fn}\` `), index());
  assert.match(read("GET-deps.mmd"), /get_db[\s\S]*customer[\s\S]*create_order/);
  assert.doesNotMatch(index(), /api\/7|\{id\}/);
});

test("while Untangle can't be reached, recordings are left as files for it, but not without end", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "untangle-left-")));
  const r = spawnSync(PY3, ["-c", `
import sys, os
sys.path.insert(0, sys.argv[1]); import flowtrace as f
class Untangle:
    def __init__(self, there): self.there = there
    def send(self, text): return self.there
def deliver(there, *names):
    f.COLLECTOR = Untangle(there)
    for n in names: f.deliver(os.path.join(sys.argv[2], n), "{}")
f.LEFT[0] = 1999
deliver(False, "a.json", "b.json", "c.json")
deliver(True, "d.json")
deliver(False, "e.json")
`, path.join(root, "bin"), dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["a.json", "e.json"], "none beyond 2,000 until it answers again");
  assert.equal(r.stderr.match(/no more are kept until it answers/g).length, 1, "said once");
});

const hasProto = spawnSync(PY3, ["-c", "import google.protobuf"]).status === 0;
test("a protobuf message with thousands of others in it is copied only as far as it's shown, and a small one whole", { skip: !hasProto && "protobuf isn't installed" }, () => {
  const r = spawnSync(PY3, ["-c", `
import sys, json
sys.path.insert(0, sys.argv[1]); import flowtrace as f
from google.protobuf import descriptor_pb2 as d, struct_pb2, json_format
whole = lambda m: json_format.MessageToDict(m, preserving_proto_field_name=True)
s = struct_pb2.Struct(); s.update({"a": 1, "b": {"c": [1, "x", None, True]}, "empty": {}})
small = d.FileDescriptorProto(name="shop.proto", dependency=["a", "b"]); small.message_type.add(name="Cart").field.add(name="id", number=1, type=9); small.options.SetInParent()
big = d.FileDescriptorProto(name="big")
for i in range(20000): big.message_type.add(name="M%d" % i).field.add(name="password", default_value="hunter2-secret")
left = [2000]; part = f.trimmed(big, left)
tap = f.MessageTap(); tap.add(big)
print(json.dumps({"same": [f.message_value(m) == whole(m) for m in (s, small)], "kept": len(part.message_type), "all": len(big.message_type), "left": left[0] <= 0, "text": tap.text(), "var": f.var_text(big), "list": f.var_text(small.dependency)}))
`, path.join(root, "bin")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.deepEqual([got.same, got.all, got.left, got.list], [[true, true], 20000, true, "['a', 'b']"]);
  assert.ok(got.kept > 10 && got.kept < 200, String(got.kept));
  assert.match(got.text, /^\{"name": "big", "message_type": \[\{"name": "M0".* …$/s);
  assert.match(got.var, /^name: "big".*\.\.\.$/s);
});
