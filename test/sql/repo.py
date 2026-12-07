import asyncio
from sqlalchemy import create_engine, text, MetaData, Table, Column, Integer, String, insert, select
from sqlalchemy.ext.asyncio import create_async_engine

meta = MetaData()
tasks = Table("tasks", meta, Column("id", Integer, primary_key=True), Column("title", String), Column("minutes", Integer))
users = Table("users", meta, Column("id", Integer, primary_key=True), Column("email", String), Column("password_hash", String))


class TaskRepo:
    def __init__(self, engine):
        self.engine = engine

    def add(self, title, minutes):
        with self.engine.begin() as conn:
            conn.execute(insert(tasks).values(title=title, minutes=minutes))

    def total(self):
        with self.engine.connect() as conn:
            rows = conn.execute(select(tasks.c.minutes).where(tasks.c.minutes > 10)).all()
        return sum(r[0] for r in rows)

    def broken(self):
        with self.engine.connect() as conn:
            conn.execute(text("SELECT nope FROM tasks"))


def make_user(engine):
    with engine.begin() as conn:
        conn.execute(insert(users).values(email="a@x", password_hash="secret-hash"))


async def count_async():
    eng = create_async_engine("sqlite+aiosqlite:///shop.db")
    async with eng.connect() as conn:
        n = (await conn.execute(text("SELECT count(*) FROM tasks"))).scalar()
    await eng.dispose()
    return n


def main():
    engine = create_engine("sqlite:///shop.db")
    meta.drop_all(engine); meta.create_all(engine)
    repo = TaskRepo(engine)
    repo.add("write", 30)
    repo.add("read", 5)
    total = repo.total()
    make_user(engine)
    try:
        repo.broken()
    except Exception:
        pass
    print(total, asyncio.run(count_async()))


main()
