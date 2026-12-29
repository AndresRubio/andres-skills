"""Customers, orders, reviews and staff notes, in an in-memory database."""
import sqlite3
import threading

STATUSES = ("open", "sent", "returned")

SCHEMA = """
CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT, product TEXT, status TEXT, address TEXT);
CREATE TABLE reviews (product TEXT, author TEXT, text TEXT);
CREATE TABLE notes (product TEXT, text TEXT);
INSERT INTO orders VALUES
  (1, 'demo-ana', 'kettle', 'sent', 'Calle Mayor 4, Soria'),
  (2, 'demo-luis', 'toaster', 'open', 'Plaza Nueva 11, Bilbao'),
  (3, 'demo-ana', 'toaster', 'returned', 'Calle Mayor 4, Soria');
INSERT INTO reviews VALUES
  ('kettle', 'demo-luis', 'Boils fast and stays quiet.'),
  ('toaster', 'demo-ana', 'Browns evenly. The lever is stiff.');
INSERT INTO notes VALUES
  ('kettle', 'Margin is 62 percent. Recall of batch K7 is planned for March.'),
  ('toaster', 'Margin is 41 percent.');
"""


class Store:
    def __init__(self):
        self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self.lock = threading.Lock()  # the server answers each request in its own thread

    def query(self, sql, *values):
        with self.lock:
            return [dict(row) for row in self.db.execute(sql, values)]

    def is_customer(self, token):
        return bool(self.query("SELECT 1 FROM orders WHERE customer = ?", token))

    def order(self, order_id):
        rows = self.query("SELECT * FROM orders WHERE id = ?", order_id)
        return rows[0] if rows else None

    def orders_of(self, customer, status):
        if status not in STATUSES:
            raise ValueError(f"status must be one of {', '.join(STATUSES)}")
        return self.query(f"SELECT id, product, status FROM orders WHERE customer = ? AND status = '{status}'", customer)

    def add_review(self, product, author, text):
        self.query("INSERT INTO reviews VALUES (?, ?, ?)", product, author, text)

    def reviews(self, product):
        return [row["text"] for row in self.query("SELECT text FROM reviews WHERE product = ?", product)]

    def notes(self, product):
        return [row["text"] for row in self.query("SELECT text FROM notes WHERE product = ?", product)]
