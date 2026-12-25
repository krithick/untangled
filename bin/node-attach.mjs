/* untangled attach, for a Node program: puts the recorder (untangle-node.mjs) into a process that is already running.
   Run as: node node-attach.mjs <pid[,pid...]> <settings as JSON> [--no-children], by bin/untangle.js, or inside a
   container by docker exec (so it uses nothing but Node itself). Exit codes: 0 attached, 4 not allowed, 1 anything else.

   How: SIGUSR1 makes a Node process open its inspector on 127.0.0.1:9229 (on Windows, process._debugProcess does).
   Through it the recorder is loaded, which then closes the inspector again and goes on by itself. It stops when the
   file named in UNTANGLE_LEASE is gone, or hasn't been renewed for two minutes.

   Who hangs up matters: Node (20 to 26, seen on all) can crash when a client closes its connection at the moment the
   program closes its inspector. So this one keeps its connection until the program has closed it, only one attach runs
   at a time on a machine (turn), and another program's inspector is left alone.

   To a program that doesn't handle it, SIGUSR1 means the end. So it's only sent to a process that is Node and, where
   the system tells (Linux), has a handler for it. */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const isNode = (exe) => /^node(js)?(\d+)?(\.exe)?$/i.test(String(exe || "").split(/[\\/]/).pop());

/** Every process: Map(pid → { ppid, exe, cmd }). */
export function processes() {
  const out = new Map();
  if (process.platform === "win32") {
    const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    try { for (const p of [].concat(JSON.parse(r.stdout))) out.set(p.ProcessId, { ppid: p.ParentProcessId, exe: p.ExecutablePath || "", cmd: p.CommandLine || "" }); } catch { /* none */ }
    return out;
  }
  if (fs.existsSync("/proc/self/stat")) {
    for (const d of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${d}/stat`, "utf8"), ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        let exe = ""; try { exe = fs.readlinkSync(`/proc/${d}/exe`).replace(/ \(deleted\)$/, ""); } catch { /* another user's */ }
        out.set(Number(d), { ppid, exe, cmd: fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").join(" ").trim() });
      } catch { /* it has ended */ }
    }
    return out;
  }
  const r = spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" }), args = spawnSync("ps", ["-A", "-o", "pid=,args="], { encoding: "utf8" });
  const cmds = new Map(String(args.stdout || "").split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => [Number(m[1]), m[2]]));
  for (const l of String(r.stdout || "").split("\n")) { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l); if (m) out.set(Number(m[1]), { ppid: Number(m[2]), exe: m[3], cmd: cmds.get(Number(m[1])) || "" }); }
  return out;
}

const RUNNERS = /^(npm|npx|yarn|pnpm|corepack)( |$)|[\\/](npm|npx|yarn|pnpm|corepack|nodemon)([\\/]|(-cli)?(\.[cm]?js)?( |"|$))/i;
/** The Node processes to attach to, for one the person named: itself and its descendants (a cluster's workers, what
    npm start or a shell started), without the npm, yarn or nodemon that only started them. */
export function targets(all, pid, children = true) {
  const found = [], todo = [pid];
  while (todo.length) {
    const p = todo.shift();
    if (!all.has(p) || found.includes(p)) continue;
    found.push(p);
    if (children) for (const [c, info] of all) if (info.ppid === p) todo.push(c);
  }
  const node = found.filter((p) => isNode(all.get(p).exe)), apps = node.filter((p) => !RUNNERS.test(all.get(p).cmd));
  return apps.length ? apps : node;
}

/** Will SIGUSR1 open the inspector, rather than end the process? null: no; else why not. */
function whyNot(pid, info) {
  if (/--disable-sigusr1\b/.test(info.cmd)) return "it was started with --disable-sigusr1, so its inspector can't be opened";
  let status;
  try { status = fs.readFileSync(`/proc/${pid}/status`, "utf8"); } catch { return null; } // not Linux
  const caught = /^SigCgt:\s*([0-9a-f]+)/m.exec(status);
  return caught && !(BigInt("0x" + caught[1]) & (1n << 9n)) ? "it doesn't handle SIGUSR1, which opens Node's inspector (is it still starting, or was it started with --disable-sigusr1?)" : null;
}

/* ---- the inspector: a list of targets over HTTP, then a WebSocket (written here: Node 18 and 20 have no client) ---- */
const getJson = (port, p) => new Promise((resolve, reject) => {
  const r = http.get({ host: "127.0.0.1", port, path: p, timeout: 2000 }, (res) => { let t = ""; res.on("data", (d) => { t += d; }); res.on("end", () => { try { resolve(JSON.parse(t)); } catch (e) { reject(e); } }); });
  r.on("timeout", () => r.destroy(new Error("no answer"))); r.on("error", reject);
});
function connect(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const r = http.request({ host: "127.0.0.1", port: u.port, path: u.pathname, headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64") } });
    r.on("error", reject);
    r.on("response", (res) => reject(new Error(`the inspector answered ${res.statusCode}`)));
    r.on("upgrade", (res, socket, head) => {
      let buf = Buffer.from(head), parts = [], next = 1;
      const waiting = new Map();
      const frame = (op, body) => { // to a server: masked
        const n = body.length, h = n < 126 ? Buffer.from([0x80 | op, 0x80 | n]) : n < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | op, 0x80 | 127, 0, 0, 0, 0]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; })()]);
        const mask = crypto.randomBytes(4), out = Buffer.from(body);
        for (let i = 0; i < n; i++) out[i] ^= mask[i & 3];
        socket.write(Buffer.concat([h, mask, out]));
      };
      const read = () => {
        while (buf.length >= 2) {
          const fin = buf[0] & 0x80, op = buf[0] & 15;
          let n = buf[1] & 127, at = 2;
          if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; } else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); at = 10; }
          if (buf.length < at + n) return;
          const body = buf.subarray(at, at + n);
          buf = buf.subarray(at + n);
          if (op === 9) { frame(10, body); continue; }
          if (op === 8) { frame(8, body); continue; } // it hangs up: answered, it closes the connection
          if (op > 2) continue;
          parts.push(body);
          if (!fin) continue;
          const m = JSON.parse(Buffer.concat(parts).toString("utf8"));
          parts = [];
          const w = waiting.get(m.id);
          if (w) { waiting.delete(m.id); if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result); }
        }
      };
      socket.on("data", (d) => { buf = Buffer.concat([buf, d]); read(); });
      const gone = () => { for (const w of waiting.values()) w.reject(new Error("the program closed its inspector")); waiting.clear(); };
      const closed = new Promise((r) => { socket.on("close", r); });
      socket.on("close", gone); socket.on("error", gone);
      resolve({
        ask: (method, params, ms = 60000) => new Promise((ok, no) => {
          const id = next++, t = setTimeout(() => { waiting.delete(id); no(new Error("the program didn't answer (is its main thread busy?)")); }, ms);
          waiting.set(id, { resolve: (x) => { clearTimeout(t); ok(x); }, reject: (e) => { clearTimeout(t); no(e); } });
          frame(1, Buffer.from(JSON.stringify({ id, method, params })));
        }),
        closed, // the program hung up
        close: () => { try { frame(8, Buffer.alloc(0)); socket.end(); } catch { /* gone */ } },
      });
      read();
    });
    r.end();
  });
}
const evaluate = async (c, expression, ms) => {
  const r = await c.ask("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true }, ms);
  if (r.exceptionDetails) throw new Error(((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || "it failed").split("\n")[0]);
  return r.result.value;
};
/** A connection to the inspector on this port, if it is that process's; null when it's closed; or { other: pid }. */
async function inspectorOf(pid, port) {
  let list;
  try { list = await getJson(port, "/json/list"); } catch { return null; }
  if (!Array.isArray(list) || !list[0] || !list[0].webSocketDebuggerUrl) return null;
  const c = await connect(list[0].webSocketDebuggerUrl);
  const is = await evaluate(c, "process.pid", 5000);
  if (is === pid) return c;
  c.close();
  return { other: is };
}

/** Waits until no other attach is running on this machine; gives the function that ends this one's turn. */
async function turn(port) {
  const file = path.join(os.tmpdir(), `untangled-attach-${port}.lock`);
  for (const until = Date.now() + 60000; ;) {
    try { fs.writeFileSync(file, String(process.pid), { flag: "wx" }); return () => { try { fs.unlinkSync(file); } catch { /* gone */ } }; } catch (e) {
      if (e.code !== "EEXIST") return () => {}; // no place for it: as if alone
    }
    let owner = 0;
    try { owner = Number(fs.readFileSync(file, "utf8")); } catch { continue; } // its turn just ended
    let alive = true;
    if (owner) try { process.kill(owner, 0); } catch (e) { alive = e.code === "EPERM"; }
    if (!alive || Date.now() > until) { try { fs.unlinkSync(file); } catch { return () => {}; } continue; }
    await sleep(60 + Math.random() * 60);
  }
}

/** Attaches to one process. Gives what the recorder found: { files, functions } or { already }. */
export async function attachTo(pid, info, settings) {
  let options = info.cmd;
  try { options += " " + (/(?:^|\0)NODE_OPTIONS=([^\0]*)/.exec(fs.readFileSync(`/proc/${pid}/environ`, "utf8")) || ["", ""])[1]; } catch { /* not Linux, or another user's */ }
  const given = /--inspect(?:-brk|-wait|-port)?(?:=(?:[\w.[\]:]*:)?(\d+))?(?=\s|$)/.exec(options), port = given && given[1] ? Number(given[1]) : 9229;
  const done = await turn(port);
  try {
    let c = await inspectorOf(pid, port);
    const wasOpen = !!(c && c.ask);
    if (c && c.other) throw new Error(`port ${port} is the inspector of another program (process ${c.other}): close that one first, or its debugger`);
    if (!c) {
      const why = whyNot(pid, info);
      if (why) throw new Error(why);
      try { if (process.platform === "win32") process._debugProcess(pid); else process.kill(pid, "SIGUSR1"); }
      catch (e) { throw Object.assign(new Error(e.code === "EPERM" ? "not allowed: run this as the same user as the program, or with sudo" : e.message), { code: e.code }); }
      for (const until = Date.now() + 10000; !c && Date.now() < until;) { await sleep(60); c = await inspectorOf(pid, port).catch(() => null); }
      if (!c) throw new Error("its inspector didn't open (is its main thread busy?)");
      if (c.other) throw new Error(`port ${port} is the inspector of another program (process ${c.other})`);
    }
    const own = { ...settings, ...(wasOpen ? { UNTANGLE_INSPECTOR_OPEN: "1" } : {}) }, url = pathToFileURL(path.join(HERE, "untangle-node.mjs")).href;
    let found;
    try {
      found = await evaluate(c, `globalThis.__untangle$attaching = (async (require) => { // kept: nothing else holds the promise, and it could be collected
        const settings = ${JSON.stringify(own)}, load = require(${JSON.stringify(path.join(HERE, "node-import.cjs"))});
        const closeSoon = () => { if (!${wasOpen}) setTimeout(load.close, 50); }; // when the recorder won't
        try {
          if (!globalThis.__untangle) {
            Object.defineProperty(globalThis, "__untangle$attach", { value: settings, configurable: true });
            await load(${JSON.stringify(url)});
          }
          const found = globalThis.__untangle.attach ? await globalThis.__untangle.attach(settings) : { up: true };
          if (found.already || found.up) closeSoon();
          return found;
        } catch (e) { closeSoon(); throw e; }
      })(require)`);
    } catch (e) { found = { failed: e }; }
    if (wasOpen) c.close(); // nothing closes that inspector now
    else {
      let late;
      await Promise.race([c.closed, new Promise((r) => { late = setTimeout(r, 10000); })]);
      clearTimeout(late);
      c.close();
    }
    if (found.failed) throw found.failed;
    return { ...found, wasOpen };
  } finally { done(); }
}

async function main([pids, settings, ...flags]) {
  const all = processes(), base = JSON.parse(settings), wanted = new Set();
  for (const p of pids.split(",").map(Number)) for (const t of targets(all, p, !flags.includes("--no-children"))) wanted.add(t);
  if (!wanted.size) { process.stderr.write(`untangled: there's no Node process ${pids}.\n`); return 1; }
  let ok = 0, denied = 0, had = 0;
  for (const pid of wanted) {
    try {
      const r = await attachTo(pid, all.get(pid), base);
      if (r.up) process.stdout.write(`untangled: process ${pid} is already recorded, by untangled up\n`);
      else if (r.already) process.stdout.write(`untangled: process ${pid} is already being recorded\n`);
      else if (r.wasOpen) process.stdout.write(`untangled: recording process ${pid}: requests, calls out and database calls, but not your functions, because its inspector was open already (--inspect) and each of Untangle's breakpoints would stop the program in a connected debugger\n`);
      else if (r.error) process.stdout.write(`untangled: recording process ${pid}: requests, calls out and database calls, but not your functions (${r.error})\n`);
      else process.stdout.write(`untangled: recording process ${pid}: ${r.functions} functions in ${r.files} file${r.files === 1 ? "" : "s"}${r.gone ? ` (${r.gone} more aren't in its memory any more: it only used them while it started)` : ""}\n`);
      if (r.up || r.already) had++; else ok++;
    } catch (e) {
      if (e.code === "EPERM") denied++;
      process.stderr.write(`untangled: couldn't attach to process ${pid}: ${e.message}\n`);
    }
  }
  return ok ? 0 : denied ? 4 : had ? 5 : 1; // 5: all of them are being recorded already
}
if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
