import sqlite3, sys
from flask import Flask, render_template

app = Flask(__name__, template_folder="pages")
db = sqlite3.connect(":memory:", check_same_thread=False)
db.executescript("create table author (id int, name text); insert into author values (1, 'x'), (2, 'y')")


def author_of(book):
    return db.execute("select name from author where id = ?", (book,)).fetchone()[0]


@app.errorhandler(ZeroDivisionError)
def failed(err):
    return "sorry", 500


@app.get("/books")
def books():
    return render_template("books.html", books=[1, 2], author_of=author_of)


@app.get("/boom")
def boom():
    return 1 / 0


app.run(port=int(sys.argv[1]))
