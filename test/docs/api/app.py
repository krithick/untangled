"""An API that personal data goes through in every way untangled docs has to keep out of its diagrams (test/docs.test.js).
Everything that starts with ZQ is such a value: none may be in what it writes."""
import json
import logging
import os
import sqlite3
import urllib.request

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

app = FastAPI()
db = sqlite3.connect(":memory:", check_same_thread=False)
db.execute("create table users (id integer primary key, name text, email text)")
OUTSIDE = os.environ["OUTSIDE"]


class NewUser(BaseModel):
    name: str
    email: str
    tags: list[str] = []


class NoSuchUser(Exception):
    pass


class User:
    def __init__(self, uid, name, email):
        self.uid, self.name, self.email = uid, name, email

    def __repr__(self):
        return "User(%r, %r, %r)" % (self.uid, self.name, self.email)


class Users:
    def add(self, new: NewUser):
        cur = db.execute("insert into users (name, email) values (?, ?)", (new.name, new.email))
        db.execute("update users set email = '%s' where name = '%s' and id < 99017" % (new.email, new.name.replace("'", "''")))
        return self.get(cur.lastrowid)

    def get(self, uid):
        row = db.execute("select id, name, email from users where id = %d" % int(uid)).fetchone()
        if row is None:
            raise NoSuchUser("no user ZQmissing-%s" % uid)
        return User(*row)


def tell(user, token):
    """An outside service: the user's name is in the path, the query, the body and a header."""
    req = urllib.request.Request("%s/v1/people/%s/notes?for=%s" % (OUTSIDE, user.name, user.email), method="POST",
                                 data=json.dumps({"note": "hello " + user.name}).encode(), headers={"X-Person": user.name, "Authorization": "Bearer " + token})
    with urllib.request.urlopen(req) as res:
        return json.loads(res.read())


@app.post("/users")
def create_user(new: NewUser, x_token: str = Header("ZQheader")):
    user = Users().add(new)
    try:
        Users().get(99018)
    except NoSuchUser as e:
        logging.info("as expected: %s", e)
    return {"id": user.uid, "said": tell(user, x_token)}


@app.get("/users/{user_id}")
def get_user(user_id: int, view: str = "all"):
    try:
        return {"name": Users().get(user_id).name}
    except NoSuchUser as e:
        raise HTTPException(404, "ZQdetail " + str(e))


@app.get("/people/{name}/friends/{friend}")
def friends(name: str, friend: str):
    return [name, friend]
