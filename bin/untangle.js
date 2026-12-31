#!/usr/bin/env node
/* The `untangled` command (local mode). It only parses arguments, picks the folder and a free port,
   and starts server/local.js. See "Use it on a Git repository" in the README. */
/* Untangle local mode: edit the Mermaid files of a folder in your browser.
     untangled                 open the diagrams of the current folder
     untangled docs/erd.mmd    open (or create) one file
     untangled README.md       read a Markdown file, its diagrams live and editable
     untangled path/to/repo    open the diagrams of another folder            */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
// On Windows the native one, which also turns 8.3 short names (C:\Users\RUNNER~1) into the long ones, as Python's
// os.path.realpath does: recordings hold those, and are compared with the folders here.
const realpath = process.platform === "win32" ? fs.realpathSync.native : fs.realpathSync;

const major = Number(process.versions.node.split(".")[0]);
if (major < 20) { console.error(`Untangle needs Node.js 20 or newer. You have ${process.versions.node}.`); process.exit(1); }

const args = process.argv.slice(2);
/* Subcommands that don't start the editor. They load nothing from node_modules, so CI can run them without npm install. */
if (args[0] === "trace") {
  // untangled trace <trace.json> [-o out.mmd] [--trace <id>]: a recorded trace → a sequence diagram file
  const rest = args.slice(1), take = (n) => { const i = rest.indexOf(n); if (i < 0) return null; const v = rest[i + 1]; rest.splice(i, 2); return v; };
  const out = take("-o") || take("--out"), traceId = take("--trace");
  const input = rest[0];
  if (!input || input === "--help" || input === "-h") {
    console.log(`untangled trace <trace.json> [-o diagram.mmd] [--trace <id>]

Turns a recorded trace (OpenTelemetry JSON, Jaeger JSON or Zipkin JSON) into a Mermaid sequence diagram:
services and the databases, queues and APIs they call, every call in order with its reply and timing.
Then open it with: untangled diagram.mmd`);
    process.exit(input ? 0 : 1);
  }
  const fs2 = await import("node:fs"), path2 = await import("node:path");
  const { traceToMermaid } = await import("../public/js/trace.js");
  try {
    const { source, stats } = traceToMermaid(fs2.readFileSync(input, "utf8"), { traceId, file: path2.basename(input) });
    const dest = out || input.replace(/\.json$/i, "") + ".mmd";
    fs2.writeFileSync(dest, source);
    console.log(`Wrote ${dest}: ${stats.calls} calls between ${stats.participants} participants${stats.errors ? `, ${stats.errors} failed` : ""}${stats.traces > 1 ? ` (trace ${stats.traceId}, the largest of ${stats.traces})` : ""}.`);
    console.log(`Open it with: untangled ${dest}`);
    process.exit(0);
  } catch (e) { console.error(e.code === "ENOENT" ? `${input} doesn't exist.` : e.message); process.exit(1); }
}
const TRACER = path.join(path.dirname(fileURLToPath(import.meta.url)), "flowtrace.py");
/* The Python for a program in this folder: --python or $PYTHON, else the activated virtualenv or conda environment, else
   a .venv / venv / env in the folder, else python3 (python on Windows). */
async function pythonFor(given) {
  if (given || process.env.PYTHON) return given || process.env.PYTHON;
  const { findPython } = await import("../server/up.js");
  return findPython(process.cwd(), process.cwd());
}
/* Stop early when the script to run isn't there, and say what could be run instead: the services untangled up
   would find (a FastAPI or Flask app, a Procfile, manage.py, a main.py...), and the tests. */
async function checkTarget(cmd, rest) {
  if (rest[0] === "-m" || fs.existsSync(rest[0]) || (cmd === "run" && /^(?:.*[\\/])?uwsgi(?:\.exe)?$/i.test(rest[0]))) return; // uWSGI: started with the recorder in it
  const lines = [`There's no ${rest[0]} in ${process.cwd()}.`];
  const ideas = [];
  try {
    const { detectServices, recorderArgs } = await import("../server/up.js");
    for (const svc of detectServices(process.cwd()).slice(0, 8)) {
      let a; try { a = recorderArgs(svc.run).args; } catch { continue; }
      const where = svc.dir === "." ? "" : `cd ${svc.dir}   then   `;
      ideas.push(`  ${where}untangled ${cmd} ${a.map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(" ")}      (${svc.why})`);
    }
  } catch { /* nothing found */ }
  for (const t of ["tests", "test"]) if (fs.existsSync(t) && fs.statSync(t).isDirectory()) { ideas.push(`  untangled ${cmd} -m pytest ${t} -x      (your tests; add -k name for one test)`); break; }
  if (ideas.length) lines.push("These look like things to run here:", ...ideas);
  else lines.push(`Run it from the folder that holds your script, or name it: untangled ${cmd} path/to/script.py, or a module: untangled ${cmd} -m package.module`);
  lines.push("A server is recorded until you stop it with Ctrl+C. To see its requests live, each with a Debug link, use: untangled up");
  console.error(lines.join("\n"));
  process.exit(1);
}
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
if (args[0] === "debug") {
  // untangled debug <script.py | -m module | recording.json> [args...]: record with every line, then step through it
  const rest = args.slice(1), opts = {};
  while (rest.length && ["--python", "--port", "--max-steps", "--max-calls", "--vars-per-line", "--no-open"].includes(rest[0])) {
    if (rest[0] === "--no-open") { opts.noOpen = true; rest.shift(); } else opts[rest.shift()] = rest.shift();
  }
  if (!rest.length || rest[0] === "--help" || rest[0] === "-h") {
    console.log(`untangled debug <script.py | -m module> [args...]
untangled debug <recording.json>

Runs a Python program recorded line by line, then opens a debugger on the recording in your browser: the
source with the line about to run, the local variables at that line (changed ones marked), the call stack,
and Step over, Step into, Step out, Back, Continue to a breakpoint. It's a recording, so you can step
backwards too. Only code inside the current folder is recorded; secrets (password, token...) are hidden.

Examples:
  untangled debug scripts/import_orders.py --dry-run
  untangled debug -m pytest tests/test_checkout.py -k declined
  untangled debug untangled-runs/<a recording>.json      (one from untangled run, untangled up or attach)

  --python /path/to/python   the Python to use (default: python3; a virtualenv's for your project)
  --max-steps 20000          stop recording lines after this many
  --vars-per-line 50         take a line's variables this many times a request; later turns of a loop are
                             steps without them (0: every turn, slower)
  --port 4747 / --no-open`);
    process.exit(rest.length ? 0 : 1);
  }
  const cp = await import("node:child_process");
  const root = realpath(process.cwd());
  let file = rest[0];
  if (!/\.json$/i.test(file)) {
    await checkTarget("debug", rest);
    const python = await pythonFor(opts["--python"]);
    const name = (rest[0] === "-m" ? rest[1] || "module" : path.basename(rest[0]).replace(/\.py$/i, "")).replace(/[^\w.-]+/g, "-");
    file = path.join("untangled-runs", `${name}-${stamp()}.json`);
    fs.mkdirSync("untangled-runs", { recursive: true });
    const tracer = TRACER;
    const run = cp.spawnSync(python, [tracer, "--out", file, "--lines", "--root", root,
      ...(opts["--max-steps"] ? ["--max-steps", opts["--max-steps"]] : []), ...(opts["--max-calls"] ? ["--max-calls", opts["--max-calls"]] : []),
      ...(opts["--vars-per-line"] ? ["--vars-per-line", opts["--vars-per-line"]] : []), ...rest], { stdio: "inherit" });
    if (run.error) { console.error(run.error.code === "ENOENT" ? `Couldn't find ${python}. Install Python 3.8 or newer, or pass --python /path/to/python.` : run.error.message); process.exit(1); }
    if (!fs.existsSync(file)) { console.error("The program didn't produce a recording (see the output above)."); process.exit(run.status || 1); }
    const d = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!d.calls.length) { fs.rmSync(file); console.error("\nNone of your code ran, so there's nothing to step through (see the output above)."); process.exit(run.status || 1); }
    console.log(`\nRecorded ${(d.steps || []).length} steps in ${d.calls.length} calls${d.stepsTruncated ? " (stopped early: see --max-steps)" : ""}: ${file}`);
  }
  const rel = path.relative(root, path.resolve(file)).split(path.sep).join("/");
  if (rel.startsWith("..")) { console.error(`Run it from a folder that holds ${file} (the debugger shows files inside the folder it's started in).`); process.exit(1); }
  if (!fs.existsSync(rel)) { console.error(`${file} doesn't exist.`); process.exit(1); }
  const { createLocalApp } = await import("../server/local.js");
  const app = createLocalApp({ root });
  listenAndOpen(app, Number(opts["--port"]) || 4747, `/debug?file=${encodeURIComponent(rel)}`, !opts.noOpen, (url) => {
    console.log(`Step through it here:\n  ${url}\nPress Ctrl+C to stop.`);
  });
  await new Promise(() => {});
}
if (args[0] === "attach") {
  // untangled attach <pid> | --container <name>: record a program that is already running (Node, or Python 3.14+)
  const rest = args.slice(1), opts = { pids: [] };
  while (rest.length) {
    const a = rest.shift();
    if (["--container", "--runs", "--service", "--python", "--port", "--root", "--vars-per-line"].includes(a)) opts[a] = rest.shift();
    else if (a === "--no-lines" || a === "--no-open" || a === "--no-children" || a === "--help" || a === "-h") opts[a] = true;
    else if (/^\d+$/.test(a)) opts.pids.push(a);
    else { console.error(`Unknown option ${a}. See: untangled attach --help`); process.exit(1); }
  }
  if (opts["--help"] || opts["-h"] || (!opts.pids.length && !opts["--container"])) {
    console.log(`untangled attach <pid> [pid...]
untangled attach --container <name or compose service>

Starts recording a Node or Python program that is already running, without restarting it, and opens the live page
of its requests, as untangled up does: every request it handles from now on (in Python also every task and
message), line by line with the variables. Debug on a request steps through it. Ctrl+C stops recording; the
program goes on running.

Node: any version from 18.19. Give the process id of node, or of the npm start or shell that started it. It opens
the program's inspector (127.0.0.1:9229) for a moment to load the recorder, and closes it again. A program that has
its inspector open already (--inspect) is recorded without its functions, so a connected debugger isn't disturbed.

Python: 3.14 or newer in the program (it uses sys.remote_exec). On Linux, attaching to a process that isn't your own
child may need ptrace permission (kernel.yama.ptrace_scope); in Docker it uses docker exec as the program's own
user, or as the container's root (docker exec --privileged, for the attach command only) where the system doesn't
allow that. On Windows, a virtualenv's python.exe is a launcher: giving its process id attaches to the Python it runs.

Run it as the same user as the program, or with sudo. While a request is recorded the program is slower: in Node,
about 0.1 ms for each line of yours it runs, and 1 to 2 ms for some returns. --no-lines makes that much less.

  --container api        a container (or a Docker Compose service, from this folder)
  --runs folder          also write each recording there as a file (they're kept in Untangle's store either way)
  --service name         its name in the recordings (default: its folder's name)
  --root dir             only record code inside this folder (default: the program's working directory)
  --no-children          only that process, not its worker processes (gunicorn, Celery, Node's cluster)
  --no-lines             calls only, not every line
  --vars-per-line 50     take a line's variables this many times a request (later turns of a loop: without)
  --python path          the Python that attaches (default: the program's own)
  --port 4747 / --no-open`);
    process.exit(opts.pids.length || opts["--container"] ? 0 : 1);
  }
  const cp = await import("node:child_process");
  const root = realpath(process.cwd());
  const tracer = TRACER;
  // The program writes each recording into the store's inbox (outside this folder), which the page server empties
  // into the store; or into --runs, a folder of files, which it reads too
  const { RecordingStore, storeDir, projectLimits } = await import("../server/store.js");
  const store = new RecordingStore(storeDir(root), projectLimits(root));
  const runs = opts["--runs"] ? path.resolve(opts["--runs"]) : store.inbox;
  fs.mkdirSync(runs, { recursive: true });
  try { fs.chmodSync(runs, 0o777); } catch { /* the program may not be able to write: it says so */ }
  const common = [...(opts["--no-lines"] ? [] : ["--lines"]), ...(opts["--no-children"] ? [] : ["--children"]), ...(opts["--service"] ? ["--service", opts["--service"]] : []),
    ...(opts["--vars-per-line"] ? ["--vars-per-line", opts["--vars-per-line"]] : [])];
  let attachCmd, detachAll, sync = null, syncNow = null, nodePids = null;
  const { processes, targets, isNode } = await import("./node-attach.mjs");
  /** The recorder's settings in a Node program, with those of this command's own environment. */
  const nodeSettings = (more) => ({
    ...Object.fromEntries(["UNTANGLE_MAX_CALLS", "UNTANGLE_MAX_STEPS", "UNTANGLE_RECORD_HEALTH", "UNTANGLE_VARS_PER_LINE"].filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
    UNTANGLE_LINES: opts["--no-lines"] ? "" : "1", ...(opts["--service"] ? { UNTANGLE_SERVICE: opts["--service"] } : {}), ...(opts["--vars-per-line"] ? { UNTANGLE_VARS_PER_LINE: opts["--vars-per-line"] } : {}), ...more,
  });
  if (opts["--container"]) {
    const sh = (argv) => cp.spawnSync("docker", argv, { encoding: "utf8" });
    let name = opts["--container"], info = sh(["inspect", name]);
    if (info.status !== 0) { // a Compose service name? Its compose file is here, or where untangled up looks for it
      const { findComposeFile } = await import("../server/compose.js"), file = findComposeFile(root);
      const id = [[], ...(file ? [["-f", file]] : [])].map((f) => sh(["compose", ...f, "ps", "-q", name]).stdout?.trim().split("\n")[0]).find(Boolean);
      if (id) { name = id; info = sh(["inspect", name]); }
    }
    if (info.status !== 0) { console.error(`No running container named ${opts["--container"]}, and no Compose service of that name in ${root} (docker ps lists the containers).`); process.exit(1); }
    const c = JSON.parse(info.stdout)[0];
    let pid = opts.pids[0] || "1";
    // The program may be behind an init or a shell: the first Python or Node process at or below that one
    const list = sh(["exec", name, "sh", "-c", 'for p in /proc/[0-9]*; do s=$(cat $p/stat 2>/dev/null) || continue; s=${s##*) }; set -- $s; echo "${p#/proc/}|$2|$(readlink $p/exe 2>/dev/null)|$(tr "\\0" " " < $p/cmdline 2>/dev/null)"; done']);
    const inside = new Map((list.stdout || "").split("\n").map((l) => l.split("|")).filter((x) => x.length > 3 && /^\d+$/.test(x[0]) && x[3].trim())
      .map(([p, ppid, exe, ...cmd]) => [Number(p), { ppid: Number(ppid), exe: exe || cmd.join("|").split(" ")[0], cmd: cmd.join("|").trim() }]));
    const isPython = (x) => x && /(^|[\/])python[\d.]*$/.test(x.exe);
    const service = opts["--service"] || (c.Config.Labels || {})["com.docker.compose.service"];
    if (!isPython(inside.get(Number(pid)))) {
      const node = targets(inside, Number(pid), !opts["--no-children"]);
      if (node.length) nodePids = node;
      else { const py = [...inside].filter(([, x]) => isPython(x)).map(([p]) => p).sort((a, b) => a - b)[0]; if (py && !opts.pids.length) pid = String(py); }
    }
    if (nodePids) pid = String(nodePids[0]);
    const who = sh(["exec", name, "stat", "-c", "%u:%g", `/proc/${pid}`]).stdout?.trim() || "0:0"; // attach as the program's own user
    const py = opts["--python"] || sh(["exec", name, "readlink", `/proc/${pid}/exe`]).stdout?.trim() || "python3";
    const cwd = opts["--root"] || sh(["exec", name, "readlink", `/proc/${pid}/cwd`]).stdout?.trim() || c.Config.WorkingDir || "/";
    const mounts = (c.Mounts || []).filter((m) => m.Type === "bind").sort((a, b) => b.Destination.length - a.Destination.length);
    const under = (dir, m) => dir === m.Destination || dir.startsWith(m.Destination.replace(/\/$/, "") + "/");
    const codeMount = mounts.find((m) => under(cwd, m));
    const hostRoot = codeMount ? path.join(codeMount.Source, path.posix.relative(codeMount.Destination, cwd)) : null;
    const runsMount = mounts.find((m) => runs === m.Source || runs.startsWith(m.Source + path.sep));
    const inRuns = runsMount ? path.posix.join(runsMount.Destination, path.relative(runsMount.Source, runs).split(path.sep).join("/")) : "/tmp/untangled-runs";
    if (!nodePids && sh(["cp", tracer, `${name}:/tmp/untangled-flowtrace.py`]).status !== 0) { console.error("Couldn't copy the recorder into the container (docker cp)."); process.exit(1); }
    // As the program's own user. Where the system doesn't let one process look into another (Ubuntu's ptrace_scope=1
    // holds in containers too), this one command runs as the container's root with docker exec --privileged instead:
    // the container itself keeps the rights it has, and doesn't restart.
    let asRoot = false;
    const exec = (args, retry) => cp.spawnSync("docker", ["exec", ...(asRoot ? ["--privileged", "-u", "0"] : ["-u", who]), ...(retry ? ["-e", "UNTANGLE_ATTACH_RETRY=1"] : []), name, py, "/tmp/untangled-flowtrace.py", ...args], { stdio: "inherit" });
    const run = (what, extra = []) => {
      const r = exec([what, pid, ...extra], !asRoot);
      if (r.status !== 4 || asRoot) return r;
      asRoot = true;
      console.log("This system doesn't let the program's own user attach, so the attach command (not the program) runs as the container's root.");
      return exec([what, pid, ...extra]);
    };
    if (!runsMount) { // the container can't write here: copy its recordings out every 2 s
      sh(["exec", "-u", "0", name, "sh", "-c", `mkdir -p ${inRuns} && chmod 777 ${inRuns}`]);
      sync = () => cp.spawn("docker", ["cp", `${name}:${inRuns}/.`, runs], { stdio: "ignore" }).on("error", () => {});
      syncNow = () => sh(["cp", `${name}:${inRuns}/.`, runs]);
    }
    attachCmd = () => run("attach", ["--runs", inRuns, "--root", cwd, ...(hostRoot ? ["--host-root", hostRoot] : []), ...common]);
    detachAll = () => run("detach", ["--children"]);
    if (nodePids) {
      const there = "/tmp/untangled", lease = `${there}/lease-${process.pid}`, bin = path.dirname(TRACER), kit = fs.mkdtempSync(path.join(os.tmpdir(), "untangled-kit-"));
      for (const f of ["untangle-node.mjs", "untangle-node-live.mjs", "node-attach.mjs", "node-import.cjs"]) fs.copyFileSync(path.join(bin, f), path.join(kit, f));
      fs.cpSync(path.dirname(createRequire(import.meta.url).resolve("acorn/package.json")), path.join(kit, "node_modules", "acorn"), { recursive: true });
      const copied = sh(["cp", `${kit}/.`, `${name}:${there}`]);
      fs.rmSync(kit, { recursive: true, force: true });
      if (copied.status !== 0) { console.error(`Couldn't copy the recorder into the container (docker cp): ${copied.stderr.trim()}`); process.exit(1); }
      const renew = () => cp.spawn("docker", ["exec", "-u", "0", name, "touch", lease], { stdio: "ignore" }).on("error", () => {});
      attachCmd = () => {
        sh(["exec", "-u", "0", name, "sh", "-c", `chmod -R a+rX ${there}; chmod 777 ${there}; touch ${lease}`]);
        setInterval(renew, 30000);
        return cp.spawnSync("docker", ["exec", "-u", who, name, py, `${there}/node-attach.mjs`, nodePids.join(","), JSON.stringify(nodeSettings({ UNTANGLE_RUNS: inRuns, UNTANGLE_ROOT: cwd, UNTANGLE_LEASE: lease, ...(service ? { UNTANGLE_SERVICE: service } : {}), ...(hostRoot ? { UNTANGLE_HOST_ROOT: hostRoot } : {}) })), "--no-children"], { stdio: "inherit" });
      };
      detachAll = () => {
        sh(["exec", "-u", "0", name, "sh", "-c", `rm -f ${lease}; for p in ${nodePids.join(" ")}; do i=0; while [ $i -lt 40 ] && [ -d /proc/$p ] && [ ! -e ${lease}.done-$p ]; do i=$((i+1)); sleep 0.1; done; done; rm -rf ${there}`]);
        console.log("untangled: stopped recording; the program goes on running");
      };
    }
    if (!hostRoot) console.log(`Note: the code in ${cwd} isn't mounted from this machine. The debugger shows the same files from this folder if it finds them, else the functions as recorded.`);
  } else {
    const pid = opts.pids;
    const pyOf = (p) => { // the program's own Python, to attach with
      const out = (cmd, argv) => { const r = cp.spawnSync(cmd, argv, { encoding: "utf8" }); return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null; };
      if (process.platform === "win32") return out("powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${Number(p)}).Path`]);
      if (process.platform === "darwin") return out("ps", ["-p", String(Number(p)), "-o", "comm="]);
      try { return fs.readlinkSync(`/proc/${p}/exe`); } catch { return null; }
    };
    const py = opts["--python"] || pyOf(pid[0]) || process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
    attachCmd = () => { let ok = null; for (const p of pid) { const r = cp.spawnSync(py, [tracer, "attach", p, "--runs", runs, ...(opts["--root"] ? ["--root", opts["--root"]] : []), ...common], { stdio: "inherit" }); if (r.error) { console.error(r.error.message); process.exit(1); } ok = ok === 0 ? 0 : r.status; } return { status: ok }; };
    detachAll = () => { for (const p of pid) cp.spawnSync(py, [tracer, "detach", p, "--children"], { stdio: "inherit" }); };
    const all = processes(), gone = all.size ? pid.filter((p) => !all.has(Number(p))) : [];
    if (gone.length) { console.error(`There's no process ${gone.join(" or ")}.`); process.exit(1); }
    const python = (p) => /python/i.test(String((all.get(Number(p)) || {}).exe || "").split(/[\\/]/).pop());
    const node = pid.filter((p) => !python(p) && targets(all, Number(p), !opts["--no-children"]).length);
    if (node.length) { // Node programs (and with them, perhaps, Python ones)
      const attachedTo = [...new Set(node.flatMap((p) => targets(all, Number(p), !opts["--no-children"])))];
      const others = pid.filter((p) => !node.includes(p)), attachPython = attachCmd, detachPython = detachAll;
      const lease = path.join(os.tmpdir(), `untangled-lease-${crypto.randomBytes(6).toString("hex")}`);
      attachCmd = () => {
        pid.splice(0, pid.length, ...others);
        fs.writeFileSync(lease, "");
        setInterval(() => { try { fs.utimesSync(lease, new Date(), new Date()); } catch { /* gone */ } }, 20000);
        const r = cp.spawnSync(process.execPath, [path.join(path.dirname(TRACER), "node-attach.mjs"), node.join(","), JSON.stringify(nodeSettings({ UNTANGLE_RUNS: runs, UNTANGLE_LEASE: lease, ...(opts["--root"] ? { UNTANGLE_ROOT: path.resolve(opts["--root"]) } : {}) })), ...(opts["--no-children"] ? ["--no-children"] : [])], { stdio: "inherit" });
        return others.length ? { status: attachPython().status === 0 || r.status === 0 ? 0 : r.status } : r;
      };
      detachAll = () => {
        try { fs.unlinkSync(lease); } catch { /* gone */ }
        const nap = new Int32Array(new SharedArrayBuffer(4));
        // each of them looks once a second, and says it has stopped
        const runs = (p) => { try { process.kill(p, 0); return true; } catch (e) { return e.code === "EPERM"; } };
        const left = () => attachedTo.filter((p) => runs(p) && !fs.existsSync(`${lease}.done-${p}`));
        for (let i = 0; i < 40 && left().length; i++) Atomics.wait(nap, 0, 0, 100);
        for (const p of attachedTo) try { fs.unlinkSync(`${lease}.done-${p}`); } catch { /* it had ended */ }
        console.log("untangled: stopped recording; the program goes on running");
        if (others.length) detachPython();
      };
    }
  }
  const r = attachCmd();
  if (r.status === 5) { console.error("Its requests go to the page of the untangled command that is recording it. To start over, stop that one first."); process.exit(1); }
  if (r.status !== 0) process.exit(r.status || 1);
  const timer = sync ? setInterval(sync, 2000) : null;
  const { createLocalApp } = await import("../server/local.js");
  const app = createLocalApp({ root, runs, store });
  listenAndOpen(app, Number(opts["--port"]) || 4747, "/runs", !opts["--no-open"], (url) => {
    console.log(`\nUse the program as usual. Every request it handles from now on shows up here, live:\n  ${url}\nPress Ctrl+C to stop recording (the program goes on running).`);
  });
  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.log("\nStopping the recording…");
    detachAll();
    if (syncNow) { clearInterval(timer); syncNow(); }
    if (runs !== store.inbox) store.importFolder(runs, { now: Date.now() + 2000 });
    keptLine(store, root);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise(() => {});
}
if (args[0] === "run") {
  // untangled run [-o out.mmd] [--python python3] [--max-calls N] [--keep-json f.json] <script.py | -m module> [args...]
  // Runs a Python program under bin/flowtrace.py and turns the recording into a sequence diagram (public/js/trace.js).
  const rest = args.slice(1), opts = {};
  while (rest.length) {
    if (rest[0] === "--requests") { opts.requests = true; rest.shift(); }
    else if (rest[0] === "--no-lines") { opts.noLines = true; rest.shift(); }
    else if (rest[0] === "--entry") { rest.shift(); (opts.entries ||= []).push(rest.shift()); }
    else if (["-o", "--out", "--python", "--max-calls", "--keep-json", "--runs", "--service", "--vars-per-line"].includes(rest[0])) opts[rest.shift()] = rest.shift();
    else break;
  }
  if (!rest.length || rest[0] === "--help" || rest[0] === "-h") {
    console.log(`untangled run [-o diagram.mmd] [--python python3] [--max-calls 3000] <script.py | -m module> [args...]
untangled run --requests [--service name] [--runs untangled-runs] [--entry module:function] <server.py | -m module | uwsgi> [args...]

Runs a Python program and records which of its functions call which: arguments, return values,
exceptions and the line of code for each step, and every line your functions run with their local variables
(--no-lines to leave those out). The recording becomes a sequence diagram (step through it with Walkthrough),
and is kept in untangled-runs/ for untangled debug. Only code inside the current folder is recorded.

--requests is for servers (FastAPI and other ASGI apps, Flask, Django and other WSGI apps, http.server, gRPC
servers, Kafka consumers): each incoming request, gRPC call or message is recorded on its own, in every thread.
Start each of your services this way with the same --runs folder; calls between them carry a traceparent
header, so \`untangled runs\` can follow one API hit through all of them. uWSGI, a server written in C, is
started with the recorder loaded in it, in every worker: untangled run --requests uwsgi --http :8000 --wsgi-file app.py
Task queue workers (Celery, RQ, Dramatiq, arq) and message consumers (Kafka, RabbitMQ, SQS, NATS) record each task
or message; APScheduler records each job run. --entry module:function (or the function's name alone, repeatable)
records each call of one of your functions made outside a request on its own too: a batch your own loop processes.
Stop a server with Ctrl+C. Secrets (password, token, api_key... arguments and dict keys) are never recorded.

Examples:
  untangled run examples/codeflow/shop.py
  untangled run -o docs/import-flow.mmd -m mypackage.importer --dry-run
  (cd orders && untangled run --requests --runs ../untangled-runs app.py)
  untangled run -m unittest test_checkout`);
    process.exit(rest.length ? 0 : 1);
  }
  const fs2 = await import("node:fs"), path2 = await import("node:path"), os2 = await import("node:os"), cp = await import("node:child_process");
  const { codeFlowToMermaid } = await import("../public/js/trace.js");
  await checkTarget("run", rest);
  const python = await pythonFor(opts["--python"]);
  const json = opts["--keep-json"] || path2.join(fs2.mkdtempSync(path2.join(os2.tmpdir(), "untangle-run-")), "run.json");
  const tracer = TRACER;
  const extra = [...(opts.noLines ? [] : ["--lines"]), ...(opts["--max-calls"] ? ["--max-calls", opts["--max-calls"]] : []), ...(opts["--service"] ? ["--service", opts["--service"]] : []),
    ...(opts["--vars-per-line"] ? ["--vars-per-line", opts["--vars-per-line"]] : [])];
  if (opts.entries && !opts.requests) { console.error("--entry goes with --requests: each call is recorded like a request."); process.exit(1); }
  for (const e of opts.entries || []) extra.push("--entry", e);
  if (opts.requests) {
    const runs = opts["--runs"] || "untangled-runs";
    const run = cp.spawnSync(python, [tracer, "--requests", "--runs", runs, "--root", process.cwd(), ...extra, ...rest], { stdio: "inherit" });
    if (run.error) { console.error(run.error.code === "ENOENT" ? `Couldn't find ${python}. Install Python 3.8 or newer, or pass --python /path/to/python.` : run.error.message); process.exit(1); }
    const { writeStitched } = await import("../server/runs.js");
    try { for (const line of writeStitched(runs)) console.log(line); } catch (e) { console.log(e.message); }
    console.log(`Recordings from other services in ${runs} are joined in too. Rejoin them any time with: untangled runs ${runs}`);
    process.exit(run.status || 0);
  }
  const run = cp.spawnSync(python, [tracer, "--out", json, "--root", process.cwd(), ...extra, ...(opts["--runs"] ? ["--runs", opts["--runs"]] : []), ...rest], { stdio: "inherit" });
  if (run.error) { console.error(run.error.code === "ENOENT" ? `Couldn't find ${python}. Install Python 3.8 or newer, or pass --python /path/to/python.` : run.error.message); process.exit(1); }
  if (!fs2.existsSync(json)) { console.error("The program didn't produce a recording (see the output above)."); process.exit(run.status || 1); }
  try {
    const name = (rest[0] === "-m" ? rest[1] : path2.basename(rest[0]).replace(/\.py$/i, "")).replace(/[^\w.-]+/g, "-");
    const dest = opts["-o"] || opts["--out"] || `${name}-flow.mmd`;
    const recording = JSON.parse(fs2.readFileSync(json, "utf8"));
    const { source, stats } = codeFlowToMermaid(recording);
    fs2.writeFileSync(dest, source);
    console.log(`\nWrote ${dest}: ${stats.calls} calls between ${stats.participants} participants${stats.errors ? `, ${stats.errors} raised an exception` : ""}${stats.truncated ? " (recording stopped early; see --max-calls)" : ""}.`);
    console.log(`Step through the diagram with: untangled ${dest}`);
    if (!opts["--keep-json"] && recording.steps) { // keep it for the debugger, with the other recordings
      const kept = path2.join("untangled-runs", `${name}-${stamp()}.json`);
      fs2.mkdirSync("untangled-runs", { recursive: true });
      fs2.copyFileSync(json, kept);
      console.log(`Or line by line, with the variables at every line: untangled debug ${kept}`);
    }
    process.exit(0);
  } catch (e) { console.error(e.message); process.exit(1); }
}
if (args[0] === "runs") {
  // untangled runs [folder] [-o outdir]: joins per-request recordings from every service into one diagram per API hit
  const rest = args.slice(1);
  if (rest[0] === "--help" || rest[0] === "-h") {
    console.log(`untangled runs [untangled-runs] [-o folder]

Joins the recordings that \`untangled run --requests\` wrote (from one service or several) into one
sequence diagram per API hit, following it from service to service with the code at every step.`);
    process.exit(0);
  }
  const oi = rest.indexOf("-o"), out = oi >= 0 ? rest.splice(oi, 2)[1] : null;
  const { writeStitched } = await import("../server/runs.js");
  try { for (const line of writeStitched(rest[0] || "untangled-runs", out)) console.log(line); process.exit(0); }
  catch (e) { console.error(e.message); process.exit(1); }
}
if (args[0] === "docs") {
  // untangled docs [folder] [-o out] [--runs folder] [--only a,b] [--values] [--clean] [--json]: a diagram for each recorded route, and an index page
  const rest = args.slice(1), has = (n) => { const i = rest.indexOf(n); if (i < 0) return false; rest.splice(i, 1); return true; };
  const take = (n) => { const i = rest.indexOf(n); if (i < 0) return null; const v = rest[i + 1]; if (v === undefined || v.startsWith("-")) { console.error(`${n} needs a value. See: untangled docs --help`); process.exit(1); } rest.splice(i, 2); return v; };
  if (has("--help") || has("-h")) {
    console.log(`untangled docs [folder] [-o docs/flows] [--only name,name] [--values] [--clean] [--runs folder] [--json]

Writes one sequence diagram (.mmd) for each route of each service that was called while Untangle was recording, and
for each task, message and job, with an index page (README.md) listing them and a chart of how the services fit
together. GitHub draws all of them as they are. Commit them with your code.

  1. record:  untangled up        (or untangled attach, for a program that's already running)
  2. use the app, or run the tests that call it: only routes that were called can be drawn
  3. write:   untangled docs

They're made to be shared: names of functions, files, routes and queries are in them, but not the values that went
through (arguments, results, bodies, headers, parameters; ids in paths and keys are {id}), and no times. So a file only
changes when what the code does has changed. Run it again after a change: files are updated in place, and those of
routes that weren't recorded this time are kept.

  folder           the project's folder, where you ran untangled up (default: this one)
  -o folder        where to write, from the project's folder (default: docs/flows)
  --only a,b       just these services
  --values         with the values and times as they were recorded (secrets are still hidden): not for sharing
  --clean          remove the diagrams of routes that aren't in the recordings
  --runs folder    from a folder of recordings (untangled run --requests --runs folder) instead of the project's store
  --json           print what was written as JSON`);
    process.exit(0);
  }
  const out = take("-o") || take("--out") || "docs/flows", runs = take("--runs"), only = take("--only"), values = has("--values"), clean = has("--clean"), asJson = has("--json");
  has("--no-open"); // nothing is opened: fine
  const odd = rest.find((a) => a.startsWith("-"));
  if (odd || rest.length > 1) { console.error(`Unknown option ${odd || rest[1]}. See: untangled docs --help`); process.exit(1); }
  let root;
  try { root = realpath(path.resolve(rest[0] || ".")); } catch { console.error(`${rest[0]} doesn't exist.`); process.exit(1); }
  const { writeDocs, fromStore, fromFolder } = await import("../server/docs.js");
  let traces, lostOnes = () => 0;
  if (runs) {
    if (!fs.existsSync(runs)) { console.error(`${runs} doesn't exist.`); process.exit(1); }
    traces = fromFolder(path.resolve(runs));
  } else {
    const { RecordingStore, storeDir, projectLimits } = await import("../server/store.js");
    const store = new RecordingStore(storeDir(root), projectLimits(root));
    store.importFolder(store.inbox, { remove: true, now: Date.now() + 2000 });
    store.importFolder(path.join(root, "untangled-runs")); // from before the store
    traces = fromStore(store);
    lostOnes = () => store.unreadable || 0;
  }
  const outDir = path.resolve(root, out), rel = (f) => (path.relative(process.cwd(), f) || ".").split(path.sep).join("/");
  const { results, removed, index, total } = writeDocs({ root, out: outDir, traces, values, clean, only: only ? only.split(",").map((x) => x.trim()) : null });
  if (asJson) { console.log(JSON.stringify({ index: index && rel(index), diagrams: results.map((r) => ({ ...r, file: rel(path.join(outDir, r.file)) })), removed: removed.map((f) => rel(path.join(outDir, f))) }, null, 2)); process.exit(results.length ? 0 : 1); }
  if (!results.length) { console.error(`No routes recorded in ${root} yet. Start your app with "untangled up", call it, then run this again.`); process.exit(1); }
  if (lostOnes()) console.error(`${lostOnes()} recording${lostOnes() === 1 ? "" : "s"} in the store couldn't be read (the file is damaged) and ${lostOnes() === 1 ? "is" : "are"} left out.`);
  const n = (state) => results.filter((r) => r.state === state).length, s = (k, word) => `${k} ${word}${k === 1 ? "" : "s"}`;
  for (const r of results) if (r.state !== "unchanged") console.log(`  ${r.state.padEnd(8)} ${rel(path.join(outDir, r.file))}   ${r.title}`);
  for (const f of removed) console.log(`  removed  ${rel(path.join(outDir, f))}`);
  console.log(`${s(results.length, "route")} in ${s(new Set(results.map((r) => r.service)).size, "service")}: ${n("new")} new, ${n("updated")} updated, ${n("unchanged")} unchanged${total > results.length ? `; ${total - results.length} from before, not recorded this time, kept` : ""}.`);
  const stale = results.filter((r) => r.stale), bad = results.filter((r) => r.failed), some = (l) => `${l.slice(0, 6).map((r) => r.title).join(", ")}${l.length > 6 ? ` and ${l.length - 6} more` : ""}`;
  if (stale.length) console.log(`The code has changed since these were recorded; call them again, then run this again: ${some(stale)}`);
  if (bad.length) console.log(`These only failed while recording: ${some(bad)}`);
  if (values) console.log("With --values, what went through your app is in these files. Look before you share them.");
  console.log(`Start at ${rel(index)} (untangled ${rel(index)} opens it)`);
  process.exit(0);
}
if (args[0] === "up") {
  // untangled up [folder] [--only a,b] [--port 4747] [--no-open] [--dry-run] [--compose|--local]: start every service, recorded, and browse them
  const rest = args.slice(1), has = (n) => { const i = rest.indexOf(n); if (i < 0) return false; rest.splice(i, 1); return true; };
  const take = (n) => { const i = rest.indexOf(n); if (i < 0) return null; const v = rest[i + 1]; rest.splice(i, 2); return v; };
  if (has("--help") || has("-h")) {
    console.log(`untangled up [folder] [--only name,name] [--port 4747] [--no-open] [--dry-run] [--compose | --local] [--compose-file f] [--no-lines]

Starts every service in the folder at once, each recorded (as with untangled run --requests), and opens a
page listing every request they handle and every method that ran, live. Pick a request to see its whole
flow across services, or a method to see each time it ran and open the flow from that call down. Debug on a
request steps through it line by line, with the variables at each line, from service to service.

The services are listed in untangled.json in the folder. Without one, Untangle looks for them (a Procfile,
a main.py or app.py that starts a server, a FastAPI or Flask app...) and writes what it found to
untangled.json, to check and edit:
  { "services": [ { "name": "orders", "dir": "orders", "run": "uvicorn app:app --port 8000",
                    "env": { "PAYMENTS_URL": "http://localhost:8001" } } ] }
"run" is the command you'd type in that folder. A virtualenv in the service's folder or the main folder
(.venv, venv) is used when there is one; or set "python". uvicorn's, hypercorn's, Flask's and Django's reloaders
are followed (the server they restart is recorded too); other servers' --reload is left out while recording.
Node services (node, npm start, npx, nodemon...) are recorded too: their requests, calls out, database calls, and your
functions line by line (loaded with NODE_OPTIONS=--require; Node 18.19 or newer).

The recordings are kept outside the folder, in ~/.untangled/projects/ (UNTANGLE_HOME moves it): the newest 2,000
requests, for 7 days, up to 500 MB; a request polled again and again as it was keeps its newest 3. Change that in
untangled.json: "recordings": { "keep": 5000, "days": 3, "maxMB": 1000, "repeats": 3 }.

With Docker Compose (a compose.yaml or docker-compose.yml in the folder, or up to two folders down such as
deploy/compose/, or named with --compose-file; and no services in untangled.json),
your containers run as usual with \`docker compose up\`, and the Python ones (python, uvicorn, gunicorn, celery,
flask...) run under the recorder inside their container. Untangle adds an override file in its store
(~/.untangled/projects/); nothing in your project changes. Redis, Postgres and other services aren't touched. A service's code
should be in its working directory (WORKDIR or working_dir), and mounted from this folder for the code view.
To record or skip particular services: { "compose": { "record": ["name"], "skip": ["name"] } } in untangled.json.

  --only orders,catalog   start just these services (with Compose: record just these; the others still run)
  --compose / --local     use the compose file, or untangled.json's services, when both are there
  --no-lines              record calls only, not every line and its variables (faster, smaller recordings)
  --vars-per-line 50      take a line's variables this many times per request; later turns of a loop are steps
                          without them, which keeps loops cheap (0: every turn, much slower in loop-heavy code)
  --max-calls 3000        how many of its calls a request's recording holds, and --max-steps 20000, how many lines
  --dry-run               show what would be started (with Compose: the override file too), and stop`);
    process.exit(0);
  }
  const { readConfig, detectServices, writeConfig, startServices, describeService, CONFIG } = await import("../server/up.js");
  const dryRun = has("--dry-run"), noOpen2 = has("--no-open"), only = take("--only"), port = Number(take("--port")) || 4747;
  const composeFile = take("--compose-file");
  const useCompose = has("--compose") || !!composeFile, useLocal = has("--local"), noLines = has("--no-lines");
  const varsPerLine = take("--vars-per-line");
  const odd = rest.find((a) => a.startsWith("-")) || rest[1]; // what's left is the folder
  if (odd) { console.error(`Unknown option ${odd}. See: untangled up --help`); process.exit(1); }
  if (rest[0] && !fs.existsSync(rest[0])) { console.error(`There's no folder ${rest[0]}.`); process.exit(1); }
  const root = realpath(path.resolve(rest[0] || "."));
  if (varsPerLine != null) {
    if (!/^\d+$/.test(varsPerLine)) { console.error("--vars-per-line takes a number (0: every turn of a loop)."); process.exit(1); }
    process.env.UNTANGLE_VARS_PER_LINE = varsPerLine; // the services inherit it; with Compose it goes into their containers
  }
  for (const what of ["calls", "steps"]) {
    const n = take(`--max-${what}`);
    if (n == null) continue;
    if (!/^[1-9]\d*$/.test(n)) { console.error(`--max-${what} takes a number.`); process.exit(1); }
    process.env[`UNTANGLE_MAX_${what.toUpperCase()}`] = n;
  }
  let cfg;
  try { cfg = readConfig(root); } catch (e) { console.error(e.message); process.exit(1); }
  if (cfg && !cfg.services.length && !cfg.compose) { console.error(`${CONFIG} lists no services.`); process.exit(1); }
  if (cfg && cfg.compose && !cfg.services.length && useLocal) { console.error(`${CONFIG} lists no services to start without Docker.`); process.exit(1); }
  function detected() {
    let cfg;
    const found = detectServices(root);
    if (!found.length) {
      console.error(`Couldn't find any services in ${root}.\nLooked in it and the folders in it for: a compose file, a Procfile, a Django project, a Python file that starts a server, a FastAPI, Starlette or Flask app (or a create_app() that makes one), a Celery app, and a package.json with a start script.\nTell Untangle how to start yours in a file named ${CONFIG} there, like:\n  { "services": [ { "name": "api", "dir": "api", "run": "uvicorn main:app --port 8000" } ] }`);
      process.exit(1);
    }
    console.log(`Found ${found.length} service${found.length === 1 ? "" : "s"}:`);
    for (const s of found) console.log(`  ${s.name.padEnd(16)} ${s.run.padEnd(44)} (${s.why})`);
    if (found.some((s) => s.pickedPort)) console.log(`Ports marked in the commands were picked by Untangle; if your services expect others, change them in ${CONFIG}.`);
    if (!dryRun) { cfg = writeConfig(root, found); console.log(`Saved to ${CONFIG}: edit it to change commands, ports or environment variables.\n`); }
    else cfg = { services: found };
    return cfg;
  }
  const names = only ? only.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const compose = await import("../server/compose.js");
  const composeSet = cfg && cfg.compose ? cfg.compose : {};
  const found = composeFile ? null : composeSet.file ? null : compose.findComposeFile(root);
  const composeFiles = composeFile ? [path.relative(root, path.resolve(composeFile))] : composeSet.file ? [].concat(composeSet.file) : found ? [found] : [];
  if (!useLocal && composeFiles.length && (useCompose || cfg?.compose || !cfg)) {
    await upCompose({ root, cfg, files: composeFiles, set: composeSet, names, dryRun, open: !noOpen2, port, compose, auto: !useCompose && !cfg?.compose, lines: !noLines });
  }
  if (useCompose) { console.error(`There's no compose file in ${root} (${compose.COMPOSE_FILES.join(", ")}).`); process.exit(1); }
  if (!cfg) cfg = detected();
  const unknown = (names || []).filter((n) => !cfg.services.some((s) => s.name === n));
  if (unknown.length) { console.error(`No service named ${unknown.join(", ")}. The services are: ${cfg.services.map((s) => s.name).join(", ")}.`); process.exit(1); }
  if (dryRun) {
    for (const s of cfg.services) if (!names || names.includes(s.name)) console.log(describeService(root, s));
    process.exit(0);
  }
  // The services send each recording to this server (POST /api/ingest), which keeps them in the project's store,
  // outside the folder: so it listens first, and they start once its port is known
  const { RecordingStore, storeDir } = await import("../server/store.js");
  const store = new RecordingStore(storeDir(root), cfg.recordings || {});
  const token = crypto.randomBytes(24).toString("hex");
  let running = null;
  const { createLocalApp } = await import("../server/local.js");
  const app = createLocalApp({ root, runs: cfg.runs, services: () => (running ? running.services() : []), store, token });
  await listenAndOpen(app, port, "/runs", !noOpen2, (url, actual) => {
    running = startServices(root, cfg, { runs: store.inbox, only: names, lines: !noLines,
      env: { UNTANGLE_COLLECTOR: `http://127.0.0.1:${actual}/api/ingest`, UNTANGLE_TOKEN: token } });
    console.log(`\nUntangle is recording ${running.services().length} service${running.services().length === 1 ? "" : "s"} in ${root}.`);
    console.log(`Use your app as usual. Every request and every method it runs shows up here, live:\n  ${url}\nPress Ctrl+C to stop everything.\n`);
  });
  let stopping = false;
  process.on("SIGINT", async () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.log("\nStopping the services…");
    await running.stop();
    keptLine(store, root);
    process.exit(0);
  });
  for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, async () => { await running.stop(); process.exit(0); }); // SIGHUP: its terminal was closed
  await new Promise(() => {}); // runs until Ctrl+C (above): the editor start-up below is for the other commands
}
if (args[0] === "check") {
  const { runCheck } = await import("../server/check.js");
  process.exit(runCheck(args.slice(1)));
}
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
const option = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
if (flag("--help") || flag("-h")) {
  console.log(`Untangle: edit Mermaid diagrams by dragging, and save them back to your files.

Usage:
  untangled [file.mmd | file.md | folder] [--port 4747] [--no-open]
  untangled check [folder]      find diagrams that are broken or out of date (see: untangled check --help)
  untangled trace <trace.json>  turn a recorded trace into a sequence diagram (see: untangled trace --help)
  untangled run <script.py>     record a Python program's calls and step through them (see: untangled run --help)
  untangled runs [folder]       join per-request recordings from several services, one diagram per API hit
  untangled up [folder]         start all your services recorded, and browse every request and method (see: untangled up --help)
  untangled docs [folder]       write a diagram for each route that was recorded, and an index page (see: untangled docs --help)
  untangled debug <script.py>   record a run line by line and step through it in a debugger (see: untangled debug --help)
  untangled attach <pid>        record a Node or Python program that's already running (see: untangled attach --help)

Examples:
  untangled                   every .mmd file, and every Markdown file with a
                              \`\`\`mermaid block, in this folder and below
  untangled docs/erd.mmd      open one diagram (it is created if it doesn't exist)
  untangled README.md         read a Markdown file with its diagrams live, and edit them

Changes are written straight to the files. In a Markdown file only the
diagram's own block is rewritten; the rest of the file is left as it is. Layout is kept in %% comments that
Mermaid ignores, so the files still render on GitHub, GitLab and elsewhere.
Commit them with Git as usual.`);
  process.exit(0);
}
const noOpen = flag("--no-open");
const wantPort = Number(option("--port")) || 4747;
const target = path.resolve(args[0] || ".");
const isDiagram = /\.(mmd|mermaid)$/i.test(target);
const isMarkdown = /\.(md|markdown)$/i.test(target);

let root, openPath = "/";
if (fs.existsSync(target) && fs.statSync(target).isDirectory()) root = target;
else if (isDiagram) {
  const cwd = process.cwd();
  root = target.startsWith(cwd + path.sep) ? cwd : path.dirname(target);
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "flowchart TD\n    a([Start]) --> b[First step]\n");
    console.log(`Created ${path.relative(cwd, target) || target}`);
  }
  openPath = "/f/" + path.relative(root, target).split(path.sep).map(encodeURIComponent).join("/");
} else if (isMarkdown) {
  if (!fs.existsSync(target)) { console.error(`${args[0]} doesn't exist.`); process.exit(1); }
  const cwd = process.cwd();
  root = target.startsWith(cwd + path.sep) ? cwd : path.dirname(target);
  const rel = path.relative(root, target).split(path.sep).join("/");
  // Opens the document in the Markdown viewer, with each diagram live in place (it may have none: untangled docs' page
  // for one service links to them).
  openPath = "/m/" + rel.split("/").map(encodeURIComponent).join("/");
} else { console.error(`${args[0]} is not a folder, a .mmd file or a Markdown file.`); process.exit(1); }

const { createLocalApp } = await import("../server/local.js");
const app = createLocalApp({ root });
listenAndOpen(app, wantPort, openPath, !noOpen, (url) => console.log(`Untangle is editing ${root}\n  ${url}\nPress Ctrl+C to stop.`));

/** Serves app on localhost, on port or the next free one, and opens openPath in the browser. Resolves with
    { url, port } once it's listening (after ready(url, port)). */
function listenAndOpen(app, port, openPath, openBrowser, ready, triesLeft = 20, done = null) {
  if (!done) return new Promise((resolve) => listenAndOpen(app, port, openPath, openBrowser, ready, triesLeft, resolve));
  const server = app.listen(port, "127.0.0.1");
  server.once("listening", () => {
    const url = `http://localhost:${port}${openPath}`;
    ready(url, port);
    done({ url, port });
    if (openBrowser) {
      const cmd = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
      try { spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch { /* the address is printed */ }
    }
  });
  server.once("error", (e) => {
    if (e.code === "EADDRINUSE" && triesLeft > 0) listenAndOpen(app, port + 1, openPath, openBrowser, ready, triesLeft - 1, done);
    else { console.error(`Couldn't start on port ${port}: ${e.message}`); process.exit(1); }
  });
}

/** At the end of up and attach: how many recordings the store keeps, where, and how to browse them again. */
function keptLine(store, root) {
  store.importFolder(store.inbox, { remove: true, now: Date.now() + 2000 }); // what came in at the last moment
  const { count, dir } = store.stats();
  console.log(`${count} recording${count === 1 ? "" : "s"} kept in ${dir}. Browse them again any time with: untangled ${path.relative(process.cwd(), root) || "."}  (then "Recorded requests")`);
  if (count) console.log(`For a diagram of each route, to commit with your code: untangled docs${path.relative(process.cwd(), root) ? ` ${path.relative(process.cwd(), root)}` : ""}`);
  store.close(); // SQLite then folds its side file into the database
}

/** `untangled up` for a Docker Compose project: the Python services run in their containers, recorded (server/compose.js). */
async function upCompose({ root, cfg, files, set, names, dryRun, open, port, compose, auto, lines }) {
  const { spawnSync } = await import("node:child_process");
  const fail = (m) => { console.error(m); process.exit(1); };
  let config;
  try { config = compose.composeConfig(root, files); } catch (e) {
    if (auto && /isn't installed/.test(e.message)) { console.log(`Found ${files[0]}, but Docker isn't installed: starting the services here instead.\n`); return; }
    fail(e.message);
  }
  // Not asked for by name, and the code here can be started without Docker: that, when Compose wouldn't run it
  const local = auto ? (await import("../server/up.js")).detectServices(root) : [];
  const instead = (why) => console.log(`Found ${files[0]}, but ${why}: starting the code in this folder instead (--compose uses the compose file).\n`);
  if (local.length && !compose.runsThisCode(config, root)) return instead("its services don't run the code in this folder");
  const all = Object.keys(config.services || {});
  const unknown = (names || []).filter((n) => !all.includes(n));
  if (unknown.length) fail(`No service named ${unknown.join(", ")} in ${files.join(", ")}. The services are: ${all.join(", ")}.`);
  const fileArgs = files.flatMap((f) => ["-f", f]);
  const imageOf = (name) => config.services[name].image || `${config.name}-${name}`;
  // Each service's command and working folder may be in its image: build or pull the missing ones first (as `up` would).
  if (!dryRun) {
    const missing = all.filter((n) => !compose.imageInfo(imageOf(n)));
    const build = missing.filter((n) => config.services[n].build), pull = missing.filter((n) => !config.services[n].build);
    if (build.length) { console.log(`Building ${build.join(", ")}…`); if (spawnSync("docker", ["compose", ...fileArgs, "build", ...build], { cwd: root, stdio: "inherit" }).status !== 0) fail("docker compose build failed."); }
    if (pull.length) { console.log(`Pulling ${pull.join(", ")}…`); if (spawnSync("docker", ["compose", ...fileArgs, "pull", ...pull], { cwd: root, stdio: "inherit" }).status !== 0) fail("docker compose pull failed."); }
  }
  const images = Object.fromEntries(all.map((n) => [imageOf(n), compose.imageInfo(imageOf(n))]));
  // Each container sends its recordings to this server, as host.docker.internal: on Docker Desktop (Windows, macOS)
  // that reaches this machine's 127.0.0.1; Docker on Linux reaches the machine's other addresses, so there the
  // server also takes recordings (and nothing else) on a port of its own on those
  const { RecordingStore, storeDir } = await import("../server/store.js");
  const linux = process.platform === "linux";
  const planWith = (runs, collector) => compose.planCompose(config, { runs, images, record: set.record || [], skip: set.skip || [], only: names, lines, collector, hostGateway: linux });
  if (local.length && !planWith("", null).services.some((s) => s.recorded)) return instead("none of its services can be recorded");
  let plan, store = null, token = null, running = null, url = null;
  const { createLocalApp, createIngestApp } = await import("../server/local.js");
  if (dryRun) plan = planWith(path.join(storeDir(root), "inbox"), { url: `http://host.docker.internal:${port}/api/ingest`, token: "(a new one each time)" });
  else {
    store = new RecordingStore(storeDir(root), (cfg && cfg.recordings) || {});
    token = crypto.randomBytes(24).toString("hex");
    const app = createLocalApp({ root, runs: cfg && cfg.runs, services: () => (running ? running.services() : []), store, token });
    const listening = await listenAndOpen(app, port, "/runs", open, () => {});
    url = listening.url;
    let ingestPort = listening.port;
    if (linux) {
      const http = await import("node:http");
      const ingest = http.createServer(createIngestApp(store, token));
      await new Promise((resolve, reject) => { ingest.once("error", reject); ingest.listen(0, "0.0.0.0", resolve); });
      ingestPort = ingest.address().port;
    }
    plan = planWith(store.inbox, { url: `http://host.docker.internal:${ingestPort}/api/ingest`, token });
  }
  console.log(`Docker Compose project ${config.name} (${files.join(", ")}):`);
  for (const s of plan.services) {
    console.log(`  ${s.name.padEnd(16)} ${s.recorded ? `recorded (code in ${s.workdir}${s.hostRoot ? `, here ${path.relative(root, s.hostRoot) || "."}` : ""})` : `runs as usual: ${s.why}`}`);
    for (const n of s.notes) console.log(`  ${"".padEnd(16)} note: ${n}`);
  }
  if (auto) console.log(`(To start the services without Docker instead: untangled up --local)`);
  if (!plan.services.some((s) => s.recorded)) console.log(`None of them looks like Python or Node. To record one anyway, list it in ${path.join(root, "untangled.json")}: { "compose": { "record": ["name"] } }`);
  const overrideFile = path.join(storeDir(root), "compose.untangled.yml");
  if (dryRun) {
    console.log(`\nThe override Untangle adds (${path.relative(process.cwd(), overrideFile)}):\n${JSON.stringify(plan.override, null, 2)}`);
    process.exit(0);
  }
  fs.writeFileSync(overrideFile, `# Written by untangled up: runs the Python services under the recorder. Safe to delete.\n${JSON.stringify(plan.override, null, 2)}\n`, { mode: 0o600 });
  running = compose.startCompose(root, files, overrideFile, plan);
  const n = plan.services.filter((s) => s.recorded).length;
  console.log(`\nUntangle is recording ${n} of ${plan.services.length} services, in their containers.`);
  console.log(`Use your app as usual. Every request, task and method shows up here, live:\n  ${url}\nPress Ctrl+C to stop everything.\n`);
  const done = async (code) => {
    await running.stop();
    keptLine(store, root);
    process.exit(code);
  };
  let stopping = false;
  process.on("SIGINT", () => { if (stopping) process.exit(130); stopping = true; console.log("\nStopping the containers…"); done(0); });
  process.on("SIGTERM", () => done(0));
  running.child.on("exit", (code) => { if (!stopping) { stopping = true; console.log(`docker compose stopped (exit code ${code}).`); done(code || 0); } });
  await new Promise(() => {});
}
