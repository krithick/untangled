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
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const TRACER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "flowtrace.py");
export const CONFIG = "untangled.json";
const SKIP = new Set(["node_modules", "venv", "env", "__pycache__", "site-packages", "dist", "build", "docs", "doc", "tests", "test",
  "untangled-runs", "migrations", "static", "templates", "scripts", "notebooks"]);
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
    what was changed: --reload is dropped (it restarts in a new process the recorder doesn't follow). */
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
  // which the recorder follows; other reloaders (Flask's) start a plain new process, which isn't recorded
  const spawns = args[0] === "-m" && ["uvicorn", "hypercorn"].includes(args[1]);
  const before = args.length;
  if (!spawns) args = args.filter((a, j) => a !== "--reload" && !(args[j - 1] === "--reload-dir") && a !== "--reload-dir");
  if (args.length !== before) notes.push("--reload left out: it restarts the app in a new process, which isn't recorded");
  const script = args[0] === "-m" ? null : args[0];
  if (script && /(^|[\\/])manage\.py$/.test(script) && args.includes("runserver") && !args.includes("--noreload")) {
    args.push("--noreload");
    notes.push("--noreload added: Django's reloader runs the server in a new process, which isn't recorded");
  }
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

/** What looks like a service in one folder: [{ run, why }] (a Procfile may give several). */
function detectIn(dir, port) {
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
    if (MAIN.test(text) && (PREFERRED.includes(f) || SERVES.test(text))) return [{ run: `python ${f}`, why: `${f} starts it` }];
  }
  // An ASGI or Flask app without a __main__ block: in this folder, or a package one level down (app/main.py).
  const candidates = [...ordered.map((f) => [f]), ...fs.readdirSync(dir).filter((d) => !d.startsWith(".") && !SKIP.has(d) && isDir(path.join(dir, d)) && fs.existsSync(path.join(dir, d, "__init__.py")))
    .flatMap((d) => ["main.py", "app.py", "api.py", "server.py"].filter((f) => fs.existsSync(path.join(dir, d, f))).map((f) => [d, f]))];
  for (const parts of candidates) {
    const text = readSmall(path.join(dir, ...parts)), mod = parts.join(".").replace(/\.py$/, "");
    let m = ASGI_APP.exec(text);
    if (m) return [{ run: `uvicorn ${mod}:${m[1]} --port ${port()}`, why: `${m[2]} app in ${parts.join("/")}`, port: true }];
    m = FLASK_APP.exec(text);
    if (m) return [{ run: `flask --app ${mod}:${m[1]} run --port ${port()}`, why: `Flask app in ${parts.join("/")}`, port: true }];
  }
  return [];
}

/** Looks for services in root's folders (or root itself, for a single app). Ports it has to pick start at 8000. */
export function detectServices(root) {
  let next = 8000;
  const port = () => next++;
  const found = [];
  const dirs = fs.readdirSync(root).filter((d) => !d.startsWith(".") && !SKIP.has(d) && isDir(path.join(root, d))).sort();
  for (const d of dirs) {
    const hits = detectIn(path.join(root, d), port);
    for (const h of hits) found.push({ name: hits.length > 1 ? `${d}-${h.proc}` : d, dir: d, run: h.run, why: h.why, pickedPort: !!h.port });
  }
  if (!found.length) for (const h of detectIn(root, port)) found.push({ name: h.proc || path.basename(root), dir: ".", run: h.run, why: h.why, pickedPort: !!h.port });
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

export function writeConfig(root, services, runs = "untangled-runs") {
  const cfg = { runs, services: services.map(({ name, dir, run }) => ({ name, dir, run })) };
  fs.writeFileSync(path.join(root, CONFIG), JSON.stringify(cfg, null, 2) + "\n");
  return cfg;
}

const COLORS = [36, 35, 33, 32, 34, 91, 96, 95, 93, 92];

/** Starts the services. Returns { services: () => status list, stop: () => Promise }. log(line) prints. */
export function startServices(root, cfg, { runs, only, lines: recordLines = true, log = console.log } = {}) {
  const width = Math.max(...cfg.services.map((s) => s.name.length));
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
        { cwd: dir, env: { ...process.env, ...parsed.env, ...(s.env || {}), PYTHONUNBUFFERED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    } else { // not Python (a Node gateway, a database...), or "record": false: started as it is, so the others can reach it
      const { tokens, env } = splitCommand(s.run);
      python = tokens[0];
      st.recorded = false;
      st.notes = ["not recorded: started as it is"];
      const opts = { cwd: dir, env: { ...process.env, ...env, ...(s.env || {}) }, stdio: ["ignore", "pipe", "pipe"] };
      // On Windows through cmd.exe (npm, yarn and the like are .cmd files), as one command line: given separately,
      // the arguments would reach it unquoted, and a path with a space in it ("C:\Program Files\...") would break
      child = process.platform === "win32" ? spawn(tokens.map(winQuote).join(" "), [], { ...opts, shell: true }) : spawn(tokens[0], tokens.slice(1), opts);
    }
    for (const n of st.notes) log(tag + "note: " + n);
    st.child = child;
    const lines = (stream) => { let buf = ""; stream.on("data", (d) => { buf += d; let j; while ((j = buf.indexOf("\n")) >= 0) { log(tag + buf.slice(0, j).replace(/\r$/, "")); buf = buf.slice(j + 1); } }); stream.on("end", () => buf && log(tag + buf)); };
    lines(child.stdout); lines(child.stderr);
    child.on("spawn", () => { st.state = "running"; st.pid = child.pid; });
    child.on("error", (e) => { st.state = "failed"; st.error = e.code === "ENOENT" ? `Couldn't find ${python}.${parsed ? ` Set "python" for this service in ${CONFIG}.` : ""}` : e.message; log(tag + st.error); });
    child.on("exit", (code, signal) => { if (st.state !== "failed") st.state = "exited"; st.code = code ?? signal; });
  });
  const services = () => state.map(({ child, ...s }) => s);
  async function stop() {
    const alive = state.filter((s) => s.child && s.child.exitCode === null && s.child.signalCode === null);
    const exited = alive.map((s) => new Promise((r) => s.child.once("exit", r)));
    for (const s of alive) { try { s.child.kill("SIGINT"); } catch { /* gone */ } }
    const timer = setTimeout(() => alive.forEach((s) => { try { s.child.kill("SIGKILL"); } catch { /* gone */ } }), 10000);
    await Promise.all(exited);
    clearTimeout(timer);
  }
  return { services, stop };
}
