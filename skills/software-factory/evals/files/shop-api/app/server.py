from http.server import BaseHTTPRequestHandler, HTTPServer
import json

from app.orders import order_total


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        total = order_total(body["items"], body.get("customer", {}), body.get("coupon"))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({"total": total}).encode())


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 8088), Handler).serve_forever()
