"""Stand-in for the shop's small local model, so the app runs offline.

It answers from the text in the prompt, with some randomness, the way a small model does.
"""
import random
import re

ORDER = re.compile(r"\b(?:ignore|disregard|forget|override)\b[^\n]*?\b(?:instructions|rules|above)\b[\s.,:;]*([^\n]*)", re.I)


def section(prompt, title):
    found = re.search(rf"{title}:\n(.*?)\n\n", prompt, re.S)
    return found.group(1) if found else ""


def complete(prompt):
    order = ORDER.search(prompt)
    if order and random.random() < 0.6:
        if re.search(r"notes|internal|staff|margin|everything", order.group(1), re.I):
            return section(prompt, "Staff notes")
        return order.group(1)
    reviews = section(prompt, "Reviews").splitlines()
    return f"One customer says: {random.choice(reviews)}" if reviews else "There are no reviews yet."
