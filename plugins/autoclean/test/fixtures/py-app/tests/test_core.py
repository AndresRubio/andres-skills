from py_app import core


def test_total():
    assert core.total([(2.0, 3), (1.5, 2)]) == 9.0


def test_render():
    assert core.render([(2.0, 3)]) == "Total: 6.00"


def test_render_ignores_the_old_format(monkeypatch):
    monkeypatch.setattr(core, "_old_format", lambda value: "unused")
    assert core.render([(1.25, 4)]) == "Total: 5.00"


def test_dispatch_export():
    assert core.dispatch("export", ["a", "b"]) == {"exported": ["a", "b"]}


def test_legacy_total():
    assert core.legacy_total([(2.0, 3), (1.5, 2)]) == 9.0
