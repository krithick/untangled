# Untangle

Untangle turns Mermaid diagrams into something you can move, edit, walk through and share, and gives you clean Mermaid code back.

- **Edit by dragging:** flowcharts (with subgraphs), sequence diagrams (with loop/alt/opt/par blocks and activations), class diagrams (with namespaces and every UML relationship), state diagrams (with composite states, choice, fork and join) and ER diagrams.
- **Edit every other type:** Gantt, pie, timeline, journey, quadrant and Sankey charts get table editors; mindmaps, Git graphs, C4, kanban, block, requirement and the rest get a line-by-line outline editor. Double-click any text on the drawing to change it; the code tab redraws as you type.
- **Big diagrams:** Tidy arranges everything in layers, organically or in a grid, top to bottom or left to right, compact or roomy, and packs separate parts together; elbow, curved or straight lines; minimap, Find (press `/`), click a code line to jump to it, focus mode and full screen.
- **Walkthrough:** step through a flowchart or state diagram one decision at a time, or play a sequence diagram message by message.
- **Colours you can read at a glance:** in a sequence diagram, each group of participants (Mermaid's `box`) is a coloured band, named at the top; its participants' heads and lifelines take its colour, and so do the messages they send. Click a band's name to show only the messages its participants are in (click again for all). Pick a participant's group, start a new one or change its colour in the side panel, or drag a participant into another band. Each kind of block has its colour too (loop blue, alt amber, opt teal, par purple, critical red, break pink), and Mermaid's `rect` is drawn as the coloured background it is. The **Mermaid code** tab is coloured as well: keywords, the diagram type, arrows, labels, strings and comments, `PK` / `FK` / `UK` in the same colours as the ER diagram's badges, and every colour underlined in that colour.
- **Accounts and a dashboard:** sign up, password reset by email, search, rename, duplicate, delete, upload `.mmd` files.
- **Auto-save and version history:** a version every few minutes (last 50), restorable. A second tab or device is warned before it can overwrite newer work.
- **Share links:** a view-only link anyone can open, step through and export.
- **Export:** PNG at 1×, 2× or 4×, SVG, light, dark or transparent, Markdown, or plain Mermaid. Account settings can download every diagram at once.
- **Try without an account:** `/demo`; work stays in that browser.
- **Accessible to keyboard and screen-reader users:** focus the canvas and use the arrow keys to move between boxes (participants and messages in a sequence diagram). Each one is described in plain language: "Pay?, decision. Comes from Cart. Leads to Charge card (Yes)". The **Text** tab gives the whole diagram as text, and one click writes a description into the file (Mermaid's `accTitle` and `accDescr`), so the diagram can be read on GitHub too.
- **Step through your own code like a debugger:** `untangled debug app.py` (or `-m pytest`) runs a Python program, records every line it ran with the local variables at each, and opens a debugger page: step over, into and out, step back, breakpoints, the call stack and the variables, and follow a request from one service into the next. `untangled run app.py` also gives a sequence diagram of which function called which.
- **Attach to a program that's already running:** `untangled attach <pid>` (or `--container api` for Docker Compose) starts recording a running Node program, or a Python 3.14 one, without restarting it, and stops again on Ctrl+C.
- **See the code flow of any request or method, across all your services:** run `untangled up` in the folder that holds your services (or your `docker-compose.yml`), Python or Node. It starts them all under the recorder, in their containers with Docker Compose, and opens a live page listing every request they handle and every method that ran. Search, then open a request's whole flow, or one call of a method and everything under it, and step through it with the code beside each step.
- **Documentation from what really runs:** `untangled docs` writes a sequence diagram for every route that was recorded, in every service, with an index page and a chart of how the services fit together, ready to commit: GitHub draws them. No arguments, results, bodies or other values are in them, and a file only changes when the code does. [An example](examples/microservices/docs/flows/README.md).
- **Follow one API hit through your microservices:** run each Python service (FastAPI, Flask, Django, gRPC servers, Kafka consumers and others) with `untangled run --requests`, hit your API, and `untangled runs` gives one diagram per request. It starts at the client, goes through the first service's code, across each HTTP or gRPC call into the next service's code, and back, with the code line at every step. Each service is a coloured band of its own (the same colour in every diagram, picked from its name), with databases and Redis, Kafka topics, Celery, RQ, Dramatiq and arq queues, RabbitMQ, SQS, NATS (and JetStream), Redis Streams, Google Pub/Sub and Azure Service Bus, APScheduler jobs, and outside APIs in bands of their own; a call that failed is drawn on a red background where the error started.
- **Diagrams from real traces:** upload a recorded trace (OpenTelemetry, Jaeger or Zipkin JSON) and get a sequence diagram of what actually happened: every call between services, databases and queues, in order, with replies, timings, failures, loops and parallel calls. Then step through it with Walkthrough.

Layout, line bends and notes are stored as `%%` comments at the end of the Mermaid code. Mermaid ignores them, so the code still renders on GitHub, GitLab and Notion.

## Use it on a Git repository (local mode)

Run Untangle inside any repository and it edits that repository's `.mmd` and `.mermaid` files, and the ```` ```mermaid ```` blocks in its Markdown files, in place. There are no accounts and no database: the files are the storage and Git is the history. Because nothing depends on the Git host, it works the same with GitHub, Bitbucket, GitLab or no host at all.

```bash
npx github:krithick/untangled                 # every diagram in this folder and below
```

```bash
npx github:krithick/untangled docs/erd.mmd    # one file (created if it doesn't exist)
```

```bash
npx github:krithick/untangled README.md       # read a Markdown file with its diagrams live
```

It opens in your browser at `http://localhost:4747`. Options: `--port 5000`, `--no-open`.

- Opening a file never changes it. The first edit saves it in Untangle's format: your layout goes into `%% layout:` comments at the end, comments above the diagram keyword are kept, and comments or styling lines inside the diagram are dropped (the editor warns you first).
- **Markdown viewer:** open any Markdown file to read the whole document, with each diagram shown live in place (your layout, pan and zoom, Focus, Walkthrough) and an Edit button. Links to other Markdown files open in the viewer, and images in the repository show up.
- **Markdown files:** each ```` ```mermaid ```` block is also listed as its own diagram, named after the heading above it. Saving rewrites only the lines inside that block; the rest of the file is left exactly as it was. The layout comments go inside the block, so GitHub and Bitbucket still draw it.
- If the file changes on disk while it's open (a `git pull`, another editor), Untangle asks before overwriting. In a Markdown file, changes outside the diagram's block aren't a conflict, and a block that moved because lines were added above it is found again.
- It only answers on `localhost`, and only reads and writes `.mmd`, `.mermaid` and Markdown files inside the folder you started it in.
- Needs Node.js 20 or newer.

### Catch out-of-date diagrams in pull requests

`untangled check` finds diagrams that are broken or no longer match the code. Tell a diagram what it describes with a comment line:

```
%% watches: src/payments/**, api/openapi.yaml
%% schema: db/migrations/*.sql
```

- **`watches`:** if those files change in a pull request and the diagram doesn't, the check reports it. Any edit to the diagram counts, such as updating a `%% reviewed:` line once you've checked it's still right.
- **`schema`** (ER diagrams): compares tables and columns with SQL migrations (applied in file order) or a Prisma schema, and names each difference: "Table refunds is in db/migrations/*.sql but not in this diagram". `%% schema-ignore: audit_log` leaves tables out.
- It also flags diagrams that won't render at all, such as a misspelled diagram type.

```bash
npx github:krithick/untangled check
```

In GitHub Actions, problems appear as annotations on the pull request:

```yaml
- uses: actions/checkout@v4
  with: { fetch-depth: 0 }
- uses: krithick/untangled@main
```

### Record a Python run and step through it

```bash
npx github:krithick/untangled run examples/codeflow/shop.py
```

Your program runs as usual, and `shop-flow.mmd` shows every call between your own classes and functions. `-m` runs a module the way `python -m` does, which also records test runs: `untangled run -m unittest test_checkout`. Only code inside the current folder is recorded, so the standard library and installed packages stay out. Open the diagram with `untangled shop-flow.mmd` and press Walkthrough: each step shows its arguments, return value or exception, and the code around that line. Click a message, or press Walkthrough, and **Open the file** shows the whole file at that line; **Open in VS Code** opens the same line in VS Code. Click a participant (a class or module) to open its code the same way.

It needs Python 3.8 or newer and nothing else. It follows the main thread only, and calls that run while a module is imported aren't recorded.

### Step through it line by line, with the variables (`untangled debug`)

```bash
npx github:krithick/untangled debug examples/codeflow/shop.py
npx github:krithick/untangled debug -m pytest tests/test_checkout.py
```

This runs the program, keeps the recording in `untangled-runs/`, and opens the debugger page on it. It works like a debugger, except that the program has already run, so you can also go backwards:

- **Step over** (↓ or F10) goes to the next line in the same function, **Step into** (→ or F11) goes into the call on this line, **Step out** (↑ or Shift+F11) runs to where this function returns, **Back** (←) undoes one step, and **Continue** (F5) runs to the next breakpoint, or the next exception. Drag the slider to move anywhere.
- **Variables:** the function's local variables and `self`'s attributes as they were at that line, with the ones the last line changed marked. Names that look like secrets (`password`, `token`, `api_key`...) show as `<hidden>`.
- **What it returned:** after Step over or Step out, each call the line before made is listed with what it returned (`Line 34 called Cart.subtotal() → 3000`) or the exception it raised. The Calls list shows every call's return value too.
- **Focus:** the source shows only the function that's running, with the lines above and below folded (`⋯ 31 lines above · in class Cart`), and the current line kept in the middle. Click a fold, or untick **Focus** (or press F), for the whole file. When the file isn't in the folder (code in a container that isn't mounted), or has changed since the recording, the recording's own copy of each function that ran is shown instead, and Focus works the same.
- **Trace view:** switch between **Panel** (stepping, as above) and **Trace** at the top right, or press T. Trace shows the whole request at once, across every service: each call nested under the one that made it, with its arguments, what it returned (or raised) and how long it took on a timeline, and under each call its SQL queries, Redis commands and HTTP, gRPC, task and message calls, with the recorded service each one reached nested under it. Click a row for the full arguments and return value (or a call's bodies and headers), and **Step through from here** to open that point in the Panel. Find narrows it to the matching calls.
- **Call stack:** click a caller to see its line and its variables at that moment.
- **Breakpoints:** click a line number. Click a line to jump to the next time it ran; the number beside each line is how often it ran.
- **Across services:** on a line that called another service (HTTP, gRPC, a task queue, a message broker), Step into goes into that service's code, if it was recorded too, and Step out at its end comes back.
- **SQL:** the queries each line ran, with their parameters, how many rows, how long they took and any error. Redis commands and HTTP calls show the same way. The SQL, Redis and HTTP list has every query, command and call of the request; click one to go to the line that ran it.
- **Open in VS Code** opens the current line in VS Code.

`untangled run` and `untangled up` record lines too, so every request on the Recorded page has a **Debug** link, and `untangled debug untangled-runs/<file>.json` opens an earlier recording made by `untangled debug` or `untangled run`. Recording makes your own code slower while it runs. [How much, on eight open source projects](#what-recording-costs). Taking the variables at a line costs about ten times more than the step itself, so a line's variables are taken the first 50 times it runs in a request; later turns of a loop (or calls of a function called in one) are still steps you can go through, without them, and the debugger shows the values from when they were last taken and says so. Raise it with `--vars-per-line 500` (or `UNTANGLE_VARS_PER_LINE`; 0 takes them every time, much slower in loop-heavy code). Installed packages and the standard library aren't recorded, so a request that spends most of its time in a database or the network slows down much less. Record a test or a few requests, not production traffic. Pass `--no-lines` to `run` or `up` to record calls only; the debugger then steps from call to call. A recording stops at 20,000 lines per request (`--max-steps`).

### Attach to a program that's already running (`untangled attach`)

```bash
npx github:krithick/untangled attach 4242
npx github:krithick/untangled attach --container api
```

This starts recording a Node or Python program that's already running, without restarting it, and opens the Recorded page, where each request it handles from then on shows up with its Debug link. Press Ctrl+C to stop: the program keeps running, without the recorder.

- **Which process:** the program's process id. For Node, the id of the `npm start` or shell that started it does too.
- **Containers:** `--container` takes a Docker container or a Docker Compose service name. The recordings are copied out of the container if the folder isn't mounted.
- **Worker processes** started by the same program (Node's `cluster`, gunicorn, Celery's pool, uvicorn `--workers`) are attached too; `--no-children` attaches to the one process only.
- **Where they're kept:** in the project's store, as with `untangled up` (below); `--runs folder` also keeps each as a file there.

Only calls that start after it attaches are recorded: a function that was already running (a request in progress, or a long `while True` loop) is skipped until it calls something new.

**Node** (18.19 or newer) needs nothing else than being the same user as the program, or `sudo`.

- **What's recorded** is what `untangled up` records: each request, its calls out and database calls (also of clients that connected before), and your functions line by line, those loaded long before included.
- **How:** Untangle opens the program's inspector on `127.0.0.1:9229` for a moment, loads the recorder through it and closes it again. Nothing in the program is rewritten: the recorder uses the debugger's breakpoints from inside, and stopping removes them. Node writes "Debugger listening on..." to the program's log as this happens.
- **It makes the program slower while a request runs:** about 0.1 ms for each line of yours, and 1 to 2 ms for a return whose value has to be fetched. A request recorded this way stops at 1,000 calls or 5,000 lines, and a line that comes up over and over is left out after 150 times. `--no-lines` records calls only. In between requests, and once you stop, there's next to nothing.
- **If the inspector is open already** (`--inspect`, a debugger), requests, calls out and database calls are recorded, not your functions: Untangle's breakpoints would stop the program in your debugger.
- **Not seen:** what the inner function of `a => b => a + b` returned (it's shown as such), and generator functions.

**Python** needs:

- **Python 3.14 or newer in the program**, which added a supported way to run code in another Python process (`sys.remote_exec`). Older programs have to be started with `untangled run` or `untangled up` instead, and so does uWSGI, which `sys.remote_exec` can't attach to. gRPC servers and channels created before you attached aren't linked to other services; HTTP, Celery and Kafka are.
- **Permission to look into the process:** the same user as the program, or `sudo`. On Linux distributions that restrict `ptrace` (Ubuntu's default `kernel.yama.ptrace_scope=1`), use `sudo`, or set it to 0 with `sudo sysctl -w kernel.yama.ptrace_scope=0`. `untangled attach --container` runs the attach inside the container as the program's own user; if the host restricts `ptrace`, it runs that one command as the container's root with `docker exec --privileged`, so the container doesn't need other settings or a restart. On macOS, run it with `sudo`. On Windows, the same user account is enough (an administrator terminal for another user's program); a virtualenv's `python.exe` there is a launcher that runs the real interpreter as a child, and giving the launcher's process id attaches to that interpreter, with its worker processes.

### See any request or method, across all your services (`untangled up`)

From the folder that holds your services:

```bash
npx github:krithick/untangled up
```

It starts every service, each recorded, and opens a page that fills in as you use your app (Postman, the frontend, your tests):

- **Requests:** every API hit, gRPC call and Kafka message, newest first, with the services it went through, how many calls, what failed and how long it took. Pick one to open its whole flow in the editor.
- **Methods:** every function of yours that ran, with how often, failures and average time. Pick one to see each time it ran (arguments, what it returned or raised, and in which request), then pick a call to open the flow from that call down, including the HTTP, gRPC and Kafka calls it made into other services.
- **Search** finds requests, methods, files and services. Walkthrough then steps through the flow with the line of code at each step.

Which services to start comes from `untangled.json` in the folder. The first time, Untangle looks for them (a Procfile, a `main.py` or `app.py` that starts a server, a FastAPI or Flask app or the `create_app()` that makes one, a Django project, a Celery app, a Kafka consumer or gRPC server script, a `package.json` with a start script), works out which folder each has to be run from, and writes what it found there, to check and edit:

```json
{
  "services": [
    { "name": "orders", "dir": "orders", "run": "uvicorn app:app --port 8000", "env": { "PAYMENTS_URL": "http://localhost:8001" } },
    { "name": "payments", "dir": "payments", "run": "python server.py" },
    { "name": "gateway", "dir": "gateway", "run": "node server.js" }
  ]
}
```

- `run` is the command you'd type in that folder. A virtualenv in the service's folder or the main folder (`.venv`, `venv`) is used if there is one, or set `"python"`.
- Reloaders stay on where the recorder follows the server they restart: uvicorn's and hypercorn's `--reload`, Flask's (`flask run --reload`, `debug=True`) and Django's `runserver`. Other servers' `--reload` is left out while recording.
- A Node service, like the gateway above (`node`, `npm start`, `npx`, `yarn`, `pnpm`, `nodemon`, `ts-node`...), is recorded by the Node recorder (below). Any other service is started as it is, without recording, so the others can still reach it; `"record": false` does that for any service.
- The whole folder is the recording's root, so code shared between services (a `common/` package) is recorded too.
- `untangled up --only orders,payments` starts some of them; `untangled up --dry-run` shows what would start. Ctrl+C stops everything, with what the services started themselves (`npm start` starts a shell, which starts `node`). A service that ends by itself says so, with its exit code.
- Later, `untangled .` shows a "Recorded requests" link to browse the recordings again without starting anything.

#### Node.js services

A Node service is recorded alongside the Python ones, in the same diagrams and on the same page: a request that goes from a Node gateway into a Python service and on is one request across all of them. The Node recorder (`bin/untangle-node.mjs`, loaded with `NODE_OPTIONS=--require`, so it also reaches the `node` that `npm start` or nodemon starts) records:

- **Each request** the service handles (any framework on Node's `http` or `https` server: Express, Fastify, Koa, Nest, Next's server...), with its headers and body and the response's, secrets hidden as in Python.
- **Each call out:** `http.request` and `https.request` (and axios, got, node-fetch on top of them) and `fetch`, with a `traceparent` header, so the service it reaches continues the request.
- **Each call of your own functions** (files inside the project, not `node_modules`): its arguments, what it returned (for an `async` function, what its promise gave) or threw, and which call made it, across `await`s. Each file is rewritten as it loads so each function reports its calls, on the same lines; what your code does doesn't change.
- **TypeScript as you wrote it:** functions, steps and links are on the lines of your `.ts` files, however they're run: compiled by `tsc` (or anything else that writes source maps, one for each file), `ts-node`, `tsx`, or Node itself. Without a source map, or bundled into one file, it's the JavaScript that ran.
- **Each line that runs in them,** with the variables at that line and `this`, so the debugger steps through a Node service as it does through a Python one: into, over, out and back, with breakpoints and exceptions. As in Python, a line's variables are taken the first 50 times it runs in a request (`--vars-per-line`), and `untangled up --no-lines` records the calls only, which is faster.

#### What recording costs

How many times as long a request takes while it's recorded, on open source projects filled with thousands of rows (the middle one of 5 to 14 different requests, one at a time):

| Project | | Every line | Calls only (`--no-lines`) |
| --- | --- | --- | --- |
| CTFd | Flask, Python | 5.2× | 2.8× |
| Mealie | FastAPI, Python | 8.6× | 3.6× |
| NetBox | Django, Python | 6.5× | 3.8× |
| Saleor | Django + GraphQL, Python | 7.0× | 4.0× |
| NodeBB | Express, Node | 15.8× | 4.4× |
| Unleash | Express, TypeScript | 3.8× | 1.7× |
| Uptime Kuma | Express + timers, TypeScript | 1.7× | 1.2× |
| Online Boutique | 9 services, Go + Node + Python | 2.4× | 1.8× |

A request that calls thousands of your functions pays the most, one that mostly waits for a database or another service the least. Starting takes longer too (a FastAPI project of 3,000 modules: 22 s instead of 15). A bigger project doesn't make its requests slower to record. After 20,000 requests to two services, the recordings took 14 MB on disk and Untangle 114 MB of memory.

**How much is kept of one request, and what it may cost** (Python and Node): its first 3,000 calls and 20,000 lines (`untangled up --max-calls 10000 --max-steps 50000` for more; the debugger says when a recording was cut off). Once a request has cost 150 ms of recording, its later lines are kept without their variables. And when recording takes more than a third of the app's time while other requests are waiting, new ones are recorded without their lines until that's over, so a busy app stays up (the debugger says so on such a recording). `UNTANGLE_BUDGET_MS=0` turns both off, another number changes the 150.
- **Each database call**, shown like the Python services' (the statement, its parameters, how many rows, how long, any error, on the function that ran it): Postgres through `pg`, MySQL and MariaDB through `mysql2` or `mysql`, MongoDB through its driver, Redis through `ioredis`, and `node:sqlite`. Knex, Sequelize, TypeORM, Mongoose and the like use those drivers, so their queries are recorded too. Values under secret-looking names (a document's `password`, a `session:…` key's value) are hidden.

Not yet: the `redis` package (node-redis) and Prisma's own engine, message queues (Kafka, RabbitMQ and the like, which the Python recorder follows), generator functions, and work that no request started (a timer's or an event listener's). Code that sends a function's own source somewhere else to run (`fn.toString()`, Playwright's `page.evaluate`) sends the rewritten one, which doesn't work there. It needs Node 18.19 or newer in the service. With Docker Compose, a Node service keeps its command: Untangle adds the recorder to its `NODE_OPTIONS` and mounts it into the container.

#### Where the recordings are kept

- **Outside your project:** in one SQLite file per project, `~/.untangled/projects/<folder>-<id>/recordings.db` (`UNTANGLE_HOME` moves `~/.untangled`). Nothing is written into the project or its Git repository. The page shows where, how many and how much space they take.
- **Sent, not written:** each service sends a recording to Untangle over HTTP when its request ends, compressed, from a thread of its own, so the request doesn't wait for it. Untangle keeps a short summary of each for the page, and the recording itself compressed, read only when you open it. A recording that can't be sent (Untangle stopped first) is written to the store's `inbox/` folder instead, and read in the next time Untangle runs.
- **A limited number:** the newest 2,000 requests, none older than 7 days, and 500 MB at most, whichever comes first. Change them in `untangled.json`: `"recordings": { "keep": 5000, "days": 3, "maxMB": 1000 }`. **Pin** on a request keeps it whatever the limits; **Clear recordings** removes them all. The Recorded page says how much is on disk. If the disk is full, new recordings are lost, Untangle says so, and your app goes on as usual; a store that got damaged is set aside and a new one started. While Untangle isn't running, an app it started leaves up to 2,000 recordings (100 MB) for it to pick up, and no more after that.
- **Polling folded:** a request that comes again and again as it was (the same `GET`, `HEAD` or `OPTIONS` of the same path, by the same service, answered with the same status: a page polling every 15 s, a load balancer's checks) keeps its newest 3, one with its lines among them if a busy app was recorded without. The older ones are folded with everything they called in other services, and counted: the newest says "182 more like it folded, about every 15 s". A different answer (a 500 among 200s), any other method and pinned requests are never folded. `"recordings": { "repeats": 10 }` keeps more; 0 folds nothing.
- **Old recordings:** an `untangled-runs/` folder from an earlier version is read in, and left as it is (delete it when you like). **Open** on a request writes its diagram into `untangled-diagrams/`, so the editor can open it.

#### With Docker Compose

If the folder has a `compose.yaml` or `docker-compose.yml`, or one up to two folders down such as `deploy/compose/docker-compose.yml` (and `untangled.json` lists no services), `untangled up` runs your project with `docker compose up` as usual, and each Python service runs under the recorder inside its own container:

```
Docker Compose project shop (docker-compose.yml):
  api              recorded (code in /app, here app)
                   note: --reload left out: it restarts the app in a new process, which isn't recorded
  redis            runs as usual: redis-server isn't a Python program
  worker           recorded (code in /app, here app)
```

- **Nothing in your project changes.** Untangle reads the resolved configuration (`docker compose config`) and writes an override file into the project's store (`~/.untangled/projects/…/compose.untangled.yml`) that mounts the recorder into each Python service and runs the service's own command under it. `untangled up --dry-run` prints it.
- **Recordings reach Untangle as `host.docker.internal`.** Docker Desktop (Windows, macOS) knows that name. On Linux, Untangle adds it to each recorded service (`extra_hosts: host.docker.internal:host-gateway`) and takes recordings, and nothing else, on a port of its own on the machine's other addresses, since a container can't reach `127.0.0.1` there; each recorder sends a token Untangle made for this run. The store's `inbox/` folder is mounted too, for a recording that can't be sent.
- **Which services are recorded:** Node ones (`node`, `npm`, `npx`, `yarn`, `pnpm`, `nodemon`, `ts-node`...: their command stays as it is, with the Node recorder added to `NODE_OPTIONS`), and those whose command (from the compose file, or the image's `CMD` and `ENTRYPOINT`) is `python`, a `.py` file, or a Python server or worker: uvicorn, gunicorn, hypercorn, daphne, granian, celery, flask, fastapi, django-admin, faust, dramatiq, arq, rq, streamlit. `uv run uvicorn ...` counts too, and then the recorder runs through `uv run python`, in the project's environment. An entrypoint script such as `docker-entrypoint.sh` keeps running and starts the recorded command. Postgres, Redis, Kafka, Node services and the rest run exactly as before. To choose yourself, put `{ "compose": { "record": ["name"], "skip": ["name"] } }` in `untangled.json`; `--only api,worker` records just those.
- **Where the code is:** the container's working directory (`WORKDIR` or `working_dir`) is recorded, so set one other than `/`. When that folder is bind-mounted from your project (`./app:/app`, common in development), the code view shows the files. Without a mount, it's matched to the service's build context: a Dockerfile that copies the repository's folders into `WORKDIR` as they are (`COPY services/time services/time`) shows them too. Failing that, the debugger looks for the recorded files anywhere in the folder Untangle serves, and uses a copy only if every line the recording kept is the same in it. Without one, it shows what the recording kept: each function that ran, whole. Your own packages installed into `site-packages` (`pip install ./services/time`, `uv sync --no-editable`) are recorded as long as their source was copied into `WORKDIR` as well; installed libraries are left out.
- Service names, networks, ports and environment are untouched, so the services reach each other as usual, and the `traceparent` header links them. Images that aren't built yet are built first. Ctrl+C stops the containers.
- The container needs `python` or `python3` on its `PATH` (or a full path such as `/opt/venv/bin/python` in the command), and nothing else: the recorder is one file using only the standard library.
- Start it from your repository's top folder, so the code view can show every service's files. `--compose-file path` names the compose file; Docker Compose reads the `.env` beside it as usual. Stop your own `docker compose up` (or `make up`) first, so the ports are free; it runs as the same Compose project (unless you pass your own `-p` name), so it uses the same database volumes.
- With both a compose file and services in `untangled.json`, the services are started locally; `untangled up --compose` uses the compose file. Without Docker, it falls back to starting them locally.

### A diagram of every route, to commit with your code (`untangled docs`)

```bash
npx github:krithick/untangled up
```

Use your app, or run the tests that call it. Then, in another terminal or after Ctrl+C:

```bash
npx github:krithick/untangled docs
```

This writes one sequence diagram for each route of each service that was called, and for each task, message and scheduled job, into `docs/flows/<service>/`, and an index page, `docs/flows/README.md`: a chart of which service talks to what, and for each route the function that handles it, linked, and what it uses. GitHub draws all of it as it is; `untangled docs/flows/README.md` opens it here, where a diagram's Walkthrough shows the code at each step. [What it makes for the example services](examples/microservices/docs/flows/README.md).

- **Only what was called can be drawn.** A route nobody called while Untangle was recording isn't there. Recordings add up, so run it whenever: routes that weren't recorded this time keep their file. `--clean` removes those.
- **Background work is drawn when it happened.** A task or message that outlives the request that sent it comes after the reply, a retry after the attempt that failed. What the request waited for is inside it.
- **No values.** The files are made to be shared, so what went through your app isn't in them: an argument is its name, a result what kind of thing it is (`returns Order`, `returns a list`), an error its class. Bodies, headers, query strings, SQL parameters and messages are left out; in SQL, literals are `?`, and in paths and Redis keys ids and anything that came in with the request are `{id}`. Names of functions, files, tables, routes, hosts and queues are in them, and so are the lines of your code they point at. `--values` writes everything as it was recorded instead (secrets hidden as always), for your own use.
- **A file changes when the code does.** No times, ids or counts are in them, so running it again after other traffic changes nothing, and a pull request shows how a flow changed.
- **Which request is drawn:** of those recorded, one that ran the code as it is now, succeeded and did the most. When all of a route's recordings are from before the code changed, or it only ever failed, the command says so.
- **Routes, not addresses:** `/users/1` and `/users/2` are one route, `/users/{user_id}`, as FastAPI, Starlette, Flask, Django, aiohttp, Sanic, Express, Fastify and Koa name it. Without one of those, a part of the address given to your function as an argument is named after it, and one that looks like an id is `{id}`. GraphQL operations each get their own.
- **Long flows** are cut to what can be read: repeats become a loop, and calls deep inside are left out unless they lead to a query or another service.

`-o folder` writes elsewhere, `--only orders,payments` does just those services, `--runs folder` reads recordings made with `untangled run --requests --runs folder`, and `--json` lists what was written.

**For AI coding agents** (Claude Code and others), to document a project they've been asked about: start `npx github:krithick/untangled up --no-open` in the background, wait until its services answer, call the routes (or run the project's own integration tests), then run `npx github:krithick/untangled docs --json` and read `docs/flows/README.md`. Each `.mmd` file is Mermaid text, with the file and line of every call in its `%% code:` comments.

### Follow one API hit through several services, by hand

To start services yourself instead, run each one under the recorder, sharing one runs folder. For a FastAPI service, put the recorder in front of uvicorn:

```bash
cd shop && npx github:krithick/untangled run --requests --runs ../untangled-runs -m uvicorn app:app --port 8001
```

A WSGI service (Flask, Django) or a plain script works the same way: `untangled run --requests --runs ../untangled-runs app.py`. So does uWSGI, with its usual arguments: `untangled run --requests --runs ../untangled-runs uwsgi --http :8000 --wsgi-file app.py --processes 4 --threads 2` (or `uwsgi --ini app.ini`). Do the same for every other service. Use your app as usual, stop the services with Ctrl+C, then:

```bash
npx github:krithick/untangled runs untangled-runs
```

You get one diagram per API hit, such as `untangled-runs/001-POST-checkout.mmd`. It shows the client calling the first service, every call inside it, the HTTP call to the next service and everything inside that, with replies, status codes, timings and the code line at each step.

On Windows the commands are the same, in PowerShell or cmd (with `..\untangled-runs` if you like). There, uvicorn (with `--workers`, and `--reload`, whose restarts end the old server process rather than send a Ctrl+C that would reach every program in the terminal), hypercorn, daphne, granian (one worker: it doesn't run more on Windows), waitress and cheroot are recorded, and so are Celery workers on the `threads` or `solo` pool (Celery's default prefork pool doesn't run on Windows). Other processes your code starts with multiprocessing or `ProcessPoolExecutor` are followed too. CI runs the recorder's tests on Windows as well as Linux. `untangled attach` works there too (CI attaches to a server and its multiprocessing workers with Python 3.14). uWSGI and gunicorn don't run on Windows. In `untangled up`, a service that isn't Python is started through cmd.exe, so `npm run dev` works.

- **How requests are linked:** outgoing HTTP calls made with `httpx` (sync or async), `aiohttp`, Tornado's `AsyncHTTPClient`, `requests`, `urllib`, or anything else built on `http.client` get a W3C `traceparent` header, the one OpenTelemetry uses. The next service continues that trace. You don't change your code.
- **Which apps it works with:** ASGI apps (FastAPI, Starlette) under uvicorn or hypercorn, with any number of workers and with `--reload` (both start their workers, and the server the reloader restarts, as new Python processes, through multiprocessing's spawn; the recorder starts in each before it runs, so hypercorn's default worker is recorded too), the same apps under granian (whose `receive` and `send` are written in Rust: the app is handed Python ones around them), daphne (Django Channels) or gunicorn's uvicorn worker (`-k uvicorn_worker.UvicornWorker`), WSGI apps (Flask, Django, Bottle, Pyramid) under gunicorn (sync, threaded, gevent and eventlet workers, as many as you like: they're forked from the recorded process, so each is recorded), uWSGI, granian (it calls the app from threads Rust starts, which are followed from Python 3.12, and sends a streamed body from yet another), waitress, cheroot (CherryPy's server) or wsgiref, apps on servers of their own (aiohttp's `aiohttp.web`, Tornado and Sanic, with any number of Sanic workers: each request is the method that runs it, and the response is noted where the framework sends it), and Python's `http.server`. With gevent or eventlet (`gunicorn -k gevent`, `-k eventlet`), a worker serves many requests at once in one thread, switching between them while they wait on the network; each request still gets its own recording, with its own calls, events and calls out. gunicorn 26 dropped its eventlet worker, so that's gunicorn 25 or older (eventlet itself is deprecated).
  - Concurrent requests stay separate, including FastAPI requests interleaving on one event loop.
  - Coroutines started with `asyncio.gather` or `create_task` are attached to the call that started them.
  - FastAPI's sync endpoints, which run in its thread pool, are attached to their request.
  - Each request is saved as soon as it ends.
- **Cost:** a few milliseconds per request with calls only, more with every line (see the debugger, above). In the FastAPI example, a checkout across two services took 60 ms recorded against 54 ms plain. Each recording is written by a background thread after its request ends, so the next request doesn't wait for the file (slow on a Docker Desktop bind mount). Health checks aren't recorded: `GET` or `HEAD` of `/health`, `/healthz`, `/ready`, `/readyz`, `/live`, `/livez`, `/ping`, `/metrics` and the like, also under one prefix (`/api/health`); set `UNTANGLE_RECORD_HEALTH=1` to record them. Settings like these in Untangle's own environment (`UNTANGLE_VARS_PER_LINE`, `UNTANGLE_BODIES`, `UNTANGLE_HEADERS`, `UNTANGLE_RECORD_HEALTH`) are passed on to the containers `untangled up` records. Use it in development and staging, not production.
- **What is never recorded:** argument values and dict keys named like secrets (password, token, api_key, Authorization, cookie, session...), the same names inside text that holds JSON or a form (an argument `'{"token": "..."}'` or `"password=..."` shows `<hidden>` there), the same names in bytes holding JSON or a form (`b'{"token": "<hidden>"}'`), and inside nested objects in text (`'{"user": {"token": "<hidden>"}}'`, or `"credentials": "<hidden>"` for a whole object under a secret name), the same names in an object's repr (`Tick(n=0, token='<hidden>')`), literal arguments with those names in a GraphQL document (`login(password: "<hidden>")`), and the WSGI environ, which holds the server's environment variables.
- **A secret under another name:** a value seen once under one of those names (a login's `password`, a token in the URL, the Authorization header) is hidden wherever else it turns up in the recording: as `args`, as `v`, in an error's message, in the query string. Payment card numbers are hidden whatever they're called. What can't be hidden is a password written in your source code: the recording holds the code that ran.
- **Kafka:** messages sent with `aiokafka`, `kafka-python` or `confluent-kafka` get a `traceparent` message header. Run your consumers under the recorder too (`untangled run --requests worker.py`): each message they process becomes its own recording, from receiving it to asking for the next one, and joins the trace that published it. In the diagram, the publisher sends to the topic, and every consumer group that processed the message takes it from there, with how much later it did. Batch reads (`poll`, `getmany`, `consume`) are recorded as one unit, linked to the first message's trace.
- **SQL:** every query made through SQLAlchemy (Core or ORM, sync or asyncio, any database and driver) or Django's ORM is recorded on the line of your code that ran it: the statement, its parameters (with values under secret-looking names such as `password_hash` hidden), the rows it touched, how long it took, and the error if it failed. In the diagram it's a message to the database (`time (postgresql)`), named after the statement (`SELECT time_entries`, `UPDATE weeks`) and answered with `3 rows · 1.2 ms`; the same query from the same line several times in a row becomes a loop. Click it for the whole statement. Up to 1,000 queries are kept per request. Queries made straight through a driver are recorded the same way: sqlite3, aiosqlite, psycopg2, psycopg 3 (sync and async) and asyncpg (connections and pools). Their positional parameters (`?`, `%s`, `$1`) get their names from the statement (`INSERT INTO users (email, password) VALUES (?, ?)`, `WHERE password = $1`), so passwords are hidden there too. A query SQLAlchemy or Django runs through one of these drivers is recorded once.
- **MongoDB:** every command pymongo sends (`MongoClient`, `AsyncMongoClient`, and Motor, which uses pymongo) is recorded the same way: in the diagram, a message to `shop (mongodb)` named `find users` or `insert orders`, answered with how many documents it returned or changed. Click it for the whole command, with values under secret-looking keys hidden. A duplicate key or other write error shows as the error pymongo raises (`DuplicateKeyError: E11000 …`).
- **Calls to outside APIs:** an HTTP call to a host that wasn't recorded (Stripe, OpenAI, a partner's API, or one of your services not started with Untangle) is a message to a participant named after the host (`api.stripe.com`), labelled `POST /v1/charges` and answered `reply 200 · 84 ms`, or `failed: ConnectTimeout…` when it never got an answer. It's recorded on the line that made it, from any of the client libraries above, so SDKs built on them (OpenAI's on httpx, boto3 on urllib3) are covered too. Click it for the whole URL. Values of secret-looking query parameters (`api_key`, `token`, `key`, `appid`, `X-Amz-Signature`, …) are hidden.
- **Request and response bodies:** every HTTP call out keeps the body it sent and the body it got back, and a FastAPI (or any ASGI) service keeps the body of each request it received and of its response, with the response's status. Click the message for them, with the **headers** sent and received (folded away until you open them); JSON is indented. Gzip and deflate are undone, values under secret-looking names are hidden (`"password": "<hidden>"`, `access_token`, `client_secret=` in a form), files and images are shown as their size (`<208 bytes, image/png>`), and only the first 64 KB is read and 4,000 characters shown. Header values with secret-looking names are hidden too (`Authorization: Bearer <hidden>`, `Cookie`, `Set-Cookie`, `X-Api-Key`). Bodies can hold personal data that isn't under a secret-looking name: set `UNTANGLE_BODIES=0` to keep them out, and `UNTANGLE_HEADERS=0` for headers.
- **Streaming responses:** a FastAPI (or any ASGI) `StreamingResponse`, server-sent events, and a streamed WSGI body are kept as they were sent, with how many parts and how soon the first went out (`Response body · streamed in 8 parts, the first after 12 ms`, handy for a model's token stream), and the code that produced them is part of the request. Server-sent events are shown as a list of events, their JSON indented and secrets hidden, also in the replies of outside APIs you call (an LLM's stream). From any app (FastAPI and other ASGI apps; Flask, Django and other WSGI apps; `http.server` handlers), each event is also kept with when it went out, and drawn from the code that was running then to the client (`Client` when nobody recorded it), so you see which code produced which event; the reply says how many there were (`reply 200, event stream · 42 events · 1.8 s`). A WSGI server learns that the client went away only when a write fails: the reply then says `client went away`, and the event in that write, which never went out, isn't counted. When the client stops reading before the end, the reply says so (`reply 200, streamed in 14 parts · 2.1 s · client went away`). A gzipped stream is undone.
- **WebSockets:** a FastAPI (or any ASGI) WebSocket endpoint is recorded from the handshake until the connection closes, as one request (`WS /ws/lobby`): every message both ways, in order, with when it was sent, JSON secrets hidden; the handshake headers; and how it ended (`closed 1000 by the client`, `closed 4000 by the server: bye now`). A connection closed before it was accepted is refused (403). In the joined diagram, each message is drawn under the code that was running when it went in or out (`Client-)chat: message {...}`, `chat--)Client: message {...}`), so you see what each message made the server do; click one for its text. A connection keeps its first 200 messages (each cut at 2,000 characters) and the diagram draws the first 100, with the total in the closing line. A long-lived connection is saved when it closes.
- **Outgoing WebSocket connections:** connections your code opens with `websockets` (`websockets.connect`, its sync client, and the legacy client of websockets before 13), aiohttp's `session.ws_connect`, or `websocket-client` (`create_connection`, `WebSocketApp`), websockets 15 included, are recorded the same way: the handshake (with a `traceparent` header added, so a recorded service on the other end joins the diagram), every message both ways, and how it ended (`close 1000`, `closed 4000: bye now` from the server, `connection lost (1006)`), or the status when the server refused it (`failed: ... HTTP 403`). To a host nobody recorded, the diagram shows the connect, then each message among the code that sent or handled it, then the close. To a recorded service, its code is drawn inside the connection, with the messages between the two; your own code that ran while it was open follows the connection. A connection still open when the request (or run) ends is marked so, and later messages aren't kept. A connection opened outside any request (at startup, in a background thread) isn't recorded.
- **GraphQL subscriptions:** a subscription over a WebSocket, in either protocol (`graphql-transport-ws`, and the older `graphql-ws` of subscriptions-transport-ws), is shown as GraphQL, served (Strawberry, Ariadne, or any ASGI GraphQL server) or subscribed to (the `gql` client, or any of the WebSocket clients above). The connection reads `GraphQL over WebSocket /graphql (graphql-transport-ws)`, and each message by what it means: `subscribe OnTicks(count: 3)`, `next OnTicks {"ticks":{"n":0}}`, `errors in Broken: the feed went away` (in red), `complete OnTicks`, `keep-alive`, rather than the raw JSON. The resolver's code is drawn between the messages it sent, so a subscription that fails shows the exception that ended it. Click a message for its query and variables, or its data and errors. `connection_init`'s payload (where clients put their token) is hidden by key like any other. Over server-sent events (the graphql-sse protocol, as Ariadne and GraphQL Yoga serve it, or servers that send each result as a bare event), the call itself is the subscription (`GraphQL over SSE /graphql: subscribe OnTicks(count: 3)`) and its events read the same way (`next OnTicks {...}`, `errors in Broken: ...`, `complete OnTicks`), whether your service serves it (to a browser, say) or reads it (with httpx-sse, sseclient-py, or any client above). Over multipart HTTP (Apollo's protocol: a POST answered with `multipart/mixed`, as Strawberry, Apollo Router and Apollo Client speak it), each part is kept as it arrives or goes out, the same way (`GraphQL over multipart /graphql: subscribe OnTicks(count: 3)`, `next OnTicks {...}`, `reply 200, multipart stream · 3 parts`), heartbeats left out; `@defer`'s incremental delivery reads the same way (`next Q {...}`, `incremental Q [...]`).
- **Reading server-sent events:** when a call out is answered with `text/event-stream` (an LLM's token stream, a notifications feed), each event is kept with when your code read it, through httpx (`client.stream`, `httpx-sse`, and the SDKs built on httpx), requests (`stream=True`, `iter_lines`, `sseclient-py`), urllib, or aiohttp (`resp.content` line by line or in chunks). The call lasts until the stream ends, and says who ended it: the server, or your code, which stopped reading or closed it early. In the diagram, the call's reply is `reply 200, event stream · 12 ms` (the time to the headers), then each event comes from the host, or the recorded service, among the code that handled it (`event {"delta": "Hel"}`), then `stream ended · 42 events · 1.8 s` or `stopped reading · 3 events · 60 ms`. Click an event for its data. A stream keeps its first 200 events (each cut at 2,000 characters; the diagram draws the first 100), and one still being read when the request (or run) ends is marked so.
- **Incoming aiohttp, Tornado and Sanic requests:** recorded like FastAPI's: the request's headers and body (what the framework read), the response's status, headers and body as the app gave it (before compression), a streamed response as it went out (aiohttp's `StreamResponse.write`, Tornado's `flush`, Sanic's `response.send`), server-sent events each with when it went out, and a client that went away. A WebSocket handshake on these servers is recorded as a request (status 101), not its messages.
- **Incoming Flask, Django, WSGI and http.server requests:** a service built on WSGI (Flask, Django, a plain WSGI app, under gunicorn, waitress, uWSGI or wsgiref) or on `http.server` keeps each request's headers and body and its response's status, headers and body, the same way FastAPI does. A response the app streams out bit by bit (a generator, Flask's `stream_with_context`, Django's `StreamingHttpResponse`) is kept as the server sends it, and the recording lasts until it was sent, so the code that made it is part of the request. That works with wsgiref, gunicorn, waitress, Werkzeug's development server (`flask run`, which is now recorded as the WSGI request it serves) and uWSGI. uWSGI is written in C, so `untangled run --requests uwsgi ...` (or a service whose `run` is a `uwsgi` command in `untangled up`) starts it with the recorder loaded in it, before it forks its workers, so every worker is recorded, and with `--threads`, every thread (on Python 3.12 or newer; before that, each worker's first thread). Under uWSGI, a stream's parts and events are seen as the app hands them over, and a client that went away is seen when uWSGI gives up on the stream after a failed write; the events in that last part, which never went out, aren't counted.
- **gRPC messages:** each gRPC call keeps the request message it sent and the response it got back, on the client and on the server, sync and asyncio, for all four call shapes. Protobuf messages are shown as JSON with their field names. For a stream, the first 5 messages are kept with how many there were (`(8 messages, the first 5 shown)`). Click the call for them, with the request **metadata** and the response's initial and trailing metadata, as the client got it and as the server sent it (`send_initial_metadata`, `set_trailing_metadata`, also when the call ends with `abort`); values of secret-looking keys are hidden (`auth-token: <hidden>`), and a failed call shows its status and details (`NOT_FOUND: no item sku-404`). `UNTANGLE_BODIES=0` turns messages off and `UNTANGLE_HEADERS=0` metadata.
- **Kafka payloads:** a message published with aiokafka, kafka-python or confluent-kafka keeps its payload and headers, and so does the message each consumer received. Click the `publish` or `consume` message (or look at the first step of a consumer's recording in the debugger) for the topic, key, partition, offset, headers and payload, JSON indented. Values under secret-looking keys and headers are hidden; a value given to a `value_serializer` is shown as it was given (a dict, a pydantic model, a dataclass); Avro, Protobuf and other binary payloads are shown as their size. For a batch, the first message is shown. `UNTANGLE_BODIES=0` and `UNTANGLE_HEADERS=0` turn payloads and headers off.
- **Celery arguments and results:** a task sent with `.delay()` / `.apply_async()` keeps the arguments it was sent with, named after the task's parameters (`order_id = 1001`, `item = 'tea'`), and its ETA when it has one; the worker's recording keeps them too, with what the task returned. In the diagram a task that succeeded answers `SUCCESS · returns 8`, and one that failed `FAILURE: OutOfStock: no mug left`; click `send task` or `run` for the task's id, queue, arguments and result. Values of secret-looking parameters (`new_password = <hidden>`) and dictionary keys are hidden. `UNTANGLE_BODIES=0` turns arguments and results off.
- **Redis:** every command made through redis-py (`Redis`, `redis.asyncio`, `RedisCluster`) is recorded on the line that ran it, with its arguments, its reply, how long it took and the error if it failed. A pipeline is one call (`pipeline: INCR, EXPIRE`). In the diagram it's a message to `redis (cache:6379/0)` answered with the reply (`(nil)` for a miss). Values are hidden when the key looks like a secret (`session:…`, `token:…`), and so are the arguments of `AUTH`, `HELLO`, `CONFIG`, `ACL` and `MIGRATE`. Celery's and kombu's own traffic to a Redis broker is left out; the task itself is followed as before.
- **Outbox events:** an insert into a table whose name contains `outbox` is shown as the events it writes, not as plain SQL: `event TimeEntryLogged → time.entries` to an `outbox (time)` participant, with each event's type, topic, key, id and payload (secrets hidden), taken from the usual column names (`id`, `topic` or `aggregatetype`, `event_type` or `type`, `aggregate_id` or `aggregateid`, `payload`). When something publishes those rows to Kafka (Debezium's outbox event router, or your own relay), a recorded consumer is matched to the event by its id, which Debezium sends in the message's `id` header (`event_id`, `eventId`, `ce_id` and `message_id` work too). The consumer then joins the request that wrote the event, though Debezium itself isn't recorded: `outbox (time) → billing: consume from time.weeks · 1.2 s later`. A relay of your own should send the event's id in one of those headers.
- **Celery:** a task sent with `.delay()`, `.apply_async()` or `send_task` carries a `traceparent` header, and its hop records the task, the queue and the line that sent it. Run the worker under the recorder (`untangled run --requests -m celery -A tasks worker`, or let `untangled up` do it): each task it runs becomes its own recording, in whichever pool process ran it, and joins the trace of the request that sent it. In the diagram, the sender sends the task to the queue, and the worker takes it from there, with how much later, the code it ran, and `FAILURE: OutOfStock: ...` when it raised. Retries are numbered. Works with any broker (Redis, RabbitMQ, SQS...), since only Celery's own signals are used.
- **RQ, Dramatiq and arq:** a job queued with RQ (`queue.enqueue`), a Dramatiq actor's `.send()` or arq's `enqueue_job` carries a traceparent with it (in RQ's `job.meta`, Dramatiq's message options, or arq's job data), and its hop records the task, the queue, its arguments and the line that queued it. Run the worker under the recorder (`untangled run --requests -m rq.cli worker`, `-m dramatiq tasks`, `-m arq tasks.WorkerSettings`): each job it runs is its own recording (in RQ's work horse, in Dramatiq's worker processes and threads), with its arguments, what it returned or raised, and the trace of the request that queued it. They're drawn like Celery tasks, to an `emails (Dramatiq queue)` participant. An RQ job run in the same process (`is_async=False`) stays part of the request. arq's sender only knows the function by name, so its arguments there are `arg0`, `arg1`; the worker names them. The queue libraries' own Redis commands aren't drawn.
- **RabbitMQ, SQS and NATS:** a message published with pika (`basic_publish`, on a `BlockingConnection`, the thread-safe `Connection` or an asynchronous one), aio-pika (`exchange.publish`), boto3 or aiobotocore (`send_message`, `send_message_batch`) or nats-py (`publish`, `request`) gets a traceparent header (an SQS message attribute), and its hop keeps the payload and headers. Run the consumer under the recorder too: a message handed to a callback (pika's and aio-pika's `basic_consume` / `consume`, NATS `subscribe(cb=...)`) is a recording until the callback returns; one taken by a loop (pika's `consume()` and `basic_get`, aio-pika's `queue.iterator()` and `get`, SQS `receive_message`, NATS `sub.messages` and `next_msg`) is one until the loop takes the next. A message published to a RabbitMQ exchange goes to an `events (RabbitMQ exchange)` participant, and the consumer takes it `from audit`, the queue it was routed to. An SQS batch is one recording, linked to its first message; botocore's own HTTP requests to SQS aren't drawn. NATS replies to a request aren't messages of their own.
- **NATS JetStream, Redis Streams, Google Pub/Sub and Azure Service Bus:** `js.publish` is a NATS publish with a header, and a pull consumer's `fetch` batch is a recording until the next `fetch` (the consumer's durable name as its group). Redis Streams carry no headers, so `XADD` (redis-py, sync or asyncio) is linked to `XREADGROUP` / `XREAD` by the entry's id: each read batch is a recording, joined to the `XADD` of its first entry, until the same client reads again. Pub/Sub's `publish` adds a `traceparent` attribute; a streaming pull's callback (`subscribe`) is a recording while it runs, a synchronous `pull` until the next one, and the subscription is what the consumer takes it `from`; the client's own gRPC calls aren't drawn. Service Bus's `send_messages` (a message, a list, or a batch from `create_message_batch`: one hop at its first message) adds a `traceparent` application property, to a `shipments (Service Bus queue)` or `orders (Service Bus topic)` participant; what `receive_messages` returns, or iterating a receiver gives, is a recording until the receiver receives again or closes (a topic's messages are taken `from` its subscription). Sync and asyncio clients alike.
- **Scheduled jobs and other background work:** a job APScheduler 3 runs (in a thread pool, a process pool or on the asyncio loop) is a recording of its own, from a `Scheduler` participant, with its trigger, when it was due, what it returned and the error when it raised. Work that isn't started by a request, message or job (a loop in a thread, a startup task, a script's function) can be recorded too: `untangled run --requests --entry process_batch --entry jobs:poll_feed app.py` makes each call of those functions, when it isn't already part of a request, a recording that lasts until the function returns (for an `async def`, until it finishes, not at each `await`). Leave out the module to match the function in any of your files. Calls made in worker processes count too (multiprocessing, `ProcessPoolExecutor`), whether the workers are forked, spawned (Windows, macOS) or forked by the forkserver (Linux, from Python 3.14). Work a request hands to a thread pool (`loop.run_in_executor`, `asyncio.to_thread`, `ThreadPoolExecutor.submit`, Starlette's `run_in_threadpool`, multiprocessing's `ThreadPool`) stays part of that request, drawn under the call that handed it over. Work it hands to a process pool (`ProcessPoolExecutor.submit` and `map`, `run_in_executor` with one, multiprocessing's `Pool.apply`, `map` and `starmap`) is followed into the worker process: in the joined diagram, `submit square` to a `process pool`, then `run square` with what the function did there and what it returned. A pool whose workers were started before the recorder (with `untangled attach`) runs its work as before, unrecorded.
- **gRPC** (`grpcio`, sync and `grpc.aio`): channels made with `grpc.insecure_channel` or `grpc.secure_channel` (and the `grpc.aio` ones, which generated stubs use too) add `traceparent` to each call's metadata and record the method, the status code (`OK`, `NOT_FOUND`...) and the line that made the call. Servers made with `grpc.server` or `grpc.aio.server` record each call they handle as its own request, continuing the caller's trace. Unary and streaming calls (server, client and bidirectional) are covered. A call that ends with a status other than `OK` is drawn as failed, and `context.abort(...)` is shown with its code and details.
- **What it doesn't handle yet:** JetStream push consumers and Pub/Sub's or Service Bus's other client calls (peeking, sessions' state, scheduled messages) aren't followed, nor are reloaders other than uvicorn's, hypercorn's, Flask's and Django's (`untangled up` turns those off); and services in other languages. For those, OpenTelemetry traces and `untangled trace` show the service-level picture.

Each example folder works with `untangled up`: `examples/compose` (Docker Compose: FastAPI, Redis and a Celery worker), `examples/grpc` (a sync and an asyncio gRPC service, no protoc needed), `examples/kafka` (FastAPI and two Kafka consumers), `examples/fastapi` (two FastAPI services) and `examples/microservices` (WSGI and http.server) are ready to try. In the demo, Import trace accepts several recordings at once and joins them.

### Turn a trace into a diagram

```bash
npx github:krithick/untangled trace checkout-trace.json -o docs/checkout.mmd
```

Try it with `examples/checkout-trace.json`. In local mode, the New diagram dialog also takes a trace file, and the dashboard and `/demo` have an Import trace button. Both accept recorded Python runs too.

## Run the web app locally

Needs Node.js 22.13 or newer. It uses Node's built-in SQLite, so there is no database to install.

```bash
npm install
npm start
```

Open http://localhost:3000. Data is stored in `data/untangle.db`. Without email settings, password reset links are printed in the server log.

- `npm run dev` restarts on changes.
- `npm test` runs the API tests.
- `npm run test:e2e` runs the browser test. It needs Playwright: `npm install --no-save playwright && npx playwright install chromium`.

## Settings

| Variable | Needed in production | Purpose |
| --- | --- | --- |
| `NODE_ENV=production` | Yes | HTTPS-only cookies and headers; stricter settings checks |
| `APP_URL` | Yes | Public address, e.g. `https://untangle.example.com`. Used in emailed links |
| `SMTP_URL` | For password reset | Any SMTP provider, e.g. `smtps://user:pass@smtp.example.com:465` |
| `EMAIL_FROM` | With `SMTP_URL` | Sender, e.g. `Untangle <hello@example.com>` |
| `CONTACT_EMAIL` | Recommended | Shown on the privacy and terms pages |
| `PORT` | No (3000) | Port the server listens on |
| `DATA_DIR` | No (`./data`) | Folder for the database; must be on a persistent disk |
| `LOG_REQUESTS=0` | No | Turns off the one-line-per-request log |

The app refuses to start in production if `APP_URL` is missing or not https.

## Deploy

Untangle is one Node process and one SQLite file. It needs a host with a **persistent disk** and **HTTPS**, and must run as a **single instance** (SQLite and the rate limits live in that one process).

**A server with Docker** (HTTPS is set up automatically by Caddy):

```bash
cp .env.example .env    # then fill it in
docker compose up -d --build
```

Point your domain's DNS at the server first. The app sits behind exactly one proxy, which is what its `trust proxy` setting expects.

**A platform such as Render, Railway or Fly.io:** deploy the `Dockerfile`, attach a disk mounted at `/data`, set the variables above, and use `/healthz` as the health check. Keep it to one instance.

The image runs as the container's default user so it can write to mounted disks on any host. To run it as a non-root user, add `--user node` and make the data volume writable by uid 1000.

## Backups

```bash
npm run backup
```

writes a checked copy of the database to `DATA_DIR/backups` and keeps the newest 14 (`KEEP=30` changes that). It is safe while the app is running. Run it daily (cron, or your platform's scheduled jobs) and copy the files off the server: a backup on the same disk doesn't survive losing the disk. To restore, stop the app, replace `untangle.db` with a backup file, delete `untangle.db-wal` and `untangle.db-shm` if present, and start the app.

## Launch checklist

- [ ] Domain pointing at the host, `APP_URL` set, site loads over HTTPS
- [ ] SMTP provider set up; request a password reset for your own account and check the email arrives
- [ ] `CONTACT_EMAIL` set; read `/privacy` and `/terms` and adjust them to your situation (they are plain-language drafts, not legal advice)
- [ ] Daily backup scheduled and copied off the server; do one test restore
- [ ] An uptime monitor watching `/healthz`
- [ ] `npm audit` reviewed (2 low-severity KaTeX advisories remain until Mermaid 12)

## Maintaining and extending

- [CONTRIBUTING.md](CONTRIBUTING.md): setup, conventions, where to make a change
- [docs/CODE-TOUR.md](docs/CODE-TOUR.md): one request followed through the whole program, with first changes to try
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the pieces fit, storage format, database, security, known limits
- [docs/EDITOR.md](docs/EDITOR.md): the editor's data model, rendering, gestures and layout
- [docs/HOW-TO.md](docs/HOW-TO.md): recipes (add a template, a shape, a diagram type, an API route, a database change), upgrading, releasing, troubleshooting

## How it's built

```
server/
  index.js   reads settings, starts the server
  app.js     routes: pages, JSON API, security headers, rate limits
  auth.js    password hashing (scrypt), sessions, rate limiter
  mail.js    email through SMTP
  db.js      SQLite schema (users, sessions, diagrams, versions, password_resets)
  local.js   local mode: the same editor API backed by files in a folder
bin/untangle.js  the `untangled` command (local mode)
public/
  index.html landing            app.html      dashboard
  login / signup / forgot / reset             account.html
  privacy.html, terms.html      editor.html   editor, share view and demo
  js/editor.js   the diagram editor (parsers, layout, rendering, export)
  js/templates.js starter diagrams
  fonts/         bundled fonts (no third-party requests)
scripts/backup.js  database backup
test/*.test.js   API and unit tests (api, local, markdown, check, trace)   test/e2e/smoke.cjs   browser test
docs/              architecture, editor internals and how-to guides
```

Security: passwords are hashed with scrypt; sessions are random tokens stored hashed, in HttpOnly SameSite=Lax cookies; every API write needs a custom header, which blocks cross-site requests; logins, sign-ups, password resets and the API as a whole are rate limited; reset links work once, expire in 1 hour and log out every other session; pages send a strict Content-Security-Policy with no third-party hosts; preview images are served sandboxed.

## Not built yet

- A VS Code extension and a browser extension for GitHub and Bitbucket pages
- Email verification at sign-up, and changing an account's email address
- Real-time collaboration and comments; teams, billing and plans
- Embeds for Notion, Confluence and GitHub READMEs
- Full line routing for very dense diagrams (lines pick a route around boxes, but it isn't a full router)
- Markdown diagrams inside block quotes (`> ```mermaid`), and adding a new diagram to a Markdown file from Untangle
- Canvas editing for sequence `box` groups and `create`/`destroy`, and state concurrency regions (`--`); these open in the outline editor
- Running more than one server instance (needs a shared database and rate limiter)
