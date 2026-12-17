/* The recordings store (server/store.js): summaries the page lists from, limits, pins, reading folders in. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { RecordingStore, storeDir, projectLimits } from "../server/store.js";
import { summarizeRecordings } from "../public/js/trace.js";

const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `untangle-${name}-`)));
process.env.UNTANGLE_HOME = tmp("home");

let n = 0;
const rec = (o = {}) => ({ format: "untangle-code-trace", version: 2, language: "python", service: "api", root: "/repo/api", command: ["app.py"],
  trace: (++n).toString(16).padStart(32, "0"), span: `s${n}`, parentSpan: null, request: { method: "GET", path: `/r/${n}` }, startedAt: 1_700_000_000_000 + n, duration: 5,
  hops: [], calls: [{ id: 1, parent: null, module: "app", name: "handler", qualname: "handler", file: "app.py", line: 3, args: [], start: 0, end: 4 }], ...o });

test("a recording is kept once, compressed, and listed from its summary as the whole recording would be", () => {
  const store = new RecordingStore(path.join(tmp("store"), "s"));
  try {
    // an order: the API publishes an outbox event, a consumer (with a trace of its own) handles it
    const api = rec({ service: "api", request: { method: "POST", path: "/orders" },
      hops: [{ kind: "sql", span: "q1", statement: "INSERT INTO outbox", outbox: { events: [{ id: "ev-1", span: "e1" }] }, at: 1, end: 2 },
        { span: "h1", method: "POST", host: "pay:80", path: "/charge", at: 2, end: 3, status: 502 }],
      calls: [{ id: 1, parent: null, name: "create", qualname: "create", file: "orders.py", line: 9, start: 0, end: 5 }, { id: 2, parent: 1, name: "charge", qualname: "charge", file: "pay.py", line: 4, start: 1, end: 3, error: "Declined" }] });
    const consumer = rec({ service: "worker", request: null, messaging: { system: "kafka", topic: "orders", eventId: "ev-1" } });
    assert.deepEqual(store.add(JSON.stringify(api)), { added: true });
    assert.deepEqual(store.add(zlib.gzipSync(JSON.stringify(consumer))), { added: true }, "gzipped, as recorders send them");
    assert.deepEqual(store.add(api), { added: false }, "the same recording twice is kept once");
    assert.throws(() => store.add(JSON.stringify({ hello: 1 })), /isn't a recording/);
    const fromSummaries = store.hits().map(({ pinned, ...h }) => h);
    assert.deepEqual(fromSummaries, summarizeRecordings([structuredClone(api), structuredClone(consumer)]), "the same list as from the recordings themselves");
    assert.deepEqual([fromSummaries.length, fromSummaries[0].services, fromSummaries[0].errors], [1, ["api", "worker"], 2], "joined through the outbox; a failed call and a 502");
    const docs = store.docsOf(api.trace);
    assert.deepEqual(docs.map((d) => [d.service, d.trace]), [["api", api.trace], ["worker", api.trace]], "the consumer comes with the request that made its event");
    assert.deepEqual(docs[0].calls, api.calls, "the recording itself, as it was");
    assert.ok(store.stats().bytes > 0 && store.stats().bytes < JSON.stringify(api).length + JSON.stringify(consumer).length, "compressed");
  } finally { store.close(); }
});

test("the newest recordings within the limits are kept, pinned requests whatever the limits, and the store reopens as it was", () => {
  const dir = path.join(tmp("limits"), "s");
  let store = new RecordingStore(dir, { keep: 3, days: 2, maxMB: 500 });
  const t0 = Date.parse("2026-12-01T10:00:00Z"), docs = [1, 2, 3, 4, 5].map(() => rec());
  try {
    store.add(docs[0], { now: t0 });
    store.pin(docs[0].trace);
    for (const [i, d] of docs.slice(1).entries()) store.add(d, { now: t0 + (i + 1) * 1000 });
    const kept = () => store.hits().map((h) => h.trace).sort();
    assert.deepEqual(kept(), [docs[0], docs[3], docs[4]].map((d) => d.trace).sort(), "the 3 newest unpinned... and the pinned one");
    store.add(rec(), { now: t0 + 3 * 86400_000 });
    assert.deepEqual(store.hits().length, 2, "older than 2 days: gone, but the pinned one");
    assert.equal(store.stats().pinned, 1);
  } finally { store.close(); }
  store = new RecordingStore(dir, { keep: 3, days: 0, maxMB: 0.0001 });
  try {
    assert.deepEqual(store.hits().map((h) => h.pinned).sort(), [false, true], "reopened from disk, pins too");
    store.add(rec());
    assert.deepEqual(store.hits().map((h) => h.trace), [docs[0].trace], "over the size limit: only the pinned one stays");
    store.clear();
    assert.deepEqual([store.hits(), store.stats().count, store.stats().pinned], [[], 0, 0]);
  } finally { store.close(); }
});

test("folders are read in: the inbox emptied as it goes, an old folder of recordings left as it is and read again only when a file changes", () => {
  const store = new RecordingStore(path.join(tmp("folders"), "s"));
  const old = tmp("old-runs"), now = Date.now();
  try {
    const a = rec(), b = rec();
    fs.writeFileSync(path.join(store.inbox, "a.json"), JSON.stringify(a));
    fs.writeFileSync(path.join(store.inbox, "b.json"), JSON.stringify(b));
    fs.writeFileSync(path.join(store.inbox, "c.json.123.tmp"), "{");
    fs.writeFileSync(path.join(store.inbox, "broken.json"), "{ \"format\": ");
    const back = (f, ms) => fs.utimesSync(path.join(store.inbox, f), new Date(now - ms), new Date(now - ms));
    back("a.json", 5000); back("broken.json", 5000);
    assert.equal(store.importFolder(store.inbox, { remove: true, now }), 1, "b.json changed less than a second ago: next time");
    assert.deepEqual(fs.readdirSync(store.inbox).sort(), ["b.json", "broken.json", "c.json.123.tmp"], "a.json is in the store, so gone; a broken one stays a minute");
    back("broken.json", 120_000);
    assert.equal(store.importFolder(store.inbox, { remove: true, now: now + 2000 }), 1);
    assert.deepEqual(fs.readdirSync(store.inbox), ["c.json.123.tmp"], "b.json in; the broken one given up on");

    const c = rec();
    fs.writeFileSync(path.join(old, "c.json"), JSON.stringify(c));
    fs.writeFileSync(path.join(old, "notes.txt"), "hi");
    assert.equal(store.importFolder(old), 1);
    assert.equal(store.importFolder(old), 0, "read once");
    store.clear();
    assert.equal(store.importFolder(old), 0, "not again after Clear");
    fs.writeFileSync(path.join(old, "c.json"), JSON.stringify({ ...c, span: "changed" }));
    fs.utimesSync(path.join(old, "c.json"), new Date(now + 5000), new Date(now + 5000));
    assert.equal(store.importFolder(old), 1, "changed: read again");
    assert.deepEqual(fs.readdirSync(old).sort(), ["c.json", "notes.txt"], "left as it was");
  } finally { store.close(); }
});

test("each project has its own store, under UNTANGLE_HOME; its limits come from untangled.json", () => {
  const a = tmp("proj-a"), b = tmp("proj-b");
  assert.notEqual(storeDir(a), storeDir(b));
  assert.equal(storeDir(a), storeDir(path.join(a, ".")));
  assert.ok(storeDir(a).startsWith(path.join(process.env.UNTANGLE_HOME, "projects", "untangle-proj-a-")));
  fs.writeFileSync(path.join(a, "untangled.json"), JSON.stringify({ services: [], recordings: { keep: 50, days: 1 } }));
  assert.deepEqual(projectLimits(a), { keep: 50, days: 1 });
  assert.deepEqual(projectLimits(b), {});
  const store = new RecordingStore(path.join(tmp("lim"), "s"), { keep: 50, days: -1, maxMB: "x" });
  try { assert.deepEqual(store.limits, { keep: 50, days: 7, maxMB: 500 }, "nonsense is ignored"); } finally { store.close(); }
});
