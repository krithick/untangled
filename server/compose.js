/* `untangled up` for a Docker Compose project: the services run in their containers, as usual, recorded.

   Nothing in the project is changed. Untangle reads the resolved configuration (`docker compose config`),
   and writes an override file into the recordings folder that, for each Python service:
     - mounts bin/flowtrace.py at /untangled/flowtrace.py and the recordings folder at /untangled/runs
     - runs the service's own command (from the compose file, or the image's CMD) under the recorder, with the
       container's working directory as the root, and where that folder is on this machine (its bind mount,
       or the build context) as the root written into the recordings, so the code view finds the files
   Then it runs `docker compose -f <your files> -f <override> up`. Databases, brokers and anything else that
   isn't Python start exactly as before. Service names, networks, ports and environment are untouched, so the
   services reach each other as usual, and traceparent headers link them. No dependencies beyond Node. */
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { splitCommand, recorderArgs, looksNode, NODE_RECORDER } from "./up.js";

const TRACER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "flowtrace.py");
/* The Node recorder and the parser it needs (acorn), mounted into a Node service: /untangled/node_modules/acorn is
   where the recorder, at /untangled/untangle-node.mjs, looks for it. */
const ACORN = path.dirname(createRequire(import.meta.url).resolve("acorn/package.json"));
export const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];
// Programs that show a service is Python. Anything else (redis-server, postgres, nginx, a Go binary...) is left alone.
const PY_PROGRAMS = new Set(["uvicorn", "gunicorn", "hypercorn", "daphne", "granian", "celery", "flask", "fastapi", "django-admin",
  "faust", "dramatiq", "arq", "rq", "streamlit"]);
const PY = /^(?:.*\/)?python(?:\d+(?:\.\d+)*)?$/;

/* The compose file: in the folder itself, else in a folder up to two levels down (deploy/compose/docker-compose.yml,
   docker/compose.yaml...), the shallowest first. Returns it relative to root, or null. */
const NOT_HERE = new Set(["node_modules", "venv", "env", "site-packages", "dist", "build", "untangled-runs", "tests", "test", "examples"]);
/** Does any of its services run the code in this folder (built from it, or with a folder of code mounted)? A project's own
    compose file often runs the published image, for whoever only wants to use it. */
export function runsThisCode(config, root) {
  const within = (p) => { const r = path.relative(root, p); return !r.startsWith("..") && !path.isAbsolute(r); };
  const code = (dir) => { try { return fs.readdirSync(dir).some((f) => /\.(py|js|mjs|cjs|ts)$|^package\.json$/.test(f)); } catch { return false; } };
  return Object.values(config.services || {}).some((s) => {
    const context = s.build && (typeof s.build === "string" ? s.build : s.build.context);
    return (context && within(path.resolve(root, context))) || (s.volumes || []).some((v) => v.type === "bind" && v.source && within(v.source) && code(v.source));
  });
}
export function findComposeFile(root) {
  let level = [""];
  for (let depth = 0; depth <= 2 && level.length; depth++) {
    for (const dir of level) {
      const hit = COMPOSE_FILES.find((f) => fs.existsSync(path.join(root, dir, f)));
      if (hit) return dir ? `${dir}/${hit}` : hit;
    }
    level = level.flatMap((dir) => {
      try {
        return fs.readdirSync(path.join(root, dir), { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !NOT_HERE.has(e.name)).map((e) => (dir ? `${dir}/${e.name}` : e.name)).sort();
      } catch { return []; }
    });
  }
  return null;
}

/** The project's resolved configuration, from `docker compose config --format json`. */
export function composeConfig(root, files) {
  const r = spawnSync("docker", ["compose", ...files.flatMap((f) => ["-f", f]), "config", "--format", "json"], { cwd: root, encoding: "utf8", maxBuffer: 20e6 });
  if (r.error) throw new Error(r.error.code === "ENOENT" ? "Docker isn't installed (the docker command wasn't found)." : r.error.message);
  if (r.status !== 0) throw new Error(`docker compose config failed:\n${(r.stderr || "").trim()}`);
  return JSON.parse(r.stdout);
}

/** An image's CMD, ENTRYPOINT and WORKDIR, or null when the image isn't there (not built or pulled yet). */
export function imageInfo(image) {
  const r = spawnSync("docker", ["image", "inspect", image, "--format", "{{json .Config}}"], { encoding: "utf8" });
  if (r.status !== 0) return null;
  try { const c = JSON.parse(r.stdout); return { cmd: c.Cmd || [], entrypoint: c.Entrypoint || [], workdir: c.WorkingDir || "" }; } catch { return null; }
}

/** The same, read from the service's Dockerfile, for an image that isn't built yet (the last stage's lines only). */
export function dockerfileInfo(svc) {
  const b = svc.build && (typeof svc.build === "string" ? { context: svc.build } : svc.build);
  if (!b || !b.context || /^[a-z]+:\/\//i.test(b.context)) return null;
  let text;
  try { text = fs.readFileSync(path.resolve(b.context, b.dockerfile || "Dockerfile"), "utf8"); } catch { return null; }
  const lines = text.replace(/\\\r?\n/g, " ").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const info = { cmd: [], entrypoint: [], workdir: "" };
  const form = (v) => { try { const j = JSON.parse(v); if (Array.isArray(j)) return j.map(String); } catch { /* shell form */ } return ["/bin/sh", "-c", v]; };
  for (const l of lines) {
    const m = /^(\w+)\s+(.*)$/.exec(l);
    if (!m) continue;
    const [, op, v] = [m[0], m[1].toUpperCase(), m[2].trim()];
    if (op === "FROM") Object.assign(info, { cmd: [], entrypoint: [], workdir: "" });
    else if (op === "WORKDIR") info.workdir = v.startsWith("/") ? v : path.posix.join(info.workdir || "/", v);
    else if (op === "CMD") info.cmd = form(v);
    else if (op === "ENTRYPOINT") { info.entrypoint = form(v); info.cmd = []; }
  }
  return info;
}

const asList = (v) => (v == null ? null : Array.isArray(v) ? v.map(String) : splitCommand(String(v)).tokens);
/** Is this command a Python program? Its first word: python, a .py file, or a known Python server or worker. */
/** The recorder's settings from Untangle's own environment (UNTANGLE_VARS_PER_LINE=200 untangled up, or --vars-per-line),
    passed on into each recorded container, which doesn't otherwise see them. */
const RECORDER_ENV = ["UNTANGLE_VARS_PER_LINE", "UNTANGLE_MAX_CALLS", "UNTANGLE_MAX_STEPS", "UNTANGLE_BUDGET_MS", "UNTANGLE_BODIES", "UNTANGLE_HEADERS", "UNTANGLE_RECORD_HEALTH"];
function recorderEnv() {
  return Object.fromEntries(RECORDER_ENV.filter((k) => process.env[k] != null && process.env[k] !== "").map((k) => [k, process.env[k]]));
}

function looksPython(tokens) {
  if (!tokens || !tokens.length) return false;
  const first = tokens[0], base = first.split("/").pop();
  return PY.test(first) || /\.py$/.test(first) || PY_PROGRAMS.has(base);
}

/* `uv run [options] <program>`: uv starts the program in the project's environment. Returns { prefix: the uv part,
   rest: the program } or null. `uv run -m x` runs a module, like `python -m x`. */
const UV_VALUE_OPTS = new Set(["--package", "--project", "--directory", "--with", "--with-requirements", "--with-editable", "--python", "-p",
  "--group", "--no-group", "--only-group", "--extra", "--env-file", "--index", "--default-index", "--index-url", "--extra-index-url",
  "--find-links", "-f", "--cache-dir", "--config-file", "--python-preference", "--color", "--prerelease", "--resolution"]);
function splitUv(tokens) {
  if (!tokens || tokens.length < 2 || tokens[0].split("/").pop() !== "uv" || tokens[1] !== "run") return null;
  let i = 2;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    if (tokens[i] === "--") { i++; break; }
    if (tokens[i] === "-m" || tokens[i] === "--module") return { prefix: tokens.slice(0, i), rest: ["python", "-m", ...tokens.slice(i + 1)] };
    i += UV_VALUE_OPTS.has(tokens[i]) ? 2 : 1;
  }
  return { prefix: tokens.slice(0, i), rest: tokens.slice(i) };
}

/** Where the container folder `dir` is on this machine: under a bind mount, or the build context. */
function hostPath(svc, dir) {
  for (const v of svc.volumes || []) {
    if (v.type !== "bind" || !v.source || !v.target) continue;
    const t = v.target.replace(/\/+$/, "");
    if (dir === t || dir.startsWith(t + "/")) return path.join(v.source, dir.slice(t.length));
  }
  const ctx = svc.build && (typeof svc.build === "string" ? svc.build : svc.build.context);
  return ctx && !/^[a-z]+:\/\//i.test(ctx) ? ctx : null;
}

/** Decides, for every service, whether and how it is recorded. images: name → imageInfo() (or null).
    record: names to record even if they don't look like Python; skip: names never to record.
    Returns { services: [{ name, recorded, why, notes, command?, entrypoint?, workdir, hostRoot }], override }. */
export function planCompose(config, { runs, images = {}, record = [], skip = [], only = null, lines = true, tracer = TRACER, nodeRecorder = NODE_RECORDER, collector = null, hostGateway = false }) {
  const services = [], override = { services: {} };
  for (const [name, svc] of Object.entries(config.services || {})) {
    const image = svc.image || `${config.name}-${name}`;
    const info = images[image] || dockerfileInfo(svc);
    const plan = { name, recorded: false, notes: [], workdir: "", hostRoot: null };
    services.push(plan);
    // What runs: the compose entrypoint (which also drops the image's CMD), else the image's; then the command.
    const entry = svc.entrypoint !== undefined && svc.entrypoint !== null ? asList(svc.entrypoint) : (info ? info.entrypoint : []);
    const cmd = svc.command !== undefined && svc.command !== null ? asList(svc.command) : (svc.entrypoint != null ? [] : (info ? info.cmd : null));
    if (skip.includes(name) || (only && !only.includes(name))) { plan.why = "left out"; continue; }
    if (cmd === null && !entry.length) { plan.why = `no command in the compose file, and the image ${image} isn't here yet (built or pulled)`; continue; }
    // A Python entrypoint (["uvicorn"], ["python", "app.py"]) is part of the command; a script (docker-entrypoint.sh) stays and runs ours.
    const uv = entry.length ? splitUv([...entry, ...(cmd || [])]) : splitUv(cmd);
    const fold = looksPython(entry) || (!!uv && entry.length > 0);
    const program = uv ? uv.rest : fold ? [...entry, ...(cmd || [])] : (cmd || []);
    // Collector: { url, token }: where the recorder sends each recording (the Untangle server, reached from the
    // container as host.docker.internal); /untangled/runs is the store's inbox, for when it can't reach it.
    const sendTo = collector ? { UNTANGLE_COLLECTOR: collector.url, UNTANGLE_TOKEN: collector.token } : {};
    // Docker Desktop knows host.docker.internal; Docker on Linux, only when told (host-gateway: the host's address)
    const hosts = collector && hostGateway ? { extra_hosts: ["host.docker.internal:host-gateway"] } : {};
    if (!looksPython(program) && looksNode(program)) { // Node: its own command, with the Node recorder through NODE_OPTIONS
      const root = (svc.working_dir || (info && info.workdir) || "").replace(/\/+$/, "");
      if (!root || root === "/") { plan.why = "its working directory is / (set working_dir, so only your code is recorded)"; continue; }
      const hostRoot = hostPath(svc, root);
      Object.assign(plan, { recorded: true, workdir: root, hostRoot, notes: ["Node: recorded by the Node recorder"] });
      if (!hostRoot) plan.notes.push("its code isn't mounted from this folder: the debugger shows the same files here if it finds them, else what the recording kept");
      const own = svc.environment && svc.environment.NODE_OPTIONS;
      override.services[name] = {
        environment: { ...recorderEnv(), ...sendTo, NODE_OPTIONS: `${own ? own + " " : ""}--require /untangled/untangle-node.cjs`, UNTANGLE_SERVICE: name,
          UNTANGLE_ROOT: root, ...(hostRoot ? { UNTANGLE_HOST_ROOT: hostRoot } : {}), UNTANGLE_RUNS: "/untangled/runs", UNTANGLE_LINES: lines ? "1" : "" },
        volumes: [`${nodeRecorder}:/untangled/untangle-node.mjs:ro`, `${nodeRecorder.replace(/\.mjs$/, ".cjs")}:/untangled/untangle-node.cjs:ro`, `${ACORN}:/untangled/node_modules/acorn:ro`, `${runs}:/untangled/runs`],
        ...hosts,
      };
      continue;
    }
    if (!looksPython(program) && !record.includes(name)) { plan.why = program.length ? `${program[0]} isn't a Python program` : "no command"; continue; }
    let parsed;
    try { parsed = recorderArgs(program.map((t) => (/\s/.test(t) ? JSON.stringify(t) : t)).join(" ")); } catch (e) { plan.why = e.message; continue; }
    const workdir = (svc.working_dir || (info && info.workdir) || "").replace(/\/+$/, "");
    const script = parsed.args[0] !== "-m" ? parsed.args[0] : null;
    const root = workdir || (script && script.startsWith("/") ? path.posix.dirname(script) : "");
    if (!root || root === "/") { plan.why = "its working directory is / (set working_dir, so only your code is recorded)"; continue; }
    const hostRoot = hostPath(svc, root);
    Object.assign(plan, { recorded: true, workdir: root, hostRoot, notes: parsed.notes });
    if (!hostRoot) plan.notes.push("its code isn't mounted from this folder: the debugger shows the same files here if it finds them, else what the recording kept");
    const recArgs = ["/untangled/flowtrace.py", "--requests", ...(lines ? ["--lines"] : []), "--runs", "/untangled/runs", "--service", name, "--root", root,
      ...(hostRoot ? ["--host-root", hostRoot] : []), ...parsed.args];
    const python = PY.test(program[0]) && program[0].includes("/") ? program[0] : null; // an explicit interpreter (a venv's) is kept
    const command = uv ? [...uv.prefix, "python", ...recArgs] // uv run python: the project's environment, as uv would run it
      : python ? [python, ...recArgs]
      : ["sh", "-c", 'exec "$(command -v python || command -v python3)" "$@"', "untangled", ...recArgs];
    const env = { ...recorderEnv(), ...parsed.env, ...sendTo, PYTHONUNBUFFERED: "1" };
    override.services[name] = {
      ...(fold ? { entrypoint: [] } : {}),
      command,
      environment: env,
      volumes: [`${tracer}:/untangled/flowtrace.py:ro`, `${runs}:/untangled/runs`],
      ...hosts,
    };
    plan.command = command;
  }
  return { services, override };
}

/** Runs the project with the override. Returns { services: () => status list, stop: () => Promise }. */
export function startCompose(root, files, overrideFile, plan, { log = console.log } = {}) {
  const fileArgs = [...files, overrideFile].flatMap((f) => ["-f", f]);
  const child = spawn("docker", ["compose", ...fileArgs, "up"], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
  let states = {}, exited = null;
  child.on("exit", (code) => { exited = code ?? 1; });
  child.on("error", (e) => { exited = 1; log(e.message); });
  const refresh = () => {
    execFile("docker", ["compose", ...fileArgs, "ps", "--all", "--format", "json"], { cwd: root, encoding: "utf8" }, (err, out) => {
      if (err) return;
      const rows = out.trim().startsWith("[") ? JSON.parse(out) : out.trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      states = Object.fromEntries(rows.map((r) => [r.Service, { state: r.State, code: r.ExitCode }]));
    });
  };
  const timer = setInterval(refresh, 2000);
  timer.unref();
  child.on("exit", () => clearInterval(timer));
  const services = () => plan.services.map((s) => {
      const st = states[s.name] || {};
      const state = exited !== null ? "exited" : st.state === "running" ? "running" : st.state === "exited" ? "exited" : st.state === "dead" ? "failed" : "starting";
      return { name: s.name, state, code: st.state === "exited" ? st.code : null, recorded: s.recorded, run: s.recorded ? "recorded in its container" : s.why };
    });
  const stop = () => new Promise((resolve) => {
    if (exited !== null) return resolve();
    child.once("exit", resolve);
    try { child.kill("SIGINT"); } catch { resolve(); }
    setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 30000);
  });
  return { services, stop, child };
}
