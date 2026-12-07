# Follow one API hit through two FastAPI services

`shop` takes `POST /checkout?amount=N`. It checks stock and prices in parallel with `asyncio.gather`, then calls `payments` with `httpx.AsyncClient`. `payments` runs an async fraud check and a card authorization. Both run under uvicorn.

You need FastAPI, uvicorn and httpx installed (`pip install fastapi uvicorn httpx`).

The quickest way: from this folder, `npx github:krithick/untangled up` starts both (ports from `untangled.json`) and opens a live page of every request and method; send a few checkouts with the `curl` below and pick one.

Or start each service under the recorder yourself, in its own terminal, from this folder:

```bash
cd payments && npx github:krithick/untangled run --requests --runs ../untangled-runs -m uvicorn app:app --port 8902
```

```bash
cd shop && npx github:krithick/untangled run --requests --runs ../untangled-runs -m uvicorn app:app --port 8901
```

Send some requests, at the same time if you like; they're recorded separately:

```bash
curl -X POST "localhost:8901/checkout?amount=120"
```

Stop both with Ctrl+C, then join the recordings and open them from this folder:

```bash
npx github:krithick/untangled runs untangled-runs
```

```bash
npx github:krithick/untangled .
```

Run uvicorn without `--reload` and with one worker. Reloading and extra workers start new processes, which the recorder doesn't follow.
