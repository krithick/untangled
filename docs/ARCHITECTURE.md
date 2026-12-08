# Architecture

How Untangle is put together. Read this first; then [EDITOR.md](EDITOR.md) for the editor's internals and [HOW-TO.md](HOW-TO.md) for step-by-step recipes.

## The big picture

Untangle is one editor served in two ways.

| | Web app | Local mode |
| --- | --- | --- |
| Started with | `npm start` | `untangled` command (`bin/untangle.js`) |
| Server code | `server/index.js` → `server/app.js` | `server/local.js` |
| Diagrams are stored in | SQLite (`data/untangle.db`) | `.mmd` / `.mermaid` files, and ```` ```mermaid ```` blocks in Markdown files, in a folder |
| Accounts, sharing, history | Yes | No (Git is the history) |
| Listens on | Any address, behind an HTTPS proxy | `127.0.0.1` only |

Both serve the same `public/` folder and the same editor script. Local mode implements the same `/api/diagrams` routes as the web app, but on top of files, so the editor barely knows the difference.

There is no build step and no front-end framework. The browser runs the files in `public/` exactly as they are in the repository. The server is Express with no template engine.

```
Browser                                Server
───────                                ──────
public/*.html  ── page request ──────▶ app.js "pages" section (or local.js)
public/js/*.js ── fetch /api/... ────▶ app.js "API" section ──▶ db.js (SQLite)
                                       local.js ──────────────▶ files on disk
public/js/editor.js ── loads ────────▶ /vendor/mermaid.min.js (from node_modules/mermaid)
```

## Folder map

```
server/
  index.js    Web app entry point: reads settings, checks them, starts listening
  app.js      Web app: middleware, every API route, every page route (createApp)
  auth.js     Password hashing, tokens, cookie parsing, in-memory rate limiter
  db.js       SQLite schema and numbered migrations
  mail.js     SMTP email (password reset)
  local.js    Local mode: the diagrams API backed by files (createLocalApp)
  check.js    `untangled check`: broken and out-of-date diagrams (watched files, ER diagram vs schema). No dependencies
  runs.js     `untangled runs`: joins per-request recordings from several services into one diagram per API hit
  markdown.js Finding and replacing ```mermaid blocks in Markdown files, and the viewer's markers
bin/
  untangle.js The `untangled` command: argument parsing, then starts local.js (or check, trace, run)
  flowtrace.py Records a Python program's calls (and with --lines, every line and its variables) for `untangled run`, whole runs or one request at a time, or attached to a running program (standard library only)
public/
  index.html  Landing page                  js/landing.js
  signup / login / forgot / reset .html     js/auth.js   (one script, four forms)
  app.html    Dashboard                     js/dashboard.js
  account.html                              js/account.js
  local.html  File list in local mode       js/local.js
  md.html     Markdown viewer (local mode)  js/md.js
  runs.html   Recorded requests and methods js/runs.js
  debug.html  Debugger for a recording      js/debug.js, js/debugmodel.js (the stepping, no DOM)
  editor.html The editor, in four modes     js/editor.js  (the bulk of the project)
  privacy.html, terms.html, 404.html, 500.html, robots.txt
  js/api.js       fetch wrapper shared by the page scripts
  js/trace.js     Trace (OpenTelemetry, Jaeger, Zipkin JSON) → sequence diagram. Shared with the `untangled trace` command
  js/templates.js Starter diagrams
  css/site.css    Styles for every page except the editor
  css/fonts.css, fonts/   Bundled fonts
scripts/
  backup.js   Database backup (npm run backup)
test/
  api.test.js    Web app API tests
  local.test.js  Local mode API tests
  markdown.test.js  Finding and replacing mermaid blocks in Markdown
  e2e/smoke.cjs  Browser test of the main flows
docs/          These guides
```

## The four editor modes

`public/editor.html` is served at four kinds of address. `editor.js` picks its mode from the address (the `MODE` constant at the top of the file).

| Address | Mode | Loads from | Saves to |
| --- | --- | --- | --- |
| `/d/<id>` | `edit` | `GET /api/diagrams/<id>` | `PUT /api/diagrams/<id>` |
| `/f/<path>` | `local` | same route, served by `local.js` | the file on disk |
| `/s/<token>` | `share` | `GET /api/share/<token>` | nothing (read-only) |
| `/demo` | `demo` | a template, or the browser's localStorage | localStorage |

### Colours in the sequence editor (`editor.js`)

- `parseSeq` reads `box [colour] [name]` ... `end` around participant lines (`boxSpec`: the first word is the colour when it is one, `rgba(...)`, `#hex` or a CSS colour name) into `M.boxes` (`{color, label}`) and `n.box` (an index), and `seqToMermaid` writes them back, one box per run of neighbouring participants. They are in the undo snapshot.
- `renderSeq` draws a band behind each run (`svcColors`: the fill at the box's own opacity, and a line colour, darkened when the colour is very light), named at the top; the run's heads, lifelines and the messages they send get `--svc`, which `.fn-shape`, `.lifeline`, `.edge-line`, `.mk` and `.arrow` use before their usual colour (selection and Walkthrough rules are more specific, so they still win). `seqLayout` adds 30 px above the heads for the names. Clicking a name (`data-hit="box:i"`, `boxFocus`) sets `S.focusBox`, and `litSets` dims every message none of its participants is in. Dragging a participant between two members of one box puts it in that box; the participant panel picks a box, makes a new one (next free colour in `BOX_RGB`) or changes its colour.
- Blocks: `BLOCK_RGB` gives each kind its colour through `--blk` / `--blk-soft` on the frame; `rect` is drawn as a filled background with no tab.
- The **Mermaid code** tab: `paintCode` puts the same text, highlighted by `hlLine` (`HL_TYPES`, `HL_KW`, `HL_TOK`), in a `<pre>` under the textarea, whose own text is transparent; it is repainted on every input and scroll-synced. Above 400,000 characters, or on an error, the plain textarea shows instead.

## How a diagram is stored

A diagram is **Mermaid text and nothing else**. Everything Untangle adds lives in `%%` comment lines at the end, which Mermaid ignores:

```
erDiagram
    CUSTOMER ||--o{ ORDER : places
    CUSTOMER {
        uuid id PK
    }
%% Layout saved by Untangle. Mermaid ignores these lines.
%% lines: curved
%% layout: CUSTOMER 60 60
%% layout: ORDER 60 300
%% bend: CUSTOMER ORDER 40 0
%% note: ORDER status is one of placed, accepted, delivered
```

- `%% layout: KEY X Y` is a node's position.
- `%% bend: KEY_A KEY_B DX DY` is how far a line's handle was dragged from the straight midpoint.
- `%% note: KEY text` is a note on a node (ER and flowcharts; class and state diagrams use Mermaid's own note syntax).
- `%% lines: elbow|curved|straight` is the line style, written only when it isn't the default.

This is the reason the same file works in the web app, in local mode, on GitHub and in any other Mermaid tool. It also means the database column `diagrams.source` and a `.mmd` file on disk hold exactly the same thing.

**The round trip is lossy for hand-written files.** Saving regenerates the text from the editor's model. Comment and front-matter lines above the diagram keyword are kept (`preambleOf` in editor.js). Comments inside the diagram, styling lines (`classDef`, `style`, `click`) and the original line order are not. Local mode warns about this before the first edit (`lossOf`).

## Request flow in the web app (`server/app.js`)

`createApp({ db, mailer, appUrl, ... })` builds the Express app. Middleware runs in this order, and the order matters:

1. **Request log** (optional): one JSON line per request.
2. **`/healthz`**: answers before anything else, so monitors don't need a session.
3. **gzip**.
4. **Security headers**: Content-Security-Policy (only this site's own scripts, styles, fonts and images), no framing, HSTS in production, `noindex` on private pages.
5. **Session**: reads the `ut_session` cookie and sets `req.user` (or `null`).
6. **`/api` router**: rate limit → JSON body parser → the custom-header check → the routes.
7. **Pages**: `/`, `/app`, `/d/:id` and so on, each sending a file from `public/`.
8. **Static files**, then the 404 page, then the error handler.

The top of `app.js` lists every API route.

### Conventions in app.js

- Route handlers are wrapped in `wrap()`, so a thrown error reaches the error handler.
- `fail(status, message)` throws an `HttpError`. The message of a 4xx error is shown to the user unchanged, so write it for them.
- `needUser(req)` requires a login. `ownDiagram(req)` loads a diagram and checks it belongs to the user.
- A diagram that isn't yours answers **404, not 403**, so ids can't be probed.
- All SQL is in the `q` object as prepared statements.

## Database (`server/db.js`)

One SQLite file, opened with Node's built-in `node:sqlite`. Times are milliseconds since 1970.

| Table | Purpose |
| --- | --- |
| `users` | `id`, `email` (unique, lower-case), `name`, `pw_hash`, `created_at` |
| `sessions` | `token_hash`, `user_id`, `expires_at`. One row per logged-in browser |
| `diagrams` | `id`, `user_id`, `title`, `kind`, `source`, `thumb` (SVG preview), `share_token`, `created_at`, `updated_at` |
| `versions` | `diagram_id`, `source`, `created_at`. The newest 50 per diagram |
| `password_resets` | `token_hash`, `user_id`, `expires_at` |

Deleting a user deletes their sessions, diagrams, versions and reset tokens (`ON DELETE CASCADE`).

New tables go in the `CREATE TABLE IF NOT EXISTS` block. Changes to existing tables go in the `MIGRATIONS` list, which runs each entry once per database. See "Change the database" in [HOW-TO.md](HOW-TO.md).

## Security model

| Concern | How it's handled | Where |
| --- | --- | --- |
| Passwords | scrypt with a random salt; the cost is stored with each hash | `auth.js` |
| Sessions | Random token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` in production). Only its SHA-256 is stored | `auth.js`, `startSession` in `app.js` |
| Cross-site requests (CSRF) | Every non-GET API call must carry `X-Requested-With: untangle`. Browsers won't let another site send a custom header without permission the server never gives | `app.js` API router |
| Script injection (XSS) | Content-Security-Policy allows only this site's scripts. Page scripts escape user text with `esc()`. Preview SVGs are served with a sandboxing policy | `app.js`, `esc` in page scripts |
| Guessing ids | Ids and share tokens are random; other people's diagrams answer 404 | `ownDiagram` |
| Brute force | Rate limits on login (per IP and email), sign-up, password reset and the API as a whole | `rateLimiter` in `auth.js` |
| Password reset | Token works once, expires in 1 hour, logs out every session. The reply never says whether an email has an account. Links use `APP_URL`, never the request's Host header | `/auth/forgot`, `/auth/reset` |
| Local mode | Answers only on `localhost` (Host header check), same custom-header rule, only `.mmd`/`.mermaid`/Markdown files inside the folder, links leading outside are refused | `resolveFile` in `local.js` |

## Saving and conflicts

The editor saves by itself. The logic is in the "app glue" section at the end of `editor.js`.

1. Any edit calls `appSave()`, which sets `dirty = true` and schedules `flush()` 0.9 seconds later.
2. `flush()` sends `PUT /api/diagrams/<id>` with the Mermaid text and `baseUpdatedAt`, the `updatedAt` the editor last saw.
3. The server compares `baseUpdatedAt` with the stored value. If someone else saved in between it answers **409** and changes nothing. The editor then shows "Load the latest version" or "Keep my version"; the latter saves again without `baseUpdatedAt`.
4. Local mode does the same with the file's modification time, which is how a `git pull` under an open editor is caught.
5. A diagram inside a Markdown file works differently, because the rest of the file may change without touching the diagram. See the next section.

## Diagrams inside Markdown files (local mode)

A Markdown diagram's id is the file path plus the block's number: `docs/README.md#2` (sent URL-encoded, so the `#` is `%23`). `server/markdown.js` finds the blocks (`findMermaidBlocks`) and replaces one (`replaceBlock`); `local.js` uses them.

- **Listing:** every `.md`/`.markdown` file is read, and each ```` ```mermaid ```` block becomes one entry, titled with the nearest heading above it.
- **Reading:** the block's lines, without the fences or the list indent, are the `source`. The reply also has `blockHash`, a fingerprint of that text.
- **Saving:** the editor sends `blockHash` back as `baseBlock`. The server re-reads the file and splices the new text into that block only, keeping every other byte (line endings and a missing final newline included).
  - If the block at that number no longer has the fingerprint, the server looks for the one block that does. That covers lines or new diagrams added above it, and the reply's new `path` moves the editor's address.
  - If no block matches, the diagram itself was changed: **409**, the same conflict prompt as for files. "Keep my version" (a save without `baseUpdatedAt`) then writes to the block at that number.
  - Text that would close the block early (a line starting with ```` ``` ```` or `~~~`) is refused.
- **Not supported:** fences inside block quotes, unclosed fences, and creating a new diagram in a Markdown file.

### The Markdown viewer (`/m/<path>`)

`public/md.html` and `public/js/md.js`. `GET /api/markdown/<path>` returns the file's text with each diagram block replaced by a marker line `UNTANGLE-DIAGRAM-<n>` (`withPlaceholders`), plus the list of blocks. The page renders that text with **marked**, cleans the HTML with **DOMPurify** (both are already installed as dependencies of Mermaid and served from `/vendor/`), and puts a live diagram where each marker lands.

- A live diagram is the editor in **embed mode**: `/f/<path>%23<n>?embed=1` in a frame. `EMBED` in `editor.js` makes it read-only, hides the page chrome, and opens the side panel only when a walkthrough starts.
- Because of that frame, local mode sends `frame-ancestors 'self'` (other sites still can't frame it). The viewer page alone allows `https:` images, for README badges.
- Relative links to Markdown files are rewritten to `/m/...`, and relative images to `/raw/...`. `/raw/` serves only image files inside the folder, with a `sandbox` policy so an SVG opened directly can't run scripts.
- The page re-fetches when the window regains focus, so it shows edits made in the editor or by `git pull`.

`test/markdown.test.js` covers the block rules; `test/local.test.js` covers the API.

Nothing is saved until `dirty` is true, so opening a diagram never changes it. A preview image sent on its own does not change `updated_at`.

## `untangled check` (`server/check.js`)

Runs from the command line and from `action.yml` (the GitHub Action), and imports nothing from `node_modules`, so CI needs no `npm install`.

1. Lists every `.mmd`/`.mermaid` file and every Markdown diagram (`listFiles`, `collectDiagrams`).
2. Reads the `%% watches:`, `%% schema:` and `%% schema-ignore:` lines of each (`directives`).
3. **Watched files:** `gitChanges` finds the base (the pull request's target branch, `origin/main`, `main`, or `--base`), takes the merge base, and lists files changed since, committed or not. A diagram is reported when a watched file changed and the diagram didn't. For a Markdown diagram, only its own block counts: the base version's blocks are compared with it.
4. **Schema:** `applySql` replays CREATE, ALTER and DROP TABLE statements in file order; `applyPrisma` reads models (relation fields aren't columns; `@map`/`@@map` rename). `erTables` reads the diagram, and `compareSchema` names each difference. Table names match ignoring case, underscores and a plural ending.
5. Prints plain text, or `::error file=…,line=…::` annotations under GitHub Actions. Exit code 1 when there are problems, unless `--warn-only`.

Tests: `test/check.test.js`, including a temporary Git repository with a feature branch.

## Traces to sequence diagrams (`public/js/trace.js`)

One plain ES module used by the `untangled trace` command, the dashboard upload (a `.json` file) and local mode's New diagram dialog.

- `readSpans` reads OpenTelemetry (OTLP JSON, or the Collector's one-object-per-line file), Jaeger and Zipkin v2 into one span shape.
- `traceToMermaid` keeps the trace with the most spans, then walks the span tree. A message is drawn only when work crosses from one participant to another: a child span in another service, or a client span to a database, queue or outside host (`remoteOf`). Work inside one service is looked through.
- Each call gets a reply (`-->>`, or `--x` and a note when it failed) with its status and duration. Overlapping sibling calls become `par`; three or more identical calls in a row become `loop N times`.
- Labels come from HTTP route and method, RPC method, database operation and table, or messaging destination, and are cleaned so they can't break the Mermaid line.
- Colours (`emitSequence`, `participantLines`, `groupOfKey`), for recorded runs and joined requests. Participants are grouped: a service's own (keys `svc|<service>` and `<service>|<module.Class>`), data stores (`db|`, `redis|`, `outbox|`), messaging (`topic|`, `queue|`) and outside hosts (`ext|`); the client is in none. With two groups or more each is written as Mermaid's `box rgba(r,g,b,0.08) <name>` ... `end`, members side by side, groups in order of first appearance. A service's colour is picked from a hash of its name in `SERVICE_RGB` (the next free one when two collide), so it stays the same from one diagram to the next; the other groups have fixed colours (`KIND_RGB`). A call that failed where the error started (an error with no failed call under it) is wrapped in `rect rgba(220,38,38,0.08)` ... `end`. Mermaid itself draws both, so the colours show on GitHub too.

Tests: `test/trace.test.js`; `examples/checkout-trace.json` is a sample.

## Recorded Python runs (`bin/flowtrace.py`, `codeFlowToMermaid` in `public/js/trace.js`)

`untangled run` (bin/untangle.js) starts `python3 bin/flowtrace.py --out run.json --root <cwd> <script | -m module>`, then converts the recording.

- **Recording.** `sys.settrace`, the debugger hook, calls the tracer for every new frame. Only files inside `--root` are recorded: not site-packages, and not the tracer itself. Line events are switched off (`frame.f_trace_lines = False`) unless `--lines` is given, and then only for recorded frames.
  - Skipped: module bodies run by imports, class bodies (code without the `CO_OPTIMIZED` flag), and everything they call.
  - Looked through: comprehensions, lambdas and generator expressions.
- **Exceptions.** A frame's `exception` event records where it was raised (`f_lasti`). If the frame then returns at that same instruction, it didn't catch it, so the call is marked with the error.
- **Format.** `{format: "untangle-code-trace", command, calls: [{id, parent, module, cls, name, qualname, file, line, args, returns | error, callFile, callLine, callCode, returnLine, returnCode, start, end}]}`.
- **Converting.** `codeFlowToMermaid` makes classes, and modules for plain functions, into participants, with the script first. Every call is a message, including calls within one class, with its reply. A call to itself that returns nothing gets no reply line. Three or more identical calls in a row become a loop. `traceToMermaid` hands recordings to it, so every upload path accepts them.
- **Code locations.** Each message gets a `%% code: N file:line source` line, numbered by message order: the call site for a call, or the line that returned or raised for a reply. The editor attaches them to the messages when parsing (`parseMeta`, then `buildModel`), keeps them on save (`seqToMermaid`), and shows them with `codeBox()` in Walkthrough, the message inspector and read-only panels. In local mode, `fillCode()` replaces the single line with the lines around it from `GET /api/source/<path>`. That route serves source code files only (by extension), inside the folder, with the usual path checks.

Tests: `test/trace.test.js` (the converter, and a real run of `examples/codeflow/shop.py` when python3 is installed) and `test/local.test.js` (the source route).

### One request at a time, across services (`--requests`, `untangled runs`)

- **Threads and asyncio.** `threading.settrace` covers threads started after the recorder.
  - **Which request a call belongs to:** a context variable, `CURRENT`. Under asyncio each request runs in its own task with its own context, and Starlette copies the context into the thread pool for sync endpoints.
  - **Who called whom:** `Recorder.parent` walks `frame.f_back`, which follows awaits. `self.frames` maps each followed frame to its record, `SKIP`, `TRANSPARENT`, or the `Request` it starts.
  - **Pauses:** a coroutine that resumes calls the tracer again with the same frame, which is recognised, not recorded again. Its result is whatever its last return event said. `StopIteration` from the await machinery isn't counted as an error.
  - **New tasks:** a coroutine in its own task (`asyncio.gather`, `create_task`) has nothing up its frame chain. The `RUNNING` context variable, copied when the task was created, names the call that started it.
- **Where a request starts** (`Recorder.entry`): at the outermost ASGI app call (`scope`, `receive`, `send` with an http scope), the outermost WSGI app call (`environ`, `start_response`), or `http.server`'s `handle_one_request`. A sync request ends when its entry frame returns; an ASGI request ends when its asyncio task finishes (`watch_task`). Then `save_request` writes `<trace>-<service>-<span>.json` to the runs folder. Calls outside requests aren't recorded.
- **Trace context.** An incoming `traceparent` sets the request's trace id and `parentSpan`; without one, a new trace starts. `install_http_hooks` adds `traceparent` with a new span id to outgoing calls and notes the status. For http.client it wraps `HTTPConnection.putrequest` and `getresponse`; its `endheaders` too, where a refused connection fails; for httpx, `HTTPTransport.handle_request` and `AsyncHTTPTransport.handle_async_request`; for aiohttp (`install_aiohttp_hooks`), `ClientSession._request`, with `params` added to the URL and the headers copied before `traceparent` is set. Each outgoing call becomes a hop `{span, method, scheme, host, path, caller (the recorded call that made it), at, end, status | error, callFile, callLine, callCode}`. `http_where` names the real host behind a proxy (the tunnel host, or the host of an absolute request target), leaves out default ports and user:password, and `hide_query` replaces the values of query parameters that `SECRET` matches or that are in `QUERY_SECRETS` (`key`, `sig`, `code`, `appid`, `x-amz-credential`). A hop no recording continues is drawn by `httpNode` in trace.js as a message to a participant named after the host, in joined diagrams and in a single run's diagram alike, with `%% sql: N {"k": "http", "q": "<method> <url>", "s", "ms", "e"}` for the editor.
- **Kafka** (`install_kafka_hooks`).
  - **Which clients:** aiokafka and kafka-python classes are patched in place. confluent-kafka's `Producer` and `Consumer` are C types that can't be changed, so the module gets subclasses before the program imports from it.
  - **Sending** (`start_publish`): records a hop `{kind: "kafka", topic, key, caller, at, callFile...}` and adds `traceparent` to the message headers. Arguments are bound by name, since the three clients order them differently.
  - **Receiving** (`message_start` and `message_done`): each message received starts a `Request` of kind `"kafka"`, continuing the trace from its header, with `messaging = {topic, partition, offset, key, group, count}`. It ends when the consumer fetches again, closes, or the program stops. Receive methods call each other (aiokafka's `__anext__` awaits `getone`), so only the outermost counts.
  - **Loops:** the `OUTSIDE` marker keeps a consumer loop coroutine, started before any message, from being recorded as a call when it resumes.
  - **Joining:** a kafka hop goes to a topic participant with an async arrow (`-)`) and no reply. Every recording whose `parentSpan` is that hop (one per consumer group) follows as "consume", with its lag.
- **gRPC** (`install_grpc_hooks`), through grpcio's own interceptor API.
  - **Clients:** `grpc.insecure_channel` and `secure_channel` return `grpc.intercept_channel(channel, ClientHook)`. `grpc.aio.insecure_channel` and `secure_channel` get four interceptors added, one per call type, because grpc.aio files each interceptor under one type only. Each call adds `traceparent` to the metadata and records a hop `{kind: "grpc", method: "GRPC", host: target, path: "/pkg.Service/Method", streaming?, status: "OK" | code name, detail?}`. The status comes from the call's done callback; in grpc.aio `code()` is a coroutine, which completes without waiting once the call is done.
  - **Code line in grpc.aio:** client interceptors run in a task of their own, whose stack leads only to the event loop. `callsite` then takes the caller from `RUNNING` and the line from that call's frame, which is paused at the `await`. Coroutines started in their own task (`gather`) get their call line the same way.
  - **Servers:** `grpc.server` and `grpc.aio.server` get a server interceptor, first in the list, that wraps the handler's behaviour (sync function or generator, coroutine or async generator, kept the same kind so grpc runs it the same way). Each call is a `Request` of kind `"grpc"`, with method `"GRPC"`, the RPC as its path and the trace from the `traceparent` metadata. It ends when the behaviour returns, or its stream is used up, with `status` from `context.code()` (or `UNKNOWN`/`CANCELLED` for an exception). `context.abort()` raises a bare `Exception` (`AbortError` in grpc.aio), so calls that end with it are relabelled "context.abort CODE: details".
  - **Joining:** a gRPC hop is labelled "Service/Method (gRPC)", without the package, and its reply is the status code and timing; any status other than `OK` is a failure.
- **Celery** (`install_celery_hooks`), through Celery's signals only, so any broker works.
  - **Sending:** `before_task_publish` records a hop `{kind: "celery", task, queue, id, caller, at, callFile...}` and puts `traceparent` in the message headers, which reach the worker as `task.request.traceparent`.
  - **Running:** `task_prerun` starts a `Request` of kind `"celery"` (method `"TASK"`, the task name as path, `messaging = {system: "celery", task, id, queue, retries}`), `task_failure` notes the error and `task_postrun` ends it with the task's state as `status`. A task run eagerly inside another request (`.apply()`, `task_always_eager`) stays part of that request. Prefork pool processes inherit the tracer and hooks through fork, so each records the tasks it runs; only the main process prints the summary at exit.
  - **Joining:** a celery hop goes to a "<queue> (Celery queue)" participant with an async arrow ("send task x"); the task's recording follows as "run x · N ms later", and a state other than `SUCCESS` is a failed reply ("FAILURE: OutOfStock: ...").
- **SQL** (`install_sql_hooks`). SQLAlchemy's engine events, listened to on the `Engine` class so every engine gets them (an `AsyncEngine` runs its queries through a sync engine, in a greenlet that keeps the task's context): `before_cursor_execute` records a hop `{kind: "sql", db: "<database> (<dialect>)", statement (one line, at most 4000 characters), params, caller, at, step, callFile, callLine, callCode}`, `after_cursor_execute` adds `end` and `rows` (the cursor's rowcount, when the driver knows it), `handle_error` adds `error`. Positional parameters are paired with their names from `compiled.positiontup`, so `var_text` hides values under secret-looking names. Django: `CursorWrapper._execute_with_wrappers` is wrapped the same way. At most `MAX_SQL` (1000) per request; the rest are counted in `sqlSkipped`. In diagrams (`sqlNode` in trace.js) a query is a message to a participant named after the database, labelled by `sqlSummary` ("SELECT time_entries"), and its statement, parameters, rows and time go in a `%% sql: <message index> {"q", "p", "db", "rows", "ms", "e"}` line, which the editor parses next to `%% code:`, keeps on save and shows in `sqlBox()`.
- **Bodies** (`BodyTap`, `body_text`; off with `UNTANGLE_BODIES=0`). Each HTTP hop gets a `_body` pair of taps that collect the first `MAX_BODY_BYTES` (64 KB): http.client's `send` (the body after the header block, whose `Content-Type` and `Content-Encoding` are parsed) and the response's `read`, `read1`, `readinto`, `readline` and `_safe_read`, wrapped on the instance so nested reads count once (urllib3 reads chunked bodies with `_safe_read`); httpx's `request.content` and a `SyncByteStream` / `AsyncByteStream` wrapper around the response's stream; aiohttp's `json` / `data` arguments and the response's `read`. When the recording is saved, `finish_bodies` turns them into `requestBody` and `responseBody`: gzip/deflate undone, JSON parsed and secret keys hidden (`hide_secrets`), forms through `hide_query`, other text through `hide_in_text`, binary as `<N bytes, type>`, cut at `MAX_BODY_TEXT`. Incoming ASGI requests: `watch_asgi` notes the code of the `receive` and `send` the server passed to the app; the global tracer sees their calls (`asgi_message`): `send`'s `http.response.start` gives the status and `http.response.body` the body, and a local trace function on `receive` catches the `http.request` messages it returns. They go in `request: {status, requestBody, responseBody}`, and the joined diagram's first message gets them as `rb` / `sb` in its `%% sql:` line.
- **Headers** (`header_pairs`; off with `UNTANGLE_HEADERS=0`). Kept as `requestHeaders` / `responseHeaders`, lists of `[name, value]` in the order sent (so repeated ones such as `Set-Cookie` stay), at most `MAX_HEADERS` (60), values cut at 300 characters, values of names `SECRET` matches replaced (an `Authorization` header keeps its scheme: `Bearer <hidden>`). http.client: parsed from the header block `send` gets (so `traceparent` and the library's own `Host`, `User-Agent` are there) and `getheaders()`; httpx: `request.headers` and `response.headers`; aiohttp: `resp.request_info.headers` (what was really sent) and `resp.headers`; ASGI: the scope's headers and `http.response.start`'s. In `%% sql:` lines they are `rh` and `sh`.
- **Streamed responses** (`Request.sent_part`, `sse_text`). Every `http.response.body` an ASGI app sends (and every chunk through a streamed WSGI response's `write`) counts as a part; the doc gets `responseParts` and `firstPartMs` (since the request started) when there were two or more. A `receive()` that returns `http.disconnect` after `http.response.start` and before the last part (`more_body` false; `response_done`) sets `disconnected`: uvicorn answers a pending `receive` with `http.disconnect` once the response is complete too, which isn't a client going away. The joined diagram's reply says "streamed in N parts" and "client went away", and its `%% sql:` line gets `np`, `fb` and `dc`. `body_text` turns a `text/event-stream` body into a JSON list of events (`sse_text`: an event's data, parsed and secrets hidden when it is JSON, or `{event, id, data}` when it has more than data; comments skipped; at most `MAX_EVENTS`) followed by " (N events)", which the editor and debugger indent like a gRPC stream.
- **WebSockets** (`Request.ws_message`, `MAX_WS_MESSAGES`, `MAX_WS_TEXT`). An ASGI scope of type `"websocket"` starts a `Request` with method `"WS"` and `ws = []`; `receive` and `send` are watched as for HTTP. `asgi_message`: `websocket.send` adds `{d: "out", t, m}` (`t` in ms since the request started; `m` from `text` or `bytes` through `body_text`, so JSON secrets are hidden), `websocket.accept` sets status 101 and the response headers, and `websocket.close` sets `close = {code, by: "server", reason?}`, with status 403 when it comes before `accept` (uvicorn answers the handshake that way). The `receive` tracer adds `websocket.receive` as `{d: "in", ...}` and turns `websocket.disconnect` into `close = {code (1005 when missing), by: "client"}`. At most 200 messages are kept, each cut at 2,000 characters; `messageCount` has the total. The request ends when the endpoint returns, so a connection is saved when it closes. In `trace.js`, the stitch root of a `WS` recording is drawn as `WebSocket path` with a closing reply ("closed 1000 by the client · N messages"), and `walker` puts each message under the innermost call that was running at its time (`wsBy`), as `Client-)svc: message` / `svc--)Client: message`, the first `MAX_WS_DRAWN` (100). Each has a `%% sql:` line of kind `ws` (`d`: `"received"` or `"sent"`, `m`, `t`), and the connection's (`d: "conn"`) has the message count `n`, the close `c` and the handshake headers `rh` / `sh`, for the editor's and debugger's boxes.
- **Outgoing WebSockets** (`install_websocket_hooks`, `WsClient`, `ws_opened`, `ws_failed`, `finish_ws`). The handshake starts a hop of kind `"ws"` (method `"WS"`, scheme `ws`/`wss`) through `start_hop`, which adds `traceparent` to the handshake headers: websockets' `ClientConnection.handshake` (asyncio and sync; `additional_headers`), the legacy `WebSocketClientProtocol.handshake` (websockets 14 reads `self.extra_headers`, older versions the argument, so both get it), websocket-client's `WebSocket.connect` (`header`, a list or dict), and aiohttp's `ClientSession._ws_connect`, which sets `WS_DIAL` so that the `_request` it makes for the handshake becomes the hop (no body taps, not ended at the response). A successful handshake (`ws_opened`) notes `status`, `connectMs` and the headers and puts a `WsClient` on the connection object (`_untangle_ws`) and in the hop (`_ws`, popped when saved); a failed one (`ws_failed`) notes the error and the HTTP status the server answered. The client classes' own `send` / `recv` / `close` are wrapped (the base classes are shared with websockets' server, so they aren't touched): messages go to `messages` as `{d: "out" | "in", t, m}` through `ws_text` (as for an incoming connection, at most `MAX_WS_MESSAGES`, `messageCount` counting all), and the close to `close = {code, by: "client" | "server", reason?}` with `end`. websockets: `_ws_close_state` reads `close_rcvd_then_sent` (True: the server started closing), `close_rcvd` / `close_sent`, and `state` (CLOSED with no closing handshake: 1006, no `by`), checked after `close`, after a `ConnectionClosed`, and when saved. websocket-client: `send` with a close opcode is this program closing; `recv_frame` seeing a close frame first is the server (websocket-client answers it with `send_close`, by then already noted); `recv_data_frame` (what `recv` and `WebSocketApp` read through) gives the messages. aiohttp: `send_str`, `send_bytes`, `send_json` and `send_frame` (one message each, with `WsClient.sending` against counting `send_json`'s `send_str` twice), `receive`, and `close`, where a close that `receive` started after the server's close frame (`_closing` with `_close_code` set) is the server's. When saved, `finish_ws` checks once more, and marks a connection that hasn't closed `open`. In `trace.js`, a `ws` hop that reached a recorded service (`wsTarget`) is drawn like that service's own connection (`wsNode`), with its recording inside and its messages between it and the calling participant (`walker(d, peer)`); otherwise `wsConnectNode` draws the connect (reply "connected · N ms", or how it failed) and `wsHopEvents` the messages and close (`wsCloseNode`) as timed events that `byRunningCall` puts under the innermost call running at their time, in single-run diagrams (`codeFlowToMermaid`) too. Messages are solid towards the server and dashed towards the client.
- **Reading server-sent events** (`EventTap`, `EndWatch`, `ContentTap`, `sse_event`). When an outgoing call's response is `text/event-stream`, its response tap is an `EventTap`: a `BodyTap` (the body is kept as before) that also undoes gzip as it goes, splits what the program reads at blank lines, and adds each event (`sse_event`, as `sse_text` shows it) to `hop.events` as `{t, m}` (`t` when it was read; at most `MAX_WS_MESSAGES`, `eventCount` counting all). The time to the headers moves from `end` to `headersMs`, and `end` is set when the stream ends, with `ended`: `"server"` or `"client"`; an event read up to its data line when it ends (aiohttp read line by line, the program stopped there) counts too. A stream not ended when the recording is saved gets `open` (`finish_ws`). Where each library shows the end: http.client (urllib, requests, urllib3) gets an `EndWatch` in place of `resp.fp`, which sees the last chunk's size line ("0", read with `readline`, by http.client or by urllib3, which reads the chunk framing itself) or EOF, and `resp.close` before that is the client; httpx's `TapStream` / `AsyncTapStream` reach the end of the inner stream (server) or are closed first (client); aiohttp's `resp.content` (a `StreamReader` with `__slots__`, so its methods can't be wrapped) becomes a `ContentTap` proxy whose reads feed the tap, a read that finds `at_eof()` being the server's end, and `release` / `close` before that the client. In `trace.js`, `httpNode` answers such a call "reply 200, event stream · headersMs", and `sseHopEvents` gives the events (`sseEventNode`, a dashed async arrow from the host or, when the server was recorded, from its service) and the end (`sseEndNode`) as timed events for `byRunningCall`, so they sit among the code that read them, in single-run and joined diagrams alike. Each event's `%% sql:` line is `{k: "sse", m, t}`; the call's gets `ev`, `end` and `open`.
- **Secrets in text values** (`SafeRepr.repr_str`). A string argument, return value or variable holding `"name": value` or `name=value` pairs goes through `hide_in_text` before it is shown, so `'{"token": "..."}'` hides the token like a dict would. An object without a special case (`SafeRepr.repr_instance`) has its own `repr` searched for `name=value` pairs (`_KW_PAIR`: a quoted string or a bare value up to `,` or `)`), so a dataclass's `Tick(token='...')` is hidden before it is cut to length. In a JSON body or message, a string under the key `"query"` is taken for a GraphQL document (`hide_gql`, `_GQL_ARG`): a string literal argument named like a secret (`password: "..."`) is hidden.
- **Server-sent events an app sends** (`Request.sse`, `response_tap`). When the response starts as `text/event-stream` (or multipart) — ASGI's `http.response.start`, WSGI's `start_response`, the status line and headers an `http.server` handler writes — `response_tap` makes the response tap an `EventTap` over a plain dict (`req.sse`) in place of a hop, so each event the app sends (`http.response.body`; for WSGI, each write of the server's, `wsgi_write`) is kept with its time as for a call out; a WSGI write that fails with `BrokenPipeError`, `ConnectionResetError` or `ConnectionAbortedError` (seen by a local trace function on it) means the client went away (`disconnected`), and the events in that write are taken back out; `request_doc` writes `events` and `eventCount` next to `responseBody`. In `trace.js`, `walker` draws them (`sseEventNode` with `sent`) from the innermost running call to the client, unless the client recorded the call and read the events itself (`readBy`: spans of hops with `events`), so a joined diagram doesn't draw them twice; the root's reply says `event stream · N events`.
- **Multipart streams** (`multipart_boundary`, `EventTap._part`). `is_event_stream` is also true for `multipart/mixed` with a boundary, so the same `EventTap` (and the same end detection) reads it, split at `--boundary` instead of blank lines: each part as soon as its delimiter arrives (`after` then waits for the two bytes that tell a close delimiter, `--boundary--`, from the next part), its headers dropped, its JSON body through `hide_secrets`; empty parts and `{}` (a heartbeat) aren't kept. Strawberry sends its first part with no delimiter before it, so the text before the first delimiter counts as a part. The hop (or `request`) gets `multipart: true`; `trace.js` then says "part", "multipart stream" and "N parts" where it says "event" for server-sent events, and its `%% sql:` lines carry `mp`.
- **Secrets in text and bytes** (`hide_in_text`, `_hide_nested`, `SafeRepr.repr_bytes`). `_JSON_PAIR` doesn't take an object or list as a value, so the pairs inside a nested object are matched themselves; `_hide_nested` replaces a whole object or list under a secret name, up to its matching bracket (strings skipped; to the end of text cut short). bytes and bytearray values go through `hide_in_text` as UTF-8 before their repr.
- **GraphQL over server-sent events** (`gqlSse`). A call (or incoming request) answered with events whose request carries a GraphQL document (a JSON body with `query`, or `?query=` for GET: `gqlRequest`) is read as a subscription: `gqlSse(body, events, path)` gives `op` ("subscribe OnTicks(count: 3)") and a label per event: graphql-sse's `{event: "next", data: result}` and `{event: "complete"}` as `sse_event` stores them, a multipart subscription's `{payload: result}` (`{payload: null, errors}`: the transport failed), `@defer`'s `{incremental: [...]}` and `{hasNext: false}`, or a bare result (`{data}` / `{errors}`). `gqlSseLabel` names the call `GraphQL over SSE path: op` (in `httpNode`, the root node and `hitTitle`); each event's `%% sql:` line gets the label as `g`, for the editor's `gqlBox`, and the debugger's `eventsHtml` lists the labels.
- **GraphQL over WebSocket** (`Request.protocol`, `gqlLabels`). The subprotocol of a WebSocket is kept as `protocol`: on an incoming connection from `websocket.accept`'s `subprotocol`, on an outgoing one from the client (`subprotocol` in websockets, `getsubprotocol()` in websocket-client, `protocol` in aiohttp). The recorder knows nothing else of GraphQL: the messages are recorded as any WebSocket's. In `trace.js`, `gqlLabels(messages, protocol)` reads them when the protocol is `graphql-transport-ws` or `graphql-ws`, or the messages look like it (a `connection_init` first): it follows each `id` to its operation (`gqlOperation`: the `operationName`, the named operation in the query, or `subscription { field }`) and gives each message a label (`subscribe Name(vars)`, `next Name {data}`, `errors in Name: message` with `error` set, `complete Name`, `keep-alive` for `ping`/`pong`/`ka`), or null when they aren't GraphQL. `wsLabel` names the connection `GraphQL over WebSocket path (protocol)`; `wsMessageNode` takes the label in place of `message {...}` and puts it in the `%% sql:` line as `g`, which the editor's box (`gqlBox`: query and variables, or data and errors) and the debugger's message list use.
- **Incoming WSGI and http.server** (`watch_wsgi`, `wsgi_started`, `wsgi_result`, `TeeReader`, `TeeWriter`, `watch_handler`). When a WSGI request starts, `watch_wsgi` takes the headers from the environ (`CONTENT_TYPE`, `CONTENT_LENGTH`, `HTTP_*`), replaces `wsgi.input` with a `TeeReader` that copies what the app reads (`read`, `read1`, `readline`, `readlines`, `readinto`, iteration) into the request tap, and notes the code of the `start_response` it was given; the global tracer sends its calls to `wsgi_started`, which takes the status from `"201 Created"` and the headers from the list. The response body comes from what the app returned (`wsgi_result`): a list or tuple, Django's `.content`, a Werkzeug `ClosingIterator` whose response `is_sequence` (`get_data()`), or a list iterator; anything else is streamed (`wsgi_result` returns True). It runs when the WSGI call returns, whether the app is the library's or the project's own. A streamed body: `stream_wsgi` keeps the request open (`req.streaming`) and puts a trace function on the frame that called the app (wsgiref's `run`, gunicorn's `handle_request`, waitress's `execute`), which ends the request when that frame returns, after the server has sent the body and closed the iterable; code run while streaming (the generator) is recorded as part of the request. The chunks come through the server's `write`: `wsgi_started` catches what `start_response` returns (a bound method, or Werkzeug's function using its handler as `self`) and `wsgi_writer` notes its code (in `asgi_codes`, as `"wsgi_write"`) and owner; `wsgi_write` adds the data passed to it to the response tap while the request is streaming. A generator app calls `start_response` only when the server starts iterating, which is why the request is kept open before the write is known. When nothing in Python called the app, the server is in C (uWSGI; `run_uwsgi`, `watch_c_threads`, `c_start_response`, `c_stream_frame`, `set_local`). It can't run under the recorder, and `sys.remote_exec` can't find its main thread, so `flowtrace.py --requests ... uwsgi ARGS` (`is_uwsgi`) writes a small module that loads this file and calls `start_attached`, and becomes uWSGI (`os.execv`, so signals reach it) with `--pythonpath` and `--import` for it: uWSGI imports it before it loads the app and forks its workers, so every worker has the recorder. The threads of `--threads` are started in C in each worker afterwards, out of `threading.settrace`'s reach: `watch_c_threads` (3.12+) registers a `sys.monitoring` `PY_START` callback that, on a thread without a trace function, puts the tracer on the thread and on the frame uWSGI called (`f_back is None`), returns `DISABLE` for code called from Python, and frees its tool id once every thread has the tracer (`uwsgi.cores`). Its `start_response` is a C function the tracer never sees called, so `watch_wsgi` replaces it in the app's frame (`set_local`: writing `frame.f_locals` writes through on 3.13+, and `PyFrame_LocalsToFast` makes it stick before that) with a wrapper that calls it, notes the status and headers (`wsgi_response`) and wraps the `write` it returns. A streamed body keeps the request open, as `req.c_stream`, in `rec.c_streams` under the thread's id: while it's there, the tracer gives every frame uWSGI calls directly (`f_back is None`: the generator resuming, a Werkzeug `ClosingIterator`'s `__next__`, `close`) a trace function (`c_stream_frame`) that counts the bytes they return as the chunks sent. A frame that passes on, unchanged, a value it was given by the previous one (Django's `map(make_bytes, ...)` calls the generator through C) is counted once (`last`, `counted`). The stream ends when the iterable is used up (a generator returning, `StopIteration`); when it is closed before that (`GeneratorExit`, `close()`), uWSGI gave up after a failed write, so the client went away (`c_stream_gone`) and the events of the last chunk, which never went out, are taken back off. `end_c_stream` then finishes the request. `module_name` shows uWSGI's `--wsgi-file` module (`uwsgi_file_<path>`) as the file's name, and `TeeReader` falls back to `read` for `read1` and `readinto` when the server's input (uWSGI's `_Input`) lacks them. Werkzeug's development server is an `http.server` handler: when a WSGI app is called inside an `http.server` request that has no method yet, that request becomes the WSGI one (kind, method, path, trace from the environ, `watch_wsgi`), streams through `write` from the start, and ends with the handler. `http.server`: `watch_handler` wraps the handler's `rfile` in a `TeeReader` and `wfile` in a `TeeWriter`, which parses the `HTTP/1.x NNN` status line and headers it writes (`http.client.parse_headers`) and keeps what follows as the body.
- **gRPC messages and metadata** (`MessageTap`, `message_value`, in `install_grpc_hooks`). A `MessageTap` keeps one message, or the first `MAX_STREAM_MESSAGES` (5) of a stream and a count; `message_value` turns a protobuf message into a dict with `json_format.MessageToDict(preserving_proto_field_name=True)`, then `hide_secrets`, and its text is JSON with ` (N messages)` or ` (N messages, the first 5 shown)` after it for streams. Client: `begin()` puts the metadata sent (with `traceparent`) in `requestHeaders` and a tap pair in `_body`. A request stream is teed through `tee_iter` / `tee_aiter` as grpc reads it. In sync grpc, the done callback adds `call.result()` for a unary response and the initial and trailing metadata as `responseHeaders`; a response stream is returned as a `TeeCall`, which tees `__next__` and passes everything else to the real call. In grpc.aio a response stream is returned as an async generator around the call (grpc.aio accepts one from a stream interceptor), and a unary response is kept by a `keep_response` task that awaits the call, because the done callback runs before the response can be read. Server: `start_request` gets the invocation metadata as `req.headers`; `wrap_behavior` tees a request stream (`got`) and records what the behaviour returned or yielded (`sent`) in `req.bodies`. The handler gets a `ContextTap` in place of its servicer context: it notes the metadata passed to `send_initial_metadata` and hands every other attribute to the real context (and is registered as a virtual subclass of `grpc.ServicerContext` and `grpc.aio.ServicerContext`, so `isinstance` checks still pass); when the call ends, that and `context.trailing_metadata()` (which `set_trailing_metadata` and `abort` fill) become `responseHeaders`. The editor's and debugger's HTTP box is reused, labelled metadata and message.
- **Kafka payloads** (`payload_text`, `message_details`). `start_publish` gets the value and headers being sent (the `traceparent` added) and keeps `payload` and `headers` on the kafka hop; `record_info` keeps each consumed message's raw value and headers, and `message_start` turns the first one's into `messaging.payload` / `messaging.headers`. `payload_text`: bytes and str through `body_text` (with no content type, only text that reads as UTF-8 is shown), a not-yet-serialized value (pydantic's `model_dump`, a dataclass, a dict) as JSON through `hide_secrets`. Header values are decoded as UTF-8, else Latin-1. In joined diagrams the publish and consume messages get `%% sql: N {"k": "kafka", "q": topic, "d": "sent" | "received", "key", "part", "off", "n", "h", "pl"}`.
- **Celery arguments and results** (in `install_celery_hooks`). `before_task_publish` reads the message body, `(args, kwargs, embed)` (or a protocol-1 dict), and `task_args` names them by binding them to the task's signature (`current_app.tasks[name].run`; `arg0`, `arg1`... when that fails), values through `var_text` and secret-looking names hidden: the celery hop gets `args` (and `eta`, `expires`). `task_prerun` does the same with its `args` / `kwargs` into `messaging.args`, and `task_postrun` keeps `retval` as `messaging.result` when the state is SUCCESS. In joined diagrams the run message then has a reply (`SUCCESS · returns …`), and both get `%% sql: N {"k": "celery", "q": task, "d": "sent" | "ran", "id", "queue", "a", "eta", "retries", "st", "r", "e"}`.
- **Redis** (`install_redis_hooks`). `Redis.execute_command` and `Pipeline.execute` of redis-py are wrapped (sync, `redis.asyncio` and `RedisCluster`; each class once, marked `_untangle`). A command is a hop `{kind: "redis", db: "redis (host:port/db)", command, args, result, error, …}` with the same caller and call-site fields as SQL; a pipeline is one hop with `command: "PIPELINE"`, its commands joined by `; ` and `count`. Values are replaced by `<hidden>` when the key matches `SECRET` (after `:` `.` `{` `}` `/` become `_`), and always for `AUTH`, `HELLO`, `CONFIG`, `ACL`, `MIGRATE`. Calls made from inside kombu or celery (`from_queue_library`) aren't recorded, so a Redis broker adds nothing. In diagrams `redisNode` in trace.js makes it a message to the Redis participant, with `%% sql: N {"k": "redis", "q", "db", "r", "ms", "e"}`, shown by the editor's `sqlBox()`.
- **Outbox** (`outbox_events`). An `INSERT INTO <...outbox...>` keeps its rows on the hop as `outbox: {table, events: [{span, id, topic, type, key, payload}]}`, columns found by common names (`OUTBOX_FIELDS`), JSON values unwrapped from psycopg's `Jsonb` (`unwrap`) before `SafeRepr` hides secrets. Each event has its own span. Consumers: `record_info` reads the event id from the `id` header (Debezium's outbox router) or `EVENT_ID_HEADERS` into `messaging.eventId`. `linkOutbox` (trace.js; run by `loadRecordings`, `stitchRecordings` and `summarizeRecordings`) gives a consumer recording whose event id matches an outbox event the producer's trace and that event's span as its `parentSpan`, unless its own traceparent already links it. Diagrams draw each event as an async message to the outbox participant, followed by its consumers (`eventNodes`); `hopSpans(h)` lists a hop's span and its events' spans, and the debugger uses it to step into the consumer.
- **Your packages in site-packages** (`installed_copy`). A file under `site-packages` or `dist-packages` is normally a library and skipped. When its top-level package is also a folder in the project (`find_packages` walks `--root` once, five levels deep), and that folder has the same file, it's recorded under the project's path. That covers images that `pip install` the service from source copied into `WORKDIR`.
- **In a container** (`--host-root`): the recorder runs with the container's paths, and `--host-root` is the root written into recordings, so they point at the files on the host.
- **SIGTERM as PID 1:** a container's first process ignores SIGTERM unless it handles it. If the program hasn't installed a handler, the recorder installs one that exits with 0. A server's own handler (uvicorn, celery) replaces it; uvicorn re-raises SIGTERM after shutting down, which then exits cleanly.
- **Shutdown.** At exit the tracer is switched off in every thread (`settrace_all_threads` on Python 3.12+, and a `stopped` flag), and the frame map is cleared. Otherwise threads that outlive the program, like grpc.aio's, would call it during interpreter teardown, and paused coroutines it holds would keep objects (a gRPC server) alive until then. Only generator and coroutine frames are kept on a request (`req.frames`); other frames are let go of when they return.
- **Secrets.** `SafeRepr` never shows WSGI environ dicts, and hides dict values under secret-looking keys. Arguments with secret-looking names are hidden too. `SECRET` matches whole words in snake_case or camelCase.
- **Lines** (`--lines`, `Recorder.step`). Line events are on for recorded frames only, so library code still runs without them. Each line event, raise, and return adds a step to the request: `{c: call id, l: line, v?: {name: value text}}`, where `v` holds only the variables that changed since that call's previous step (`null`: deleted), plus `x` (an exception raised here), `e` (the call leaves by an exception), `r` (returns, with the value) or `p` (a generator or coroutine pausing or returning). `variables()` takes the frame's locals and up to 20 of `self`'s attributes, leaving out dunder names, names that aren't identifiers (pytest's `@py_assert1`), and modules, classes and functions at module level; secret-looking names are `<hidden>`. Values go through `var_text` (reprlib, at most 300 characters, memory addresses removed). The text of each line that ran is kept in `sources` (`{file: {line: text}}`), so a recording can be read without the files. Hops and calls note `step`, the number of steps so far, so the debugger knows which line made them. `--max-steps` (20,000) caps each request (`stepsTruncated`), and line events are switched off for a frame once it's full.
- **Attaching** (`untangled attach`, `attach_command`, `start_attached`, `stop_attached`). Python 3.14's `sys.remote_exec(pid, script)` runs a script file in another Python process the next time its main thread reaches a safe point. The script loads flowtrace.py as the module `untangled_flowtrace` (reusing it if it's already loaded and attached, so a second attach or a detach finds the same recorder) and calls `start_attached(options)`, which makes a `Recorder` in requests mode, installs the HTTP, Kafka, gRPC and Celery hooks, and sets the tracer in every thread (`threading.settrace` for new ones, `settrace_all_threads` for running ones). It answers through an ack file the attaching side waits for (`attached`, `already`, `error ...`). `detach` calls `stop_attached`, which sets `stopped` and `detached` (so requests in flight aren't written half-way) and switches tracing off in every thread. With `--children` it attaches to every descendant process running the same executable as well (found through `/proc`), which covers prefork and multiprocessing workers. Limits: frames already running when it attaches are never traced (the tracer only sees new calls), and gRPC servers and channels made before it aren't wrapped. `untangled attach --container` copies flowtrace.py into the container and runs the attach there with `docker exec -u <the program's uid:gid>` and the program's own interpreter; the runs folder is mapped to the host through a bind mount, else copied out with `docker cp` every 2 s.
- **Joining** (`stitchRecordings` in trace.js, called by `server/runs.js`). It groups recordings by trace. A recording whose `parentSpan` is another recording's hop is nested under that hop. The rest are roots: a request root is drawn as Client → service. A hop to a host with no recording goes to a participant named after the host. File paths are rewritten relative to the services' common folder. Single runs and joined runs share `callNode()` and `emitSequence()`.

### `untangled up` and the Recorded page

- **Starting services** (`server/up.js`). `readConfig` reads `untangled.json`; without one, `detectServices` looks in each folder (or the folder itself) for a Procfile, a Django `manage.py`, a preferred file (`main.py`, `app.py`, `server.py`, `worker.py`...) with a `__main__` block, any file whose `__main__` block clearly starts a server, then a FastAPI/Starlette or Flask app variable (also one package down, `app/main.py`), and `writeConfig` saves the result. `recorderArgs` turns a service's `run` into the recorder's arguments: `python x.py` → `x.py`, `uvicorn ...` → `-m uvicorn ...`, leading `NAME=value` into the environment, `--reload` dropped, `--noreload` added for `runserver`. Commands that aren't Python (node, docker, sh...) are started as they are, without recording. `startServices` spawns each with `--requests --runs <runs> --service <name> --root <folder>`, its folder as working directory and the virtualenv `findPython` finds, prefixes its output with its name, and keeps a status for the page. Ctrl+C sends SIGINT to all of them, then SIGKILL after 10 s.
- **Docker Compose** (`server/compose.js`). `bin/untangle.js` uses it when the folder has a compose file (`findComposeFile`: the folder, then up to two levels down, shallowest first; or `--compose-file`) and `untangled.json` lists no services (or with `--compose`, or a `compose` key in `untangled.json`). `composeConfig` runs `docker compose config --format json`. Missing images are built or pulled first, so `imageInfo` (`docker image inspect`) can give each image's `Cmd`, `Entrypoint` and `WorkingDir`; `dockerfileInfo` reads the last stage of the Dockerfile instead for `--dry-run`. `planCompose` (pure, unit-tested) decides per service: the program is the compose `entrypoint`/`command`, else the image's (a compose entrypoint drops the image's CMD, as Docker does). `uv run [options] <program>` (`splitUv`) is judged by its program, and recorded as `uv run [options] python /untangled/flowtrace.py ...`. A Python entrypoint is folded into the command and replaced with `[]`; another entrypoint (a shell script) is kept and runs the new command. A service is recorded when its program is python, a `.py` file or a known Python server or worker (`PY_PROGRAMS`), or is listed in `compose.record`. Its root is the working directory (never `/`), and `hostPath` maps it to the host through a bind mount, else the build context. The override sets `command` to `sh -c 'exec "$(command -v python || command -v python3)" "$@"' untangled /untangled/flowtrace.py --requests --runs /untangled/runs --service <name> --root <workdir> --host-root <host> <recorderArgs>` (or the explicit interpreter the command named), mounts flowtrace.py read-only and the runs folder (made world-writable for non-root containers), and sets `PYTHONUNBUFFERED`. `startCompose` runs `docker compose -f <files> -f <override> up` and polls `docker compose ps` every 2 s for the page. Ctrl+C reaches compose too (same process group), which stops the containers with their own stop signal; the CLI waits for it.
- **Paths for the code view.** `stitchRecordings(docs, { base })` and `listMethods(dir, served)` make file paths relative to the folder local mode serves when every recording's root is inside it (`app/tasks.py` when api and worker both have the root `<project>/app`), else relative to the recordings' common folder.
- **The page** (`public/runs.html`, `public/js/runs.js`, served on `/runs` by `server/local.js`). It polls `GET /api/runs` (the services' status and `listHits`) every 2 s while visible, and `GET /api/runs/methods` (`listMethods`) on the Methods tab. `loadRecordings` re-reads the folder each time but parses only files whose size or mtime changed.
  - **Requests** come from `summarizeRecordings` in trace.js: one entry per trace, titled after its root recording (`hitTitle`, shared with the diagrams), services in the order they were reached.
  - **Methods** are grouped by service, qualname, file and line. `GET /api/runs/calls?key=` lists each call of one.
  - **Opening** (`POST /api/runs/open`, `writeDiagram`) draws a trace with `stitchRecordings`, or one call with `opts.focus = { span, call }`, writes it to `<runs>/diagrams/` and returns its path, so the editor opens it like any file, with the code view. A focused diagram starts at that call, from the participant of the call that made it, and follows its hops into other services. The recordings folder is left out of the file list (`listDiagramFiles(root, skip)`).

### The debugger (`/debug`, `public/js/debug.js`, `public/js/debugmodel.js`)

- **Opening.** `GET /api/debug?file=<recording.json>` (a code-trace file inside the served folder, else 400) or `?trace=<id>` (every recording of that trace in the runs folder, oldest first) returns `{name, recordings: [{doc, base}]}`, where `base` is the recording's root relative to the served folder, for `/api/source`. `untangled debug` records with `--lines` and opens `/debug?file=`; the Recorded page links each request to `/debug?trace=` (and each method call adds `&span=&call=`).
- **The model** (`debugmodel.js`, no DOM). `prepare(doc)` indexes steps by call. A recording without steps (calls only) gets two synthetic steps per call, its start (arguments as variables) and its end, in time order. Variables at step i are rebuilt by replaying that call's diffs up to i; the stack is the call chain, each caller at its `callLine`. Step over is the next step not inside the current call; step out is the next step outside it; continue is the next breakpoint (`file:line`) or raise. `hopsAt` finds the hops a line made through their `step`.
- **Across services.** Step into on a line with a hop opens the recording whose `parentSpan` is that hop, pushing the current place on a trail; step out (or back) at the edge of a recording pops it.
- **Code.** The source pane loads the file through `/api/source`, falling back to the recorded `sources`, highlights it with a small tokenizer that carries triple-quoted strings across lines, and shows how many times each line ran. Breakpoints are per recording root and file.

Tests: `test/debug.test.js` checks a `--lines` recording of `examples/codeflow/shop.py` (variables, raises, returns), the model's stepping on it and on a calls-only recording, and `untangled debug` end to end with the API's path checks. When a Python with `sys.remote_exec` is available (3.14; CI installs it and sets `ptrace_scope` to 0), it attaches to `test/attach/server.py` with forked workers, sends requests, checks the recordings and detaches while the server keeps running. With `UNTANGLE_TEST_DOCKER=1` it does the same with `untangled attach --container` in a python:3.14 container. `test/e2e/smoke.cjs` opens the debugger from the Recorded page and steps across two services.

Tests: `test/runs.test.js`.
- It joins hand-made recordings.
- It starts `examples/microservices/orders` and `payments` under the recorder, sends real checkouts, and checks the joined diagram and that environment variables never reach a recording.
- When FastAPI, uvicorn and httpx are installed (CI installs them), it runs `examples/fastapi` under uvicorn, sends five concurrent checkouts, and checks that each recording holds only its own calls and links to the payment for its own amount.
- Kafka is tested without a broker. `test/kafka-standins` holds stand-ins for aiokafka, kafka-python and confluent_kafka, with the same classes, signatures and record fields, which pass messages and headers between processes through a file. The tests run a kafka-python producer and consumer, and `examples/kafka` (FastAPI, aiokafka and confluent-kafka). A last test compares the stand-ins with the real libraries when those are installed (CI installs them).
- `test/up.test.js` checks command parsing, service detection, `untangled.json` validation and the Recorded page's API (including a focused diagram), then runs `untangled up` on a copy of `examples/microservices` plus a Node process, records a checkout and checks that Ctrl+C stops everything. `test/e2e/smoke.cjs` drives the page in a browser.
- Celery runs `examples/compose/app/tasks.py` on a real prefork worker with the filesystem broker (a folder as the queue, no Redis) when celery is installed (CI installs it): `test/celery/send.py` sends four tasks, and the test checks each task's link to its send, its pool process recording, the failed task's error, and the joined diagram.
- Docker Compose: `planCompose` is unit-tested on a made-up configuration (bind mounts, image CMDs, Python and shell entrypoints, an explicit venv interpreter, Postgres and Redis left alone, `/` as working directory). With `UNTANGLE_TEST_DOCKER=1`, a last test runs `untangled up` on a copy of `examples/compose` with real Docker (images from mirror.gcr.io; `UNTANGLE_TEST_DOCKER_CA` adds a proxy's CA for pip), places an order and checks the API → Redis → worker diagram, the code paths and that every container exits with 0.
- gRPC runs against real grpcio servers when grpcio is installed (CI installs it). It runs `examples/grpc` (asyncio inventory calling sync catalog) with three clients at once, checking every link, status and the asyncio call line. `test/grpc-shapes` checks all four call shapes on a sync and an asyncio server.

### From a diagram to the code (editor.js, local mode)

`GET /api/source/<path>` also returns `abs`, the file's full path. A message's code box has **Open the file** (`showFile`: the whole file in a dialog, at that line) and **Open in VS Code** (a `vscode://file/<path>:<line>` link). A participant lists the files its messages came from (the calls it makes and its replies are in its own code); opening one looks for `class <name>` in the file and starts there. The debugger's source pane has the same VS Code link.

## Accessibility (the "accessibility" section of `editor.js`)

The SVG is `aria-hidden`. Instead, `#stage` is focusable (`role="application"`) and `a11yKey` handles keys on it: arrows move between boxes (`nearestBox`) or, in a sequence diagram, between participants and messages; Enter, C, 1–9, Home, End, T and ? do what `A11Y_HELP` says. Words go to the `#a11y-live` region through `say()`.

`describe()` builds the plain-language version used everywhere: the Text tab (`renderText`), "Copy as text", the canvas's label, and `accDescription()` for Mermaid's `accTitle`/`accDescr`. Those two lines are taken out before parsing (`accOf` in `build`), kept in `M.acc`, and written back after the diagram keyword by `toMermaid()`. Mermaid itself turns them into a `<title>` and `<desc>` on the SVG it draws, which is what makes the diagram readable on GitHub.

When you add a diagram type to the canvas, add its words to `describe()`, `nodeSentence()` and `edgeWords()`.

## Versions

`addVersion` in `app.js`. Saves within 5 minutes of the last version overwrite that version, so a typing session doesn't create hundreds. A forced save (creating, restoring, "Keep my version") always starts a new one. Only the newest 50 per diagram are kept.

## Settings

Environment variables, read in `server/index.js` and documented in the README and `.env.example`. `index.js` refuses to start in production when `APP_URL` is missing or not https.

## Known limits and debts

Worth knowing before you plan bigger changes.

- **`editor.js` is one long file with long lines.** It works and is commented, but it would be easier to change if it were formatted with Prettier and split into ES modules (parsers, layout, rendering, inspector, app glue). Do that as its own change with no behaviour changes, and run both test suites after.
- **Single instance only.** SQLite, the rate limiter and the session lookups all assume one process. Scaling out needs a shared database (Postgres) and a shared rate limiter.
- **`node:sqlite` is marked experimental** in Node 22. It has been stable in practice, but re-run the tests when upgrading Node.
- **Line routing is simple.** A line that would pass through a box picks other sides (a U or an L shape around it), and labels slide off boxes. That handles most cases, but it is not a full router: in a very dense diagram a route can still cross a box when every pair of sides does, and lines can run alongside each other. A real orthogonal router (a visibility graph with A* search) is the next step if that matters.
- **Hand-written files lose inner comments and styling on save** (see "How a diagram is stored").
- **No email verification** at sign-up, and an account's email can't be changed.
