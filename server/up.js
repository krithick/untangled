/* `untangled up`: start every service in a folder under the recorder, at once, and browse what they do.

   The services come from untangled.json in the folder:
     { "runs": "untangled-runs",
       "services": [ { "name": "orders", "dir": "orders", "run": "uvicorn app:app --port 8000",
                       "env": { "PAYMENTS_URL": "http://localhost:8001" }, "python": ".venv/bin/python" },
                     { "name": "gateway", "dir": "gateway", "run": "node server.js" } ] }
   A service that isn't Python (or has "record": false) is started as it is, without recording, so the others
   can still reach it.
   When there is none, detectServices looks for them (a Procfile, a main.py or app.py that starts a server, a
   FastAPI or Flask app...) and the result is written to untangled.json, to check and edit.

   Each service runs as `python bin/flowtrace.py --requests --runs <runs> --service <name> --root <folder> ...`
   with its folder as the working directory, so every request it handles is recorded (see bin/flowtrace.py).
   --root is the whole folder, so code shared between services is recorded too. No dependencies beyond Node. */
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TRACER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "flowtrace.py");
/* The Node recorder (bin/untangle-node.mjs), and what loads it into a Node service with NODE_OPTIONS=--require. */
export const NODE_RECORDER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "untangle-node.mjs");
export const NODE_LOADER = NODE_RECORDER.replace(/\.mjs$/, ".cjs");
const NODE_PROGRAMS = new Set(["node", "nodejs", "npm", "npx", "yarn", "pnpm", "nodemon", "ts-node", "tsx", "nest", "next"]);
/** Does this command start Node (node, npm start, npx, nodemon...)? Its first word, without a path or .cmd/.exe. */
export const looksNode = (tokens) => !!tokens && !!tokens.length && NODE_PROGRAMS.has(String(tokens[0]).split(/[\\/]/).pop().replace(/\.(cmd|exe|ps1)$/i, "").toLowerCase());
/** NODE_OPTIONS with the Node recorder added to what was there. */
export const withNodeRecorder = (existing, loader = NODE_LOADER) => `${existing ? existing + " " : ""}--require "${loader.replace(/\\/g, "/")}"`; // in quotes a backslash would escape
export const CONFIG = "untangled.json";
const SKIP = new Set(["node_modules", "venv", "env", "__pycache__", "site-packages", "dist", "build", "docs", "doc", "tests", "test",
  "untangled-runs", "migrations", "static", "templates", "scripts", "notebooks", "install"]);
// Files that usually start a service, best first. Other files only count if they clearly start a server.
const PREFERRED = ["main.py", "app.py", "server.py", "service.py", "api.py", "worker.py", "consumer.py", "run.py", "wsgi.py", "asgi.py"];
const MAIN = /if\s+__name__\s*==\s*['"]__main__['"]\s*:/;
const SERVES = /uvicorn\.run|\.run\(|serve_forever|wait_for_termination|run_forever|asyncio\.run|\.start\(\)|getmany|getone|\.poll\(|\.consume\(|make_server|HTTPServer/;
const ASGI_APP = /^(\w+)\s*(?::\s*\w+\s*)?=\s*(?:fastapi\.)?(FastAPI|Starlette)\(/m;
const FLASK_APP = /^(\w+)\s*=\s*(?:flask\.)?Flask\(/m;
const PY = /^(?:.*[\\/])?(?:python(?:\d+(?:\.\d+)*)?|py)(?:\.exe)?$/i;
const UWSGI = /^(?:.*[\\/])?uwsgi(?:\.exe)?$/i;
// Programs that aren't Python, so there is nothing to record (anything else is run as `python -m <name>`).
const NOT_PYTHON = new Set(["node", "npm", "npx", "yarn", "pnpm", "bun", "deno", "go", "java", "ruby", "rails", "bundle", "php", "dotnet",
  "cargo", "docker", "docker-compose", "make", "sh", "bash", "zsh", "nginx", "redis-server", "postgres", "mongod", "kafka-server-start", "envoy"]);

const readSmall = (f) => { try { return fs.statSync(f).size < 300_000 ? fs.readFileSync(f, "utf8") : ""; } catch { return ""; } };
const isDir = (f) => { try { return fs.statSync(f).isDirectory(); } catch { return false; } };

/** Splits a command line like a shell would for simple cases: quotes, and leading NAME=value assignments. */
export function splitCommand(cmd) {
  const tokens = [];
  let cur = "", quote = null, any = false;
  for (const ch of String(cmd || "")) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; }
    else if (ch === '"' || ch === "'") { quote = ch; any = true; }
    else if (/\s/.test(ch)) { if (cur || any) tokens.push(cur); cur = ""; any = false; }
    else cur += ch;
  }
  if (cur || any) tokens.push(cur);
  const env = {};
  while (tokens.length && /^[A-Za-z_]\w*=/.test(tokens[0])) { const t = tokens.shift(), i = t.indexOf("="); env[t.slice(0, i)] = t.slice(i + 1); }
  return { tokens, env };
}

/** One argument for a Windows command line, quoted when it has to be (spaces, cmd.exe's special characters), with
    quotes and the backslashes before them escaped as programs read them back. */
export function winQuote(arg) {
  if (arg !== "" && !/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** A service's "run" command → the recorder's arguments (script.py args, or -m module args), with notes about
    what was changed: --reload is dropped where the recorder doesn't follow the process it restarts. */
// Console scripts whose module has another name.
const MODULES = { "django-admin": "django", rq: "rq.cli" }; // commands whose module has another name
export function recorderArgs(run) {
  const { tokens, env } = splitCommand(run);
  const notes = [];
  if (!tokens.length) throw new Error("its \"run\" command is empty");
  let args;
  if (PY.test(tokens[0])) {
    let i = 1;
    while (i < tokens.length && tokens[i].startsWith("-") && tokens[i] !== "-m") i++; // python -u, -X dev...: not needed
    args = tokens.slice(i);
    if (!args.length) throw new Error(`"${run}" doesn't say what to run`);
  } else if (/\.py$/i.test(tokens[0])) args = tokens;
  else if (UWSGI.test(tokens[0])) args = tokens; // a server in C: flowtrace.py starts it with the recorder loaded in it
  else if (/^[A-Za-z_][\w.-]*$/.test(tokens[0]) && !NOT_PYTHON.has(tokens[0].toLowerCase())) args = ["-m", MODULES[tokens[0]] || tokens[0].replace(/-/g, "_"), ...tokens.slice(1)]; // uvicorn, gunicorn, flask, celery...
  else throw new Error(`"${tokens[0]}" isn't a Python program, so it can't be recorded`);
  // uvicorn and hypercorn start their workers, and the server their reloader restarts, with multiprocessing's spawn,
  // which the recorder follows; Flask's reloader (werkzeug's) and Django's runserver start it with the program's own
  // command line, which the recorder puts itself in (follow_reloaders); other servers' reloaders aren't followed
  const spawns = args[0] === "-m" && ["uvicorn", "hypercorn"].includes(args[1]);
  const before = args.length;
  if (!spawns && !(args[0] === "-m" && args[1] === "flask")) args = args.filter((a, j) => a !== "--reload" && !(args[j - 1] === "--reload-dir") && a !== "--reload-dir");
  if (args.length !== before) notes.push("--reload left out: it restarts the app in a new process, which isn't recorded");
  const w = args.findIndex((a) => a === "--workers" || a === "-w");
  // gunicorn's and uWSGI's workers are forked from a process the recorder is in, and uvicorn's and hypercorn's are
  // spawned with the recorder started in them, so all of them are recorded
  const followed = spawns || UWSGI.test(args[0]) || (args[0] === "-m" && args[1] === "gunicorn");
  if (w >= 0 && Number(args[w + 1]) > 1 && !followed) notes.push("several workers: each is a separate process, and only some may be recorded; use one while recording");
  return { args, env, notes };
}

/** The Python to use for a service: its "python", else a virtualenv in its folder or the main folder, else python3. */
export function findPython(root, dir, given) {
  if (given) return path.isAbsolute(given) || !/[\\/]/.test(given) ? given : path.resolve(root, given);
  const bin = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  for (const base of [dir, root]) for (const v of [".venv", "venv", "env"]) {
    const p = path.join(base, v, ...bin);
    if (fs.existsSync(p)) return p;
  }
  for (const [env, sub] of [["VIRTUAL_ENV", bin], ["CONDA_PREFIX", process.platform === "win32" ? ["python.exe"] : bin]]) { // the activated one
    const p = process.env[env] && path.join(process.env[env], ...sub);
    if (p && fs.existsSync(p)) return p;
  }
  return process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
}

/* A function that makes the app, instead of a variable that holds it: create_app() */
const FACTORY = /^def (create_app|make_app|get_app)\s*\(([^)]*)\)/m;
const factoryIn = (text) => { const m = FACTORY.exec(text); return m && m[2].split(",").every((p) => !p.trim() || /[=*]/.test(p)) ? m[1] : null; }; // called without arguments
const hasPython = (d) => { try { return fs.readdirSync(d).some((f) => f.endsWith(".py")); } catch { return false; } };
/** The folder a Python file has to be run from for its imports to be found, between its own and root: "from . import
    models" needs the one its package is in, "from common.db import connect" the one with common in it. */
function homeOf(root, dir, text, file = "") {
  let home = /^(__init__|celery)\.py$/.test(path.basename(file)) && dir !== root ? path.dirname(dir) : dir; // a package's own file; one that would hide the library
  const up = (d) => { if (d.length < home.length) home = d; };
  const dots = Math.max(0, ...[...text.matchAll(/^\s*from\s+(\.+)[\w.]*\s+import\b/gm)].map((m) => m[1].length));
  if (dots) { let d = dir; for (let i = 0; i < dots && d !== root; i++) d = path.dirname(d); up(d); }
  for (const m of text.matchAll(/^\s*(?:from\s+(\w+)[\w.]*\s+import\b|import\s+(\w+))/gm)) {
    const name = m[1] || m[2];
    for (let d = dir; ; d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, `${name}.py`)) || (isDir(path.join(d, name)) && hasPython(path.join(d, name)))) { up(d); break; }
      if (d === root || d === path.dirname(d)) break;
    }
  }
  return home;
}
/** What looks like a service in one folder: [{ run, why, dir }] (a Procfile may give several). dir: where to run it. */
function detectIn(dir, port, root = dir) {
  const procfile = path.join(dir, "Procfile");
  if (fs.existsSync(procfile)) {
    const procs = readSmall(procfile).split("\n").map((l) => l.match(/^([\w-]+)\s*:\s*(.+)$/)).filter(Boolean)
      .filter((m) => { try { recorderArgs(m[2]); return true; } catch { return false; } });
    if (procs.length) return procs.map((m) => ({ proc: m[1], run: m[2].trim(), why: "Procfile" }));
  }
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".py")); } catch { return []; }
  if (files.includes("manage.py") && /django/i.test(readSmall(path.join(dir, "manage.py")))) return [{ run: `python manage.py runserver ${port()}`, why: "Django project" }];
  const ordered = [...PREFERRED.filter((f) => files.includes(f)), ...files.filter((f) => !PREFERRED.includes(f)).sort()];
  for (const f of ordered) {
    const text = readSmall(path.join(dir, f));
    if (!MAIN.test(text) || !(PREFERRED.includes(f) || SERVES.test(text))) continue;
    const home = homeOf(root, dir, text);
    return [home === dir ? { run: `python ${f}`, why: `${f} starts it` } : { run: `python -m ${moduleOf(home, path.join(dir, f))}`, why: `${f} starts it`, dir: home }];
  }
  // An ASGI or Flask app without a __main__ block: in this folder, or a package one level down (app/main.py).
  const candidates = [...ordered.map((f) => [f]), ...fs.readdirSync(dir).filter((d) => !d.startsWith(".") && !SKIP.has(d) && isDir(path.join(dir, d)) && fs.existsSync(path.join(dir, d, "__init__.py")))
    .flatMap((d) => ["main.py", "app.py", "api.py", "server.py", "__init__.py"].filter((f) => fs.existsSync(path.join(dir, d, f))).map((f) => [d, f]))];
  for (const parts of candidates) {
    const file = path.join(dir, ...parts), text = readSmall(file), home = homeOf(root, path.dirname(file), text, file), from = home.length < dir.length ? home : dir;
    const at = { dir: from, port: true }, mod = moduleOf(from, file), where = parts.join("/"), make = factoryIn(text);
    let m = ASGI_APP.exec(text);
    if (m) return [{ run: `uvicorn ${mod}:${m[1]} --port ${port()}`, why: `${m[2]} app in ${where}`, ...at }];
    m = FLASK_APP.exec(text);
    if (m) return [{ run: `flask --app ${mod}:${m[1]} run --port ${port()}`, why: `Flask app in ${where}`, ...at }];
    if (make && /\bFlask\(/.test(text)) return [{ run: `flask --app ${mod}:${make} run --port ${port()}`, why: `Flask app made by ${make}() in ${where}`, ...at }];
    if (make && /\b(FastAPI|Starlette)\(/.test(text)) return [{ run: `uvicorn ${mod}:${make} --factory --port ${port()}`, why: `app made by ${make}() in ${where}`, ...at }];
  }
  return detectNode(dir, root);
}
const moduleOf = (home, file) => path.relative(home, file).split(path.sep).join(".").replace(/\.py$/, "").replace(/\.__init__$/, "");

/* Celery's workers: a file that makes a Celery app. The one to start it with is the one with the tasks, when that's
   another file and the app isn't told where they are. */
const CELERY_APP = /^(\w+)\s*(?::\s*\w+\s*)?=\s*(?:celery\.)?Celery\(/m;
function detectCelery(root) {
  const files = [];
  const go = (dir, depth) => {
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (e.isFile() && e.name.endsWith(".py") && files.length < 400) files.push(path.join(dir, e.name));
      else if (e.isDirectory() && depth < 3 && !e.name.startsWith(".") && !SKIP.has(e.name)) go(path.join(dir, e.name), depth + 1);
    }
  };
  go(root, 0);
  const text = new Map(files.map((f) => [f, readSmall(f)])), out = [];
  for (const [f, t] of text) {
    const m = CELERY_APP.exec(t);
    if (!m) continue;
    let start = f, home = homeOf(root, path.dirname(f), t, f);
    if (!/\binclude\s*=|autodiscover_tasks|\bimports\s*=/.test(t) && !new RegExp(`@(${m[1]}\\.task|shared_task)\\b`).test(t)) {
      const name = path.basename(f, ".py"), users = [...text].filter(([o, x]) => o !== f && new RegExp(`^\\s*(from\\s+[\\w.]*\\b${name}\\s+import|import\\s+[\\w.]*\\b${name}\\b|from\\s+\\.\\s+import\\s+.*\\b${name}\\b)`, "m").test(x) && /@(\w+\.task|shared_task)\b/.test(x));
      if (users.length === 1) { start = users[0][0]; const h = homeOf(root, path.dirname(start), users[0][1]); if (h.length < home.length) home = h; }
    }
    out.push({ dir: home, file: f, run: `celery -A ${moduleOf(home, start)} worker --loglevel=info${process.platform === "win32" ? " --pool=solo" : ""}`, why: `Celery app in ${path.relative(root, f).split(path.sep).join("/")}` });
  }
  return out;
}

/* A Node service: package.json's start script, else a file that starts a server. A frontend's dev server (Vite,
   webpack, Create React App, Angular, Parcel) isn't one: recording it would mostly record files being served. */
const FRONTEND_DEV = /\b(vite|react-scripts|webpack(-dev-server)?|ng serve|parcel|astro dev|nuxt dev|svelte-kit dev)\b/;
const NODE_SERVES = /\b(createServer|\.listen\s*\(|fastify\s*\(|new Koa\b|NestFactory\.create)/;
function detectNode(dir, root = dir) {
  let pkg = null;
  try { pkg = JSON.parse(readSmall(path.join(dir, "package.json")) || "null"); } catch { /* not JSON */ }
  const start = pkg && pkg.scripts && typeof pkg.scripts.start === "string" ? pkg.scripts.start : null;
  if (start && !FRONTEND_DEV.test(start)) return [{ run: "npm start", why: "package.json start script" }];
  if (start) return [];
  for (const f of ["server.js", "server.mjs", "app.js", "app.mjs", "index.js", "index.mjs", "main.js", "main.mjs"]) {
    if (fs.existsSync(path.join(dir, f)) && NODE_SERVES.test(readSmall(path.join(dir, f)))) {
      const whole = !pkg && dir !== root && fs.existsSync(path.join(root, "package.json")); // a part of the project above, run from there
      return [{ run: `node ${whole ? path.relative(root, path.join(dir, f)).split(path.sep).join("/") : f}`, why: `${f} starts a server`, ...(whole ? { dir: root } : {}) }];
    }
  }
  return [];
}

/** Looks for services in root's folders (or root itself, for a single app). Ports it has to pick start at 8000. */
export function detectServices(root) {
  let next = 8000;
  const port = () => next++, rel = (d) => path.relative(root, d).split(path.sep).join("/") || ".";
  const found = [];
  const dirs = fs.readdirSync(root).filter((d) => !d.startsWith(".") && !SKIP.has(d) && isDir(path.join(root, d))).sort();
  for (const d of dirs) {
    const hits = detectIn(path.join(root, d), port, root);
    for (const h of hits) found.push({ name: hits.length > 1 ? `${d}-${h.proc}` : d, dir: h.dir ? rel(h.dir) : d, run: h.run, why: h.why, pickedPort: !!h.port });
  }
  if (!found.length) for (const h of detectIn(root, port)) found.push({ name: h.proc || path.basename(root), dir: ".", run: h.run, why: h.why, pickedPort: !!h.port });
  if (found.length === 1 && found[0].dir === "." && /^(app|src|server|backend)$/.test(found[0].name)) found[0].name = path.basename(root); // the project itself, whose code is in app/
  if (!found.some((s) => /\bcelery\b/.test(s.run))) for (const c of detectCelery(root)) {
    const taken = new Set(found.map((s) => s.name)), folder = path.relative(root, path.dirname(c.file)).split(path.sep)[0];
    let name = [folder, "worker", `${folder || path.basename(root)}-worker`].find((n) => n && !taken.has(n)) || "worker";
    for (let n = 2; taken.has(name); n++) name = `worker-${n}`;
    found.push({ name, dir: rel(c.dir), run: c.run, why: c.why, pickedPort: false });
  }
  return found;
}

/** untangled.json, checked, or null when there isn't one. */
export function readConfig(root) {
  const file = path.join(root, CONFIG);
  if (!fs.existsSync(file)) return null;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { throw new Error(`${CONFIG} isn't valid JSON: ${e.message}`); }
  if (cfg && cfg.compose && cfg.services === undefined) cfg.services = []; // a Compose project: the services come from its compose file
  if (!cfg || !Array.isArray(cfg.services)) throw new Error(`${CONFIG} needs a "services" list, like: { "services": [ { "name": "api", "dir": "api", "run": "python app.py" } ] }`);
  const names = new Set();
  for (const [i, s] of cfg.services.entries()) {
    if (!s || typeof s.run !== "string") throw new Error(`${CONFIG}: service ${i + 1} needs a "run" command`);
    s.name = String(s.name || s.dir || `service-${i + 1}`);
    s.dir = String(s.dir || ".");
    if (names.has(s.name)) throw new Error(`${CONFIG}: two services are named "${s.name}"`);
    names.add(s.name);
    const full = path.resolve(root, s.dir);
    if (!isDir(full)) throw new Error(`${CONFIG}: the folder "${s.dir}" of service "${s.name}" doesn't exist`);
  }
  return cfg;
}

export function writeConfig(root, services) {
  const cfg = { services: services.map(({ name, dir, run }) => ({ name, dir, run })) };
  fs.writeFileSync(path.join(root, CONFIG), JSON.stringify(cfg, null, 2) + "\n");
  return cfg;
}

const COLORS = [36, 35, 33, 32, 34, 91, 96, 95, 93, 92];

/** One service's line in `untangled up --dry-run`: how startServices would start it, and whether it's recorded. */
export function describeService(root, s) {
  const asIs = (why) => `${s.name}: in ${s.dir}, ${s.run}\n  note: ${why}`;
  if (s.record === false) return asIs('not recorded ("record": false): started as it is');
  let r;
  try { r = recorderArgs(s.run); } catch (e) {
    if (!/isn't a Python program/.test(e.message)) return `${s.name}: can't be started: ${e.message}`;
    return asIs(looksNode(splitCommand(s.run).tokens) ? "Node: recorded by the Node recorder" : "not recorded: started as it is");
  }
  return `${s.name}: in ${s.dir}, ${findPython(root, path.resolve(root, s.dir), s.python)} flowtrace.py ${r.args.join(" ")}${r.notes.map((n) => `\n  note: ${n}`).join("")}`;
}

/** For a service's output, a line at a time: where Node shows the line an error came from ("/app/server.js:12", then the
    line itself), what the recorder has written into it is left out: the line as it is in the file, without the ^^^ under it. */
export function asInFile() {
  let at = null, skip = false;
  return (line) => {
    if (skip && /^\s*\^+\s*$/.test(line)) { skip = false; return null; }
    skip = false;
    const place = /^(file:\/\/\S+|(?:\/|[A-Za-z]:\\).+):(\d+)$/.exec(line);
    if (at && line.includes("__untangle")) {
      const [, file, n] = at;
      at = null;
      skip = true;
      try { return fs.readFileSync(file.startsWith("file:") ? fileURLToPath(file) : file, "utf8").split(/\r\n|\r|\n/)[n - 1] ?? line; } catch { return line; }
    }
    at = place;
    return line;
  };
}

/** Starts the services. Returns { services: () => status list, stop: () => Promise }. log(line) prints. */
export function startServices(root, cfg, { runs, only, lines: recordLines = true, env: recorderEnv = {}, log = console.log } = {}) {
  const width = Math.max(...cfg.services.map((s) => s.name.length)), windows = process.platform === "win32";
  let stopping = false;
  const color = process.stdout.isTTY && !process.env.NO_COLOR;
  const state = [];
  cfg.services.forEach((s, i) => {
    if (only && !only.includes(s.name)) return;
    const dir = path.resolve(root, s.dir);
    const st = { name: s.name, dir: s.dir, run: s.run, state: "starting", code: null, notes: [], startedAt: Date.now() };
    state.push(st);
    const tag = (color ? `\x1b[${COLORS[i % COLORS.length]}m` : "") + s.name.padEnd(width) + (color ? "\x1b[0m" : "") + " | ";
    let parsed = null, child, python;
    if (s.record !== false) {
      try { parsed = recorderArgs(s.run); } catch (e) {
        if (!/isn't a Python program/.test(e.message)) { st.state = "failed"; st.error = `Can't start ${s.name}: ${e.message}`; log(tag + st.error); return; }
      }
    }
    if (parsed) {
      st.notes = parsed.notes;
      python = findPython(root, dir, s.python);
      child = spawn(python, [TRACER, "--requests", ...(recordLines ? ["--lines"] : []), "--runs", runs, "--service", s.name, "--root", root, ...parsed.args],
        { cwd: dir, env: { ...process.env, ...parsed.env, ...(s.env || {}), ...recorderEnv, PYTHONUNBUFFERED: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: !windows });
    } else { // not Python (a Node gateway, a database...), or "record": false: started as it is, so the others can reach it
      const { tokens, env } = splitCommand(s.run);
      python = tokens[0];
      const base = { ...process.env, ...env, ...(s.env || {}) };
      let runEnv = base;
      if (s.record !== false && looksNode(tokens)) { // Node: recorded by the Node recorder, loaded through NODE_OPTIONS
        st.recorded = true;
        st.notes = ["Node: recorded by the Node recorder"];
        runEnv = { ...base, ...recorderEnv, NODE_OPTIONS: withNodeRecorder(base.NODE_OPTIONS), UNTANGLE_SERVICE: s.name, UNTANGLE_ROOT: root, UNTANGLE_RUNS: runs, UNTANGLE_LINES: recordLines ? "1" : "" };
      } else {
        st.recorded = false;
        st.notes = ["not recorded: started as it is"];
      }
      const opts = { cwd: dir, env: runEnv, stdio: ["ignore", "pipe", "pipe"], detached: !windows };
      // On Windows through cmd.exe (npm, yarn and the like are .cmd files), as one command line: given separately,
      // the arguments would reach it unquoted, and a path with a space in it ("C:\Program Files\...") would break
      child = process.platform === "win32" ? spawn(tokens.map(winQuote).join(" "), [], { ...opts, shell: true }) : spawn(tokens[0], tokens.slice(1), opts);
    }
    for (const n of st.notes) log(tag + "note: " + n);
    st.child = child;
    const lines = (stream) => { let buf = ""; const clean = asInFile(); stream.on("data", (d) => { buf += d; let j; while ((j = buf.indexOf("\n")) >= 0) { const l = clean(buf.slice(0, j).replace(/\r$/, "")); if (l !== null) log(tag + l); buf = buf.slice(j + 1); } }); stream.on("end", () => buf && log(tag + buf)); };
    lines(child.stdout); lines(child.stderr);
    child.on("spawn", () => { st.state = "running"; st.pid = child.pid; });
    child.on("error", (e) => { st.state = "failed"; st.error = e.code === "ENOENT" ? `Couldn't find ${python}.${parsed ? ` Set "python" for this service in ${CONFIG}.` : ""}` : e.message; log(tag + st.error); });
    child.on("exit", (code, signal) => {
      if (st.state !== "failed") st.state = "exited";
      st.code = code ?? signal;
      if (stopping) log(`${tag}stopped`);
      else log(`${tag}ended by itself (${signal || `exit code ${code}`}): it isn't running or recorded any more${code ? ". Its last lines above say why" : ""}`);
    });
  });
  const services = () => state.map(({ child, ...s }) => s);
  // Each service is started as the leader of a process group of its own (not on Windows), so what it starts in turn
  // (npm: a shell, which starts node) is told to stop as well, once each, whether or not this has a terminal
  const tell = (st, signal) => { try { if (windows) st.child.kill(signal); else process.kill(-st.child.pid, signal); return true; } catch { return false; } };
  async function stop() {
    stopping = true;
    const mine = state.filter((s) => s.child && s.child.pid);
    if (windows) for (const s of mine) if (s.recorded !== undefined && s.child.exitCode === null) spawnSync("taskkill", ["/pid", String(s.child.pid), "/t", "/f"], { stdio: "ignore" }); // started through cmd.exe
    for (const s of mine) tell(s, "SIGINT");
    const running = () => mine.filter((s) => (windows ? s.child.exitCode === null && s.child.signalCode === null : tell(s, 0)));
    for (let waited = 0; running().length && waited < 10000; waited += 50) await new Promise((r) => setTimeout(r, 50));
    for (const s of running()) tell(s, "SIGKILL");
    for (let waited = 0; running().length && waited < 2000; waited += 50) await new Promise((r) => setTimeout(r, 50)); // so their ports are free by the time this ends
  }
  process.once("exit", () => { if (!stopping) for (const s of state) if (s.child && s.child.pid) tell(s, "SIGTERM"); }); // ended some other way
  return { services, stop };
}
