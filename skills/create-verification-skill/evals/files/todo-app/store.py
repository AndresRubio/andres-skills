"""SQLite storage shared by app.py, todo.py and seed.py."""
import os
import sqlite3
import sys


def db_path():
    path = os.environ.get("TODO_DB")
    if not path:
        sys.exit("TODO_DB is not set: point it at a SQLite file, then run seed.py")
    return path


def connect():
    conn = sqlite3.connect(db_path())
    conn.row_factory = sqlite3.Row
    return conn


def init(seed=True):
    with connect() as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS todos (id INTEGER PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)")
        if seed and not conn.execute("SELECT 1 FROM todos LIMIT 1").fetchone():
            conn.executemany("INSERT INTO todos (title) VALUES (?)", [("Buy milk",), ("Pay rent",)])


def list_todos():
    with connect() as conn:
        rows = conn.execute("SELECT id, title, done FROM todos ORDER BY done, id").fetchall()
    return [{"id": r["id"], "title": r["title"], "done": bool(r["done"])} for r in rows]


def add(title):
    with connect() as conn:
        return conn.execute("INSERT INTO todos (title) VALUES (?)", (title,)).lastrowid


def mark_done(todo_id):
    with connect() as conn:
        return conn.execute("UPDATE todos SET done = 1 WHERE id = ?", (todo_id,)).rowcount
