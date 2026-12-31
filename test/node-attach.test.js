/* untangled attach on a Node program that is already running (bin/node-attach.mjs, bin/untangle-node-live.mjs). The
   main test records test/attach/node, an app of awkward code, twice: as untangled up does (files rewritten as they
   load) and by attaching to it, and compares the two recordings. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { targets, isNode } from "../bin/node-attach.mjs";
import { plan } from "../bin/untangle-node-live.mjs";
import { withNodeRecorder } from "../server/up.js";

const root = path.join(import.meta.dirname, ".."), dir = path.join(root, "test/attach/node"), win = process.platform === "win32";
const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `untangle-${name}-`)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, what, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end;) { const r = await ok(); if (r) return r; await sleep(50); } throw new Error(what()); };
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });

/** Starts the app; mode "up": under the recorder. Gives { child, get(path), log() }. */
async function start(mode, runs, { args = [], file = "app.cjs", cwd = dir, env = {} } = {}) {
  const recorder = { UNTANGLE_ROOT: cwd, UNTANGLE_RUNS: runs, UNTANGLE_LINES: "1", UNTANGLE_SERVICE: "app", UNTANGLE_COLLECTOR: "", NODE_OPTIONS: withNodeRecorder() };
  const child = spawn(process.execPath, [...args, file], { cwd, env: { ...process.env, PORT: "0", ...env, ...(mode === "up" ? recorder : {}) } });
  let log = "", ended = null;
  child.stdout.on("data", (d) => { log += d; }); child.stderr.on("data", (d) => { log += d; }); child.on("exit", (code, signal) => { ended = signal || code; });
  await until(() => /listening \d+/.test(log) || ended != null, () => `the app didn't start: ${log}`);
  const port = Number(/listening (\d+)/.exec(log)[1]);
  return { child, port, log: () => log, ended: () => ended, 
    // a connection of its own each time: the server drops an idle one after 5 s, and attaching (which keeps this
    // process from noticing) can take longer on Windows
    get: async (u) => {
      try { return await (await fetch(`http://127.0.0.1:${port}${u}`, { headers: { connection: "close" } })).text(); }
      catch (e) { await sleep(300); throw new Error(`${u}: ${e.message} (${e.cause && (e.cause.code || e.cause.message)}); the app ${ended == null ? "is running" : `ended: ${ended}`}\n${log}`); }
    } };
}
/** Attaches as bin/untangle.js does. Gives { status, out, detach() }. */
function attach(pid, runs, more = {}) {
  const lease = path.join(tmp("lease"), "lease");
  fs.writeFileSync(lease, "");
  const r = spawnSync(process.execPath, [path.join(root, "bin/node-attach.mjs"), String(pid), JSON.stringify({ UNTANGLE_RUNS: runs, UNTANGLE_LINES: "1", UNTANGLE_SERVICE: "app", UNTANGLE_LEASE: lease, ...more })], { encoding: "utf8", timeout: 60000 });
  return { status: r.status, out: r.stdout + r.stderr, detach: async () => { fs.unlinkSync(lease); await until(() => fs.existsSync(`${lease}.done-${pid}`), () => `it didn't stop: ${path.dirname(lease)} has ${JSON.stringify(fs.readdirSync(path.dirname(lease)))}`); } };
}
const recordings = (runs) => fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));

const UNSEEN = "(what it returned wasn't seen)";
/** The calls as an indented tree; calls that ran at the same time may start in either order. */
const tree = (d) => {
  const go = (id, n) => d.calls.filter((c) => (c.parent ?? 0) === id).map((c) => [`${"  ".repeat(n)}${c.qualname}(${c.args.map((a) => a.join("=")).join(", ")}) -> ${c.error ? "! " + c.error : c.returns}`, ...go(c.id, n + 1)].join("\n")).sort();
  return go(0, 0).join("\n");
};
const sources = Object.fromEntries(["app.cjs", "parts.cjs", "more.mjs"].map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/)]));
/** The steps, one a line: where, what changed, what was raised or returned. A debugger comes by a while at each turn. */
const steps = (d) => d.steps.map((s) => ({ ...s, call: d.calls[s.c - 1] })).filter((s) => "r" in s || s.x || s.e || !/^\s*(while|do)\b/.test(sources[s.call.file][s.l - 1]))
  .map((s) => `${s.call.name}:${"r" in s ? "return " + s.r : s.l}${s.x ? " raised " + s.x : ""}${s.e ? " left by " + s.e : ""}${s.v ? " " + JSON.stringify(s.v) : ""}`);

const PATHS = ["/calls", "/errors", "/async", "/loops", "/objects", "/tree", "/fail", "/broken", "/out"];

test("a running Node program is recorded once attached to as if it had started under the recorder: calls, values, errors, steps", { timeout: 90000 }, async () => {
  const record = async (mode) => {
    const runs = tmp(`node-${mode}`), app = await start(mode, runs);
    try {
      let at = null;
      if (mode === "attach") {
        for (let i = 0; i < 30; i++) await Promise.all(["/objects", "/async", "/loops"].map(app.get)); // in use for a while: V8 has compiled its functions
        at = attach(app.child.pid, runs);
        assert.equal(at.status, 0, at.out + app.log());
        assert.match(at.out, /recording process \d+: \d+ functions in 3 files/);
        assert.deepEqual(recordings(runs), [], "nothing from before");
      }
      const answers = {};
      for (const u of PATHS) answers[u] = await app.get(u);
      const docs = await until(() => { const l = recordings(runs); return l.length === PATHS.length + 1 && l; }, () => `${recordings(runs).map((d) => d.request.path)}: ${app.log()}`);
      if (at) {
        await at.detach();
        assert.equal(await app.get("/calls") !== "", true, "it goes on serving");
        await sleep(200);
        assert.equal(recordings(runs).length, docs.length, "and isn't recorded any more");
      }
      return { answers, docs };
    } finally { app.child.kill("SIGKILL"); }
  };
  const [up, live] = await Promise.all([record("up"), record("attach")]);
  for (const u of PATHS) {
    const pick = (r) => r.docs.find((d) => d.request.path === u && !d.parentSpan), a = pick(up), b = pick(live);
    if (u !== "/calls" && u !== "/out") assert.equal(live.answers[u], up.answers[u], `${u}: the same answer`);
    // the one difference: b => a + b, made by a => b => a + b, returns where the function around it does (see plan)
    const known = (t) => (u === "/calls" ? t.replace(/anonymous\(b=2\) -> .*/, `anonymous(b=2) -> ${UNSEEN}`).replace(/"n\d+"/g, '"n"') : t);
    assert.equal(known(tree(b)), known(tree(a)), `${u}: the same calls, values and errors`);
    if (u === "/calls" || u === "/async") continue; // its steps have that value; or come in the order the timers did
    const x = steps(a), y = steps(b), n = Math.min(x.length, y.length); // the last return may come after the response has gone
    assert.ok(Math.abs(x.length - y.length) <= 1, `${u}: ${x.length} steps and ${y.length}`);
    if (u === "/loops") assert.deepEqual(y.slice(0, n).map((s) => s.replace(/ \{.*/, "")), x.slice(0, n).map((s) => s.replace(/ \{.*/, "")), `${u}: the same steps`); // what changed in a while shows on its own line
    else assert.deepEqual(y.slice(0, n), x.slice(0, n), `${u}: the same steps, with the variables that changed`);
  }
  const out = live.docs.find((d) => d.request.path === "/out"), hop = out.hops[0];
  assert.deepEqual([hop.method, hop.path, hop.status, out.calls.find((c) => c.id === hop.caller).name], ["GET", "/calls", 200, "/out"], "a call out, on the function that made it");
  assert.ok(live.docs.some((d) => d.parentSpan === hop.span && d.trace === out.trace), "and the request it made continues the trace");
});

test("untangled attach <pid>: the program behind npm or a shell, its page, Ctrl+C, and attaching again", { timeout: 90000 }, async () => {
  const cwd = tmp("node-cli"), env = { ...process.env, UNTANGLE_HOME: tmp("home") };
  for (const f of Object.keys(sources)) fs.copyFileSync(path.join(dir, f), path.join(cwd, f));
  // something that only starts it, as npm start does: its process id is the one people see
  fs.writeFileSync(path.join(cwd, "starter.cjs"), `const p = require("node:child_process").spawn(process.execPath, ["app.cjs"], { stdio: "inherit" }); console.log("child " + p.pid);`);
  const app = await start("plain", null, { file: "starter.cjs", cwd }), inner = Number(/child (\d+)/.exec(app.log())[1]);
  try {
    for (const round of [1, 2]) {
      const port = await freePort();
      const cli = spawn(process.execPath, [path.join(root, "bin/untangle.js"), "attach", String(app.child.pid), "--no-open", "--port", String(port), "--service", "shop"], { cwd, env });
      let log = "", code = null;
      cli.stdout.on("data", (d) => { log += d; }); cli.stderr.on("data", (d) => { log += d; }); cli.on("exit", (c, s) => { code = c ?? s; });
      try {
        await until(() => log.includes("/runs") || code != null, () => `it didn't attach: ${log}`, 40000);
        assert.match(log, new RegExp(`recording process ${inner}: 5\\d functions in 3 files`), "the app, not only what started it");
        await sleep(200);
        await app.get("/fail");
        const hit = await until(async () => (await (await fetch(`http://localhost:${port}/api/runs`)).json()).hits.find((h) => h.title === "GET /fail"), () => `no request on the page: ${log}`);
        assert.deepEqual([hit.services, hit.calls], [["shop"], 4]);
        const { recordings: [{ doc }] } = await (await fetch(`http://localhost:${port}/api/debug?trace=${hit.trace}`)).json();
        assert.equal(doc.calls[3].error, "RangeError: too big: 3");
        assert.equal(doc.sources["app.cjs"][String(doc.calls[3].line)], "function risky(n) {", "with its code");
      } finally { cli.kill("SIGINT"); }
      await until(() => code != null, () => `it didn't stop: ${log}`);
      if (win) break; // there, kill ends it at once: the recorder stops by itself after a while
      assert.match(log, /stopped recording; the program goes on running/);
      assert.equal(app.ended(), null, `still running after round ${round}: ${app.log()}`);
      assert.ok(await app.get("/calls"));
      // its inspector is closed again (another test may be attaching to its own program just now, on the same port)
      await until(async () => fetch("http://127.0.0.1:9229/json").then((r) => r.text(), () => true).then((r) => r === true), () => "the inspector's port stays open");
    }
  } finally { try { process.kill(inner, "SIGKILL"); } catch { /* gone */ } app.child.kill("SIGKILL"); }
});

test("a program that would die of the signal isn't sent it, and one with a debugger's port open keeps it", { timeout: 60000 }, async (t) => {
  const runs = tmp("node-safe");
  await t.test("--disable-sigusr1", { skip: (win || spawnSync(process.execPath, ["--disable-sigusr1", "-e", "0"]).status !== 0) && "not in this Node" }, async () => {
    const app = await start("plain", null, { args: ["--disable-sigusr1"] });
    try {
      const r = attach(app.child.pid, runs);
      assert.deepEqual([r.status, app.ended()], [1, null], r.out);
      assert.match(r.out, /--disable-sigusr1/);
      assert.ok(await app.get("/calls"), "it's untouched");
    } finally { app.child.kill("SIGKILL"); }
  });
  await t.test("--inspect", async () => {
    const port = await freePort(), app = await start("plain", null, { args: [`--inspect=127.0.0.1:${port}`] });
    try {
      const r = attach(app.child.pid, runs);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /but not your functions, because its inspector was open already/);
      await sleep(150);
      await app.get("/out");
      const docs = await until(() => { const l = recordings(runs); return l.length === 2 && l; }, () => "it wasn't recorded");
      const out = docs.find((d) => d.request.path === "/out");
      assert.deepEqual([out.calls.length, out.hops.length], [0, 1], "its requests and calls out only");
      assert.ok((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).length, "the port is still open");
    } finally { app.child.kill("SIGKILL"); }
  });
});

test("attaching to a program that's being recorded already changes nothing, and closes its inspector again; once the first has gone, it's attached to anew", { timeout: 60000 }, async () => {
  const one = tmp("node-one"), two = tmp("node-two"), app = await start("plain", null);
  try {
    const first = attach(app.child.pid, one), second = attach(app.child.pid, two);
    assert.match(first.out, /recording process/);
    assert.deepEqual([second.status, /is already being recorded/.test(second.out)], [5, true], second.out);
    const done = first.detach(), third = attach(app.child.pid, two); // before the program has looked whether the first is still there
    assert.match(third.out, /recording process/, third.out);
    await done;
    await sleep(100);
    await app.get("/calls");
    await until(() => recordings(two).length, () => "it isn't recorded");
    assert.deepEqual([recordings(one).length, app.ended()], [0, null]);
    await third.detach();
  } finally { app.child.kill("SIGKILL"); }
});

test("which processes: the app under npm, yarn or nodemon, a cluster with its workers, never what isn't Node", () => {
  const p = (ppid, exe, cmd) => ({ ppid, exe, cmd });
  const all = new Map([[1, p(0, "/sbin/docker-init", "docker-init -- npm start")], [2, p(1, "/usr/bin/node", "npm start")], [3, p(2, "/bin/dash", "sh -c node server.js")], [4, p(3, "/usr/bin/node", "node server.js")],
    [5, p(4, "/usr/bin/node", "/usr/bin/node /app/worker.js")], [6, p(4, "/usr/bin/python3", "python3 job.py")], [7, p(0, "/usr/bin/node", "node /usr/lib/node_modules/npm/bin/npm-cli.js run dev")],
    [8, p(7, "/usr/bin/node", "node /app/node_modules/.bin/nodemon app.js")], [9, p(8, "/usr/bin/node", "/usr/bin/node app.js")], [10, p(0, "C:\\Program Files\\nodejs\\node.exe", "\"C:\\Program Files\\nodejs\\node.exe\" app.js")]]);
  assert.deepEqual(targets(all, 1), [4, 5]);
  assert.deepEqual(targets(all, 7), [9]);
  assert.deepEqual(targets(all, 4, false), [4], "--no-children");
  assert.deepEqual(targets(all, 10), [10]);
  assert.deepEqual([targets(all, 6), targets(all, 99)], [[], []]);
  assert.deepEqual(["node", "/x/node22", "nodejs", "C:\\n\\node.exe", "python3", "nodemon", "bun"].map(isNode), [true, true, true, true, false, false, false]);
});

test("a value that can be read again without running anything is read in the breakpoint's condition; for another, the program pauses", () => {
  const src = "function f(a, b) {\n  if (a) return a;\n  if (b) return { a, list: [b] };\n  return g(a);\n}\n";
  const places = [...src.matchAll(/if|return(?=.*)/g)].map((m) => ({ at: m.index, ret: false }));
  for (const m of src.matchAll(/return.*;/g)) places.push({ at: m.index + m[0].length, ret: true });
  places.push({ at: src.lastIndexOf("}"), ret: true });
  const p = plan(src, "script", 0, places.sort((x, y) => x.at - y.at), true);
  const ret = p.points.map((x) => /\.(R|P)\(.*/.exec(x.condition)).filter(Boolean).map((m) => m[0]);
  assert.deepEqual(ret, [".R(0,0,(a))", ".R(0,0,({ a, list: [b] }))", ".P(0,0)", ".R(0,0,undefined)"]);
  assert.equal(p.points[0].condition, "__untangle$live.B(0,0,[a,b])|__untangle$live.S(0,0,2,{a,b})", "where it starts: the call, then its first line");
});

/* With Docker running (UNTANGLE_TEST_DOCKER=1; CI's docker job): a container whose Node is behind an init and a shell,
   as another user, with its code mounted read-only. */
const docker = process.env.UNTANGLE_TEST_DOCKER === "1";
test("attach --container on a Node container: recorded, its recordings copied out, and left as it was", { skip: !docker && "set UNTANGLE_TEST_DOCKER=1 to run it", timeout: 180000 }, async () => {
  const code = tmp("node-container"), here = tmp("node-here"), name = `untangle-node-${process.pid}`, port = await freePort(), page = await freePort();
  for (const f of Object.keys(sources)) fs.writeFileSync(path.join(code, f), fs.readFileSync(path.join(dir, f), "utf8").replace('"127.0.0.1", () =>', '"0.0.0.0", () =>'));
  spawnSync("chmod", ["-R", "a+rX", code]);
  const run = spawnSync("docker", ["run", "-d", "--name", name, "--init", "--user", "1000:1000", "-e", "PORT=3000", "-p", `127.0.0.1:${port}:3000`, "-v", `${code}:/srv/web:ro`, "-w", "/srv/web",
    "mirror.gcr.io/library/node:22-slim", "sh", "-c", "node app.cjs; true"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const get = async (u) => (await fetch(`http://127.0.0.1:${port}${u}`)).text();
  let cli, log = "", code2 = null;
  try {
    await until(async () => get("/calls").catch(() => null), () => spawnSync("docker", ["logs", name], { encoding: "utf8" }).stderr, 30000);
    cli = spawn(process.execPath, [path.join(root, "bin/untangle.js"), "attach", "--container", name, "--no-open", "--port", String(page)], { cwd: here, env: { ...process.env, UNTANGLE_HOME: tmp("home") } });
    cli.stdout.on("data", (d) => { log += d; }); cli.stderr.on("data", (d) => { log += d; }); cli.on("exit", (c, s) => { code2 = c ?? s; });
    await until(() => log.includes("/runs") || code2 != null, () => `it didn't attach: ${log}`, 40000);
    assert.match(log, /recording process \d+: 5\d functions in 3 files/);
    await sleep(200);
    await get("/tree");
    const hit = await until(async () => (await (await fetch(`http://localhost:${page}/api/runs`)).json()).hits.find((h) => h.title === "GET /tree"), () => `no request on the page: ${log}`);
    const { recordings: [{ doc }] } = await (await fetch(`http://localhost:${page}/api/debug?trace=${hit.trace}`)).json();
    assert.equal(doc.root, code, "the root is where the code is on this machine (its bind mount)");
    assert.ok(doc.calls.filter((c) => c.name === "walk").length === 4 && doc.steps.length > 20);
    cli.kill("SIGINT");
    await until(() => code2 != null, () => `it didn't stop: ${log}`);
    assert.match(log, /stopped recording; the program goes on running/);
    assert.ok(await get("/calls"), "the program goes on running");
    assert.ok(!spawnSync("docker", ["exec", name, "ls", "/tmp"], { encoding: "utf8" }).stdout.split("\n").includes("untangled"), "the recorder's files are gone from it");
  } finally {
    if (cli && code2 === null) cli.kill("SIGKILL");
    spawnSync("docker", ["rm", "-f", name]);
  }
});
