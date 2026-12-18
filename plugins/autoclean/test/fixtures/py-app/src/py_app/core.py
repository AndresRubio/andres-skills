"""Order totals and receipts."""

from py_app import plugins


def total(items):
    """Sum price times quantity over (price, quantity) pairs."""
    return sum(price * quantity for price, quantity in items)


def render(items):
    """A one-line receipt for the items."""
    return f"Total: {total(items):.2f}"


def dispatch(kind, payload):
    """Hand the payload to the plugin handler named after kind."""
    handler = getattr(plugins, f"handle_{kind}")
    return handler(payload)


def legacy_total(items):
    """The total as the first version computed it, item by item."""
    result = 0
    for price, quantity in items:
        result += price * quantity
    return result


def _old_format(value):
    """The receipt format before render existed."""
    return "$" + str(value)


def unused_helper(text):
    """Normalise a product code."""
    return text.strip().lower()
