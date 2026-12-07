# Follow one API hit through two services

`orders` (a WSGI app) takes `POST /checkout`, reserves stock, and calls `payments` (Python's built-in HTTP server) over HTTP to charge the card.

The quickest way: from this folder, `npx github:krithick/untangled up` finds both services, starts them recorded and opens a live page of every request and method.

Or run each service under the recorder yourself, with the same runs folder. Use two terminals, starting in this folder:

```bash
cd payments && npx github:krithick/untangled run --requests --runs ../untangled-runs app.py
```

```bash
cd orders && npx github:krithick/untangled run --requests --runs ../untangled-runs app.py
```

Hit the API from a third terminal, a few times if you like:

```bash
curl -X POST localhost:8801/checkout
```

Stop both services with Ctrl+C, then join the recordings, one diagram per API hit:

```bash
npx github:krithick/untangled runs untangled-runs
```

Open them from this folder, so the code view can find `orders/app.py` and `payments/app.py`:

```bash
npx github:krithick/untangled .
```

Pick `untangled-runs/001-POST-checkout.mmd` and press Walkthrough. `checkout-flow.mmd` here is one such diagram, already made.

How the services are linked: when `orders` calls `payments`, the recorder adds a W3C `traceparent` header (the one OpenTelemetry uses), and `payments` continues that trace. Your code doesn't change.
