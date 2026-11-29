"""Todo web app for the create-verification-skill evals. Python 3 standard library only.

Run: TODO_DB=<path> python3 seed.py && TODO_DB=<path> python3 app.py
"""
import html
import json
import os
import sqlite3
import sys
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import store

SUGGEST_URL = "https://api.example-suggest.com/v1/suggest"


def suggestions():
    """Three task ideas. The real call is paid (about $0.01 each), so SUGGEST_OFFLINE=1 returns canned ones."""
    if os.environ.get("SUGGEST_OFFLINE") == "1":
        return ["Water the plants", "Call the bank", "Book the dentist"]
    key = os.environ.get("SUGGEST_API_KEY")
    if not key:
        raise RuntimeError("set SUGGEST_API_KEY, or SUGGEST_OFFLINE=1 for canned suggestions")
    req = urllib.request.Request(SUGGEST_URL, headers={"Authorization": f"Bearer {key}"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.load(resp)["ideas"][:3]


def page(todos, error=None, title_value=""):
    rows = "".join(
        f'<li data-testid="todo-{t["id"]}">'
        f'<span class="{"done" if t["done"] else ""}">{html.escape(t["title"])}</span>'
        + (
            ""
            if t["done"]
            else f'<form method="post" action="/done/{t["id"]}"><button aria-label="Mark {html.escape(t["title"])} done">Done</button></form>'
        )
        + "</li>"
        for t in todos
    )
    alert = f'<p role="alert">{html.escape(error)}</p>' if error else ""
    return f"""<!doctype html><html><head><title>Todo</title></head><body>
<h1>Todo</h1>
<form method="post" action="/add" aria-label="New todo">
<label for="title">Title</label><input id="title" name="title" value="{html.escape(title_value)}">
<button type="submit">Add todo</button></form>
{alert}
<ul aria-label="Todos">{rows}</ul>
<a href="/suggest">Suggest tasks</a>
</body></html>"""


class Handler(BaseHTTPRequestHandler):
    def send(self, code, body, ctype="text/html; charset=utf-8"):
        data = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def redirect(self, to):
        self.send_response(303)
        self.send_header("Location", to)
        self.end_headers()

    def do_GET(self):
        if self.path == "/":
            self.send(200, page(store.list_todos()))
        elif self.path == "/api/todos":
            self.send(200, json.dumps(store.list_todos()), "application/json")
        elif self.path == "/health":
            try:
                store.list_todos()
                self.send(200, json.dumps({"ok": True, "db": store.db_path()}), "application/json")
            except sqlite3.Error as e:
                self.send(503, json.dumps({"ok": False, "error": str(e)}), "application/json")
        elif self.path == "/suggest":
            try:
                items = "".join(f"<li>{html.escape(s)}</li>" for s in suggestions())
                self.send(200, f'<h1>Suggestions</h1><ul aria-label="Suggestions">{items}</ul>')
            except Exception as e:
                self.send(503, f'<p role="alert">Suggestions unavailable: {html.escape(str(e))}</p>')
        else:
            self.send(404, "not found", "text/plain")

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        form = urllib.parse.parse_qs(self.rfile.read(length).decode())
        if self.path == "/add":
            title = (form.get("title") or [""])[0].strip()
            if not title:
                self.send(400, page(store.list_todos(), "Title is required"))
                return
            store.add(title)
            self.redirect("/")
        elif self.path.startswith("/done/"):
            store.mark_done(int(self.path.rsplit("/", 1)[1]))
            self.redirect("/")
        else:
            self.send(404, "not found", "text/plain")

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.command, self.path))


if __name__ == "__main__":
    store.db_path()  # exits early with a clear message when TODO_DB is unset
    port = int(os.environ.get("PORT", "8765"))
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"todo listening on http://127.0.0.1:{port}", flush=True)
    server.serve_forever()
