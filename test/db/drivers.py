"""Queries made straight through database drivers, each flow an --entry function (recorded like a request), used by
test/db.test.js:

  flowtrace.py --requests --runs DIR --entry <flow> drivers.py <flow>

sqlite3, SQLAlchemy over sqlite3 and aiosqlite (each query recorded once), aiosqlite, psycopg2, psycopg (sync
and async), asyncpg (a connection and a pool) and MongoDB (pymongo, AsyncMongoClient, Motor). Postgres is at
$PG_DSN (postgresql://postgres@127.0.0.1:5432/postgres), MongoDB at mongodb://127.0.0.1:27017. Each flow makes
a table or collection of its own ($SUFFIX), and drops it.
"""
import asyncio
import os
import sqlite3
import sys

SUFFIX = os.environ.get("SUFFIX", "")
PG = os.environ.get("PG_DSN", "postgresql://postgres@127.0.0.1:5432/postgres")
MONGO = "mongodb://127.0.0.1:27017"
T = "users" + SUFFIX.replace("-", "_")


def sqlite_flow():
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password TEXT)")
    conn.execute("INSERT INTO users (email, password) VALUES (?, ?)", ("ada@example.com", "hunter2"))
    cur = conn.cursor()
    cur.executemany("INSERT INTO users (email, password) VALUES (:email, :password)",
                    [{"email": "bob@example.com", "password": "pw1"}, {"email": "cy@example.com", "password": "pw2"}])
    rows = cur.execute("SELECT email FROM users WHERE id > ?", (1,)).fetchall()
    try:
        conn.execute("SELECT nope FROM users")
    except sqlite3.OperationalError:
        pass
    return [r[0] for r in rows]


def sqlalchemy_flow():
    """SQLAlchemy over sqlite3 and aiosqlite: each query recorded once, by SQLAlchemy's hooks, not the driver's too."""
    from sqlalchemy import create_engine, text
    from sqlalchemy.ext.asyncio import create_async_engine
    with create_engine("sqlite://").connect() as c:
        c.execute(text("SELECT 1"))

    async def run():
        async with create_async_engine("sqlite+aiosqlite://").connect() as c:
            return (await c.execute(text("SELECT 2"))).scalar()
    return asyncio.run(run())


async def aiosqlite_flow():
    import aiosqlite
    async with aiosqlite.connect(":memory:") as db:
        await db.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password TEXT)")
        await db.execute("INSERT INTO users (email, password) VALUES (?, ?)", ("ada@example.com", "hunter2"))
        async with db.execute("SELECT email FROM users") as cur:
            rows = await cur.fetchall()
    return [r[0] for r in rows]


def psycopg2_flow():
    import psycopg2
    import psycopg2.extras
    conn = psycopg2.connect(PG)
    conn.autocommit = True
    with conn.cursor() as cur:
        cur.execute(f"CREATE TABLE {T} (id serial PRIMARY KEY, email text, password text)")
        cur.execute(f"INSERT INTO {T} (email, password) VALUES (%s, %s)", ("ada@example.com", "hunter2"))
        cur.executemany(f"INSERT INTO {T} (email, password) VALUES (%(email)s, %(password)s)",
                        [{"email": "bob@example.com", "password": "pw1"}])
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(f"SELECT email FROM {T} ORDER BY id")
        rows = [r["email"] for r in cur.fetchall()]
        try:
            cur.execute(f"SELECT nope FROM {T}")
        except psycopg2.Error:
            pass
        cur.execute(f"DROP TABLE {T}")
    conn.close()
    return rows


def psycopg_flow():
    import psycopg
    with psycopg.connect(PG, autocommit=True) as conn:
        conn.execute(f"CREATE TABLE {T} (id serial PRIMARY KEY, email text, password text)")
        conn.execute(f"INSERT INTO {T} (email, password) VALUES (%s, %s)", ("ada@example.com", "hunter2"))
        with conn.cursor() as cur:
            cur.executemany(f"INSERT INTO {T} (email, password) VALUES (%s, %s)", [("bob@example.com", "pw1"), ("cy@example.com", "pw2")])
            rows = [r[0] for r in cur.execute(f"SELECT email FROM {T} ORDER BY id").fetchall()]
        conn.execute(f"DROP TABLE {T}")
    return rows


async def psycopg_async_flow():
    import psycopg
    async with await psycopg.AsyncConnection.connect(PG, autocommit=True) as conn:
        await conn.execute(f"CREATE TABLE {T} (id serial PRIMARY KEY, email text, password text)")
        async with conn.cursor() as cur:
            await cur.execute(f"INSERT INTO {T} (email, password) VALUES (%s, %s)", ("ada@example.com", "hunter2"))
            await cur.execute(f"SELECT email FROM {T}")
            rows = [r[0] for r in await cur.fetchall()]
        await conn.execute(f"DROP TABLE {T}")
    return rows


async def asyncpg_flow():
    import asyncpg
    conn = await asyncpg.connect(PG)
    await conn.execute(f"CREATE TABLE {T} (id serial PRIMARY KEY, email text, password text)")
    await conn.execute(f"INSERT INTO {T} (email, password) VALUES ($1, $2)", "ada@example.com", "hunter2")
    await conn.executemany(f"INSERT INTO {T} (email, password) VALUES ($1, $2)", [("bob@example.com", "pw1")])
    one = await conn.fetchrow(f"SELECT email FROM {T} WHERE password = $1", "pw1")
    try:
        await conn.fetch(f"SELECT nope FROM {T}")
    except asyncpg.PostgresError:
        pass
    await conn.close()
    pool = await asyncpg.create_pool(PG, min_size=1, max_size=1)
    rows = await pool.fetch(f"SELECT email FROM {T} ORDER BY id")
    await pool.execute(f"DROP TABLE {T}")
    await pool.close()
    return [one["email"]] + [r["email"] for r in rows]


def mongo_flow():
    from pymongo import MongoClient
    from pymongo.errors import DuplicateKeyError
    client = MongoClient(MONGO, serverSelectionTimeoutMS=3000)
    users = client.shop[T]
    users.insert_one({"_id": 1, "email": "ada@example.com", "password": "hunter2"})
    users.insert_many([{"_id": 2, "email": "bob@example.com"}, {"_id": 3, "email": "cy@example.com"}])
    users.update_one({"_id": 2}, {"$set": {"plan": "pro"}})
    found = [u["email"] for u in users.find({"_id": {"$gt": 1}}).sort("_id")]
    try:
        users.insert_one({"_id": 1})
    except DuplicateKeyError:
        pass
    users.drop()
    client.close()
    return found


async def async_mongo_flow():
    from pymongo import AsyncMongoClient
    client = AsyncMongoClient(MONGO, serverSelectionTimeoutMS=3000)
    users = client.shop[T]
    await users.insert_one({"_id": 1, "email": "ada@example.com"})
    found = await users.find_one({"_id": 1})
    await users.drop()
    await client.close()
    return found["email"]


async def motor_flow():
    from motor.motor_asyncio import AsyncIOMotorClient
    client = AsyncIOMotorClient(MONGO, serverSelectionTimeoutMS=3000)
    users = client.shop[T]
    await users.insert_one({"_id": 1, "email": "ada@example.com"})
    found = await users.find_one({"_id": 1})
    await users.drop()
    client.close()
    return found["email"]


if __name__ == "__main__":
    flow = globals()[sys.argv[1]]
    result = flow()
    print(asyncio.run(result) if asyncio.iscoroutine(result) else result)
