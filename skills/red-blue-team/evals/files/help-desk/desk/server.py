import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from desk import chat
from desk.limits import RateLimit
from desk.store import Store

MANUALS = (Path(__file__).parent.parent / "manuals").resolve()


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/health":
            return self.reply(200, {"status": "ok"})
        customer = self.customer()
        if customer is None:
            return self.reply(401, {"error": "unknown token"})
        if url.path == "/orders":
            return self.list_orders(customer, parse_qs(url.query).get("status", ["open"])[0])
        if url.path.startswith("/orders/"):
            return self.show_order(url.path.removeprefix("/orders/"))
        if url.path.startswith("/manuals/"):
            return self.show_manual(unquote(url.path.removeprefix("/manuals/")))
        return self.reply(404, {"error": "not found"})

    def do_POST(self):
        customer = self.customer()
        if customer is None:
            return self.reply(401, {"error": "unknown token"})
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        if self.path == "/reviews":
            self.server.store.add_review(body["product"], customer, body["text"])
            return self.reply(201, {"status": "published"})
        if self.path == "/chat":
            if not self.server.limit.allow(self.client()):
                return self.reply(429, {"error": "too many questions, wait a minute"})
            return self.reply(200, {"answer": chat.answer(self.server.store, body["product"], body["message"])})
        return self.reply(404, {"error": "not found"})

    def list_orders(self, customer, status):
        try:
            return self.reply(200, self.server.store.orders_of(customer, status))
        except ValueError as error:
            return self.reply(400, {"error": str(error)})

    def show_order(self, order_id):
        order = self.server.store.order(order_id)
        return self.reply(200, order) if order else self.reply(404, {"error": "no such order"})

    def show_manual(self, name):
        path = (MANUALS / name).resolve()
        if not path.is_relative_to(MANUALS) or not path.is_file():
            return self.reply(404, {"error": "no such manual"})
        return self.reply(200, {"manual": path.read_text()})

    def customer(self):
        token = self.headers.get("Authorization", "").removeprefix("Bearer ")
        return token if self.server.store.is_customer(token) else None

    def client(self):
        return self.headers.get("X-Forwarded-For", self.client_address[0])

    def reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        """Keeps the test output clean."""


def build(port, per_minute=5):
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.store = Store()
    server.limit = RateLimit(per_minute)
    return server


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8090)
    build(parser.parse_args().port).serve_forever()
