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
if (args[0] === "run") {
  // untangled run [-o out.mmd] [--python python3] [--max-calls N] [--keep-json f.json] <script.py | -m module> [args...]
  // Runs a Python program under bin/flowtrace.py and turns the recording into a sequence diagram (public/js/trace.js).
  const rest = args.slice(1), opts = {};
  while (rest.length) {
    if (rest[0] === "--requests") { opts.requests = true; rest.shift(); }
    else if (["-o", "--out", "--python", "--max-calls", "--keep-json", "--runs", "--service"].includes(rest[0])) opts[rest.shift()] = rest.shift();
    else break;
  }
  if (!rest.length || rest[0] === "--help" || rest[0] === "-h") {
    console.log(`untangled run [-o diagram.mmd] [--python python3] [--max-calls 3000] <script.py | -m module> [args...]
untangled run --requests [--service name] [--runs untangled-runs] <server.py | -m module> [args...]

Runs a Python program and records which of its functions call which: arguments, return values,
exceptions and the line of code for each step. The recording becomes a sequence diagram; step through
it with Walkthrough to follow the code like a debugger. Only code inside the current folder is recorded.

--requests is for servers (FastAPI and other ASGI apps, Flask, Django and other WSGI apps, http.server, gRPC
servers, Kafka consumers): each incoming request, gRPC call or message is recorded on its own, in every thread.
Start each of your services this way with the same --runs folder; calls between them carry a traceparent
header, so \`untangled runs\` can follow one API hit through all of them.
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
  const python = opts["--python"] || process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
  const json = opts["--keep-json"] || path2.join(fs2.mkdtempSync(path2.join(os2.tmpdir(), "untangle-run-")), "run.json");
  const tracer = path2.join(path2.dirname(new URL(import.meta.url).pathname), "flowtrace.py");
  const extra = [...(opts["--max-calls"] ? ["--max-calls", opts["--max-calls"]] : []), ...(opts["--service"] ? ["--service", opts["--service"]] : [])];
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
    const { source, stats } = codeFlowToMermaid(JSON.parse(fs2.readFileSync(json, "utf8")));
    fs2.writeFileSync(dest, source);
    console.log(`\nWrote ${dest}: ${stats.calls} calls between ${stats.participants} participants${stats.errors ? `, ${stats.errors} raised an exception` : ""}${stats.truncated ? " (recording stopped early; see --max-calls)" : ""}.`);
    console.log(`Step through it with: untangled ${dest}`);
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
if (args[0] === "up") {
  // untangled up [folder] [--only a,b] [--port 4747] [--no-open] [--dry-run]: start every service, recorded, and browse them
  const rest = args.slice(1), has = (n) => { const i = rest.indexOf(n); if (i < 0) return false; rest.splice(i, 1); return true; };
  const take = (n) => { const i = rest.indexOf(n); if (i < 0) return null; const v = rest[i + 1]; rest.splice(i, 2); return v; };
  if (has("--help") || has("-h")) {
    console.log(`untangled up [folder] [--only name,name] [--port 4747] [--no-open] [--dry-run]

Starts every service in the folder at once, each recorded (as with untangled run --requests), and opens a
page listing every request they handle and every method that ran, live. Pick a request to see its whole
flow across services, or a method to see each time it ran and open the flow from that call down.

The services are listed in untangled.json in the folder. Without one, Untangle looks for them (a Procfile,
a main.py or app.py that starts a server, a FastAPI or Flask app...) and writes what it found to
untangled.json, to check and edit:
  { "runs": "untangled-runs",
    "services": [ { "name": "orders", "dir": "orders", "run": "uvicorn app:app --port 8000",
                    "env": { "PAYMENTS_URL": "http://localhost:8001" } } ] }
"run" is the command you'd type in that folder. A virtualenv in the service's folder or the main folder
(.venv, venv) is used when there is one; or set "python". --reload is left out while recording.

  --only orders,catalog   start just these services
  --dry-run               show what would be started, and stop`);
    process.exit(0);
  }
  const { readConfig, detectServices, writeConfig, startServices, recorderArgs, findPython, CONFIG } = await import("../server/up.js");
  const dryRun = has("--dry-run"), noOpen2 = has("--no-open"), only = take("--only"), port = Number(take("--port")) || 4747;
  const root = fs.realpathSync(path.resolve(rest[0] || "."));
  let cfg;
  try { cfg = readConfig(root); } catch (e) { console.error(e.message); process.exit(1); }
  if (!cfg) {
    const found = detectServices(root);
    if (!found.length) {
      console.error(`Couldn't find any services in ${root}.\nList them in ${CONFIG}, like:\n  { "services": [ { "name": "api", "dir": "api", "run": "uvicorn main:app --port 8000" } ] }`);
      process.exit(1);
    }
    console.log(`Found ${found.length} service${found.length === 1 ? "" : "s"}:`);
    for (const s of found) console.log(`  ${s.name.padEnd(16)} ${s.run.padEnd(44)} (${s.why})`);
    if (found.some((s) => s.pickedPort)) console.log(`Ports marked in the commands were picked by Untangle; if your services expect others, change them in ${CONFIG}.`);
    if (!dryRun) { cfg = writeConfig(root, found); console.log(`Saved to ${CONFIG}: edit it to change commands, ports or environment variables.\n`); }
    else cfg = { services: found };
  }
  const names = only ? only.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const unknown = (names || []).filter((n) => !cfg.services.some((s) => s.name === n));
  if (unknown.length) { console.error(`No service named ${unknown.join(", ")}. The services are: ${cfg.services.map((s) => s.name).join(", ")}.`); process.exit(1); }
  const runs = path.resolve(root, cfg.runs || "untangled-runs");
  if (dryRun) {
    for (const s of cfg.services.filter((x) => !names || names.includes(x.name))) {
      try { const r = recorderArgs(s.run); console.log(`${s.name}: in ${s.dir}, ${findPython(root, path.resolve(root, s.dir), s.python)} flowtrace.py ${r.args.join(" ")}${r.notes.length ? `\n  note: ${r.notes.join("\n  note: ")}` : ""}`); }
      catch (e) { console.log(`${s.name}: can't be recorded: ${e.message}`); }
    }
    process.exit(0);
  }
  fs.mkdirSync(runs, { recursive: true });
  const running = startServices(root, cfg, { runs, only: names });
  const { createLocalApp } = await import("../server/local.js");
  const app = createLocalApp({ root, runs, services: running.services });
  listenAndOpen(app, port, "/runs", !noOpen2, (url) => {
    console.log(`\nUntangle is recording ${running.services().length} service${running.services().length === 1 ? "" : "s"} in ${root}.`);
    console.log(`Use your app as usual. Every request and every method it runs shows up here, live:\n  ${url}\nPress Ctrl+C to stop everything.\n`);
  });
  let stopping = false;
  process.on("SIGINT", async () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.log("\nStopping the services…");
    await running.stop();
    const n = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).length;
    console.log(`${n} recording${n === 1 ? "" : "s"} in ${path.relative(process.cwd(), runs) || runs}. Browse them again any time with: untangled ${path.relative(process.cwd(), root) || "."}  (then "Recorded requests")`);
    process.exit(0);
  });
  process.on("SIGTERM", async () => { await running.stop(); process.exit(0); });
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
  const { findMermaidBlocks } = await import("../server/markdown.js");
  const blocks = findMermaidBlocks(fs.readFileSync(target, "utf8"));
  if (!blocks.length) { console.error(`${args[0]} has no \`\`\`mermaid blocks to edit.`); process.exit(1); }
  const cwd = process.cwd();
  root = target.startsWith(cwd + path.sep) ? cwd : path.dirname(target);
  const rel = path.relative(root, target).split(path.sep).join("/");
  // Opens the document in the Markdown viewer, with each diagram live in place.
  openPath = "/m/" + rel.split("/").map(encodeURIComponent).join("/");
} else { console.error(`${args[0]} is not a folder, a .mmd file or a Markdown file.`); process.exit(1); }

const { createLocalApp } = await import("../server/local.js");
const app = createLocalApp({ root });
listenAndOpen(app, wantPort, openPath, !noOpen, (url) => console.log(`Untangle is editing ${root}\n  ${url}\nPress Ctrl+C to stop.`));

/** Serves app on localhost, on port or the next free one, and opens openPath in the browser. */
function listenAndOpen(app, port, openPath, openBrowser, ready, triesLeft = 20) {
  const server = app.listen(port, "127.0.0.1");
  server.once("listening", () => {
    const url = `http://localhost:${port}${openPath}`;
    ready(url);
    if (openBrowser) {
      const cmd = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
      try { spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch { /* the address is printed */ }
    }
  });
  server.once("error", (e) => {
    if (e.code === "EADDRINUSE" && triesLeft > 0) listenAndOpen(app, port + 1, openPath, openBrowser, ready, triesLeft - 1);
    else { console.error(`Couldn't start on port ${port}: ${e.message}`); process.exit(1); }
  });
}
