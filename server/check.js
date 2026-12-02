/* `untangled check`: finds diagrams that are broken or out of date with the files they describe.
   Built for CI (see action.yml) and for running before a commit. No dependencies beyond Node itself.

   What it checks, for every .mmd/.mermaid file and every ```mermaid block in a Markdown file:
     1. The diagram starts with a Mermaid diagram type and isn't empty.
     2. Watched files.  A diagram can say which files it describes:
            %% watches: src/payments/**, api/openapi.yaml
        If any of them changed (compared with the Git base: the pull request's target branch, or --base)
        and the diagram did not, that's reported. Any edit to the diagram counts, for example updating a line
        like "%% reviewed: 2026-12-02" after checking that it is still right.
     3. Schema.  An ER diagram can name the schema it documents:
            %% schema: db/migrations/*.sql          (SQL: CREATE / ALTER / DROP TABLE, applied in file order)
            %% schema: prisma/schema.prisma          (Prisma models)
        Tables and columns are compared both ways, and each difference is reported by name.
        Names are matched ignoring case, underscores and a plural "s" (ORDER matches orders).
        %% schema-ignore: audit_log, sessions     leaves tables out of the comparison.
   Paths in these lines are relative to the folder being checked (normally the repository root).

   Output is plain text, or GitHub annotations (on the pull request's lines) when run in GitHub Actions.
   The exit code is 1 when there are problems, unless --warn-only. */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { findMermaidBlocks } from "./markdown.js";

const DIAGRAM = /\.(mmd|mermaid)$/i, MD = /\.(md|markdown)$/i;
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "target", "vendor", "coverage"]);
const TYPES = new Set(("flowchart graph sequenceDiagram classDiagram classDiagram-v2 stateDiagram stateDiagram-v2 erDiagram journey gantt pie " +
  "quadrantChart requirementDiagram gitGraph C4Context C4Container C4Component C4Dynamic C4Deployment mindmap timeline zenuml " +
  "sankey sankey-beta xychart xychart-beta block block-beta packet packet-beta kanban architecture architecture-beta radar-beta treemap treemap-beta").split(" "));
/* Bookkeeping tables of migration tools: never expected in a diagram. */
const ALWAYS_IGNORED = new Set(["schemamigrations", "_prismamigrations", "prismamigrations", "knexmigrations", "knexmigrationslock",
  "flywayschemahistory", "databasechangelog", "databasechangeloglock", "arinternalmetadata", "migrations"].map((s) => s.replace(/[^a-z0-9]/g, "")));

/* ---------- files and diagrams ---------- */

/** Every file under root (relative paths with "/"), skipping hidden folders and build output. */
export function listFiles(root, max = 20000) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 12 || out.length >= max) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full, depth + 1); }
      else if (e.isFile()) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(root, 0);
  return out.sort();
}

/** The diagrams in a list of files: { file, block (null for a whole file), source, firstLine (1-based line of
    the diagram's first line in the file) }. */
export function collectDiagrams(root, files) {
  const out = [];
  for (const file of files) {
    if (!DIAGRAM.test(file) && !MD.test(file)) continue;
    let text;
    try { if (fs.statSync(path.join(root, file)).size > 2_000_000) continue; text = fs.readFileSync(path.join(root, file), "utf8"); } catch { continue; }
    if (DIAGRAM.test(file)) out.push({ file, block: null, source: text.replace(/\r\n/g, "\n"), firstLine: 1 });
    else if (/mermaid/i.test(text)) for (const b of findMermaidBlocks(text)) out.push({ file, block: b.index, source: b.source, firstLine: b.start + 1 });
  }
  return out;
}

/** The first word of the diagram (its type), skipping comments, directives and front matter. */
export function diagramType(source) {
  const text = String(source).replace(/^\s*---\n[\s\S]*?\n---[ \t]*\n/, "");
  for (const raw of text.split("\n")) {
    const t = raw.trim();
    if (!t || t.startsWith("%%")) continue;
    return t.split(/\s+/)[0];
  }
  return "";
}

/** "%% watches: a, b" style lines: { name: [{ values, line (0-based in source) }] } */
export function directives(source) {
  const out = {};
  String(source).split("\n").forEach((l, i) => {
    const m = l.match(/^\s*%%\s*(watches|schema|schema-ignore)\s*:\s*(.+)$/i);
    if (m) (out[m[1].toLowerCase()] ||= []).push({ values: m[2].split(",").map((s) => s.trim()).filter(Boolean), line: i });
  });
  return out;
}

/** A glob ("src/**", "db/*.sql", "a?.txt") as a regular expression for "/"-separated relative paths. */
export function globToRegExp(glob) {
  let re = "";
  const g = glob.replace(/^\.\//, "");
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") { i++; if (g[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*"; } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/* ---------- Git ---------- */

function git(root, args) {
  try { return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).replace(/\n$/, ""); }
  catch { return null; }
}
/** What changed since the base: { base, files: Set of paths relative to root, show(path) → text at the base or null }.
    Returns null outside a Git repository or when no base can be found. */
export function gitChanges(root, base) {
  if (git(root, ["rev-parse", "--is-inside-work-tree"]) !== "true") return null;
  const candidates = base ? [base] : [process.env.GITHUB_BASE_REF && `origin/${process.env.GITHUB_BASE_REF}`, "origin/main", "main", "origin/master", "master"].filter(Boolean);
  const ref = candidates.find((r) => git(root, ["rev-parse", "--verify", "--quiet", `${r}^{commit}`]));
  if (!ref) return null;
  // Compare with where this branch left the base (base...HEAD), so changes made on the base since don't count.
  // A shallow clone may not reach that point; then compare with the base itself.
  const from = git(root, ["merge-base", ref, "HEAD"]) || ref;
  const files = new Set();
  for (const out of [git(root, ["diff", "--name-only", "--relative", from]), git(root, ["ls-files", "--others", "--exclude-standard"])]) {
    if (out) out.split("\n").filter(Boolean).forEach((f) => files.add(f));
  }
  const prefix = git(root, ["rev-parse", "--show-prefix"]) || "";
  return { base: ref, files, prefix, show: (rel) => git(root, ["show", `${from}:${prefix}${rel}`]) };
}

/** Did this diagram change since the base? For a Markdown diagram, only its own block counts. */
function diagramChanged(d, changes) {
  if (!changes.files.has(d.file)) return false;
  if (d.block === null) return true;
  const before = changes.show(d.file);
  if (before === null) return true; // a new file
  const now = d.source.replace(/\s+$/, "");
  return !findMermaidBlocks(before).some((b) => b.source.replace(/\s+$/, "") === now);
}

/* ---------- schemas ---------- */

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
/** Table names compare without a plural ending: orders → order, categories → category. */
const tableKey = (s) => { const n = norm(s); return n.endsWith("ies") ? n.slice(0, -3) + "y" : n.endsWith("s") && !n.endsWith("ss") ? n.slice(0, -1) : n; };
const unquote = (s) => String(s).replace(/^[`"[]|[`"\]]$/g, "").split(".").pop().replace(/^[`"[]|[`"\]]$/g, "");

/** Splits on commas that aren't inside parentheses. */
function topLevelSplit(s) {
  const out = []; let depth = 0, cur = "";
  for (const c of s) {
    if (c === "(") depth++; else if (c === ")") depth--;
    if (c === "," && depth === 0) { out.push(cur); cur = ""; } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** Applies SQL DDL to tables (Map of tableKey → { name, cols: Map of norm → name }). Handles CREATE TABLE,
    ALTER TABLE ADD/DROP/RENAME COLUMN, ALTER TABLE RENAME TO and DROP TABLE; everything else is ignored. */
export function applySql(text, tables = new Map()) {
  const sql = String(text).replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
  for (const stmt of sql.split(";")) {
    let m = stmt.match(/^\s*create\s+(?:or\s+replace\s+)?(?:(?:global\s+|local\s+)?(?:temporary|temp)\s+|unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?([^\s(]+)\s*\(([\s\S]*)\)/i);
    if (m) {
      const name = unquote(m[1]), cols = new Map();
      for (const def of topLevelSplit(m[2])) {
        if (/^(constraint|primary|foreign|unique|check|key|index|exclude|like|fulltext|spatial)\b/i.test(def)) continue;
        const col = unquote(def.split(/\s+/)[0]);
        if (col) cols.set(norm(col), col);
      }
      tables.set(tableKey(name), { name, cols });
      continue;
    }
    m = stmt.match(/^\s*alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(\S+)\s+([\s\S]+)$/i);
    if (m) {
      const key = tableKey(unquote(m[1])), t = tables.get(key);
      for (const action of topLevelSplit(m[2])) {
        let a;
        if ((a = action.match(/^rename\s+to\s+(\S+)/i)) && t) { tables.delete(key); t.name = unquote(a[1]); tables.set(tableKey(t.name), t); }
        else if (!t) continue;
        else if ((a = action.match(/^rename\s+column\s+(\S+)\s+to\s+(\S+)/i))) { t.cols.delete(norm(unquote(a[1]))); t.cols.set(norm(unquote(a[2])), unquote(a[2])); }
        else if ((a = action.match(/^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?(\S+)/i)) && !/^(constraint|primary|foreign|unique|check|index|key)$/i.test(a[1])) t.cols.set(norm(unquote(a[1])), unquote(a[1]));
        else if ((a = action.match(/^drop\s+(?:column\s+)?(?:if\s+exists\s+)?([^\s,]+)/i)) && !/^(constraint|index|key|primary|foreign|default|not)$/i.test(a[1])) t.cols.delete(norm(unquote(a[1])));
      }
      continue;
    }
    m = stmt.match(/^\s*drop\s+table\s+(?:if\s+exists\s+)?([\s\S]+?)(?:\s+(?:cascade|restrict))?\s*$/i);
    if (m) for (const n of m[1].split(",")) tables.delete(tableKey(unquote(n.trim())));
  }
  return tables;
}

/** Prisma models as tables. Relation fields (whose type is another model) aren't columns; @map and @@map rename. */
export function applyPrisma(text, tables = new Map()) {
  const src = String(text).replace(/\/\/[^\n]*/g, "");
  const models = [...src.matchAll(/\bmodel\s+(\w+)\s*\{([\s\S]*?)\n\s*\}/g)];
  const modelNames = new Set(models.map((m) => m[1]));
  for (const [, model, body] of models) {
    let name = model;
    const cols = new Map();
    for (const raw of body.split("\n")) {
      const l = raw.trim();
      const map = l.match(/^@@map\(\s*"([^"]+)"\s*\)/);
      if (map) { name = map[1]; continue; }
      if (!l || l.startsWith("@@")) continue;
      const f = l.match(/^(\w+)\s+(\w+)(\[\])?\??/);
      if (!f || modelNames.has(f[2]) || f[3]) continue; // relation field or list
      const col = (l.match(/@map\(\s*"([^"]+)"\s*\)/) || [])[1] || f[1];
      cols.set(norm(col), col);
    }
    tables.set(tableKey(name), { name, cols });
  }
  return tables;
}

/** The tables and columns an ER diagram shows: Map of tableKey → { name, cols: Map, line (0-based) }. */
export function erTables(source) {
  const tables = new Map();
  const lines = String(source).split("\n");
  const ensure = (name, line) => { const k = tableKey(name); if (!tables.has(k)) tables.set(k, { name, cols: new Map(), line }); return tables.get(k); };
  let cur = null;
  lines.forEach((raw, i) => {
    const t = raw.trim();
    if (!t || t.startsWith("%%")) return;
    if (cur) {
      if (t === "}") { cur = null; return; }
      const a = t.match(/^\S+\s+([^\s"]+)/);
      if (a) cur.cols.set(norm(a[1]), a[1]);
      return;
    }
    let m = t.match(/^"?([\w-]+)"?(?:\s*\[[^\]]*\])?\s*\{\s*(\})?$/);
    if (m) { const e = ensure(m[1], i); e.line = i; if (!m[2]) cur = e; return; } // point at the table's own block
    m = t.match(/^"?([\w-]+)"?\s+[|}o][|o]?(?:--|\.\.)[|o{][|{]?\s+"?([\w-]+)"?/);
    if (m) { ensure(m[1], i); ensure(m[2], i); }
  });
  return tables;
}

/** Differences between an ER diagram and a schema, as messages with the line they belong to. */
export function compareSchema(diagram, schema, { ignore = new Set(), source = "the schema" } = {}) {
  const issues = [];
  for (const [k, t] of schema) {
    if (ignore.has(k) || ALWAYS_IGNORED.has(norm(t.name))) continue;
    const d = diagram.get(k);
    if (!d) { issues.push({ line: null, message: `Table ${t.name} is in ${source} but not in this diagram.` }); continue; }
    if (!d.cols.size) continue; // the diagram shows this table without columns: nothing to compare
    for (const [c, col] of t.cols) if (!d.cols.has(c)) issues.push({ line: d.line, message: `Column ${t.name}.${col} is in ${source} but missing from ${d.name}.` });
    for (const [c, col] of d.cols) if (!t.cols.has(c)) issues.push({ line: d.line, message: `${d.name}.${col} is in this diagram but not in ${source}.` });
  }
  for (const [k, d] of diagram) if (!schema.has(k) && !ignore.has(k)) issues.push({ line: d.line, message: `${d.name} is in this diagram but there's no such table in ${source}.` });
  return issues;
}

/* ---------- the check ---------- */

/** Runs every check on root. Returns { diagrams, problems: [{ file, line, message, kind }], notes: [] }. */
export function check(root, { base } = {}) {
  const files = listFiles(root);
  const diagrams = collectDiagrams(root, files);
  const problems = [], notes = [];
  const needsGit = diagrams.some((d) => directives(d.source).watches);
  const changes = needsGit ? gitChanges(root, base) : null;
  if (needsGit && !changes) notes.push("Skipped the watched-files check: no Git base branch found here. Pass --base <branch>.");
  else if (changes) notes.push(`Compared with ${changes.base}.`);
  const add = (d, line, message, kind) => problems.push({ file: d.file, line: d.firstLine + (line ?? 0), message, kind });

  for (const d of diagrams) {
    const type = diagramType(d.source);
    if (!type) { add(d, 0, "This diagram is empty.", "invalid"); continue; }
    if (!TYPES.has(type)) { add(d, 0, `"${type}" isn't a Mermaid diagram type, so this won't render.`, "invalid"); continue; }
    const dir = directives(d.source);

    if (dir.watches && changes) {
      const res = dir.watches.flatMap((w) => w.values.map((v) => ({ re: globToRegExp(v), line: w.line })));
      const hits = [...changes.files].filter((f) => f !== d.file && res.some((r) => r.re.test(f)));
      if (hits.length && !diagramChanged(d, changes)) {
        const list = hits.slice(0, 3).join(", ") + (hits.length > 3 ? ` and ${hits.length - 3} more` : "");
        add(d, dir.watches[0].line, `${list} changed, but this diagram didn't. Update it, or edit it (for example a "%% reviewed:" line) to confirm it's still right.`, "watch");
      }
    }

    if (dir.schema) {
      if (type !== "erDiagram") { add(d, dir.schema[0].line, `"%% schema:" only works on ER diagrams (erDiagram).`, "invalid"); continue; }
      const globs = dir.schema.flatMap((s) => s.values);
      const matched = files.filter((f) => globs.some((g) => globToRegExp(g).test(f)));
      if (!matched.length) { add(d, dir.schema[0].line, `No schema file matches ${globs.join(", ")}.`, "invalid"); continue; }
      const schema = new Map();
      for (const f of matched) {
        const text = fs.readFileSync(path.join(root, f), "utf8");
        if (/\.prisma$/i.test(f)) applyPrisma(text, schema); else applySql(text, schema);
      }
      const ignore = new Set((dir["schema-ignore"] || []).flatMap((s) => s.values).map(tableKey));
      const label = matched.length === 1 ? matched[0] : globs.join(", ");
      const found = compareSchema(erTables(d.source), schema, { ignore, source: label }).sort((a, b) => (a.line ?? -1) - (b.line ?? -1));
      found.slice(0, 25).forEach((p) => add(d, p.line ?? dir.schema[0].line, p.message, "schema"));
      if (found.length > 25) add(d, dir.schema[0].line, `…and ${found.length - 25} more differences with ${label}.`, "schema");
    }
  }
  return { diagrams: diagrams.length, problems, notes, prefix: changes ? changes.prefix : (git(root, ["rev-parse", "--show-prefix"]) || "") };
}

/** The command: untangled check [folder] [--base <ref>] [--warn-only] [--format text|github]. Returns the exit code. */
export function runCheck(argv, { log = console.log } = {}) {
  const args = [...argv];
  const opt = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
  const flag = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
  if (flag("--help") || flag("-h")) {
    log(`untangled check [folder] [--base <branch>] [--warn-only] [--format text|github]

Finds Mermaid diagrams that are broken or out of date. In a diagram:
  %% watches: src/payments/**        report when these files change but the diagram doesn't
  %% schema: db/migrations/*.sql     compare an ER diagram with SQL or Prisma schema files
  %% schema-ignore: audit_log        leave tables out of that comparison`);
    return 0;
  }
  const base = opt("--base"), format = opt("--format") || (process.env.GITHUB_ACTIONS === "true" ? "github" : "text"), warnOnly = flag("--warn-only");
  const root = path.resolve(args[0] || ".");
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) { log(`${args[0]} is not a folder.`); return 2; }
  const r = check(root, { base });
  for (const n of r.notes) log(n);
  for (const p of r.problems) {
    if (format === "github") {
      const title = p.kind === "invalid" ? "Broken diagram" : "Diagram out of date";
      log(`::${warnOnly ? "warning" : "error"} file=${r.prefix}${p.file},line=${p.line},title=${title}::${p.message.replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}`);
    } else log(`${p.file}:${p.line}  ${p.message}`);
  }
  log(r.problems.length ? `\n${r.problems.length} problem${r.problems.length === 1 ? "" : "s"} in ${r.diagrams} diagram${r.diagrams === 1 ? "" : "s"}.` : `Checked ${r.diagrams} diagram${r.diagrams === 1 ? "" : "s"}: no problems found.`);
  return r.problems.length && !warnOnly ? 1 : 0;
}
