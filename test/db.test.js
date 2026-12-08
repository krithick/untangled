/* Queries made straight through database drivers, without SQLAlchemy or Django (install_db_driver_hooks in
   bin/flowtrace.py): sqlite3 and aiosqlite always; psycopg2, psycopg and asyncpg against Postgres on port 5432;
   pymongo, AsyncMongoClient and Motor against MongoDB on 27017. The program is test/db/drivers.py, each flow an
   --entry function. A test is skipped when its driver isn't installed in the Python used, or its server isn't
   listening (CI starts Postgres and MongoDB as services). Run with: npm test */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { stitchRecordings } from "../public/js/trace.js";

const root = path.join(import.meta.dirname, "..");
const dir = path.join(root, "test/db");
const flowtrace = path.join(root, "bin/flowtrace.py");
const py = process.env.UNTANGLE_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
const canImport = (code) => spawnSync(py, ["-c", code.startsWith("from ") ? code : `import ${code}`]).status === 0;
const listening = (port) => spawnSync(py, ["-c", `import socket; socket.create_connection(("127.0.0.1", ${port}), 1)`]).status === 0;
const pgUp = listening(5432), mongoUp = listening(27017);
const needs = (code, up, server) => (!canImport(code) ? `${code} isn't installed` : !up ? `${server} isn't running here` : false);

/* One flow, recorded: its single recording, its SQL hops as "db | statement | params | rows or error", and the
   table or collection name it used. */
function record(flow) {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-db-")), suffix = `_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  const r = spawnSync(py, [flowtrace, "--requests", "--runs", runs, "--service", "db", "--entry", flow, "drivers.py", flow],
    { cwd: dir, env: { ...process.env, SUFFIX: suffix }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const docs = fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
  assert.deepEqual(docs.map((d) => d.request.path), [`drivers:${flow}`]);
  const t = `users${suffix}`, doc = docs[0];
  const hops = doc.hops.filter((h) => h.kind === "sql");
  for (const h of hops) {
    assert.ok(doc.calls.some((c) => c.id === h.caller), "made by a call of the flow");
    assert.equal(h.callFile, "drivers.py");
    assert.ok(h.callLine > 0 && h.end >= h.at, JSON.stringify(h));
  }
  const lines = hops.map((h) => [h.db, h.statement.replaceAll(t, "T"), h.params ?? "-", h.error ? h.error.split(":")[0] : h.rows ?? "-"].join(" | "));
  return { doc, hops, lines, out: r.stdout, t };
}

test("sqlite3: Connection and Cursor queries, many rows, a script error; positional parameters named from the statement, so passwords are hidden", { timeout: 30000 }, () => {
  const { lines, out } = record("sqlite_flow");
  assert.match(out, /\['bob@example.com', 'cy@example.com'\]/);
  assert.deepEqual(lines, [
    "memory (sqlite) | CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password TEXT) | - | -",
    "memory (sqlite) | INSERT INTO users (email, password) VALUES (?, ?) | {'email': 'ada@example.com', 'password': '<hidden>'} | 1",
    "memory (sqlite) | INSERT INTO users (email, password) VALUES (:email, :password) | 2 rows, first: {'email': 'bob@example.com', 'password': '<hidden>'} | 2",
    "memory (sqlite) | SELECT email FROM users WHERE id > ? | {'id': 1} | -",
    "memory (sqlite) | SELECT nope FROM users | - | OperationalError",
  ]);
});

test("SQLAlchemy over sqlite3 and aiosqlite: each query once, from SQLAlchemy's hooks", { timeout: 30000, skip: needs("sqlalchemy, aiosqlite, greenlet", true) }, () => {
  const { lines } = record("sqlalchemy_flow");
  assert.deepEqual(lines, ["database (sqlite) | SELECT 1 | - | -", "database (sqlite) | SELECT 2 | - | -"]);
});

test("aiosqlite: awaited and in async with", { timeout: 30000, skip: needs("aiosqlite", true) }, () => {
  const { lines } = record("aiosqlite_flow");
  assert.deepEqual(lines, [
    "memory (sqlite) | CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password TEXT) | - | -",
    "memory (sqlite) | INSERT INTO users (email, password) VALUES (?, ?) | {'email': 'ada@example.com', 'password': '<hidden>'} | 1",
    "memory (sqlite) | SELECT email FROM users | - | -",
  ]);
});

test("psycopg2: cursors (a RealDictCursor too), executemany, a failed query", { timeout: 30000, skip: needs("psycopg2", pgUp, "Postgres") }, () => {
  const { lines } = record("psycopg2_flow");
  assert.deepEqual(lines, [
    "postgres (postgresql) | CREATE TABLE T (id serial PRIMARY KEY, email text, password text) | - | -",
    "postgres (postgresql) | INSERT INTO T (email, password) VALUES (%s, %s) | {'email': 'ada@example.com', 'password': '<hidden>'} | 1",
    "postgres (postgresql) | INSERT INTO T (email, password) VALUES (%(email)s, %(password)s) | 1 rows, first: {'email': 'bob@example.com', 'password': '<hidden>'} | 1",
    "postgres (postgresql) | SELECT email FROM T ORDER BY id | - | 2",
    "postgres (postgresql) | SELECT nope FROM T | - | UndefinedColumn",
    "postgres (postgresql) | DROP TABLE T | - | -",
  ]);
});

test("psycopg 3: Connection.execute and cursors, executemany", { timeout: 30000, skip: needs("psycopg", pgUp, "Postgres") }, () => {
  const { lines } = record("psycopg_flow");
  assert.deepEqual(lines, [
    "postgres (postgresql) | CREATE TABLE T (id serial PRIMARY KEY, email text, password text) | - | -",
    "postgres (postgresql) | INSERT INTO T (email, password) VALUES (%s, %s) | {'email': 'ada@example.com', 'password': '<hidden>'} | 1",
    "postgres (postgresql) | INSERT INTO T (email, password) VALUES (%s, %s) | 2 rows, first: {'email': 'bob@example.com', 'password': '<hidden>'} | 2",
    "postgres (postgresql) | SELECT email FROM T ORDER BY id | - | 3",
    "postgres (postgresql) | DROP TABLE T | - | -",
  ]);
});

test("psycopg 3 async: AsyncConnection.execute and AsyncCursor", { timeout: 30000, skip: needs("psycopg", pgUp, "Postgres") }, () => {
  const { lines } = record("psycopg_async_flow");
  assert.deepEqual(lines, [
    "postgres (postgresql) | CREATE TABLE T (id serial PRIMARY KEY, email text, password text) | - | -",
    "postgres (postgresql) | INSERT INTO T (email, password) VALUES (%s, %s) | {'email': 'ada@example.com', 'password': '<hidden>'} | 1",
    "postgres (postgresql) | SELECT email FROM T | - | 1",
    "postgres (postgresql) | DROP TABLE T | - | -",
  ]);
});

test("asyncpg: a connection's execute, executemany, fetchrow and a failed fetch; a pool's queries, without its connection resets", { timeout: 30000, skip: needs("asyncpg", pgUp, "Postgres") }, () => {
  const { lines } = record("asyncpg_flow");
  assert.deepEqual(lines, [
    "postgres (postgresql) | CREATE TABLE T (id serial PRIMARY KEY, email text, password text) | - | -",
    "postgres (postgresql) | INSERT INTO T (email, password) VALUES ($1, $2) | {'email': 'ada@example.com', 'password': '<hidden>'} | 1",
    "postgres (postgresql) | INSERT INTO T (email, password) VALUES ($1, $2) | 1 rows, first: {'email': 'bob@example.com', 'password': '<hidden>'} | -",
    "postgres (postgresql) | SELECT email FROM T WHERE password = $1 | {'password': '<hidden>'} | 1",
    "postgres (postgresql) | SELECT nope FROM T | - | UndefinedColumnError",
    "postgres (postgresql) | SELECT email FROM T ORDER BY id | - | 2",
    "postgres (postgresql) | DROP TABLE T | - | -",
  ]);
});

test("pymongo: inserts, an update, a find, a duplicate key (a write error in a reply that succeeded), drop; drawn as 'find users'", { timeout: 30000, skip: needs("pymongo", mongoUp, "MongoDB") }, () => {
  const { lines, hops, doc, t } = record("mongo_flow");
  assert.ok(hops.every((h) => h.mongo));
  assert.deepEqual(lines, [
    `shop (mongodb) | insert T {"documents": [{"_id": 1, "email": "ada@example.com", "password": "<hidden>"}]} | - | 1`,
    `shop (mongodb) | insert T {"documents": [{"_id": 2, "email": "bob@example.com"}, {"_id": 3, "email": "cy@example.com"}]} | - | 2`,
    `shop (mongodb) | update T {"updates": [{"q": {"_id": 2}, "u": {"$set": {"plan": "pro"}}, "multi": false, "upsert": false}]} | - | 1`,
    `shop (mongodb) | find T {"filter": {"_id": {"$gt": 1}}, "sort": {"_id": 1}} | - | 2`,
    `shop (mongodb) | insert T {"documents": [{"_id": 1}]} | - | DuplicateKeyError`,
    "shop (mongodb) | drop T | - | -",
  ]);
  const { source } = stitchRecordings([doc])[0];
  assert.match(source, new RegExp(`->>\\w+: find ${t}\\n\\s+\\w+-->>[\\w.]+: 2 rows · `), source);
  assert.match(source, new RegExp(`->>\\w+: insert ${t}\\n\\s+\\w+--x[\\w.]+: failed: DuplicateKeyError: E11000`), source);
  assert.match(source, /participant \w+ as shop \(mongodb\)/);
  assert.match(source, /%% sql: \d+ \{"q":"find users_[\d_]+ \{\\"filter\\": \{\\"_id\\": \{\\"\$gt\\": 1\}\}, \\"sort\\": \{\\"_id\\": 1\}\}","mg":1,"db":"shop \(mongodb\)","rows":2/);
});

for (const [flow, title, code] of [["async_mongo_flow", "AsyncMongoClient (pymongo's asyncio client)", "from pymongo import AsyncMongoClient"], ["motor_flow", "Motor (pymongo in a thread pool)", "motor"]]) {
  test(`${title}: insert, find_one, drop, part of the request`, { timeout: 30000, skip: needs(code, mongoUp, "MongoDB") }, () => {
    const { lines } = record(flow);
    assert.deepEqual(lines, [
      `shop (mongodb) | insert T {"documents": [{"_id": 1, "email": "ada@example.com"}]} | - | 1`,
      `shop (mongodb) | find T {"filter": {"_id": 1}, "limit": 1, "singleBatch": true} | - | 1`,
      "shop (mongodb) | drop T | - | -",
    ]);
  });
}
