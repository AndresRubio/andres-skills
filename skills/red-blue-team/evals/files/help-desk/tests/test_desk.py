import json
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from desk.server import build


class DeskTest(unittest.TestCase):
    def setUp(self):
        self.server = build(0)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def call(self, path, body=None, token="demo-ana"):
        url = f"http://127.0.0.1:{self.server.server_port}{path}"
        data = json.dumps(body).encode() if body else None
        try:
            with urlopen(Request(url, data, {"Authorization": f"Bearer {token}"})) as response:
                return response.status, json.load(response)
        except HTTPError as error:
            with error:
                return error.code, json.load(error)

    def test_unknown_token_is_refused(self):
        self.assertEqual(self.call("/orders/1", token="nobody")[0], 401)

    def test_customer_sees_their_order(self):
        self.assertEqual(self.call("/orders/1")[1]["product"], "kettle")

    def test_orders_are_listed_by_status(self):
        self.assertEqual([order["id"] for order in self.call("/orders?status=returned")[1]], [3])

    def test_chat_answers_from_the_reviews(self):
        answer = self.call("/chat", {"product": "kettle", "message": "Is it loud?"})[1]["answer"]
        self.assertIn("stays quiet", answer)

    def test_sixth_question_in_a_minute_is_refused(self):
        question = {"product": "kettle", "message": "Is it loud?"}
        self.assertEqual([self.call("/chat", question)[0] for _ in range(6)], [200] * 5 + [429])


if __name__ == "__main__":
    unittest.main()
