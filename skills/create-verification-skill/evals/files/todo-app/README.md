# Todo

A small todo list with a web page and a CLI. Python 3, standard library only.

## Run

```bash
export TODO_DB="$PWD/data/todo.db"
mkdir -p data
python3 seed.py
python3 app.py          # http://127.0.0.1:8765, PORT changes it
```

The CLI uses the same database: `python3 todo.py add "Call mum"`, `python3 todo.py list --json`, `python3 todo.py done 1`.

## Suggestions

`/suggest` shows three task ideas from a paid API. It needs `SUGGEST_API_KEY` (see `.env.example`). Set `SUGGEST_OFFLINE=1` to get canned suggestions without a key.
