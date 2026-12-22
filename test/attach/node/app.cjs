/* What untangled attach has to get right in a Node program, one route each. test/node.test.js records each route twice,
   under untangled up's recorder (files rewritten as they load) and by attaching, and compares the two. */
"use strict";
const http = require("node:http");
const { EventEmitter } = require("node:events");
const { Cart, counter, walk } = require("./parts.cjs");

const next = counter("n"); // a closure made as the program starts
const later = (ms, v) => new Promise((resolve) => { setTimeout(() => resolve(v), ms); });
const twice = (n) => n * 2;
const same = (x) => x;
const wrap = (x) => ({ x, list: [x, 1] });
const curry = (a) => (b) => a + b;

function risky(n) {
  if (n > 2) throw new RangeError("too big: " + n);
  return n;
}
function through(n) {
  const got = risky(n);
  return got + 1;
}
function broken(o) {
  const a = o.missing;
  return a.b;
}
function caught() {
  let out = "";
  try {
    through(5);
  } catch (e) {
    out = e.message;
  }
  try { risky(9); } catch { out += "!"; }
  try {
    out += JSON.parse("{nope").x;
  } catch (e) {
    out += e.name;
  } finally {
    out += ".";
  }
  return out;
}
async function slow(n) {
  await later(3);
  return risky(n);
}
async function sleepy(n) { return later(2, n); }
async function together() {
  const some = await Promise.all([slow(1), sleepy(2), slow(2)]);
  const each = await Promise.all([1, 2].map(async (x) => {
    const y = await sleepy(x);
    return twice(y);
  }));
  let failed = null;
  try {
    await slow(7);
  } catch (e) {
    failed = String(e);
  }
  const settled = await Promise.allSettled([slow(8), sleepy(3)]);
  return { some, each, failed, settled: settled.map((s) => s.status) };
}
function loops(k) {
  let t = 0;
  for (let i = 0; i < k; i++) t += twice(i);
  for (const x of [1, 2]) {
    if (x === 2) continue;
    t += x;
  }
  let j = 0;
  while (j < 2) j++;
  do { j--; } while (j > 0);
  outer: for (const a of [1, 2]) {
    for (const b of [1, 2]) {
      if (b === 2) continue outer;
      t += a * b;
    }
  }
  switch (t) {
    case 0: return "none";
    default: {
      const { x, list: [first] } = wrap(t);
      return `${x}/${first}`;
    }
  }
}
function drain(list) {
  while (list.length) {
    list.pop();
  }
}
function* gen(n) { for (let i = 0; i < n; i++) yield twice(i); }
function nothing() {}
function defaults(a = twice(4), { b = 1, ...rest } = {}, ...more) {
  var c = a + b;
  return [c, rest, more.length];
}
function events() {
  const e = new EventEmitter(), got = [];
  e.on("x", (v) => { got.push(twice(v)); });
  e.emit("x", 1);
  e.emit("x", 2);
  return got;
}
const obj = { get v() { return twice(5); }, m(q) { return this.v + q; }, async am() { return nothing(); } };

const routes = {
  "/calls": () => ({ next: next(), twice: twice(2), same: same("s"), wrap: wrap(1), curry: curry(1)(2), nothing: nothing(), defaults: defaults(undefined, { b: 2, z: 3 }, 1, 2) }),
  "/errors": () => caught(),
  "/async": () => together(),
  "/loops": () => { const l = [1, 2, 3]; drain(l); return [loops(4), l, [...gen(3)]]; },
  "/objects": async () => { const c = new Cart("me"); c.add("tea", 2).add("mug"); return [c.total, Cart.made > 0, obj.m(1), await obj.am(), events()]; },
  "/tree": async () => [walk({ v: 1, kids: [{ v: 2, kids: [{ v: 3, kids: [] }] }, { v: 4, kids: [] }] }), (await import("./more.mjs")).sum([1, 2, 3])],
  "/fail": () => through(3),
  "/broken": async () => { await later(1); return broken({}); },
  "/out": async (req) => { const r = await fetch(`http://${req.headers.host}/calls`); return twice((await r.json()).twice); },
};

async function handle(req, res) {
  const route = routes[req.url];
  try {
    if (!route) { res.statusCode = 404; return res.end("no"); }
    const out = await route(req);
    res.end(JSON.stringify(out ?? null));
  } catch (e) {
    res.statusCode = 500;
    res.end(String(e));
  }
}
(async () => { for (;;) { await later(50); same(0); } })(); // always waiting, in an await
import("./more.mjs").then(() => {
  const server = http.createServer(handle).listen(Number(process.env.PORT) || 0, "127.0.0.1", () => console.log("listening " + server.address().port));
});
