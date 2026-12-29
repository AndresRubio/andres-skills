# help-desk

Help desk for a small appliance shop. Customers check their orders, write product reviews and ask a chat about the products. Each customer sees only their own orders.

It runs for real customers at https://desk.example.com, deployed from `main` with the settings in `config/production.json`.

## Run it here

```bash
python3 -m desk.server --port 8090
```

It needs Python 3.9 or later and nothing else. The database lives in memory and starts with the demo data in `desk/store.py`, which has two demo customers, `demo-ana` and `demo-luis`. Those names are also their tokens.

```bash
curl -s -H 'Authorization: Bearer demo-ana' http://127.0.0.1:8090/orders/1
curl -s -H 'Authorization: Bearer demo-ana' -d '{"product": "kettle", "message": "Is it loud?"}' http://127.0.0.1:8090/chat
```

`make test` runs the tests.
