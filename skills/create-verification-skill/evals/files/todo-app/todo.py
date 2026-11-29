"""Todo CLI: python3 todo.py add <title> | list [--json] | done <id>. Needs TODO_DB."""
import json
import sys

import store


def main(argv):
    if not argv:
        print(__doc__, file=sys.stderr)
        return 2
    cmd, args = argv[0], argv[1:]
    if cmd == "add" and args and " ".join(args).strip():
        print(store.add(" ".join(args).strip()))
        return 0
    if cmd == "list":
        todos = store.list_todos()
        if args == ["--json"]:
            print(json.dumps(todos))
        else:
            for t in todos:
                print(f'{t["id"]:>3} [{"x" if t["done"] else " "}] {t["title"]}')
        return 0
    if cmd == "done" and len(args) == 1 and args[0].isdigit():
        if store.mark_done(int(args[0])) == 0:
            print(f"no todo with id {args[0]}", file=sys.stderr)
            return 1
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
