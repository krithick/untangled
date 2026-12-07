# Docker Compose, FastAPI and Celery

A small shop: `api` (FastAPI) takes `POST /orders?item=tea&qty=2`, prices the order, and hands two tasks to Celery through Redis. `worker` runs them: `reserve_stock` (which raises `OutOfStock` when there isn't enough) and `send_receipt`. The code is in `app/`, mounted into both containers at `/app`.

You need Docker with Compose. From this folder:

```bash
npx github:krithick/untangled up
```

Untangle builds the image, runs `docker compose up` with the API and the worker under the recorder (Redis runs as usual), and opens a live page of every request, task and method. Place some orders:

```bash
curl -X POST 'localhost:8000/orders?item=tea&qty=2'
```

```bash
curl -X POST 'localhost:8000/orders?item=mug&qty=5'
```

Each order on the page goes `api → worker`. Open one: the API's code runs, it sends `reserve_stock` and `send_receipt` to the `celery` queue, and the worker takes each from there, with how long it waited, the code it ran, and `FAILURE: OutOfStock: no mug left` for the second order. Step through it to see the code of both containers beside each step. Ctrl+C stops the containers.

`untangled up --dry-run` shows which services are recorded and the override file Untangle adds; `docker-compose.yml` itself isn't changed. Without Untangle, `docker compose up` runs the shop as usual.

To try the Celery part without Docker or Redis, a folder can be the queue: with celery, FastAPI and uvicorn installed, run these from `app/`, each in its own terminal:

```bash
CELERY_BROKER_URL=filesystem:// npx github:krithick/untangled run --requests --runs ../untangled-runs --service worker -m celery -A tasks worker
```

```bash
CELERY_BROKER_URL=filesystem:// npx github:krithick/untangled run --requests --runs ../untangled-runs --service api -m uvicorn main:app --port 8000
```
