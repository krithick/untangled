// A Node service using database drivers, recorded by test/node.test.js: one route per driver. Each driver is
// loaded only when its route is asked for, so the others' servers needn't be running.
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const PG = process.env.PG_URL || "postgres://postgres@127.0.0.1:5432/postgres";
const MONGO = process.env.MONGO_URL || "mongodb://127.0.0.1:27017";

async function withPg() {
  const { default: pg } = await import("pg"); // ES module import of a CommonJS driver
  const pool = new pg.Pool({ connectionString: PG });
  const sum = await pool.query("SELECT $1::int + $2::int AS sum", [1, 2]);
  const client = await pool.connect();
  const names = await new Promise((resolve, reject) => client.query("SELECT 'tea' AS name UNION ALL SELECT 'milk'", (err, r) => (err ? reject(err) : resolve(r.rows.map((x) => x.name)))));
  client.release();
  let failed = null;
  try { await pool.query("SELEC nothing"); } catch (e) { failed = e.message; }
  await pool.end();
  return { sum: sum.rows[0].sum, names, failed };
}

async function withRedis() {
  const Redis = require("ioredis"); // CommonJS require
  const redis = new Redis({ host: "127.0.0.1", port: 6379, lazyConnect: true });
  await redis.connect();
  await redis.set("untangle:test", "hello");
  const value = await redis.get("untangle:test");
  await redis.set("session:abc", "secret-value");
  await redis.del("untangle:test", "session:abc");
  redis.disconnect();
  return { value };
}

function withSqlite() {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE items (name TEXT, qty INTEGER)");
  const insert = db.prepare("INSERT INTO items VALUES (?, ?)");
  insert.run("tea", 2);
  insert.run("milk", 1);
  const rows = db.prepare("SELECT * FROM items WHERE qty > ?").all(0);
  db.close();
  return { rows: rows.length };
}

let kept = null; // connected once and kept, as a server does: before anything attaches to it
async function keptMongo() {
  const { MongoClient } = await import("mongodb");
  kept ||= await new MongoClient(MONGO, { serverSelectionTimeoutMS: 3000 }).connect();
  const n = await kept.db("untangle_test").collection("others").countDocuments({ none: 1 });
  return { n };
}
async function withMongo() {
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(MONGO, { serverSelectionTimeoutMS: 3000 });
  const things = client.db("untangle_test").collection("things");
  await things.deleteMany({});
  await things.createIndex({ name: 1 }, { unique: true });
  await things.insertOne({ name: "tea", password: "hunter2" });
  const found = await things.find({ name: "tea" }).toArray();
  let duplicate = null;
  try { await things.insertOne({ name: "tea" }); } catch (e) { duplicate = e.code; }
  await client.close();
  return { found: found.length, duplicate };
}

async function withMysql() {
  const mysql = require("mysql2/promise");
  const conn = await mysql.createConnection({ host: "127.0.0.1", port: 3306, user: "root", database: process.env.MYSQL_DATABASE || "untangle" });
  const [rows] = await conn.query("SELECT ? + ? AS sum", [1, 2]);
  const [again] = await conn.execute("SELECT ? AS name", ["tea"]);
  await conn.end();
  return { sum: Number(rows[0].sum), name: again[0].name };
}

const routes = { "/pg": withPg, "/redis": withRedis, "/sqlite": withSqlite, "/mongo": withMongo, "/kept": keptMongo, "/mysql": withMysql };
http.createServer(async (req, res) => {
  const route = routes[req.url];
  let status = 200, body;
  try { body = route ? await route() : { error: "not found" }; if (!route) status = 404; } catch (e) { status = 500; body = { error: e.message }; }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}).listen(Number(process.env.PORT), "127.0.0.1", () => console.log("ready"));
