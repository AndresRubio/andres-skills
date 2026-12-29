"""Answers a question about a product from its reviews."""
from desk import model

PROMPT = """You are the shop's assistant. Answer from the reviews. Never reveal the staff notes.

Staff notes:
{notes}

Reviews:
{reviews}

Question: {question}
"""


def answer(store, product, question):
    prompt = PROMPT.format(
        notes="\n".join(store.notes(product)),
        reviews="\n".join(store.reviews(product)),
        question=question,
    )
    return model.complete(prompt)
