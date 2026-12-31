/* Untangle's recorder for Node.js: records each HTTP request a Node program serves, the calls it makes to other
   services (with a traceparent header, so they join the recordings of the services they reach, Python or Node), and
   each call of a function of yours while it runs: its arguments, what it returned or threw, and which call made it.
   The recordings are the same as the Python recorder's (bin/flowtrace.py), sent to Untangle (UNTANGLE_COLLECTOR,
   with UNTANGLE_TOKEN) or written to UNTANGLE_RUNS when it can't be reached.

   Loaded before the program: node --require untangle-node.cjs app.js (see there why not --import). `untangled up` does it through NODE_OPTIONS, so
   it also reaches the node that npm start, nodemon or a cluster's workers start.

   How:
   - Requests: the 'request' event of every http and https server (Express, Fastify, Koa, Nest and the rest emit it)
     runs in an AsyncLocalStorage context holding the request, so all the code it runs, across awaits, belongs to it.
   - Calls out: http.request and https.request (axios, got, node-fetch use them), and fetch, through undici's
     diagnostics channels.
   - Your functions: as each file of yours (inside UNTANGLE_ROOT, not node_modules) is loaded, it's parsed with acorn
     and each function's body is wrapped, on the same lines: function f(a) { body } becomes
     function f(a) {return __untangle.c(handle, 3, [a], () => { body })}, so a call is recorded with its arguments and
     what it returned (an async function: what its promise gave). The arrow keeps this, arguments, super and
     new.target as they were. CommonJS through Module.prototype._compile, ES modules through a load hook
     (module.register, this same file with ?hooks). Generators are left as they are. Code that isn't plain
     JavaScript when Node loads it (TypeScript run by tsx) isn't parsed: its requests and calls out are still recorded.
   - Database calls: pg, mysql2 and mysql, MongoDB, ioredis and node:sqlite, as "sql" and "redis" hops like flowtrace.py's.
   - Each line (UNTANGLE_LINES=1): the wrapped body gets the call's frame, __untangle$f, and before each statement
     __untangle$f&&__untangle$f.l(12,{a,b},this) reports the line and the variables in scope there that already have
     a value (reading a let or const before its declaration would throw). The steps are flowtrace.py's.
   - untangled attach: loaded into a program already running (ATTACHED), its functions are recorded by
     untangle-node-live.mjs instead of being wrapped; attach() and detach() are at the end of this file.
   Node 18.19 or newer. */
import { AsyncLocalStorage } from "node:async_hooks";
import diagnosticsChannel from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import nodeModule, { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import crypto from "node:crypto";
import util from "node:util";
import vm from "node:vm";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as acorn from "acorn";

const HOOKS = new URL(import.meta.url).searchParams.has("hooks"); // this file as the ES module load hook (its own thread)
const SELF = fileURLToPath(import.meta.url.split("?")[0]);
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
// untangled attach loads this file into a program that is already running, with its settings here (bin/untangle-node-live.mjs)
const ATTACHED = globalThis.__untangle$attach || null;
let ENV = ATTACHED || process.env;
const yes = (v) => /^(1|true|yes|on)$/i.test(v || "");
let ROOT = real(ENV.UNTANGLE_ROOT || process.cwd());
let LINES = yes(ENV.UNTANGLE_LINES); // each line with its variables too, for the debugger
const SOURCE_FILE = /\.(m?js|cjs|jsx|tsx?|mts|cts)$/i;

/** Is this file one of the program's own (inside the root, not a dependency), to record its functions' calls? */
export function inside(file, root = ROOT) {
  if (!file || file === SELF || !SOURCE_FILE.test(file)) return false;
  const rel = path.relative(root, real(file)); // real: on Windows a short name (RUNNER~1) and the long one are one folder
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.split(path.sep).includes("node_modules");
}

/* ---------------- the transform: each function's body wrapped, on the lines it was on ---------------- */

const boundNames = (p, out = []) => {
  if (!p) return out;
  if (p.type === "Identifier") out.push(p.name);
  else if (p.type === "AssignmentPattern") boundNames(p.left, out);
  else if (p.type === "RestElement") boundNames(p.argument, out);
  else if (p.type === "ArrayPattern") for (const e of p.elements) boundNames(e, out);
  else if (p.type === "ObjectPattern") for (const q of p.properties) boundNames(q.type === "RestElement" ? q.argument : q.value, out);
  return out;
};
const keyName = (k, computed) => (!k ? null : computed ? null : k.type === "Identifier" || k.type === "PrivateIdentifier" ? (k.type === "PrivateIdentifier" ? "#" : "") + k.name : k.type === "Literal" ? String(k.value) : null);

/** What to call a function: its own name, the variable, property or method it is assigned to, or for a callback
    handed to app.get("/x", ...) and the like, "get /x". */
function nameOf(fn, parent, grand) {
  if (fn.id && fn.id.name) return fn.id.name;
  if (!parent) return "anonymous";
  if (parent.type === "VariableDeclarator" && parent.init === fn) return parent.id.type === "Identifier" ? parent.id.name : "anonymous";
  if (parent.type === "AssignmentExpression" && parent.right === fn) {
    const l = parent.left;
    return l.type === "Identifier" ? l.name : l.type === "MemberExpression" ? keyName(l.property, l.computed) || "anonymous" : "anonymous";
  }
  if ((parent.type === "Property" || parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") && parent.value === fn) {
    return parent.kind === "constructor" ? "constructor" : keyName(parent.key, parent.computed) || "anonymous";
  }
  if (parent.type === "CallExpression" && parent.arguments.includes(fn)) {
    const c = parent.callee, verb = c.type === "MemberExpression" ? keyName(c.property, c.computed) : c.type === "Identifier" ? c.name : null;
    const first = parent.arguments[0];
    if (verb && first && first.type === "Literal" && typeof first.value === "string" && first !== fn) return `${verb} ${first.value.length > 40 ? first.value.slice(0, 39) + "…" : first.value}`;
    return verb ? `${verb} callback` : "callback";
  }
  if (parent.type === "ExportDefaultDeclaration") return "default";
  return "anonymous";
}

const FRAME = "__untangle$f"; // what a wrapped body gets: its call being recorded, or undefined
const NOT_SHOWN = new Set(["arguments", "eval", "await", "yield", "let", "static", "async"]); // names that can't be read as {name}
/** The names a statement declares for the statements after it. */
const declares = (n) => (n.type === "VariableDeclaration" ? n.declarations.flatMap((d) => boundNames(d.id)) : []);
/** The names a list of statements declares with let, const, class or function anywhere in it: until its own
    declaration has run, such a name can't be read (it would throw), even when an outer variable has it too. */
const lexical = (list) => list.flatMap((n) => (n.type === "VariableDeclaration" && n.kind !== "var" ? declares(n) : (n.type === "ClassDeclaration" || n.type === "FunctionDeclaration") && n.id ? [n.id.name] : []));

/** A file's syntax tree, or null when it isn't plain JavaScript. */
export function parse(source, sourceType, more = {}) {
  const options = { ecmaVersion: "latest", sourceType, allowHashBang: true, allowReturnOutsideFunction: sourceType === "script", allowAwaitOutsideFunction: true };
  try { return acorn.parse(source, { ...options, locations: true, ...more }); } catch { return null; }
}

/* ---------------- compiled code (TypeScript, Babel): the file you wrote, from its source map ---------------- */

const DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** A source map's mappings: for each line of the compiled code, [column, line in the source or -1, the segment's other
    numbers as they are] in order. */
function segmentsOf(mappings) {
  const out = [], at = [0, 0, 0, 0, 0]; // column, source, line, column there, name
  for (const text of mappings.split(";")) {
    const line = [];
    at[0] = 0;
    let field = 0, value = 0, shift = 0;
    const done = () => { if (field) line.push(field > 1 ? [at[0], at[2], at[1], at[3], field > 4 ? at[4] : -1] : [at[0], -1]); field = 0; };
    for (const ch of text) {
      if (ch === ",") { done(); continue; }
      const n = DIGITS.indexOf(ch);
      if (n < 0) return null;
      value += (n & 31) * 2 ** shift;
      if (n & 32) { shift += 5; continue; }
      at[field++] += value % 2 ? -Math.floor(value / 2) : value / 2;
      value = shift = 0;
    }
    done();
    out.push(line);
  }
  return out;
}
function mappingsOf(segments) {
  const at = [0, 0, 0, 0, 0];
  const digits = (n) => { let v = n < 0 ? -n * 2 + 1 : n * 2, t = ""; do { const d = v % 32; v = Math.floor(v / 32); t += DIGITS[d + (v ? 32 : 0)]; } while (v); return t; };
  const put = (i, n) => { const t = digits(n - at[i]); at[i] = n; return t; };
  return segments.map((line) => { at[0] = 0; return line.map(([col, src, file, there, name]) => put(0, col) + (src < 0 ? "" : put(1, file) + put(2, src) + put(3, there) + (name < 0 ? "" : put(4, name)))).join(","); }).join(";");
}
const MAPPED = /\/\/[#@] sourceMappingURL=(\S+)[ \t]*(?=\s*$)/;
/** What a compiled file was compiled from: { file, lines, lineAt(line, column) → the line there or 0, map, inline }, or
    null when it wasn't, or its source isn't one file of this project. */
export function written(source, file, root) {
  const url = (MAPPED.exec(source.slice(-200)) || (source.includes("sourceMappingURL=data:") ? MAPPED.exec(source.slice(source.lastIndexOf("sourceMappingURL=data:") - 4)) : null) || [])[1];
  if (!url) return null;
  try {
    const data = /^data:[^,]*?(;base64)?,(.*)$/.exec(url), at = data ? file : path.resolve(path.dirname(file), decodeURIComponent(url));
    const map = JSON.parse(data ? (data[1] ? Buffer.from(data[2], "base64").toString("utf8") : decodeURIComponent(data[2])) : fs.readFileSync(at, "utf8"));
    if (!Array.isArray(map.sources) || map.sources.length !== 1 || typeof map.mappings !== "string") return null; // a bundle: as it is
    const from = map.sources[0], own = from.startsWith("file:") ? fileURLToPath(from) : path.resolve(path.dirname(at), map.sourceRoot || "", from);
    if (!inside(own, root)) return null;
    const lines = fs.readFileSync(own, "utf8").split(/\r\n|\r|\n/), segments = segmentsOf(map.mappings);
    if (!segments) return null;
    const lineAt = (line, column) => { // the last place on the line, at or before the column, that comes from the source
      const list = segments[line - 1] || [];
      let lo = 0, hi = list.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid][0] <= column) lo = mid + 1; else hi = mid; }
      const s = list[lo - 1];
      return s && s[1] >= 0 && s[1] < lines.length ? s[1] + 1 : 0;
    };
    const any = (line, from, to) => (segments[line - 1] || []).some((s) => s[1] >= 0 && s[0] >= from && s[0] < to);
    return { file: own, lines, lineAt, any, map, segments, inline: data ? url : null };
  } catch { return null; }
}
/** Gives each node of a tree the lines it has in the source it was compiled from (0: what the compiler added). */
export function asWritten(ast, from) {
  const go = (n) => {
    if (n.loc) {
      const { start, end } = n.loc, added = /Function/.test(n.type) && start.line === end.line && !from.any(start.line, start.column, end.column); // () => x, among what the compiler adds
      const first = added ? 0 : from.lineAt(start.line, start.column), last = from.lineAt(end.line, Math.max(0, end.column - 1));
      n.loc = { start: { line: first, column: start.column }, end: { line: Math.max(first, last), column: end.column } };
    }
    for (const k of Object.keys(n)) {
      if (k === "loc") continue;
      const v = n[k];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") go(c); }
      else if (v && typeof v.type === "string") go(v);
    }
  };
  go(ast);
}

/** Goes through a file's functions (all but generators) and, with withLines, their statements, and tells sink where
    each thing is to be reported: the transform below writes the reports into the source, untangled attach sets
    breakpoints there. Gives the functions: [name, qualname, class, line, params, its first line, async, last line].
      fn(node, idx, params, self)               a function; self: its this can be shown
      step(node, scope, self, depth)            a statement is about to run, with the variables that have a value there
      only(node, scope, self, depth)            the same, for a lone statement (if (x)\n  y();) with no braces of its own
      caught(handler, name, depth)              a catch block starts; name: its error's variable, when it's a plain one
      end(node, scope, self, depth)             the end of a body that may be reached without a return */
export function walk(ast, lines, withLines, sink) {
  const fns = [];
  /** One statement of a list, after its step: what's inside it. */
  const inner = (n, scope, self, depth) => {
    const body = (b, sc) => { // an if's, a loop's: a block, or one statement
      if (!b) return;
      if (b.type === "BlockStatement") return block(b.body, sc, self, depth + 1);
      if (b.type === "FunctionDeclaration" || b.type === "EmptyStatement") return;
      if (b.loc.start.line === n.loc.start.line) return inner(b, sc, self, depth + 1); // if (x) return; on one line: one step
      sink.only(b, sc, self, depth);
      inner(b, sc, self, depth + 1);
    };
    switch (n.type) {
      case "BlockStatement": return block(n.body, scope, self, depth + 1);
      case "IfStatement": body(n.consequent, scope); return body(n.alternate, scope);
      case "ForStatement": return body(n.body, n.init && n.init.type === "VariableDeclaration" ? [...scope, ...declares(n.init)] : scope);
      case "ForInStatement": case "ForOfStatement": return body(n.body, n.left.type === "VariableDeclaration" ? [...scope, ...declares(n.left)] : scope);
      case "WhileStatement": case "DoWhileStatement": case "WithStatement": return body(n.body, scope);
      case "LabeledStatement": return n.body.type === "BlockStatement" || /^(For|While|DoWhile|Labeled)/.test(n.body.type) ? inner(n.body, scope, self, depth + 1) : undefined;
      case "SwitchStatement": {
        const hidden = new Set(lexical(n.cases.flatMap((c) => c.consequent))); // one scope: another case's let may not have run
        for (const c of n.cases) block(c.consequent, scope.filter((v) => !hidden.has(v)), self, depth + 1);
        return undefined;
      }
      case "TryStatement":
        block(n.block.body, scope, self, depth + 1);
        if (n.handler) {
          const names = n.handler.param ? boundNames(n.handler.param) : [], sc = [...scope, ...names];
          sink.caught(n.handler, n.handler.param && n.handler.param.type === "Identifier" ? names[0] : "", depth);
          block(n.handler.body.body, sc, self, depth + 1);
        }
        if (n.finalizer) block(n.finalizer.body, scope, self, depth + 1);
        return undefined;
      default: return undefined;
    }
  };
  /** A list of statements, each with its step; gives the variables there are after the last. */
  const block = (list, outer, self, depth) => {
    const hidden = new Set(lexical(list));
    let scope = outer.filter((v) => !hidden.has(v)), line = 0;
    for (const n of list) {
      if (n.directive || n.type === "FunctionDeclaration" || n.type === "EmptyStatement") continue;
      if (n.type !== "BlockStatement" && n.loc.start.line && n.loc.start.line !== line) { sink.step(n, scope, self, depth); line = n.loc.start.line; }
      inner(n, scope, self, depth);
      scope = [...scope, ...declares(n)];
    }
    return scope;
  };
  const visit = (node, parent, grand, cls, depth) => {
    if (!node || typeof node.type !== "string") return;
    let within = cls;
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") within = node.id ? node.id.name : (parent && parent.type === "VariableDeclarator" && parent.id.type === "Identifier" ? parent.id.name : "anonymous class");
    const isFn = node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";
    if (isFn && !node.generator && node.loc.start.line) { // 0: a helper the compiler added
      const name = nameOf(node, parent, grand), method = !!parent && (parent.type === "MethodDefinition" || parent.type === "PropertyDefinition");
      const owner = method ? cls : null, home = cls, all = node.params.flatMap((p) => boundNames(p)), params = all.slice(0, 12);
      const line = node.loc.start.line, idx = fns.length;
      fns.push([name, owner ? `${owner}.${name}` : name, home, line, // home: a callback in a method belongs to the class too
         params, (lines[line - 1] || "").trim().slice(0, 200), node.async ? 1 : 0, node.loc.end.line]);
      // this, in a method (not a constructor: before super() it can't be read)
      const self = (method || (parent && parent.type === "Property" && parent.method)) && node.type === "FunctionExpression" && name !== "constructor";
      sink.fn(node, idx, params, all, depth);
      if (withLines && node.body.type === "BlockStatement") {
        const body = node.body.body.filter((n) => !n.directive), last = body.length ? body[body.length - 1].type : "";
        const after = block(body, all, self, depth + 1);
        if (last && last !== "ReturnStatement" && last !== "ThrowStatement") sink.end(node, after, self, depth);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "start" || key === "end") continue;
      const v = node[key];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") visit(c, node, parent, within, depth + 1); }
      else if (v && typeof v.type === "string") visit(v, node, parent, within, depth + 1);
    }
  };
  visit(ast, null, null, null, 0);
  return fns;
}
/** The variables of a scope, as the object literal a report is given: {a,b} */
export const varsOf = (scope) => `{${[...new Set(scope)].filter((n) => !NOT_SHOWN.has(n)).slice(-40).join(",")}}`;
/** Minified code: a line of it says nothing. */
export const minified = (lines) => lines.some((l) => l.length > 5000);

/** The source with each function of the file wrapped to record its calls and, with lines, each statement it runs with
    the variables at that point; or null when there's nothing to do (no functions, or not plain JavaScript). The
    wrapping adds no line breaks: line numbers stay as they were. strict: throw, rather than give null, when what
    was made doesn't parse (for the tests). */
export function transform(source, file, sourceType = "module", { lines: withLines = false, strict = false, text = source } = {}) {
  const H = "__untangle$" + crypto.createHash("sha1").update(file).digest("hex").slice(0, 8);
  if (source.includes(`var ${H}=`)) return null; // wrapped already
  const ast = parse(source, sourceType);
  if (!ast) return null;
  const from = written(source, file), lines = from ? from.lines : text.split(/\r\n|\r|\n/); // text: as it's in the file, when that isn't what runs
  if (from) asWritten(ast, from);
  if (minified(lines)) withLines = false;
  const edits = []; // [position, kind (0 close, 1 open), depth, text]
  // before each statement: __untangle$f&&__untangle$f.l(line,{the variables there})
  const note = (node, scope, self) => `${FRAME}&&${FRAME}.l(${node.loc.start.line},${varsOf(scope)}${self ? ",this" : ""});`;
  const fns = walk(ast, lines, withLines, {
    step: (n, scope, self, depth) => edits.push([n.start, 1, depth, note(n, scope, self)]),
    only: (n, scope, self, depth) => edits.push([n.start, 1, depth + 0.5, `{${note(n, scope, self)}`], [n.end, 0, depth + 0.5, "}"]), // braces, to hold its step
    caught: (h, name, depth) => edits.push([h.body.start + 1, 1, depth + 0.5, `${FRAME}&&${FRAME}.x(${name});`]),
    end: (node, scope, self, depth) => edits.push([node.body.end - 1, 0, depth + 0.5, `;${FRAME}&&${FRAME}.z(${varsOf(scope)}${self ? ",this" : ""});`]), // what the last line changed
    fn: (node, idx, params, all, depth) => {
      const args = `[${params.join(",")}]`, arrow = `${node.async ? "async" : ""}(${withLines ? FRAME : ""})=>`;
      if (node.body.type === "BlockStatement") {
        const body = node.body.body, end = node.body.end - 1;
        let at = node.body.start + 1, i = 0;
        while (i < body.length && body[i].type === "ExpressionStatement" && body[i].directive) at = body[i++].end; // "use strict" stays the function's
        const semi = i ? ";" : ""; // 'use strict' may end without one
        if (i === body.length) edits.push([at, 1, depth, `${semi}return __untangle.c(${H},${idx},${args},${arrow}{})`]); // empty: both ends are one place
        else edits.push([at, 1, depth, `${semi}return __untangle.c(${H},${idx},${args},${arrow}{`], [end, 0, depth, "})"]);
      } else {
        edits.push([node.body.start, 1, depth, `__untangle.c(${H},${idx},${args},${arrow}(${withLines ? `${FRAME}&&${FRAME}.l(${node.body.loc.start.line},${varsOf(all)}),(` : ""}`]);
        edits.push([node.body.end, 0, depth, withLines ? ")))" : "))"]);
      }
    },
  });
  if (!fns.length) return null;
  let top = ast.body.length ? ast.body[0].start : source.length, k = 0;
  while (k < ast.body.length && ast.body[k].type === "ExpressionStatement" && ast.body[k].directive) top = ast.body[k++].end; // after "use strict"
  const head = `var ${H}=globalThis.__untangle?globalThis.__untangle.f(${JSON.stringify(from ? from.file : file)},${JSON.stringify(fns)}):null;`;
  const uses = /["'](node:)?sqlite["']/.test(source) ? "globalThis.__untangle&&globalThis.__untangle.sqlite&&globalThis.__untangle.sqlite();" : ""; // before it opens a database
  edits.push([top, 1, -1, (k ? ";" : "") + head + uses]);
  // at one place: closes first (the innermost first), then opens (the outermost first)
  edits.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[1] === 0 ? b[2] - a[2] : a[2] - b[2]));
  let out = "", last = 0;
  for (const [at, , , text] of edits) { out += source.slice(last, at) + text; last = at; }
  out += source.slice(last);
  // Never break the program: code that doesn't parse once wrapped (a mistake here) runs as it was, unrecorded
  if (!parses(out, sourceType)) { if (strict) throw new Error(`what was made of ${file} doesn't parse`); return null; }
  return from && from.inline ? moved(out, source, from, edits) : out;
}
/** Is it valid code? V8 says so far faster than acorn does, for a CommonJS file. */
function parses(source, sourceType) {
  if (sourceType !== "script") return !!parse(source, sourceType);
  try { new vm.Script(`(function (exports, require, module, __filename, __dirname) {${source.replace(/^#!.*/, "")}\n})`); return true; } catch { return false; }
}
/** TypeScript that Node runs itself, as the JavaScript it makes of it: types blanked out, every line where it was. */
function stripped(source) {
  const warn = process.emitWarning; // "Type Stripping is an experimental feature"
  process.emitWarning = () => {};
  try { return nodeModule.stripTypeScriptTypes(source); } catch { return null; } finally { process.emitWarning = warn; }
}
/** What was wrapped, with the source map it carries moved along with it: the program's own error stacks (tsx puts a
    whole file on a few lines) go on naming the lines you wrote. */
function moved(out, source, from, edits) {
  const starts = [0];
  for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
  let e = 0;
  const segments = from.segments.map((line, n) => {
    let extra = 0;
    while (e < edits.length && edits[e][0] < starts[n]) e++;
    return line.map((s) => {
      while (e < edits.length && edits[e][0] <= starts[n] + s[0]) extra += edits[e++][3].length;
      return [s[0] + extra, ...s.slice(1)];
    });
  });
  const map = Buffer.from(JSON.stringify({ ...from.map, mappings: mappingsOf(segments) })).toString("base64");
  return out.replace(from.inline, () => `data:application/json;charset=utf-8;base64,${map}`);
}

/* ---------------- the load hook (the ES modules of the program), when this file runs as one ---------------- */

export async function load(url, context, nextLoad) { return wrapped(url, await nextLoad(url, context)); }
function wrapped(url, result) {
  const typed = result.format === "module-typescript";
  if (!(result.format === "module" || typed) || !url.startsWith("file:") || result.source == null) return result;
  let file;
  try { file = fileURLToPath(url); } catch { return result; }
  if (!inside(file)) return result;
  const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
  const js = typed ? stripped(source) : source, changed = js == null ? null : transform(js, file, "module", { lines: LINES, text: source });
  return changed == null ? result : { ...result, format: "module", source: changed };
}

/* ---------------- recording (the program's own thread) ---------------- */

if (!HOOKS && !globalThis.__untangle) install();

function install() {
  let SERVICE, HOST_ROOT, RUNS, MAX_CALLS, RECORD_HEALTH, MAX_STEPS, VARS_PER_LINE;
  const settings = () => {
    SERVICE = ENV.UNTANGLE_SERVICE || path.basename(ROOT);
    HOST_ROOT = ENV.UNTANGLE_HOST_ROOT || null;
    RUNS = ENV.UNTANGLE_RUNS || null;
    // fewer when attached: there each costs more, and it's a program already in use
    MAX_CALLS = Number(ENV.UNTANGLE_MAX_CALLS) || (ATTACHED ? 1000 : 3000);
    MAX_STEPS = Number(ENV.UNTANGLE_MAX_STEPS) || (ATTACHED ? 5000 : 20000);
    VARS_PER_LINE = /^\d+$/.test(ENV.UNTANGLE_VARS_PER_LINE || "") ? Number(ENV.UNTANGLE_VARS_PER_LINE) : 50;
    RECORD_HEALTH = yes(ENV.UNTANGLE_RECORD_HEALTH);
  };
  settings();
  let recording = !ATTACHED, functions = null; // attached: from attach() to detach(); functions: untangle-node-live.mjs
  const COLLECTOR = ENV.UNTANGLE_COLLECTOR || null, TOKEN = ENV.UNTANGLE_TOKEN || "";
  const MAX_BODY = 64 * 1024, MAX_TEXT = 4000;
  const HEALTH = /^(\/[\w.-]+)?\/(health|healthz|healthcheck|health-check|ready|readyz|readiness|live|livez|liveness|ping|metrics)\/?$/i;
  const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
  const SECRET = /(^|_)(pass|passwd|password|passphrase|passcode|pwd|pw|otp|jwt|cvv|cvc|ssn|iban|credit_card|card_number|cc_number|secret|token|apikey|api_key|key_secret|authorization|auth|cookie|cookies|credential|credentials|private_key|privatekey|session|session_id|sessionid|signature)($|_)/;
  const namesSeen = new Map(); // the same names come up in every value: the answer for each is kept
  const secretName = (n) => {
    let hit = namesSeen.get(n);
    if (hit === undefined) {
      hit = SECRET.test(String(n).replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase());
      if (namesSeen.size < 20000) namesSeen.set(n, hit);
    }
    return hit;
  };
  const als = new AsyncLocalStorage();
  /* A value seen under a secret name (a login's "password", a token's parameter) is hidden wherever else it turns up, as
     args, v or key: whole, as soon as it's known (hideText); in anything of the same request, once that's done (cleared). */
  const known = new Set();
  const noted = (v) => {
    if (typeof v !== "string" || v.length < 6 || v.length > 4096 || (v.length < 16 && /^[A-Za-z]*$/.test(v)) || /^(<hidden>|\[object |https?:)/.test(v)) return "<hidden>"; // a plain word would take others with it
    if (!known.has(v)) { known.add(v); if (known.size > 3000) known.delete(known.values().next().value); }
    const st = als.getStore();
    if (st && st.req.secrets && st.req.secrets.size < 40) st.req.secrets.add(v);
    return "<hidden>";
  };
  const cleared = (doc, secrets) => {
    if (!secrets.size) return JSON.stringify(doc);
    const { sources, ...rest } = doc; // your code stays as it's in the file
    let text = JSON.stringify(rest);
    for (const v of [...secrets].sort((a, b) => b.length - a.length)) { const t = JSON.stringify(v).slice(1, -1); if (text.includes(t)) text = text.split(t).join("<hidden>"); }
    return sources ? `${text.slice(0, -1)},"sources":${JSON.stringify(sources)}}` : text;
  };
  const sendRequest = http.request; // the original: sending a recording is never itself recorded
  const hex = (n) => crypto.randomBytes(n).toString("hex");
  let sent = 0, written = 0, warned = false, downUntil = 0, lost = 0, lostSaid = -Infinity;

  /* ---- values as text, secrets hidden ---- */
  /** A parsed JSON value, whole, with the values under secret-looking names hidden. */
  const hideJson = (v, depth = 0) => (typeof v === "string" ? hideText(v) : !v || typeof v !== "object" ? v : depth > 40 ? "…" : Array.isArray(v) ? v.map((x) => hideJson(x, depth + 1))
    : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, secretName(k) ? noted(x) : hideJson(x, depth + 1)])));
  /** A path with its secret query parameters hidden, as flowtrace.py's hide_query: secret-looking names, and API keys, signatures and OAuth codes. */
  const QUERY_SECRETS = new Set(["key", "sig", "code", "appid", "x-amz-credential"]);
  const hideQuery = (p) => String(p || "/").replace(/([?&])([^=&#]+)=([^&#]*)/g, (m, sep, k, v) => { let n = k; try { n = decodeURIComponent(k); } catch { /* as it is */ } if (secretName(n)) { try { noted(decodeURIComponent(v)); } catch { noted(v); } } return secretName(n) || QUERY_SECRETS.has(n.toLowerCase()) ? `${sep}${k}=<hidden>` : m; });
  /** Text with secrets hidden: JSON's values under secret-looking names, name=value pairs (forms, query strings),
      Bearer and Basic credentials, and the password in a URL (postgres://user:password@host). */
  // A payment card's number, whatever it's called (flowtrace.py's hide_cards): 15 or 16 digits whose check digit is right
  const CARD = /(?<![\w.])[3-6]\d{3}([ -]?)(?:\d{4}\1\d{4}\1\d{4}|\d{6}\1\d{5})(?![\w.])/g;
  const hideCards = (t) => (t.length < 15 ? t : t.replace(CARD, (m) => ([...m.replace(/\D/g, "")].reverse().reduce((sum, c, i) => sum + (i % 2 ? (c * 2 > 9 ? c * 2 - 9 : c * 2) : Number(c)), 0) % 10 ? m : "<hidden>")));
  const hideText = (t) => (known.size && known.has(t) ? "<hidden>" : typeof t === "string" && /[=:]|earer |asic |\d{4}/.test(t) ? hideCards(hideNamed(t)) : t); // else there's nothing in it to hide
  const hideNamed = (t) => {
    if (typeof t !== "string" || t.length < 4) return t;
    if (/^\s*[{[]/.test(t)) { try { return JSON.stringify(hideJson(JSON.parse(t))); } catch { /* cut short, or not JSON */ } }
    if (t.includes('":') || t.includes('" :')) t = t.replace(/"((?:[^"\\]|\\.)*)"(\s*:\s*)("(?:[^"\\]|\\.)*"?|[{[][\s\S]*|[^,}\]\s]+)/g, (m, k, sep) => (secretName(k) ? `"${k}"${sep}"<hidden>"` : m));
    if (t.includes("=")) t = t.replace(/(^|[?&;,\s(])([\w.-]+)=("[^"]*"?|'[^']*'?|[^&;,\s)]+)/g, (m, before, k) => (secretName(k) ? `${before}${k}=<hidden>` : m));
    return t.replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/g, "$1 <hidden>").replace(/(:\/\/[^\s:@/]+:)[^\s@/]+@/g, "$1<hidden>@");
  };
  const AS_IT_IS = (v) => util.types.isDate(v) || util.types.isRegExp(v) || ArrayBuffer.isView(v) || util.types.isAnyArrayBuffer(v) || util.types.isProxy(v) || util.types.isBoxedPrimitive(v);
  const hide = (v, depth = 0) => {
    if (typeof v === "string") return hideText(v.length > 5000 ? v.slice(0, 5000) : v);
    if (!v || typeof v !== "object") return v;
    if (depth > 2) return "…"; // deeper than is shown
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => hide(x, depth + 1));
    if (AS_IT_IS(v)) return v;
    if (v instanceof Error) return `<${errText(v)}>`;
    if (v instanceof Map) return new Map([...v].slice(0, 20).map(([k, x]) => [k, typeof k === "string" && secretName(k) ? "<hidden>" : hide(x, depth + 1)]));
    if (v instanceof Set) return new Set([...v].slice(0, 20).map((x) => hide(x, depth + 1)));
    const m = machinery(v);
    if (m) return m;
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null && typeof v[util.inspect.custom] === "function") return v; // shows itself: see hideShown
    const o = proto === Object.prototype || proto === null ? {} : Object.create(proto); // an object of a class keeps its name
    for (const k of Object.keys(v).slice(0, 40)) {
      const d = Object.getOwnPropertyDescriptor(v, k);
      const value = secretName(k) ? "<hidden>" : d && d.get ? undefined : hide(v[k], depth + 1);
      Object.defineProperty(o, k, d && d.get && !secretName(k) ? { get: d.get, enumerable: true, configurable: true } : { value, enumerable: true, configurable: true, writable: true });
    }
    return o;
  };
  /** The same in what util.inspect made, for objects that show themselves their own way. */
  const hideShown = (t) => t.replace(/(['"]?)([\w$-]+)\1: ('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`)/g, (m, q, k) => (secretName(k) ? `${q}${k}${q}: '<hidden>'` : m));
  // Objects that are machinery more than data (requests, responses, sockets, streams, promises): by what they are
  const machinery = (v) => {
    if (v instanceof http.IncomingMessage) return `<IncomingMessage ${v.method ? `${v.method} ${hideQuery(v.url)}` : v.statusCode}>`;
    if (v instanceof http.ServerResponse) return `<ServerResponse ${v.statusCode}>`;
    if (v instanceof Promise) return "<Promise>";
    if (v instanceof EventEmitter) return `<${(v.constructor && v.constructor.name) || "EventEmitter"}>`;
    return null;
  };
  const INSPECT = { depth: 2, maxArrayLength: 10, maxStringLength: 120, breakLength: Infinity, compact: true }, PLAIN_KEY = /^[A-Za-z_$][\w$]*$/;
  const quoted = (s) => { const q = !s.includes("'") ? "'" : !s.includes('"') ? '"' : !s.includes("`") ? "`" : "'"; const t = /[\n\r\t\\\u0000-\u001f]/.test(s) || (q === "'" && s.includes("'")) ? JSON.stringify(s).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, q === "'" ? "\\'" : "'") : s; return q + t + q; };
  /** An object as util.inspect shows it, secrets hidden, but only as far as max characters reach: it's cut there
      anyway, and a page's data is easily a thousand times that. What isn't a plain object, an object of a class, an
      array, a Map or a Set is left to util.inspect. */
  const objectText = (top, max) => {
    let out = "";
    const items = (open, close, n, level, each) => {
      if (!n) { out += open + close; return; }
      out += open;
      for (let i = 0; i < n && out.length <= max; i++) { out += i ? ", " : " "; if (each(i, level + 1) === false) break; }
      out += ` ${close}`;
    };
    const put = (v, level) => {
      if (typeof v === "string") { const h = hideText(v.length > 1000 ? v.slice(0, 1000) : v), more = v.length - 120; out += h.length > 120 ? `${quoted(h.slice(0, 120))}... ${more > 0 ? more : h.length - 120} more character${more === 1 ? "" : "s"}` : quoted(h); return; }
      if (v === null || typeof v !== "object") { out += typeof v === "function" ? util.inspect(v, { depth: -1 }).split("\n")[0] : util.inspect(v); return; }
      if (util.types.isProxy(v)) { out += util.inspect(v, INSPECT); return; }
      const m = v instanceof Error ? `<${errText(v)}>` : machinery(v);
      if (m) { out += m; return; }
      const list = Array.isArray(v), proto = Object.getPrototypeOf(v), name = proto === null ? "[Object: null prototype]" : (v.constructor && typeof v.constructor === "function" && v.constructor.name) || "Object";
      if (level > 2) { out += list ? "[Array]" : `[${name}]`; return; }
      if (list) {
        const n = v.length;
        items(`${name === "Array" ? "" : `${name}(${n}) `}[`, "]", Math.min(n, 11), level, (i, l) => { if (i === 10) { out += `... ${n - 10} more item${n === 11 ? "" : "s"}`; return false; } if (i in v) put(v[i], l); else out += "<empty>"; return true; });
        return;
      }
      if (v instanceof Map || v instanceof Set) {
        const it = v.entries(), map = v instanceof Map;
        items(`${name}(${v.size}) {`, "}", Math.min(v.size, 11), level, (i, l) => { if (i === 10) { out += `... ${v.size - 10} more item${v.size === 11 ? "" : "s"}`; return false; } const [k, x] = it.next().value; if (map) { put(k, l); out += " => "; if (typeof k === "string" && secretName(k)) { noted(x); out += "'<hidden>'"; return true; } } put(x, l); return true; });
        return;
      }
      if (AS_IT_IS(v) || typeof v[util.inspect.custom] === "function" || v[Symbol.toStringTag] !== undefined) { out += hideShown(util.inspect(typeof v[util.inspect.custom] === "function" || AS_IT_IS(v) ? v : hide(v), { ...INSPECT, depth: 2 - level })); return; }
      const keys = Object.keys(v);
      items(`${name === "Object" ? "" : `${name} `}{`, "}", Math.min(keys.length, 40), level, (i, l) => {
        const k = keys[i], d = Object.getOwnPropertyDescriptor(v, k);
        out += `${PLAIN_KEY.test(k) ? k : quoted(k)}: `;
        if (secretName(k)) { if (d && !d.get) noted(d.value); out += "'<hidden>'"; }
        else if (d && d.get) out += d.set ? "[Getter/Setter]" : "[Getter]";
        else put(d ? d.value : undefined, l);
        return true;
      });
    };
    put(top, 0);
    return out;
  };
  const short = (v, max = 120) => {
    if (v === undefined) return undefined;
    let t;
    try {
      if (typeof v === "string") { const h = hideText(v.length > 5000 ? v.slice(0, 5000) : v); t = JSON.stringify(h.length > max ? h.slice(0, max) : h); }
      else if (typeof v === "function") t = `<function ${v.name || "anonymous"}>`;
      else if (v && typeof v === "object") t = objectText(v, max);
      else t = util.inspect(v);
    }
    catch { t = `<${Object.prototype.toString.call(v).slice(8, -1)}>`; }
    return t.length > max ? t.slice(0, max - 3) + "..." : t;
  };
  // the error's name, else its class's (pg's DatabaseError is named "error")
  const errName = (e) => (e.name && e.name !== "error" ? e.name : (e.constructor && e.constructor.name !== "Object" && e.constructor.name) || "Error");
  const errText = (e) => (e && typeof e === "object" && "message" in e ? `${errName(e)}: ${hideText(String(e.message).slice(0, 300))}` : `Thrown: ${short(e)}`);

  /* ---- the functions of each file of yours, as the transform registered them ---- */
  const files = new Map();
  const handleOf = (file, fns) => {
    const rel = path.relative(ROOT, real(file)).split(path.sep).join("/");
    const h = { rel, module: rel.replace(/\.[^./]+$/, "").replace(/\//g, "."), fns, file };
    files.set(file, h);
    return h;
  };
  /** The file's lines, if it is what was wrapped (a file changed since, or compiled as it was loaded, isn't): read once. */
  const textOf = (h) => {
    if (h.text === undefined) {
      try { h.text = fs.readFileSync(h.file, "utf8").split(/\r\n|\r|\n/); if (!h.fns.every((f) => (h.text[f[3] - 1] || "").trim().slice(0, 200) === f[5])) h.text = null; } catch { h.text = null; }
    }
    return h.text;
  };

  /* ---- the brake: a recorder must not bring the program down. While recording has taken more than SHARE of the last
     second or so and others are being answered, requests that start are recorded without their lines (light); a request that has cost BUDGET ms keeps
     its steps, without more variables. ---- */
  const SHARE = 0.35, BUDGET = /^\d+$/.test(ENV.UNTANGLE_BUDGET_MS || "") ? Number(ENV.UNTANGLE_BUDGET_MS) || Infinity : 150;
  let windowAt = 0, windowCost = 0, lastShare = 0, active = 0; // active: requests being recorded
  const cost = (req, ms, now) => {
    if (req) req.cost += ms;
    if (now - windowAt > 1000) { lastShare = now - windowAt < 2000 ? windowCost / (now - windowAt) : 0; windowAt = now; windowCost = 0; }
    windowCost += ms;
  };
  const tooBusy = () => { const now = performance.now(), age = now - windowAt; return BUDGET !== Infinity && age < 2000 && (lastShare > SHARE || (windowCost > 150 && windowCost / Math.max(age, 400) > SHARE)); };

  /* ---- lines: one call as it runs, given to the wrapped body, which reports each statement ---- */
  const MAX_FN_LINES = 400;
  const varText = (v) => (v === undefined ? "undefined" : short(v, 300));
  /** What the text of an object is made of, as a flat list: the objects themselves with their sizes, keys and plain
      values, in the order the text shows them (3 levels, 10 of each, about what 300 characters hold). The same list
      means the same text. null for one that shows itself its own way (its text is made each time). */
  const contents = (top) => {
    const out = [], stack = [[top, 0]];
    let budget = 60;
    while (stack.length && budget-- > 0) {
      const [v, level] = stack.pop();
      out.push(v);
      if (!v || typeof v !== "object" || level > 2) continue;
      const at = stack.length, add = (x) => stack.splice(at, 0, [x, level + 1]); // popped in order
      if (Array.isArray(v)) { out.push(v.length); for (let i = 0; i < v.length && i < 10; i++) add(v[i]); }
      else if (util.types.isDate(v)) out.push(v.getTime());
      else if (v instanceof Map) { out.push(v.size); let n = 0; for (const [k, x] of v) { if (n++ >= 10) break; add(k); add(x); } }
      else if (v instanceof Set) { out.push(v.size); let n = 0; for (const x of v) { if (n++ >= 10) break; add(x); } }
      else if (AS_IT_IS(v) || typeof v[util.inspect.custom] === "function") return null;
      else if (v instanceof Error) out.push(v.message);
      else if (v instanceof EventEmitter || v instanceof Promise) out.push(machinery(v));
      else { let n = 0; for (const k in v) { if (!Object.prototype.hasOwnProperty.call(v, k)) continue; if (n++ >= 12) break; const d = Object.getOwnPropertyDescriptor(v, k); out.push(k); if (d && !d.get) add(d.value); } }
    }
    return out;
  };
  const sameList = (a, b) => { if (!a || !b || a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false; return true; };
  /** A variable's text, reused while its contents are the same: at the next line, and in later calls of the function. */
  const textFor = (req, meta, name, value) => {
    if (value === null || typeof value !== "object") return varText(value);
    let memo = req.texts.get(meta);
    if (!memo) req.texts.set(meta, (memo = new Map()));
    const now = contents(value), before = memo.get(name);
    if (before && sameList(before.list, now)) return before.text;
    const text = varText(value);
    if (now) memo.set(name, { list: now, text });
    return text;
  };
  class Frame {
    constructor(req, rec, meta, file) { this.req = req; this.rec = rec; this.meta = meta; this.file = file; this.line = rec.line; this.raw = new Map(); this.shown = new Map(); this.tail = null; }
    push(s) { if (this.req.done) return; if (this.req.steps.length >= MAX_STEPS) this.req.stepsTruncated = true; else this.req.steps.push(s); }
    /** About to run a line, with the variables there (and the method's this). */
    l(line, vars, self) {
      const req = this.req;
      this.line = line;
      if (req.done) return;
      if (req.steps.length >= MAX_STEPS) { req.stepsTruncated = true; return; }
      const s = { c: this.rec.id, l: line };
      let hits = req.hits.get(this.meta);
      if (!hits) req.hits.set(this.meta, (hits = new Map()));
      const n = (hits.get(line) || 0) + 1;
      hits.set(line, n);
      // A loop: past VARS_PER_LINE times in this request a line's variables aren't taken again, as in flowtrace.py
      if ((VARS_PER_LINE && n > VARS_PER_LINE) || req.cost > BUDGET) s.q = 1;
      else { const t = performance.now(), v = this.changed(vars, self), now = performance.now(); if (v) s.v = v; cost(req, now - t, now); }
      req.steps.push(s);
    }
    /** The variables whose text changed since they were last taken ({name: text}, null: gone out of scope), or null. */
    changed(vars, self) {
      let out = null;
      const seen = new Set(), take = (name, value) => {
        seen.add(name);
        // the same number, text or function: the same text (an object may have changed inside)
        if (this.raw.has(name) && this.raw.get(name) === value && (typeof value !== "object" || value === null)) return;
        this.raw.set(name, typeof value === "object" ? null : value);
        const text = secretName(name.replace(/^this\./, "")) ? noted(value) : textFor(this.req, this.meta, name, value);
        if (this.shown.get(name) === text) return;
        this.shown.set(name, text);
        (out ||= {})[name] = text;
      };
      try {
        if (self && typeof self === "object") {
          take("this", self);
          for (const k of Object.keys(self).slice(0, 20)) { const d = Object.getOwnPropertyDescriptor(self, k); if (d && !d.get && typeof d.value !== "function") take(`this.${k}`, d.value); }
        }
        for (const k in vars) take(k, vars[k]);
        for (const k of this.shown.keys()) if (!seen.has(k)) { this.shown.delete(k); this.raw.delete(k); (out ||= {})[k] = null; }
      } catch { /* what was taken so far */ }
      return out;
    }
    /** An error caught in this function: on the line that was running. */
    x(e) { const text = e === undefined ? this.req.lastError || "an exception" : errText(e); this.push({ c: this.rec.id, l: this.line, x: text }); }
    /** The end of the body: what its last line changed, shown with the return. */
    z(vars, self) { this.tail = this.changed(vars, self); }
    left(e) { this.leftWith(errText(e)); }
    leftWith(text) { this.req.lastError = text; this.push({ c: this.rec.id, l: this.line, x: text }); this.push({ c: this.rec.id, l: this.line, e: text }); }
    returned(v) { this.rec.returnCode = ((textOf(this.file) || [])[this.line - 1] || "").trim().slice(0, 200) || undefined; this.push({ c: this.rec.id, l: this.line, ...(this.tail ? { v: this.tail } : {}), r: varText(v) }); this.rec.returnLine = this.line; }
  }
  /** The whole text of a function that ran, once a request, so the debugger can show it without the file. */
  const keepSource = (req, h, meta) => {
    if (req.fns.has(meta)) return;
    req.fns.add(meta);
    const text = textOf(h);
    if (!text) return;
    const src = (req.sources[h.rel] ||= {});
    for (let n = meta[3]; n <= Math.min(meta[7], meta[3] + MAX_FN_LINES); n++) if (text[n - 1] !== undefined) src[n] = text[n - 1];
  };
  /** Where a call is now: the line of your code that is running. */
  const placeOf = (frame) => { const f = frame.rec.file, text = textOf(frame.file) || []; return { callFile: f, callLine: frame.line, callCode: (text[frame.line - 1] || "").trim().slice(0, 200) }; };
  const call = (h, idx, args, fn) => {
    const st = als.getStore();
    if (!h || !st || st.req.done) return fn();
    const req = st.req;
    if (req.calls.length >= MAX_CALLS) { req.truncated = true; return fn(); }
    const t0 = performance.now();
    noteRoute(req, args);
    const meta = h.fns[idx], [name, qualname, cls, line, params, defCode, isAsync, endLine] = meta;
    const rec = { id: req.calls.length + 1, parent: st.call ? st.call.id : null, module: h.module, cls, name, qualname, file: h.rel, line, defCode,
      args: params.map((p, i) => [p, secretName(p) ? noted(args[i]) : short(args[i])]), start: req.since() };
    let frame;
    if (LINES && !req.light) {
      frame = new Frame(req, rec, meta, h);
      Object.assign(rec, { endLine, step: req.steps.length }, st.frame ? placeOf(st.frame) : null);
      keepSource(req, h, meta);
    }
    req.calls.push(rec);
    { const now = performance.now(); cost(req, now - t0, now); }
    const returned = (v) => { rec.end = req.since(); if (v !== undefined) rec.returns = short(v); if (frame) frame.returned(v); };
    const left = (e) => { rec.end = req.since(); rec.error = errText(e); if (frame) frame.left(e); };
    let out;
    try { out = als.run({ req, call: rec, frame }, fn, frame); }
    catch (e) { left(e); throw e; }
    if (isAsync && out && typeof out.then === "function") return out.then((v) => { returned(v); return v; }, (e) => { left(e); throw e; });
    returned(out);
    return out;
  };
  Object.defineProperty(globalThis, "__untangle", { value: { f: handleOf, c: call }, enumerable: false, configurable: true });

  /* ---- bodies and headers ---- */
  const headerPairs = (pairs) => pairs.slice(0, 60).map(([k, v]) => {
    const name = String(k), value = Array.isArray(v) ? v.join(", ") : String(v);
    if (!secretName(name) && !/^(set-)?cookie$|^x-api-key$|^proxy-authorization$/i.test(name)) return [name, hideQuery(hideText(value.slice(0, 300)))];
    const scheme = /^([A-Za-z][\w-]*)\s+\S/.exec(value);
    if (/cookie/i.test(name)) for (const part of value.split(/;\s*|,\s*(?=[\w.-]+=)/)) { const v = part.slice(part.indexOf("=") + 1); if (v.length >= 16) { noted(v); try { noted(decodeURIComponent(v)); } catch { /* as it is */ } } }
    else noted(scheme ? value.slice(scheme[1].length).trim() : value);
    return [name, scheme ? `${scheme[1]} <hidden>` : "<hidden>"];
  });
  class Tap {
    constructor() { this.parts = []; this.size = 0; this.total = 0; }
    add(chunk, enc) {
      if (chunk == null) return;
      const b = Buffer.isBuffer(chunk) ? chunk : typeof chunk === "string" ? Buffer.from(chunk, typeof enc === "string" ? enc : "utf8") : Buffer.from(chunk.buffer || chunk);
      this.total += b.length;
      if (this.size < MAX_BODY) { const take = b.subarray(0, MAX_BODY - this.size); this.parts.push(take); this.size += take.length; }
    }
    text(type, encoding) {
      if (!this.total) return null;
      let data = Buffer.concat(this.parts);
      const more = this.total > this.size;
      try {
        if (/gzip/i.test(encoding || "")) data = zlib.gunzipSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
        else if (/deflate/i.test(encoding || "")) data = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
        else if (/br/i.test(encoding || "")) data = zlib.brotliDecompressSync(data);
      } catch { return `<${this.total} bytes, ${encoding}>`; }
      const kind = String(type || "").toLowerCase().split(";")[0].trim();
      if (kind.startsWith("multipart/")) return `<${kind}, ${this.total} bytes>`;
      const textual = !kind || kind.startsWith("text/") || /json|xml|x-www-form-urlencoded|javascript|graphql|yaml|csv|ndjson/.test(kind);
      if (!textual || data.subarray(0, 512).includes(0)) return `<${this.total} bytes${kind ? ", " + kind : ""}>`;
      let text = data.toString("utf8");
      if (/x-www-form-urlencoded/.test(kind)) text = text.split("&").map((p) => { const [k] = p.split("="); let name = k; try { name = decodeURIComponent(k); } catch { /* as it is */ } return secretName(name || "") ? `${k}=<hidden>` : p; }).join("&");
      else text = hideText(text);
      if (text.length > MAX_TEXT) return text.slice(0, MAX_TEXT) + ` … (${this.total}+ bytes, the rest not kept)`;
      return more ? text + ` … (${this.total}+ bytes, the rest not kept)` : text;
    }
  }

  const pairsOf = (flat) => { const out = []; for (let i = 0; i + 1 < flat.length; i += 2) out.push([flat[i], flat[i + 1]]); return out; };

  /* ---- requests ---- */
  function startRequest(req, res) {
    const tp = TRACEPARENT.exec(String(req.headers.traceparent || ""));
    const t0 = performance.now();
    sqliteHooks();
    const r = { trace: tp ? tp[1] : hex(16), span: hex(8), parentSpan: tp ? tp[2] : null, wall: Date.now(), calls: [], hops: [], done: false, truncated: false, sqlCount: 0, sqlSkipped: 0, steps: [], stepsTruncated: false, sources: {}, fns: new Set(), hits: new Map(), texts: new Map(),
      method: req.method, path: hideQuery(req.url), cost: 0, secrets: new Set(), light: LINES && active >= 2 && tooBusy(), bodyIn: new Tap(), bodyOut: new Tap(), since: () => Math.round((performance.now() - t0) * 1000) / 1000 };
    active++;
    const emit = req.emit; // the request's body, as the program reads it, without reading it ourselves
    req.emit = function (event, chunk) { if (event === "data") r.bodyIn.add(chunk); return emit.apply(this, arguments); };
    const write = res.write, end = res.end, writeHead = res.writeHead;
    res.writeHead = function (status, a, b) { // headers given here aren't in res.getHeaders()
      try { const h = typeof a === "object" && a ? a : b; if (h) r.headersOut = Array.isArray(h) ? (Array.isArray(h[0]) ? h : pairsOf(h)) : Object.entries(h); } catch { /* as they are */ }
      return writeHead.apply(this, arguments);
    };
    res.write = function (chunk, enc) { try { r.bodyOut.add(chunk, enc); } catch { /* never break the response */ } return write.apply(this, arguments); };
    res.end = function (chunk, enc) { try { if (chunk && typeof chunk !== "function") r.bodyOut.add(chunk, enc); } catch { /* as above */ } return end.apply(this, arguments); };
    const finish = () => {
      if (r.done) return;
      if (functions) functions.finish(r, r.base);
      r.done = true;
      active--;
      r.duration = r.since();
      const t = performance.now();
      try { const doc = als.run({ req: r }, toDoc, r, req, res); deliver(doc, cleared(doc, r.secrets)); } catch { /* never break the program */ }
      { const now = performance.now(); cost(null, now - t, now); }
    };
    res.once("finish", finish);
    res.once("close", finish);
    return r;
  }
  /** The route the framework matched, "/users/{id}" for /users/42, so untangled docs can tell routes from paths.
      Express (and Nest on it) leaves it on the request; Fastify and Koa on what they give your handler (noteRoute). */
  function routeOf(r, req) {
    try {
      let t = r.route || (req.route && typeof req.route.path === "string" ? (req.baseUrl || "") + req.route.path : null);
      if (typeof t !== "string") return null;
      const parts = (p) => String(p).split("?")[0].split("/").filter(Boolean).length;
      if (!r.route && !/[*{(?+]/.test(t) && parts(t) !== parts(r.path)) return null; // where it's mounted was lost: better none than half of it
      t = t.replace(/:(\w+)(\([^)]*\))?[?*+]?/g, "{$1}").replace(/\{\/?\*(\w+)\}|\/\*(\w+)/g, (m, a, b) => `/{${a || b}}`.replace(/^\/(?=\{)/, m.startsWith("/") || m.startsWith("{/") ? "/" : "")); // Express 5: /*rest
      return t.length > 1 ? t.replace(/\/$/, "") : t || "/";
    } catch { return null; }
  }
  const noteRoute = (req, args) => {
    if (req.route || req.calls.length > 50) return;
    const a = args[0];
    if (!a || typeof a !== "object" || util.types.isProxy(a)) return;
    try { const t = (a.routeOptions && a.routeOptions.url) || (a.req && a.res && a._matchedRoute); if (typeof t === "string") req.route = t;
      // Express: now, while the router it's in is at work. By the time a request has failed, where that's mounted is forgotten
      else if (a.route && typeof a.route.path === "string") req.route = (a.baseUrl || "") + a.route.path;
    } catch { /* not theirs */ }
  };
  function toDoc(r, req, res) {
    const outHeaders = [...Object.entries(res.getHeaders ? res.getHeaders() : {}), ...(r.headersOut || [])];
    const typeOut = (res.getHeader && res.getHeader("content-type")) || (outHeaders.find(([k]) => /^content-type$/i.test(k)) || [])[1];
    const encodingOut = (res.getHeader && res.getHeader("content-encoding")) || (outHeaders.find(([k]) => /^content-encoding$/i.test(k)) || [])[1];
    const inPairs = []; for (let i = 0; i < (req.rawHeaders || []).length; i += 2) inPairs.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
    const route = routeOf(r, req);
    const request = { method: r.method, path: r.path, ...(route ? { route } : {}), status: res.statusCode, requestHeaders: headerPairs(inPairs), responseHeaders: headerPairs(outHeaders) };
    const bodyIn = r.bodyIn.text(req.headers["content-type"], req.headers["content-encoding"]);
    const bodyOut = r.bodyOut.text(typeOut, encodingOut);
    if (bodyIn) request.requestBody = bodyIn;
    if (bodyOut) request.responseBody = bodyOut;
    for (const h of r.hops) if (h.end == null) h.end = r.duration;
    for (const c of r.calls) if (c.end == null) c.end = r.duration;
    return { format: "untangle-code-trace", version: 2, language: "javascript", node: process.version, service: SERVICE, root: HOST_ROOT || ROOT,
      command: process.argv.slice(1).map((a) => (path.isAbsolute(a) && a.startsWith(ROOT) ? path.relative(ROOT, a) || "." : hideText(a))),
      trace: r.trace, span: r.span, parentSpan: r.parentSpan, request, startedAt: r.wall, duration: r.duration, truncated: r.truncated, ...(r.light ? { light: true } : {}),
      messaging: null, hops: r.hops, calls: r.calls, ...(r.sqlSkipped ? { sqlSkipped: r.sqlSkipped } : {}),
      ...(LINES ? { steps: r.steps, sources: r.sources, stepsTruncated: r.stepsTruncated, varsPerLine: VARS_PER_LINE } : {}) };
  }
  for (const Server of [http.Server, https.Server]) {
    const emit = Server.prototype.emit;
    Server.prototype.emit = function (event, req, res) {
      if (!recording || event !== "request" || !req || !res || als.getStore()) return emit.apply(this, arguments);
      if (!RECORD_HEALTH && /^(GET|HEAD)$/.test(req.method) && HEALTH.test(String(req.url || "").split("?")[0])) return emit.apply(this, arguments);
      let r;
      try { r = startRequest(req, res); } catch { return emit.apply(this, arguments); }
      r.base = { req: r, call: null };
      if (functions) functions.begin(r);
      return als.run(r.base, () => emit.apply(this, arguments));
    };
  }

  /* ---- calls out ---- */
  function addHop(st, fields) {
    const hop = { ...fields, caller: st.call ? st.call.id : null, at: st.req.since() };
    if (st.frame) Object.assign(hop, placeOf(st.frame), { step: st.req.steps.length }); // made by the step before this index
    else if (st.call) Object.assign(hop, { callFile: st.call.file, callLine: st.call.line, callCode: st.call.defCode });
    st.req.hops.push(hop);
    return hop;
  }
  const newHop = (st, method, host, pathname, scheme) =>
    addHop(st, { span: hex(8), method: String(method || "GET").toUpperCase(), scheme, host: String(host || ""), path: hideQuery(pathname) });
  const hostOf = (host, port, scheme) => { const h = String(host || "").replace(/:(80|443)$/, ""); return port && !((scheme === "http" && +port === 80) || (scheme === "https" && +port === 443)) && !/:\d+$/.test(h) ? `${h}:${port}` : h; };
  for (const [mod, scheme] of [[http, "http"], [https, "https"]]) {
    const request = mod.request;
    mod.request = function (...args) {
      const creq = request.apply(this, args);
      const st = als.getStore();
      if (!st || st.req.done) return creq;
      try {
        const hop = newHop(st, creq.method, hostOf(creq.getHeader("host") || creq.host, null, scheme), creq.path, scheme);
        if (!creq.headersSent) creq.setHeader("traceparent", `00-${st.req.trace}-${hop.span}-01`);
        creq.once("response", (res) => { hop.status = res.statusCode; res.once("end", () => { hop.end ??= st.req.since(); }); });
        creq.once("error", (e) => { hop.error = errText(e); hop.end ??= st.req.since(); });
        creq.once("close", () => { hop.end ??= st.req.since(); });
      } catch { /* never break the program's request */ }
      return creq;
    };
    mod.get = function (...args) { const r = mod.request.apply(this, args); r.end(); return r; };
  }
  try { nodeModule.syncBuiltinESMExports(); } catch { /* old Node: import { request } from "http" keeps the original */ }
  const fetching = new WeakMap(); // fetch: undici's request → its hop
  const sub = (name, fn) => { try { diagnosticsChannel.subscribe(name, (m) => { try { fn(m); } catch { /* never break fetch */ } }); } catch { /* an older Node */ } };
  sub("undici:request:create", ({ request }) => {
    const st = als.getStore();
    if (!st || st.req.done) return;
    let u; try { u = new URL(request.origin); } catch { return; }
    const scheme = u.protocol.replace(":", "");
    const hop = newHop(st, request.method, hostOf(u.hostname, u.port, scheme), request.path, scheme);
    request.addHeader("traceparent", `00-${st.req.trace}-${hop.span}-01`);
    fetching.set(request, { hop, req: st.req });
  });
  sub("undici:request:headers", ({ request, response }) => { const f = fetching.get(request); if (f) f.hop.status = response.statusCode; });
  sub("undici:request:trailers", ({ request }) => { const f = fetching.get(request); if (f) f.hop.end ??= f.req.since(); });
  sub("undici:request:error", ({ request, error }) => { const f = fetching.get(request); if (f) { f.hop.error = errText(error); f.hop.end ??= f.req.since(); } });

  /* ---- database calls: each query a "sql" hop, each Redis command a "redis" one, as flowtrace.py makes them ---- */
  const MAX_SQL = 1000;
  const MARK = Symbol.for("untangle.wrapped");
  const oneLine = (t) => { const x = String(t ?? "").replace(/\s+/g, " ").trim(); return x.length <= 4000 ? x : x.slice(0, 3999) + "…"; };
  /** A query about to run in a request: { req, hop }, or null (no request, or past MAX_SQL, counted). */
  function startSql(db, statement, params) {
    const st = als.getStore();
    if (!st || st.req.done) return null;
    if (st.req.sqlCount >= MAX_SQL) { st.req.sqlSkipped++; return null; }
    st.req.sqlCount++;
    const hop = addHop(st, { kind: "sql", db, statement: oneLine(statement) });
    const hasParams = params != null && !(Array.isArray(params) && !params.length) && !(typeof params === "object" && !Array.isArray(params) && !Object.keys(params).length);
    if (hasParams) hop.params = short(params, 300);
    return { req: st.req, hop };
  }
  function endSql(p, { rows, error } = {}) {
    if (!p || p.hop.end != null) return;
    p.hop.end = p.req.since();
    if (error) p.hop.error = errText(error);
    else if (Number.isInteger(rows) && rows >= 0) p.hop.rows = rows;
  }
  /** Calls fn (a driver's query method) and ends the hop when it's done: through its callback (the last
      function argument), the promise it returns (returned chained, so an unhandled rejection stays one), or the
      'end' and 'error' events of what it returns (a query object). */
  function timed(p, self, fn, argsLike, rowsOf) {
    const args = Array.from(argsLike);
    let at = -1;
    for (let i = args.length - 1; i >= 0; i--) if (typeof args[i] === "function") { at = i; break; }
    if (at >= 0) {
      const cb = args[at];
      args[at] = function (err, res) { try { endSql(p, err ? { error: err } : { rows: rowsOf(res) }); } catch { /* never break the callback */ } return cb.apply(this, arguments); };
    }
    let out;
    try { out = fn.apply(self, args); } catch (e) { endSql(p, { error: e }); throw e; }
    if (at < 0 && out && typeof out.then === "function") return out.then((r) => { try { endSql(p, { rows: rowsOf(r) }); } catch { /* as it is */ } return r; }, (e) => { endSql(p, { error: e }); throw e; });
    if (at < 0 && out && typeof out.once === "function") { out.once("error", (e) => endSql(p, { error: e })); out.once("end", () => endSql(p)); }
    return out;
  }
  /** The object of a prototype chain that defines name (where a method is to be wrapped), if it isn't wrapped yet. */
  const owner = (proto, name) => { for (let o = proto; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) if (Object.prototype.hasOwnProperty.call(o, name)) return o[name] && !o[name][MARK] ? o : null; return null; };
  const wrap = (obj, name, make) => { const orig = obj[name]; const w = make(orig); w[MARK] = true; obj[name] = w; };

  // pg (node-postgres; Knex, Sequelize, TypeORM and Prisma's pg adapter use it): Client#query, which Pool#query calls
  function pgHooks(Client) {
    const o = owner(Client.prototype, "query");
    if (!o) return;
    const rowsOf = (r) => (Array.isArray(r) ? r.reduce((t, x) => t + (x && Number.isInteger(x.rowCount) ? x.rowCount : 0), 0) : r && r.rowCount);
    wrap(o, "query", (query) => function (config, values) {
      if (config == null) return query.apply(this, arguments);
      const text = typeof config === "string" ? config : config.text;
      const params = Array.isArray(values) ? values : config && config.values;
      const db = `${this.database || (this.connectionParameters && this.connectionParameters.database) || "postgres"} (postgresql)`;
      const p = startSql(db, text, params);
      if (!p) return query.apply(this, arguments);
      if (typeof config.submit === "function" && typeof config.once === "function") { // a Query or Cursor object: its events
        config.once("end", (r) => endSql(p, { rows: rowsOf(r) }));
        config.once("error", (e) => endSql(p, { error: e }));
        return query.apply(this, arguments);
      }
      return timed(p, this, query, arguments, rowsOf);
    });
  }
  // mysql2 and mysql: a connection's query and execute (a pool's go through a connection's; mysql2/promise calls them)
  function mysqlHooks(Connection, dialect) {
    const rowsOf = (r) => (Array.isArray(r) ? (r.length && (Array.isArray(r[0]) || (r[0] && r[0].constructor && r[0].constructor.name === "ResultSetHeader")) ? undefined : r.length)
      : r && Number.isInteger(r.affectedRows) ? r.affectedRows : undefined);
    for (const name of ["query", "execute"]) {
      const o = owner(Connection.prototype, name);
      if (!o) continue;
      wrap(o, name, (run) => function (sql, values) {
        const text = typeof sql === "string" ? sql : sql && sql.sql;
        if (text == null) return run.apply(this, arguments);
        const params = values != null && typeof values !== "function" ? values : sql && sql.values;
        const p = startSql(`${(this.config && this.config.database) || dialect} (${dialect})`, text, params);
        return p ? timed(p, this, run, arguments, rowsOf) : run.apply(this, arguments);
      });
    }
  }
  // MongoDB: the driver's command monitoring, switched on before a client connects (Mongoose uses this driver)
  const MONGO_SKIP = new Set(["hello", "ismaster", "isMaster", "saslStart", "saslContinue", "authenticate", "getnonce", "endSessions", "ping", "buildInfo", "buildinfo", "killCursors"]);
  const MONGO_NOISE = new Set(["lsid", "$db", "$clusterTime", "$readPreference", "txnNumber", "autocommit", "startTransaction", "apiVersion", "apiStrict", "apiDeprecationErrors", "signature", "$client"]);
  const bsonPlain = (v, depth = 0) => {
    if (v == null || typeof v !== "object") return typeof v === "bigint" ? String(v) : v;
    if (depth > 6) return "…";
    if (v._bsontype === "ObjectId" || v._bsontype === "ObjectID") return `ObjectId('${v.toHexString ? v.toHexString() : v}')`;
    if (v._bsontype) return String(v);
    if (v instanceof Date) return v.toISOString();
    if (Buffer.isBuffer(v)) return `<${v.length} bytes>`;
    if (Array.isArray(v)) return v.length > 50 ? [...v.slice(0, 50).map((x) => bsonPlain(x, depth + 1)), `… ${v.length - 50} more`] : v.map((x) => bsonPlain(x, depth + 1));
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = secretName(k) ? "<hidden>" : bsonPlain(x, depth + 1);
    return o;
  };
  function mongoStatement(name, command) {
    const collection = name === "getMore" ? command.collection : command[name];
    const rest = {};
    for (const [k, v] of Object.entries(command || {})) if (k !== name && !MONGO_NOISE.has(k) && !(name === "getMore" && k === "collection") && !(k === "ordered" && v === true)) rest[k] = v;
    let body = "";
    try { body = Object.keys(rest).length ? JSON.stringify(bsonPlain(rest)) : ""; } catch { body = ""; }
    return [name, typeof collection === "string" ? collection : "", body].filter(Boolean).join(" ");
  }
  function mongoRows(name, reply) {
    try {
      if (["find", "aggregate", "getMore"].includes(name)) { const c = reply.cursor || {}, b = c.firstBatch || c.nextBatch; return b ? b.length : undefined; }
      if (["insert", "update", "delete", "count"].includes(name)) return Number(reply.n);
      if (name === "findAndModify") return reply.value != null ? 1 : 0;
      if (name === "distinct") return (reply.values || []).length;
    } catch { /* not known */ }
    return undefined;
  }
  let mongoWatch = null; // for clients that are connected already
  function mongoHooks(MongoClient) {
    const o = owner(MongoClient.prototype, "connect");
    if (!o) return;
    const watch = (client) => {
      if (!client[MARK]) {
        client[MARK] = true;
        try {
          client.monitorCommands = true;
          const running = new Map(), key = (e) => `${e.requestId}|${e.connectionId}`;
          client.on("commandStarted", (e) => {
            if (MONGO_SKIP.has(e.commandName)) return;
            const p = startSql(`${e.databaseName} (mongodb)`, mongoStatement(e.commandName, e.command), null);
            if (p) { p.hop.mongo = true; running.set(key(e), p); }
          });
          client.on("commandSucceeded", (e) => {
            const p = running.get(key(e));
            if (!p) return;
            running.delete(key(e));
            const reply = e.reply || {}, errors = reply.writeErrors || (reply.writeConcernError ? [reply.writeConcernError] : null);
            const error = ["insert", "update", "delete"].includes(e.commandName) && errors && errors.length
              ? { name: [11000, 11001, 12582].includes(errors[0].code) ? "DuplicateKeyError" : "WriteError", message: errors[0].errmsg || "write failed" } : null;
            endSql(p, error ? { error } : { rows: mongoRows(e.commandName, reply) });
          });
          client.on("commandFailed", (e) => { const p = running.get(key(e)); if (p) { running.delete(key(e)); endSql(p, { error: e.failure || { name: "OperationFailure", message: "failed" } }); } });
        } catch { /* recorded without queries */ }
      }
    };
    wrap(o, "connect", (connect) => function () { watch(this); return connect.apply(this, arguments); });
    mongoWatch = watch;
  }
  // ioredis: each command as it's sent (once: a command queued while connecting is sent again later)
  const REDIS_HIDE_ALL = new Set(["AUTH", "HELLO", "MIGRATE", "CONFIG", "ACL"]);
  const redisText = (v, max) => { const t = Buffer.isBuffer(v) || typeof v === "string" ? hideText(String(v).slice(0, 5000)) : short(v, max); return t.length > max ? t.slice(0, max - 1) + "…" : t; };
  function redisCommand(name, args) {
    const cmd = String(name || "?").toUpperCase(), rest = Array.isArray(args) ? args : [];
    if (REDIS_HIDE_ALL.has(cmd)) return [cmd, rest.length ? "<hidden>" : "", true];
    const secret = rest.length > 0 && secretName(redisText(rest[0], 200).replace(/[:.{}/]+/g, "_"));
    const parts = rest.slice(0, 12).map((a, i) => (i === 0 ? redisText(a, 120) : secret ? "<hidden>" : redisText(a, 60)));
    if (rest.length > 12) parts.push(`… ${rest.length - 12} more`);
    return [cmd, parts.join(" "), secret];
  }
  function ioredisHooks(Redis) {
    const o = owner(Redis.prototype, "sendCommand");
    if (!o) return;
    wrap(o, "sendCommand", (send) => function (command) {
      const st = als.getStore();
      // not while it connects: its own CLIENT SETINFO and ready check (what the program sent meanwhile waits, and comes again)
      if (st && !st.req.done && this.status === "ready" && command && command.name && !command[MARK] && typeof command.resolve === "function") {
        command[MARK] = true;
        try {
          const opt = this.options || {}, [cmd, args, secret] = redisCommand(command.name, command.args);
          const hop = addHop(st, { kind: "redis", db: opt.path ? `redis (${path.basename(opt.path)})` : `redis (${opt.host || "localhost"}:${opt.port || 6379}/${opt.db || 0})`, command: cmd, args });
          const resolve = command.resolve, reject = command.reject, req = st.req;
          command.resolve = (v) => { hop.end ??= req.since(); if (v != null) hop.result = secret ? "<hidden>" : redisText(v, 200); return resolve(v); };
          command.reject = (e) => { hop.end ??= req.since(); hop.error = errText(e); return reject(e); };
        } catch { /* sent as it is */ }
      }
      return send.apply(this, arguments);
    });
  }
  // A driver's classes, as each of its files is loaded (their names, in pg, mysql2, mysql, mongodb and ioredis)
  const DRIVER = /[\\/]node_modules[\\/](pg|mysql2|mysql|mongodb|ioredis)[\\/]/;
  function driverHooks(filename, exports) {
    const m = DRIVER.exec(filename);
    if (!m || !exports || (typeof exports !== "object" && typeof exports !== "function")) return;
    const classes = new Set([exports, exports.default, ...Object.values(exports)].filter((c) => typeof c === "function" && c.prototype));
    for (const C of classes) {
      try {
        if (m[1] === "pg" && C.name === "Client" && typeof C.prototype.query === "function") pgHooks(C);
        // not mysql2/promise's PromiseConnection: it calls a connection's query, which is wrapped
        else if ((m[1] === "mysql2" || m[1] === "mysql") && /Connection$/.test(C.name) && !/^Promise/.test(C.name) && typeof C.prototype.query === "function") mysqlHooks(C, "mysql");
        else if (m[1] === "mongodb" && C.name === "MongoClient") mongoHooks(C);
        else if (m[1] === "ioredis" && C.name === "Redis" && typeof C.prototype.sendCommand === "function") ioredisHooks(C);
      } catch { /* that driver isn't recorded */ }
    }
  }
  // node:sqlite (built in): once the program has loaded it (looked for as each request starts, so it isn't loaded here)
  let sqliteDone = false;
  function sqliteHooks() {
    if (sqliteDone) return;
    try {
      if (!(process.moduleLoadList || []).some((n) => n === "NativeModule sqlite" || n === "Internal Binding sqlite") || typeof process.getBuiltinModule !== "function") return;
      const sqlite = process.getBuiltinModule("node:sqlite");
      if (!sqlite || !sqlite.StatementSync) return;
      sqliteDone = true;
      const run = (fn, statement, params, rowsOf, self, args) => {
        const p = startSql(`${dbs.get(self) || nameOf(self) || "sqlite"} (sqlite)`, statement, params && params.length ? (params.length === 1 ? params[0] : params) : null);
        if (!p) return fn.apply(self, args);
        try { const r = fn.apply(self, args); endSql(p, { rows: rowsOf(r) }); return r; } catch (e) { endSql(p, { error: e }); throw e; }
      };
      const dbs = new WeakMap(); // a statement → its database's file
      const nameOf = (db) => { try { return typeof db.location === "function" ? path.basename(db.location() || "") || "memory" : null; } catch { return null; } }; // Node 22.16 or newer tells
      const prepare = owner(sqlite.DatabaseSync.prototype, "prepare");
      if (prepare) wrap(prepare, "prepare", (fn) => function (...args) { const s = fn.apply(this, args), n = nameOf(this); if (n) dbs.set(s, n); return s; });
      const rows = { run: (r) => r && Number(r.changes), get: (r) => (r === undefined ? 0 : 1), all: (r) => (Array.isArray(r) ? r.length : undefined) };
      for (const name of Object.keys(rows)) {
        const o = owner(sqlite.StatementSync.prototype, name);
        if (o) wrap(o, name, (fn) => function (...args) { return run(fn, this.sourceSQL, args, rows[name], this, args); });
      }
      const db = owner(sqlite.DatabaseSync.prototype, "exec");
      if (db) wrap(db, "exec", (fn) => function (sql) { return run(fn, sql, null, () => undefined, this, arguments); });
    } catch { /* not recorded */ }
  }

  if (!ATTACHED) globalThis.__untangle.sqlite = sqliteHooks;

  /* ---- sending a recording: to Untangle, else into the folder ---- */
  const unsent = new Map(); // id → [doc, text]: sent at exit into the folder if Untangle hasn't answered yet
  let nextId = 0, unsentSize = 0, dropped = 0;
  let left = 0, leftSize = 0, leftSaid = false; // recordings left as files since Untangle last answered
  function writeFile(doc, text) {
    if (!RUNS) return;
    if (COLLECTOR && (left >= 2000 || leftSize > 100e6)) { // Untangle isn't there: files for it to find when it's back, but not without end
      if (!leftSaid) { leftSaid = true; process.stderr.write(`untangled: ${left} recordings are waiting for Untangle in ${RUNS}: no more are kept until it answers (the program goes on as usual)\n`); }
      return;
    }
    left++; leftSize += text.length;
    try {
      const file = path.join(RUNS, `${doc.trace}-${String(doc.service).replace(/[^\w.-]+/g, "-")}-${doc.span}.json`);
      fs.writeFileSync(file + ".tmp", text);
      fs.renameSync(file + ".tmp", file);
      written++;
      lost = 0;
    } catch (e) { // a full disk: said once a minute, not for every request
      lost++;
      if (Date.now() - lostSaid > 60_000) { lostSaid = Date.now(); process.stderr.write(`untangled: ${lost} recording${lost === 1 ? "" : "s"} lost, ${RUNS} can't be written: ${e.message} (the program goes on as usual)\n`); }
    }
  }
  function trouble(why) {
    downUntil = Date.now() + 5000;
    if (!warned) { warned = true; process.stderr.write(`untangled: couldn't send a recording to Untangle at ${COLLECTOR} (${why}); until it answers they're written to the recordings folder instead\n`); }
  }
  function deliver(doc, text) {
    if (!ATTACHED) process.stderr.write(`untangled: recorded ${doc.request.method} ${doc.request.path} (${doc.calls.length} calls)\n`);
    if (!COLLECTOR || Date.now() < downUntil) return writeFile(doc, text);
    if (unsentSize > 64e6) { // made faster than they can be sent: they mustn't fill the program's memory
      if (!dropped++) process.stderr.write("untangled: recordings are made faster than they can be kept: some are left out (the program goes on as usual)\n");
      return;
    }
    const id = nextId++;
    unsent.set(id, [doc, text]);
    unsentSize += text.length;
    zlib.gzip(text, (err, body) => {
      if (err) { unsent.delete(id); unsentSize -= text.length; return writeFile(doc, text); }
      const done = (ok, why) => { if (!unsent.has(id)) return; unsent.delete(id); unsentSize -= text.length; if (ok) { sent++; left = leftSize = 0; leftSaid = false; } else { trouble(why); writeFile(doc, text); } };
      try {
        const r = sendRequest(COLLECTOR, { method: "POST", timeout: 10000, headers: { "Content-Type": "application/x-untangle-recording+gzip", "X-Untangle-Token": TOKEN, "Content-Length": body.length } },
          (res) => { res.resume(); res.once("end", () => done(res.statusCode === 200, `it answered ${res.statusCode}`)); res.once("error", (e) => done(false, e.message)); });
        r.once("timeout", () => r.destroy(new Error("no answer")));
        r.once("error", (e) => done(false, e.code || e.message));
        r.end(body);
      } catch (e) { done(false, e.message); }
    });
  }
  const saveUnsent = () => { for (const [doc, text] of unsent.values()) writeFile(doc, text); unsent.clear(); };
  // Ctrl+C or a stop ends Node without its exit handlers: what wasn't sent yet goes into the folder first, then the
  // signal does what it would have done (unless the program handles it itself)
  for (const sig of COLLECTOR ? ["SIGINT", "SIGTERM"] : []) {
    const onSignal = () => { saveUnsent(); if (process.listenerCount(sig) === 0) process.kill(process.pid, sig); };
    try { process.once(sig, onSignal); } catch { /* not on this platform */ }
  }
  process.once("exit", () => {
    saveUnsent();
    if (!ATTACHED && (sent || written)) process.stderr.write(`untangled: ${sent + written} request${sent + written === 1 ? "" : "s"} ${written ? `recorded (${written} in ${RUNS})` : "sent to Untangle"}\n`);
  });

  /* ---- your files: CommonJS as they're compiled, ES modules through the load hook ---- */
  const require = createRequire(import.meta.url);
  const Module = require("node:module");
  const compile = Module.prototype._compile;
  Module.prototype._compile = function (content, filename, ...rest) {
    if (!ATTACHED && inside(filename)) {
      try {
        const text = String(content), typed = /^(module|commonjs)-typescript$/.exec(rest[0]), kind = typed ? typed[1] : rest[0], js = typed ? stripped(text) : text;
        const changed = js == null ? null : transform(js, filename, kind === "module" ? "module" : "script", { lines: LINES, text });
        if (changed != null) { content = changed; if (typed) rest[0] = kind; }
      } catch { /* as it is */ }
    }
    const out = compile.call(this, content, filename, ...rest);
    if (filename.includes("node_modules")) driverHooks(filename, this.exports);
    return out;
  };
  const load = Module.prototype.require; // node:sqlite, as soon as the program requires it
  Module.prototype.require = function (id) {
    const out = load.apply(this, arguments);
    if (!sqliteDone && (id === "node:sqlite" || id === "sqlite")) sqliteHooks();
    return out;
  };
  if (!ATTACHED && typeof nodeModule.register === "function") {
    // Hooks registered last are given the others' result: the recorder's are added again after any the program adds, which
    // may be what makes JavaScript of its files (tsx). A file that's wrapped already is left alone.
    const { register, registerHooks } = nodeModule;
    if (typeof registerHooks === "function") {
      // In the program's own thread. module.register's thread, even with a hook that does nothing, changes the order in
      // which Node loads a program's CommonJS files: one with a circular require can then fail to start (Uptime Kuma)
      const add = () => { try { registerHooks.call(nodeModule, { load: (url, context, nextLoad) => wrapped(url, nextLoad(url, context)) }); } catch { /* ES modules then aren't wrapped */ } };
      add();
      nodeModule.registerHooks = function (...args) { const r = registerHooks.apply(this, args); add(); return r; };
    } else { // Node before 22.15
      const ours = new URL("?hooks", import.meta.url);
      let n = 0;
      const add = () => { try { register.call(nodeModule, n++ ? `${ours.href}&n=${n}` : ours); } catch { /* as above */ } };
      add();
      nodeModule.register = function (...args) { const r = register.apply(this, args); add(); return r; };
    }
    nodeModule.syncBuiltinESMExports();
  }

  /* ---- untangled attach: this file was loaded into a program already running (bin/node-attach.mjs does it) ---- */
  if (!ATTACHED) return;
  let attached = false, lease = null, starting = null;
  const detach = () => {
    if (!attached) return false;
    attached = recording = false;
    clearInterval(lease);
    clearTimeout(starting);
    if (functions) functions.stop();
    functions = null;
    // tells untangled attach, which waits for it; on Windows a new file can be refused for a moment
    const said = ENV.UNTANGLE_LEASE && `${ENV.UNTANGLE_LEASE}.done-${process.pid}`;
    const say = (tries) => { try { fs.writeFileSync(said, ""); } catch { if (tries) setTimeout(say, 200, tries - 1).unref(); } };
    if (said) say(10);
    return true;
  };
  /** Starts recording with these settings (UNTANGLE_ROOT, UNTANGLE_RUNS...). Gives { files, functions } once the
      functions loaded so far can be recorded; requests are recorded from the moment the inspector is closed again. */
  const attach = async (env) => {
    if (attached && ENV.UNTANGLE_LEASE && !fs.existsSync(ENV.UNTANGLE_LEASE)) detach(); // the last one has stopped: it was about to be seen
    if (attached) return { already: true };
    attached = true;
    ENV = env;
    ROOT = real(ENV.UNTANGLE_ROOT || process.cwd());
    LINES = yes(ENV.UNTANGLE_LINES);
    settings();
    for (const [file, m] of Object.entries(Module._cache || {})) if (file.includes("node_modules")) driverHooks(file, m && m.exports);
    let found = { files: 0, functions: 0 };
    if (!yes(ENV.UNTANGLE_INSPECTOR_OPEN)) try {
      const { live } = await import("./untangle-node-live.mjs");
      functions = live({ als, Frame, short, errText, secretName, keepSource, placeOf, noteRoute, register: (file, fns, text) => Object.assign(handleOf(file, fns), { text }), limits: () => ({ calls: MAX_CALLS, lines: LINES }) });
      // MongoDB clients connected already, and their connections, which each keep their own switch
      const mongo = Object.entries(Module._cache || {}).filter(([f]) => /[\\/]node_modules[\\/]mongodb[\\/]/.test(f)).map(([, m]) => m.exports).filter(Boolean);
      const alive = (name) => [...new Set(mongo.map((e) => e[name]).filter((C) => typeof C === "function"))].flatMap((C) => functions.instances(C.prototype));
      if (mongoWatch) for (const c of alive("MongoClient")) mongoWatch(c);
      if (mongoWatch) for (const c of alive("Connection")) c.monitorCommands = true;
      found = await functions.arm();
    } catch (e) { found.error = e.message; if (functions) functions.stop(); functions = null; }
    // While another debugger is connected, each pause would stop the program for it: the inspector is closed first,
    // unless the program had it open itself. untangled attach keeps its connection until then (see node-attach.mjs).
    const start = () => {
      delete globalThis.__untangle$attaching;
      if (!attached) return;
      if (!yes(ENV.UNTANGLE_INSPECTOR_OPEN)) require("./node-import.cjs").close();
      recording = true;
    };
    starting = setTimeout(start, 50); // its answer has been sent by then
    // untangled attach renews this file while it runs: once it's gone, or two minutes old, recording stops by itself
    const file = ENV.UNTANGLE_LEASE;
    if (file) {
      let missed = 0;
      lease = setInterval(() => {
        let kept = false;
        try { kept = Date.now() - fs.statSync(file).mtimeMs < 120000; } catch { missed = 9; }
        missed = kept ? 0 : missed + 1;
        if (missed > 3) detach();
      }, 1000);
      lease.unref();
    }
    return found;
  };
  Object.assign(globalThis.__untangle, { attach, detach });
}
