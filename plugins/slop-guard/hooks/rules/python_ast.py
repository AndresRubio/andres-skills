"""Rules for Python, read from the syntax tree the standard `ast` module builds.

A file that does not parse (a syntax error in the middle of an edit, Python 2) has no tree,
and every rule here then finds nothing. The comment rules still read it.
"""
import ast

from . import Hit, Rule

MAX_COMPLEXITY = 10
MAX_LINES = 60
GUARD_LADDER = 3
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
CATCH_ALL = {"Exception", "BaseException"}
# `match` came with Python 3.10, and macOS still ships 3.9 as /usr/bin/python3.
BRANCHES = (ast.If, ast.IfExp, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler,
            *([ast.match_case] if hasattr(ast, "match_case") else []))
ERROR_NAMES = {"err", "error", "exc", "ex", "e", "err_msg", "error_msg", "error_message", "errmsg"}


def _tree(text):
    try:
        return ast.parse(text)
    except (SyntaxError, ValueError, RecursionError):
        return None


def _with_tree(find):
    """A check that runs `find(tree, source)` when the file parses."""
    def check(source):
        tree = _tree(source.text)
        return find(tree, source) if tree is not None else ()
    return check


def _own_nodes(function):
    """The nodes of a function's body, without those of functions and classes nested in it."""
    stack = list(function.body)
    while stack:
        node = stack.pop()
        yield node
        if not isinstance(node, (*FUNCTIONS, ast.ClassDef, ast.Lambda)):
            stack.extend(ast.iter_child_nodes(node))


def _functions(tree):
    """(qualified name, node) for every function and method."""
    def walk(node, prefix):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (*FUNCTIONS, ast.ClassDef)):
                name = prefix + child.name
                if isinstance(child, FUNCTIONS):
                    yield name, child
                yield from walk(child, name + ".")
            else:
                yield from walk(child, prefix)
    return walk(tree, "")


def _is_none(node):
    return isinstance(node, ast.Constant) and node.value is None


# P1
def _old_formatting(tree, source):
    for node in ast.walk(tree):
        literal = None
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod):
            literal = node.left
        elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
              and node.func.attr == "format"):
            literal = node.func.value
        if isinstance(literal, ast.Constant) and isinstance(literal.value, str):
            yield Hit(node.lineno, node.end_lineno)


def _returns_both_shapes(function):
    """Whether a function returns (value, None) on one path and (None, error) on another."""
    pairs = [n.value for n in _own_nodes(function)
             if isinstance(n, ast.Return) and isinstance(n.value, ast.Tuple) and len(n.value.elts) == 2]
    value_first = any(_is_none(p.elts[1]) and not _is_none(p.elts[0]) for p in pairs)
    error_second = any(_is_none(p.elts[0]) and not _is_none(p.elts[1]) for p in pairs)
    return value_first and error_second


def _statement_pairs(tree):
    """Each statement with the one that follows it in the same block."""
    for node in ast.walk(tree):
        body = getattr(node, "body", None)
        if isinstance(body, list):
            yield from zip(body, body[1:])


# P2
def _error_tuples(tree, source):
    for name, function in _functions(tree):
        if _returns_both_shapes(function):
            yield Hit(function.lineno, function.end_lineno, f"`{name}`")
    for first, second in _statement_pairs(tree):
        if _unpacks_error(first) and _tests_name(second, first.targets[0].elts[1].id):
            yield Hit(first.lineno, second.lineno)


def _unpacks_error(node):
    if not (isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.value, (ast.Call, ast.Await))):
        return False
    target = node.targets[0]
    return (isinstance(target, ast.Tuple) and len(target.elts) == 2
            and isinstance(target.elts[1], ast.Name) and target.elts[1].id in ERROR_NAMES)


def _tests_name(node, name):
    if not isinstance(node, ast.If):
        return False
    test = node.test
    if isinstance(test, ast.Compare) and len(test.ops) == 1 and isinstance(test.ops[0], ast.IsNot):
        test = test.left
    return isinstance(test, ast.Name) and test.id == name


def _catches_all(handler):
    kinds = handler.type.elts if isinstance(handler.type, ast.Tuple) else [handler.type]
    return any(k is None or (isinstance(k, ast.Name) and k.id in CATCH_ALL) for k in kinds)


def _handlers(tree):
    for node in ast.walk(tree):
        for handler in getattr(node, "handlers", ()):
            yield node, handler


# P3
def _swallowed(tree, source):
    def idle(statement):
        return (isinstance(statement, (ast.Pass, ast.Continue))
                or (isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Constant)
                    and statement.value.value is ...))
    for _, handler in _handlers(tree):
        if not (_catches_all(handler) and all(idle(s) for s in handler.body)):
            continue
        # A comment in the handler says why the error is dropped, as in an empty catch block.
        if not any(source.comments[handler.lineno - 1:handler.end_lineno]):
            yield Hit(handler.lineno, handler.end_lineno)


# P4
def _fixed_fallback(tree, source):
    def fixed(value):
        if value is None:
            return True
        if isinstance(value, ast.Constant):
            # `0 == False` in Python, so the three values are matched one by one.
            return value.value is None or value.value is False or value.value == ""
        if isinstance(value, ast.Dict):
            return not value.keys
        return isinstance(value, (ast.List, ast.Tuple)) and not value.elts
    for _, handler in _handlers(tree):
        body = handler.body
        if _catches_all(handler) and len(body) == 1 and isinstance(body[0], ast.Return) and fixed(body[0].value):
            yield Hit(handler.lineno, handler.end_lineno)


# P5
def _bare_reraise(tree, source):
    for attempt, handler in _handlers(tree):
        body = handler.body
        # Before a wider handler, a bare re-raise is how one exception is let past it.
        if (handler is attempt.handlers[-1] and len(body) == 1
                and isinstance(body[0], ast.Raise) and body[0].exc is None):
            yield Hit(handler.lineno, handler.end_lineno)


def _probes_type(test):
    """`not isinstance(x, T)`, `x is None`, or several of them joined by `and` or `or`."""
    if isinstance(test, ast.BoolOp):
        return all(_probes_type(v) for v in test.values)
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        call = test.operand
        return isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id == "isinstance"
    return (isinstance(test, ast.Compare) and len(test.ops) == 1
            and isinstance(test.ops[0], ast.Is) and _is_none(test.comparators[0]))


def _is_guard(statement):
    return (isinstance(statement, ast.If) and _probes_type(statement.test) and not statement.orelse
            and len(statement.body) == 1 and isinstance(statement.body[0], ast.Raise))


def _is_docstring(statement):
    return isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Constant)


# P6
def _guard_ladder(tree, source):
    for name, function in _functions(tree):
        guards = []
        for statement in function.body:
            if _is_docstring(statement):
                continue
            if not _is_guard(statement):
                break
            guards.append(statement)
        if len(guards) >= GUARD_LADDER:
            yield Hit(guards[0].lineno, guards[-1].end_lineno, f"`{name}`")


# P7
def _any_in_annotation(tree, source):
    def is_any(node):
        return (isinstance(node, ast.Name) and node.id == "Any") or (
            isinstance(node, ast.Attribute) and node.attr == "Any")

    def any_in_union(node):
        """`X | Any`, `Optional[Any]` or `Union[..., Any]`: the union says no more than `Any`."""
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            return is_any(node.left) or is_any(node.right)
        if not isinstance(node, ast.Subscript):
            return False
        name = getattr(node.value, "id", getattr(node.value, "attr", ""))
        inner = node.slice.elts if isinstance(node.slice, ast.Tuple) else [node.slice]
        return name in ("Optional", "Union") and any(map(is_any, inner))

    annotations = []
    for node in ast.walk(tree):
        if isinstance(node, FUNCTIONS):
            arguments = node.args
            every = arguments.posonlyargs + arguments.args + arguments.kwonlyargs + [arguments.vararg, arguments.kwarg]
            annotations += [a.annotation for a in every if a is not None] + [node.returns]
        elif isinstance(node, ast.AnnAssign):
            annotations.append(node.annotation)
    seen = set()
    for annotation in annotations:
        if annotation is not None and annotation.lineno not in seen and any(map(any_in_union, ast.walk(annotation))):
            seen.add(annotation.lineno)
            yield Hit(annotation.lineno, annotation.end_lineno)


def _complexity(function):
    """Cyclomatic complexity: one, plus one for each branch the function's own code takes."""
    count = 1
    for node in _own_nodes(function):
        if isinstance(node, BRANCHES):
            count += 1
        elif isinstance(node, ast.BoolOp):
            count += len(node.values) - 1
        elif isinstance(node, ast.comprehension):
            count += 1 + len(node.ifs)
    return count


def _sizes(tree):
    """{qualified name: (complexity, lines)}"""
    return {name: (_complexity(f), f.end_lineno - f.lineno + 1) for name, f in _functions(tree)}


# P8
def _grown(tree, source):
    earlier = {}
    if source.before is not None:
        old_tree = _tree(source.before)
        earlier = _sizes(old_tree) if old_tree is not None else {}
    for name, function in _functions(tree):
        complexity, lines = _complexity(function), function.end_lineno - function.lineno + 1
        old_complexity, old_lines = earlier.get(name, (0, 0))
        over = []
        # A function that was already over a limit stays quiet: only crossing it counts.
        if complexity > MAX_COMPLEXITY >= old_complexity:
            over.append(f"complexity {complexity} (limit {MAX_COMPLEXITY})")
        if lines > MAX_LINES >= old_lines:
            over.append(f"{lines} lines (limit {MAX_LINES})")
        if over:
            yield Hit(function.lineno, function.end_lineno, f"`{name}` has " + " and ".join(over))


PYTHON = ("python",)
RULES = [
    Rule("P1", False, PYTHON,
         "`%` or `.format()` on a string literal. Use an f-string.", _with_tree(_old_formatting)),
    Rule("P2", False, PYTHON,
         "a (value, error) pair returned and tested by hand. Raise an exception and let the "
         "caller catch it.", _with_tree(_error_tuples)),
    Rule("P3", True, PYTHON,
         "every exception is caught and dropped. Catch the one you expect or let it raise, or "
         "say in a comment in the handler why it is safe to drop.",
         _with_tree(_swallowed)),
    Rule("P4", False, PYTHON,
         "every exception becomes a fixed return value, so a real failure looks like an empty "
         "result. Catch the one you expect.", _with_tree(_fixed_fallback)),
    Rule("P5", False, PYTHON,
         "this handler only re-raises. Delete it.", _with_tree(_bare_reraise)),
    Rule("P6", False, PYTHON,
         "three or more type or None guards open the function. Check input once where it "
         "enters the program and trust the types after that.", _with_tree(_guard_ladder)),
    Rule("P7", False, PYTHON,
         "`Any` in a union or an Optional, which says no more than `Any` alone. Name the "
         "type, or write plain `Any`.",
         _with_tree(_any_in_annotation)),
    Rule("P8", False, PYTHON,
         "this change takes the function past the limit. Split it into named helpers.",
         _with_tree(_grown)),
]
