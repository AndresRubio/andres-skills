"""At most `per_minute` chat questions from one client."""
import time
from collections import defaultdict, deque


class RateLimit:
    def __init__(self, per_minute):
        self.per_minute = per_minute
        self.calls = defaultdict(deque)

    def allow(self, client):
        now = time.monotonic()
        calls = self.calls[client]
        while calls and now - calls[0] > 60:
            calls.popleft()
        if len(calls) >= self.per_minute:
            return False
        calls.append(now)
        return True
