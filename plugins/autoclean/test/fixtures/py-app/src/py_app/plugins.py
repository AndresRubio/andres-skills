"""Handlers that core.dispatch finds by name, as handle_<kind>."""


def handle_export(payload):
    """Wrap the payload for export."""
    return {"exported": list(payload)}
