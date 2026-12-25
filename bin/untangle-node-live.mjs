/* The part of the Node recorder that works on a program already running (untangled attach): its functions are loaded,
   so they can't be rewritten as they load (what untangle-node.mjs does under untangled up). V8's debugger is used
   instead, from inside the program, through a session of node:inspector: nothing in the program changes, and
   disconnecting takes it all away.

   How:
   - Each file of yours is read from V8 and gone through once (walk, in untangle-node.mjs), and breakpoints with a
     condition are set: where each function starts, before each statement, in catch blocks and at each return. V8
     evaluates a condition inside the function, with its variables: __untangle$live.S(3,1,12,{a,b}) reports line 12 of
     function 1 of file 3, with a and b. Files loaded later are gone through as they're loaded.
   - What a return gives can't be read from a condition, unless it's a plain variable or value. Those breakpoints
     pause, and the Debugger.paused event has the value. In a session of the program's own thread a pause is only
     that event: the program goes on as soon as it has been handled. That's also why nothing here may run while another
     debugger is connected: it would be shown each pause, and the program would wait for it.
   - Errors: Debugger.setPauseOnExceptions tells of each one thrown. V8 doesn't, on a line whose breakpoint's condition
     said false, so some say true: a throw, a line that runs for the first time, and one where an error went by
     unseen (suspect). An error nothing told of still ends its call, as "an exception".
   - Which call is running: each has an entry in the request's AsyncLocalStorage, set from the condition where it
     starts and undone at its return. A call left by an error, or waiting in an await, doesn't undo it, so each report
     finds its own function in the chain of entries (find), and ends what an error left above it (settle).

   Costs, measured: about 0.1 ms a line, and 1 to 2 ms a pause, more the more breakpoints there are (5 ms with 8,000).
   So a function only gets the breakpoint where it starts, and the others when it first runs in a request (equip); a
   line that comes up again and again in a request loses its breakpoint until the request is over (HOT); and
   breakpoints are off while no request is running. */
import inspector from "node:inspector";
import v8 from "node:v8";
import { fileURLToPath } from "node:url";
import { parse, walk, varsOf, minified, inside, written, asWritten } from "./untangle-node.mjs";

const NO_SPARKPLUG = /--no-?sparkplug|--jitless/.test(`${process.execArgv.join(" ")} ${process.env.NODE_OPTIONS || ""}`); // the program's own choice
const TWICE = Number(process.versions.v8.split(".")[0]) < 13;
const UNSEEN = "(what it returned wasn't seen)";
const MAX_PAUSES = 300, HOT = 150, LONG_REQUEST = 60000;

/* ---------------- what to set where, in one file ---------------- */

/** An expression that can be read again without doing anything: a variable, a value, or lists and objects of them. */
function plain(n) {
  if (!n) return true;
  switch (n.type) {
    case "Identifier": case "ThisExpression": return true;
    case "Literal": return !n.regex;
    case "TemplateLiteral": return !n.expressions.length;
    case "UnaryExpression": return n.operator === "!" || n.operator === "typeof" || n.operator === "void" ? plain(n.argument) : n.operator === "-" && n.argument.type === "Literal";
    case "LogicalExpression": return plain(n.left) && plain(n.right);
    case "ConditionalExpression": return plain(n.test) && plain(n.consequent) && plain(n.alternate);
    case "BinaryExpression": return (n.operator === "===" || n.operator === "!==") && plain(n.left) && plain(n.right);
    case "ArrayExpression": return n.elements.every((e) => e && e.type !== "SpreadElement" && plain(e));
    case "ObjectExpression": return n.properties.every((p) => p.type === "Property" && p.kind === "init" && !p.computed && !p.method && plain(p.value));
    default: return false;
  }
}

/** Where V8 stops for a statement: at what it evaluates first (and, for a loop, evaluates once). */
function startOf(n) {
  switch (n.type) {
    case "VariableDeclaration": { const d = n.declarations.find((x) => x.init); return d ? d.init : null; }
    case "ExpressionStatement": case "ReturnStatement": case "ThrowStatement": case "BreakStatement": case "ContinueStatement": case "DebuggerStatement": case "IfStatement": case "SwitchStatement": case "WithStatement": return n;
    case "ForInStatement": case "ForOfStatement": return n.right;
    case "ForStatement": return n.init ? (n.init.type === "VariableDeclaration" ? startOf(n.init) || n.test : n.init) : n.test;
    case "WhileStatement": return n.test;
    case "ClassDeclaration": return n;
    default: return null; // blocks and the like: their statements have their own
  }
}
/** The statement a list really starts with: the first of a block or a try. */
function firstOf(list) {
  for (const n of list) {
    if (n.directive || n.type === "FunctionDeclaration" || n.type === "EmptyStatement") continue;
    if (n.type === "BlockStatement") { const x = firstOf(n.body); if (x) return x; continue; }
    if (n.type === "TryStatement") { const x = firstOf(n.block.body); if (x) return x; continue; }
    if (n.type === "LabeledStatement") return firstOf([n.body]);
    if (n.type === "DoWhileStatement") { const x = firstOf([n.body]); return x ? { node: x.node, loop: true } : null; }
    const at = startOf(n);
    if (at) return { node: at, loop: n.type === "WhileStatement" || (n.type === "ForStatement" && at === n.test) };
  }
  return null;
}

/** The breakpoints of a file: { fns, points: [{ at, condition }], returns: Map(offset → function), loops, ranges }.
    fid: the file's number, for the reports. locations: V8's possible breakpoints, as [{ at, ret }] in order. */
export function plan(source, sourceType, fid, locations, withLines, file = null) {
  const arrows = [];
  const ast = parse(source, sourceType, { onToken: (t) => { if (t.type.label === "=>") arrows.push(t.end); } });
  if (!ast) return null;
  const from = file ? written(source, file) : null, lines = from ? from.lines : source.split(/\r\n|\r|\n/); // compiled: the lines you wrote
  if (from) asWritten(ast, from);
  if (minified(lines)) withLines = false;
  const throws = [], inLoop = new Set(), nodes = [], index = new Map(), ranges = [], steps = [], catches = [], ends = new Map();
  const fns = walk(ast, lines, withLines, {
    fn: (node, idx, params, all) => { nodes[idx] = { node, params, all }; index.set(node, idx); ranges.push({ start: node.start, end: node.end, idx }); },
    step: (n, scope, self) => steps.push([n, scope, self]),
    only: (n, scope, self) => steps.push([n, scope, self]),
    caught: (h, name) => catches.push([h, name]),
    end: (node, scope, self) => ends.set(node, [scope, self]),
  });
  if (!fns.length) return null;
  // the functions left out (generators) have their own places, and each return belongs to the function it's in
  const returns = new Map(); // offset → [function, what it returns (a node), at the body's end]
  const visit = (n, idx, loop) => { // loop: inside one, in its function
    if (!n || typeof n.type !== "string") return;
    if (loop && idx >= 0 && /(Statement|Declaration)$/.test(n.type)) inLoop.add(idx * 1e6 + n.loc.start.line);
    if (/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(n.type)) {
      idx = index.has(n) ? index.get(n) : -1;
      loop = false;
      if (idx < 0) ranges.push({ start: n.start, end: n.end, idx: -1 });
      else if (n.body.type === "BlockStatement") returns.set(n.body.end - 1, [idx, null, true]);
      // a => b => c: both return at one place, and V8's breakpoint there is the outer one's
      else for (const at of [n.end, n.body.end]) if (!returns.has(at)) returns.set(at, [idx, n.body, false]);
    } else if (n.type === "ReturnStatement" && idx >= 0) returns.set(n.end, [idx, n.argument, false]);
    else if (n.type === "ThrowStatement" && idx >= 0) throws.push([n, idx]);
    if (/^(For|ForIn|ForOf|While|DoWhile)Statement$/.test(n.type)) { loop = true; if (idx >= 0) inLoop.add(idx * 1e6 + n.loc.start.line); }
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "start" || k === "end") continue;
      const v = n[k];
      if (Array.isArray(v)) for (const c of v) visit(c, idx, loop);
      else if (v && typeof v.type === "string") visit(v, idx, loop);
    }
  };
  visit(ast, -1, false);
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const owner = ownerOf(ranges);
  // each place V8 can stop at, with the function it's in
  const places = locations.map((l) => ({ at: l.at, ret: l.ret, idx: l.ret ? (returns.has(l.at) ? returns.get(l.at)[0] : -1) : owner(l.at) }));
  const firstIn = (from, to, idx) => { // the first place of function idx in [from, to)
    let lo = 0, hi = places.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (places[mid].at < from) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < places.length && places[i].at < to; i++) if (!places[i].ret && places[i].idx === idx) return places[i].at;
    return null;
  };
  const parts = new Map(); // offset → { idx, enter, caught, outer, step, raise, ret }
  const put = (at, idx, kind, text) => { if (at == null) return; let p = parts.get(at); if (!p) parts.set(at, (p = { idx })); p[kind] ??= text; };
  const G = "__untangle$live", loops = new Set(), retAt = new Map();
  for (const p of places) if (p.ret && p.idx >= 0) { if (!retAt.has(p.idx)) retAt.set(p.idx, []); retAt.get(p.idx).push(p.at); }
  const entry = [];
  nodes.forEach(({ node, params, all }, idx) => {
    let at = null, loop = false;
    if (node.body.type === "BlockStatement") {
      const first = firstOf(node.body.body);
      if (first) { at = firstIn(first.node.start, node.body.end, idx); loop = first.loop; }
      if (at == null) at = firstIn(node.body.start, node.body.end, idx);
    } else {
      const from = arrows.find((e) => e > (node.params.length ? node.params[node.params.length - 1].end : node.start)) || node.body.start;
      at = firstIn(from, node.end, idx);
      if (at != null && withLines) put(at, idx, "step", `${G}.S(${fid},${idx},${node.body.loc.start.line},${varsOf(all)})`);
    }
    if (at == null) at = (retAt.get(idx) || [])[0]; // an empty body: only its return
    if (at == null) return; // V8 has no place in it
    put(at, idx, "enter", `${G}.B(${fid},${idx},[${params.join(",")}])`);
    if (loop) loops.add(idx);
    entry[idx] = at;
  });
  for (const [n, scope, self] of steps) {
    const start = startOf(n) || (n.type === "VariableDeclaration" ? null : n), idx = owner(n.start);
    if (idx < 0) continue;
    if (n.type === "TryStatement" || n.type === "LabeledStatement") { // no place of its own: with the first statement in it, unless that comes up again and again
      const first = firstOf([n]);
      if (first && !first.loop) put(firstIn(first.node.start, n.end, idx), idx, "outer", `${G}.S(${fid},${idx},${n.loc.start.line},${varsOf(scope)}${self ? ",this" : ""})`);
      continue;
    }
    if (!start || /^(BlockStatement|DoWhileStatement)$/.test(n.type)) continue;
    const at = firstIn(start.start, start.end, idx) ?? firstIn(n.start, n.end, idx);
    put(at, idx, "step", `${G}.S(${fid},${idx},${n.loc.start.line},${varsOf(scope)}${self ? ",this" : ""})`);
  }
  for (const [h, name] of catches) {
    const idx = owner(h.body.start), first = firstOf(h.body.body);
    if (idx >= 0 && first) put(firstIn(first.node.start, h.body.end, idx) ?? firstIn(h.body.start, h.body.end, idx), idx, "caught", `${G}.X(${fid},${idx},${name || "undefined"},${name ? 1 : 0})`);
  }
  for (const [n, idx] of throws) put(firstIn(n.start, n.end, idx), idx, "raise", `${G}.T()`);
  const pauses = new Map(); // offset → function: returns whose value the pause gives
  for (const p of places) {
    if (!p.ret || p.idx < 0 || entry[p.idx] == null) continue;
    const [idx, value, bodyEnd] = returns.get(p.at), after = bodyEnd && ends.get(nodes[idx].node);
    const tail = after ? `,${varsOf(after[0])}${after[1] ? ",this" : ""}` : "";
    if (plain(value)) put(p.at, idx, "ret", `${G}.R(${fid},${idx},${value ? `(${source.slice(value.start, value.end)})` : "undefined"}${tail})`);
    else { put(p.at, idx, "ret", `${G}.P(${fid},${idx})`); pauses.set(p.at, idx); }
  }
  const points = [...parts].sort((a, b) => a[0] - b[0]).map(([at, p]) => ({ at, idx: p.idx, first: !!p.enter, condition: [p.enter, p.caught, p.outer, p.step, p.raise, p.ret].filter(Boolean).join("|") }));
  const blind = new Set(nodes.keys()); // functions whose return has no place of its own: seen to start, not what they give
  for (const p of places) if (p.ret) blind.delete(p.idx);
  return { fns, points, pauses, loops, ranges, lines, entry, blind, inLoop, from };
}

/** Gives, for an offset, the innermost function there (-1: none, or a generator). A function's own start is where the
    one around it makes it. ranges: sorted by start. */
function ownerOf(ranges) {
  return (at) => {
    let lo = 0, hi = ranges.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ranges[mid].start < at) lo = mid + 1; else hi = mid; }
    for (let i = lo - 1; i >= 0; i--) if (ranges[i].end > at) return ranges[i].idx;
    return -1;
  };
}

/* ---------------- recording, through the breakpoints ---------------- */

/** Starts recording the functions of the program this runs in. r: the recorder's own parts (untangle-node.mjs).
    Gives { arm(), begin(req), finish(req), instances(prototype), stop() }. */
export function live(r) {
  const { als, Frame, short, errText, secretName, keepSource, register, limits } = r;
  const session = new inspector.Session();
  session.connect();
  const post = (method, params) => { let error = null, result = null; session.post(method, params, (e, x) => { error = e; result = x; }); return error ? null : result; };

  const files = [], byScript = new Map(), byUrl = new Map(); // each file gone through: { h, scriptId, starts, owner, pauses, loops, set }
  const running = new Set(); // the requests being recorded
  let active = false, stopped = false, hot = [];

  /* ---- the calls of a request: entries { req, call, frame, prev, meta, ... } in its AsyncLocalStorage ---- */
  const find = (st, meta) => { for (let s = st; s; s = s.prev) if (s.meta === meta && !s.ended) return s; return null; };
  const finish = (s) => { s.ended = true; if (s.parent && s.parent.open) s.parent.open.delete(s); };
  /** A call that returned, we don't know what. */
  const unseen = (s) => {
    s.call.end = s.req.since();
    s.call.returns = UNSEEN;
    if (s.frame) s.frame.push({ c: s.call.id, l: s.frame.line, r: UNSEEN });
    finish(s);
  };
  /** A call an error left: its steps end with it. */
  const died = (s) => {
    let from = null;
    for (const c of [...(s.open || [])].reverse()) if (!c.ended && over(c)) { died(c); if (c.error) from ||= c; }
    if (s.blind && !s.pending && !from && !s.childError) return unseen(s); // nothing says an error: it returned
    const text = (s.pending && s.pending.text) || (from && from.error) || s.childError || "an exception";
    if (!s.pending && !from && !s.childError && s.frame) suspects.add(placeKey(s.meta, s.frame.line)); // next time it's seen
    s.error = s.call.error = text;
    s.call.end = s.pending ? s.pending.at : s.req.since();
    if (s.frame) s.frame.leftWith(text);
    if (s.parent && s.parent.meta) s.parent.childError = text;
    finish(s);
  };
  const placeKey = (meta, line) => { let m = metaIds.get(meta); if (!m) metaIds.set(meta, (m = metaIds.size + 1)); return m * 1e6 + line; };
  const metaIds = new Map(), suspects = new Set(), ran = new Set(); // lines: where an error went by unseen; that ran before
  /** Did an error end it? A sync call that's still open when its caller runs again, or an async one that an error
      reached and that did nothing after. */
  const over = (s) => !s.meta[6] || !!s.pending || !!s.childError || [...s.open].some(over);
  /** Call s runs again (or ends): what it called and an error left is over; what it waits for is known no more. */
  const settle = (s) => {
    if (s.open && s.open.size) for (const c of [...s.open].reverse()) if (over(c)) died(c);
    if (als.getStore() !== s) als.enterWith(s);
  };
  const quiet = (s) => { s.pending = s.childError = null; };

  /** The program's own functions now on the stack, innermost first: { meta, async }. */
  const ownStack = (skip) => {
    const make = Error.prepareStackTrace, limit = Error.stackTraceLimit, holder = {};
    let sites = [];
    try { Error.stackTraceLimit = 80; Error.prepareStackTrace = (e, s) => s; Error.captureStackTrace(holder, skip); sites = holder.stack; } catch { /* a frozen Error */ }
    finally { try { Error.prepareStackTrace = make; Error.stackTraceLimit = limit; } catch { /* as above */ } }
    const out = [];
    for (const c of Array.isArray(sites) ? sites : []) {
      const f = byUrl.get(c.getFileName());
      if (!f) continue;
      const at = f.starts[c.getLineNumber() - 1] + c.getColumnNumber() - 1, idx = f.owner(at);
      if (idx >= 0) out.push({ meta: f.h.fns[idx], async: !!(c.isAsync && c.isAsync()), at });
    }
    return out;
  };

  const report = {
    /** A function starts (its first statement is about to run). */
    B(fid, idx, args) {
      const st = als.getStore();
      if (!st || st.req.done || !st.req.live) return 0;
      const req = st.req, f = files[fid], meta = f.h.fns[idx];
      if (f.rest[idx]) equip(f, idx);
      if (req.calls.length >= limits().calls) { req.truncated = true; return 0; }
      r.noteRoute(req, args);
      const stack = ownStack(report.B);
      // V8 before 13 evaluates a line's condition again when the line throws: then the function is past its start
      if (TWICE && stack[0] && stack[0].at !== f.entry[idx]) return 0;
      const depth = stack.filter((x) => !x.async).length, caller = stack[1] ? stack[1].meta : null;
      if (f.loops.has(idx)) { // its first statement is a loop's test, reached at each turn: the same call?
        const s = find(st, meta);
        if (s && ((s.depth === depth && s.caller === caller) || (meta[6] && depth === 1 && !caller))) return 0;
      }
      let parent = null;
      for (const x of stack.slice(1)) if ((parent = find(st, x.meta))) break;
      for (parent ||= st; parent.meta && parent.error; parent = parent.prev) { /* an error left it */ }
      if (parent.meta) { settle(parent); quiet(parent); }
      const [name, qualname, cls, line, params, defCode, , endLine] = meta;
      const rec = { id: req.calls.length + 1, parent: parent.call ? parent.call.id : null, module: f.h.module, cls, name, qualname, file: f.h.rel, line, defCode,
        args: params.map((p, i) => [p, secretName(p) ? "<hidden>" : short(args[i])]), start: req.since() };
      let frame;
      if (limits().lines) {
        frame = new Frame(req, rec, meta, f.h);
        Object.assign(rec, { endLine, step: req.steps.length }, parent.frame ? r.placeOf(parent.frame) : null);
        keepSource(req, f.h, meta);
      }
      req.calls.push(rec);
      const s = { req, call: rec, frame, prev: parent, parent, meta, depth, caller, blind: f.blind.has(idx), open: new Set(), ended: false, pending: null, childError: null, error: null };
      (parent.open ||= new Set()).add(s);
      als.enterWith(s);
      req.recent = null;
      return 0;
    },
    /** A line is about to run. */
    S(fid, idx, line, vars, self) {
      const f = files[fid], st = als.getStore(), s = st && !st.req.done && st.req.live ? find(st, f.h.fns[idx]) : null;
      if (!s || !s.frame) return 0;
      settle(s); quiet(s);
      s.frame.l(line, vars, self);
      if (s.req.stepsTruncated) { s.req.live = false; leave(s.req); return 0; } // full: the program gets its speed back
      if ((s.req.hits.get(s.meta)?.get(line) || 0) >= HOT) { cool(f, idx, line); return 0; }
      const key = placeKey(s.meta, line), first = !ran.has(key);
      if (first) ran.add(key);
      // V8 before 13: evaluated again with nothing in between, outside a loop, it's throwing (see TWICE)
      const again = TWICE && s.req.recent && s.req.recent.includes(key) && !f.inLoop.has(idx * 1e6 + line);
      s.req.recent = [...(s.req.recent || []).slice(-1), key];
      return first || again || suspects.has(key) ? wantsPause(s.req) : 0;
    },
    /** A throw. */
    T() { const st = als.getStore(); return st && !st.req.done && st.req.live ? wantsPause(st.req) : 0; },
    /** A catch block starts. */
    X(fid, idx, error, named) {
      const st = als.getStore(), s = st && !st.req.done && st.req.live ? find(st, files[fid].h.fns[idx]) : null;
      if (!s) return 0;
      settle(s);
      if (named && s.open.size === 1) { const [c] = s.open; if (c.meta[6]) { c.pending = { text: errText(error), at: s.req.since() }; died(c); } } // it was awaiting that one
      if (!named) { error = undefined; s.req.lastError = (s.pending && s.pending.text) || s.childError || s.req.lastError; }
      if (s.frame) s.frame.x(error);
      s.req.recent = null;
      quiet(s);
      return 0;
    },
    /** A return, with its value; at the end of the body, with what the last line changed. */
    R(fid, idx, value, vars, self) {
      const st = als.getStore(), s = st && !st.req.done && st.req.live ? find(st, files[fid].h.fns[idx]) : null;
      if (!s) return 0;
      settle(s);
      s.req.recent = null;
      const rec = s.call;
      rec.end = s.req.since();
      if (value !== undefined) rec.returns = short(value);
      if (s.frame) { if (vars) s.frame.z(vars, self); s.frame.returned(value); }
      if (meta6(s) && value instanceof Promise) { // an async function returning a promise: what that one gives
        const step = s.frame && s.req.steps[s.req.steps.length - 1];
        value.then((v) => { if (s.req.done) return; rec.end = s.req.since(); if (v === undefined) delete rec.returns; else rec.returns = short(v); if (step && "r" in step) step.r = v === undefined ? "undefined" : short(v, 300); },
          (e) => { if (s.req.done) return; rec.end = s.req.since(); delete rec.returns; rec.error = errText(e); });
      }
      finish(s);
      als.enterWith(s.prev);
      return 0;
    },
    /** A return whose value the pause will give; past the limit, only that it returned. */
    P(fid, idx) {
      const st = als.getStore(), s = st && !st.req.done && st.req.live ? find(st, files[fid].h.fns[idx]) : null;
      if (!s) return 0;
      if (wantsPause(s.req)) return 1;
      settle(s);
      unseen(s);
      als.enterWith(s.prev);
      return 0;
    },
    /** The value of a pause's object, handed over by Runtime.callFunctionOn. */
    take(v) { taken = v; },
  };
  let taken;
  const meta6 = (s) => !!s.meta[6];
  const wantsPause = (req) => (req.pauses = (req.pauses || 0) + 1) <= MAX_PAUSES ? 1 : 0;
  Object.defineProperty(globalThis, "__untangle$live", { value: report, enumerable: false, configurable: true });

  /** A value of the debugger's, as the value itself. */
  const valueOf = (o) => {
    if (!o || o.type === "undefined") return undefined;
    if (o.objectId) { taken = undefined; post("Runtime.callFunctionOn", { functionDeclaration: "function(){globalThis.__untangle$live.take(this)}", objectId: o.objectId, silent: true }); const v = taken; taken = undefined; return v; }
    if (o.unserializableValue !== undefined) { const t = o.unserializableValue; if (o.type === "bigint") { try { return BigInt(t.slice(0, -1)); } catch { return t; } } return t === "-0" ? -0 : Number(t); }
    return o.value;
  };
  /** The steps of a condition that was evaluated again (TWICE), taken back. */
  const once = (steps) => {
    const n = steps.length, same = (a, b) => a && b && a.c === b.c && a.l === b.l && !a.v && !("r" in a) && !("x" in a) && !("r" in b) && !("x" in b);
    if (same(steps[n - 1], steps[n - 3]) && same(steps[n - 2], steps[n - 4])) steps.length -= 2;
    else if (same(steps[n - 1], steps[n - 2])) steps.length--;
  };
  const placeIn = (frame) => { // a debugger's frame: { f, at } in a file of yours
    const f = byScript.get(frame.location.scriptId);
    return f ? { f, at: f.starts[frame.location.lineNumber] + (frame.location.columnNumber || 0) } : null;
  };
  session.on("Debugger.paused", ({ params }) => {
    try {
      const st = als.getStore();
      if (!st || st.req.done || !st.req.live) return;
      const frames = params.callFrames || [];
      if (params.reason === "exception" || params.reason === "promiseRejection") {
        for (const x of frames) { // the innermost function of yours it goes through
          const p = placeIn(x), idx = p ? p.f.owner(p.at) : -1, s = idx >= 0 ? find(st, p.f.h.fns[idx]) : null;
          if (!s) continue;
          settle(s);
          if (TWICE) once(s.req.steps);
          s.pending = { text: errText(valueOf(params.data)), at: s.req.since() };
          if (s.frame) s.frame.line = (p.f.from && p.f.from.lineAt(x.location.lineNumber + 1, x.location.columnNumber || 0)) || (p.f.from ? s.frame.line : x.location.lineNumber + 1);
          return;
        }
        return;
      }
      if (!frames.length || frames[0].returnValue === undefined) return; // a line's: only there so its errors are told
      const p = placeIn(frames[0]), idx = p ? p.f.pauses.get(p.at) : undefined;
      if (idx !== undefined) report.R(p.f.fid, idx, valueOf(frames[0].returnValue));
    } catch { /* never break the program */ }
  });

  /* ---- files ---- */
  const scripts = [];
  let queue = Promise.resolve();
  let gone = 0; // functions no longer in the program's memory: used only while it started
  const fileOf = (script) => { try { return script.url.startsWith("file:") ? fileURLToPath(script.url.split("?")[0]) : script.url; } catch { return ""; } };
  /** Where V8 can stop in a file. The end is given: without one, V8 from 13 on answers "nowhere" for a file whose top
      level has been garbage collected. */
  const placesIn = (script) => {
    const at = (lineNumber) => ({ scriptId: script.scriptId, lineNumber, columnNumber: 0 }), r = post("Debugger.getPossibleBreakpoints", { start: at(0), end: at(script.endLine + 1) });
    return r ? r.locations : [];
  };
  const breakpoint = (f, params) => { const b = post("Debugger.setBreakpoint", params); if (b) f.set.set(params.condition, { id: b.breakpointId, params }); };
  /** A function runs for the first time in a request: the rest of its breakpoints. */
  const equip = (f, idx) => { const list = f.rest[idx]; f.rest[idx] = null; for (const params of list) breakpoint(f, params); };
  const arm = (script) => {
    const file = fileOf(script);
    if (stopped || byScript.has(script.scriptId) || !inside(file)) return false;
    const got = post("Debugger.getScriptSource", { scriptId: script.scriptId });
    if (!got || !got.scriptSource) return false;
    const source = got.scriptSource, starts = [0], breaks = /\r\n|[\n\r\u2028\u2029]/g;
    for (let m; (m = breaks.exec(source));) starts.push(m.index + m[0].length);
    const places = script.places || placesIn(script);
    const fid = files.length;
    const p = plan(source, script.isModule ? "module" : "script", fid, places.map((l) => ({ at: starts[l.lineNumber] + (l.columnNumber || 0), ret: l.type === "return" })), limits().lines, file);
    if (!p) return false;
    const h = register(p.from ? p.from.file : file, p.fns, p.lines);
    const f = { fid, h, scriptId: script.scriptId, starts, owner: ownerOf(p.ranges), pauses: p.pauses, loops: p.loops, blind: p.blind, inLoop: p.inLoop, entry: p.entry, from: p.from, set: new Map(), rest: [] };
    files.push(f); byScript.set(script.scriptId, f); byUrl.set(script.url, f); byUrl.set(file, f);
    let line = 0;
    for (const { at, idx, first, condition } of p.points) {
      while (line + 1 < starts.length && starts[line + 1] <= at) line++;
      const params = { location: { scriptId: script.scriptId, lineNumber: line, columnNumber: at - starts[line] }, condition };
      if (first) breakpoint(f, params); else (f.rest[idx] ||= []).push(params);
    }
    gone += p.fns.filter((x, idx) => p.entry[idx] == null).length;
    return true;
  };
  /** A line that keeps coming up in a request: no breakpoint there until no request is running. */
  const cool = (f, idx, line) => {
    const start = `__untangle$live.S(${f.fid},${idx},${line},`;
    for (const [condition, b] of f.set) {
      if (!condition.startsWith(start) || !b.id || condition.includes("|")) continue; // one that also reports a start or a return stays
      post("Debugger.removeBreakpoint", { breakpointId: b.id });
      b.id = null;
      hot.push(b);
    }
  };
  session.on("Debugger.scriptParsed", ({ params }) => {
    if (!params.url || params.url.startsWith("node:")) return;
    if (scripts.settled) queue = queue.then(() => { try { arm(params); } catch { /* that file isn't recorded */ } });
    else scripts.push(params);
  });
  /** Goes through the files loaded so far, a few milliseconds at a time: the program serves its requests meanwhile. */
  const armAll = async () => {
    // Machine code of V8's first compiler (Sparkplug) doesn't stop at breakpoints set after it was made, and closures
    // made later can still get it: calls would be missing from the first requests. So, before anything else, it's
    // off while attached, what it's compiling now gets a moment to finish, and one collection drops what it made.
    if (!NO_SPARKPLUG) {
      v8.setFlagsFromString("--no-sparkplug");
      await new Promise((next) => setTimeout(next, 40));
      v8.setFlagsFromString("--flush-baseline-code");
      post("HeapProfiler.collectGarbage");
      v8.setFlagsFromString("--no-flush-baseline-code");
    }
    post("Debugger.enable", {}); // gives every file loaded so far: Debugger.scriptParsed
    post("Debugger.setBreakpointsActive", { active: false });
    // Asked at once, before the program goes on: when a garbage collection comes between, V8 (13 on) may answer "nowhere"
    for (const script of scripts) if (inside(fileOf(script))) script.places = placesIn(script);
    let since = Date.now();
    while (scripts.length && !stopped) {
      try { arm(scripts.shift()); } catch { /* that file isn't recorded */ }
      if (Date.now() - since > 15) { await new Promise((next) => setImmediate(next)); since = Date.now(); }
    }
    scripts.settled = true;
    return { files: files.length, functions: files.reduce((t, f) => t + f.h.fns.length, 0) - gone, gone };
  };

  /* ---- on only while a request runs ---- */
  const turn = (on) => {
    if (on === active || stopped) return;
    active = on;
    if (!on) { for (const b of hot) { const again = post("Debugger.setBreakpoint", b.params); if (again) b.id = again.breakpointId; } hot = []; }
    post("Debugger.setBreakpointsActive", { active: on });
    post("Debugger.setPauseOnExceptions", { state: on ? "all" : "none" });
  };
  const leave = (req) => { if (running.delete(req) && !running.size) turn(false); };
  return {
    arm: armAll,
    begin(req) {
      if (stopped) return;
      req.live = true;
      running.add(req);
      turn(true);
      // one that stays open (a stream of events): the program gets its speed back, and its later calls aren't recorded
      setTimeout(() => { if (running.has(req)) { req.stepsTruncated = true; req.live = false; leave(req); } }, LONG_REQUEST).unref();
    },
    /** The request is over: calls still open were left by an error, or go on after it. */
    finish(req, base) {
      const end = (s) => { for (const c of [...(s.open || [])]) { end(c); if (!c.ended && (c.pending || c.childError || !c.meta[6])) died(c); } };
      try { if (req.live && base) end(base); } catch { /* as they are */ }
      leave(req);
    },
    /** Every live object of a class. */
    instances(prototype) {
      report.proto = prototype;
      const proto = post("Runtime.evaluate", { expression: "globalThis.__untangle$live.proto" });
      report.proto = undefined;
      if (!proto || !proto.result.objectId) return [];
      const found = post("Runtime.queryObjects", { prototypeObjectId: proto.result.objectId });
      const list = found && valueOf(found.objects);
      if (found) post("Runtime.releaseObject", { objectId: found.objects.objectId });
      return Array.isArray(list) ? [...list] : [];
    },
    stop() {
      if (stopped) return;
      turn(false);
      stopped = true;
      post("Debugger.disable");
      if (!NO_SPARKPLUG) v8.setFlagsFromString("--sparkplug");
      try { session.disconnect(); } catch { /* gone */ }
      delete globalThis.__untangle$live;
    },
  };
}
