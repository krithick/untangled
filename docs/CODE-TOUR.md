# Code tour

For anyone who wants to change Untangle, or explain how it works. It follows one request through the whole program, from `curl` to the diagram on the screen, and stops at the function that does each step. Allow an hour or so, with the code open beside it.

Links go to files, and the link's text is the name to search for there: line numbers would go stale. (`test/docs.test.js` checks that every name still exists.) [ARCHITECTURE.md](ARCHITECTURE.md) has the full detail on each part, for when you need it.

## The idea in one minute

1. A **recorder** runs inside your program and writes down what happens during each request: the functions that ran, the values, and the calls to databases and other services.
2. Each service's part of a request is one JSON document, a **recording**. All the parts of one request share a **trace id**, which travels between services in a standard HTTP header, `traceparent`.
3. Untangle collects the recordings and **joins** those with the same trace id.
4. From that it makes two things: a **sequence diagram** in Mermaid text, and a **debugger** that steps through what already happened.

Your code isn't changed on disk, and nothing is paused. The debugger is a replay.

## The trick, small enough to run

Python can call a function of yours at every step it takes. This is the heart of the Python recorder in a few lines. Save it as `tiny.py` and run it:

```python
import sys

def tracer(frame, event, arg):
    name = frame.f_code.co_name
    if event == "call":
        print("call", name, dict(frame.f_locals))
    elif event == "line":
        print("  line", frame.f_lineno, dict(frame.f_locals))
    elif event == "return":
        print("return", name, "->", arg)
    return tracer

def price(item, qty):
    total = 450 * qty
    return total

sys.settrace(tracer)
price("tea", 2)
sys.settrace(None)
```

It prints each call, each line with the variables at that line, and the result. Most of `bin/flowtrace.py` answers the questions this raises: which request does this call belong to? Whose code is worth recording? How do you show a value without slowing the program down, or leaking a password?

Node has no such hook, so the Node recorder does something else: it **rewrites each file as it loads**, so your functions report themselves. `function f(a) { return a * 2 }` becomes, in short:

```js
function f(a) {return __untangle.c(H, 0, [a], () => { return a * 2 })}
```

## Follow one request

The example has three services: a Node gateway, and two Python ones called `orders` and `payments`. Start it and send a request:

```bash
cd examples/microservices && node ../../bin/untangle.js up
```

```bash
curl -X POST localhost:8800/checkout
```

### 1. `up` starts everything

`bin/untangle.js` reads the command line. For `up` it opens the store, starts the page's server, then starts your services and tells each one where to send its recordings.

- [`detectServices`](../server/up.js) finds the services when there's no `untangled.json`.
- [`startServices`](../server/up.js) starts each one: Python through `flowtrace.py`, Node with `NODE_OPTIONS=--require …/untangle-node.cjs`.
- [`planCompose`](../server/compose.js) does the same for Docker Compose, by writing an override file that wraps the commands.

*Try it:* `node ../../bin/untangle.js up --dry-run` prints the plan and stops.

### 2. The gateway (Node) gets the request

- [`load`](../bin/untangle-node.mjs) sees each of your files as Node loads it, and [`transform`](../bin/untangle-node.mjs) rewrites it. The rewrite stays on the same lines, so error messages still point at the right place.
- [`startRequest`](../bin/untangle-node.mjs) begins a recording when a request arrives. It runs the rest of the request inside an `AsyncLocalStorage`, Node's way of carrying a value across `await`, so two requests at once don't get mixed up.
- [`Frame`](../bin/untangle-node.mjs) is one running function. It gets a report before each line, and keeps only the variables that changed.

*Try it:* add a `console.log` of the result in `transform` and start the example again. Reading what your own code turned into explains the design faster than any text.

That's for a program Untangle starts. For one that's already running, `untangled attach` can't rewrite anything, so [`live`](../bin/untangle-node-live.mjs) sets breakpoints whose *condition* does the reporting. The program never stops at them.

### 3. The gateway calls `orders`, and the trace travels along

The recorder adds a header to the outgoing call: `traceparent: 00-<trace id>-<this call's id>-01`. It's the header OpenTelemetry uses. The call is noted in the recording as a **hop**, with the same id.

- [`addHop`](../bin/untangle-node.mjs) in Node.
- [`start_hop`](../bin/flowtrace.py) in Python, called by the hooks for each library, such as [`install_http_hooks`](../bin/flowtrace.py), [`install_kafka_hooks`](../bin/flowtrace.py) and [`install_redis_hooks`](../bin/flowtrace.py).

### 4. `orders` (Python) runs your code

- [`_tracer`](../bin/flowtrace.py) is called at each function call in the program. It's the most important function in the file, and the one that has to be fast: it runs for library code too, only to decide to skip it.
- [`entry`](../bin/flowtrace.py) recognises the call that starts a request, for each kind of web server, and reads the incoming `traceparent`.
- [`record`](../bin/flowtrace.py) writes down one call: its name, file, line and arguments.
- [`step`](../bin/flowtrace.py) writes down one line, with the variables that changed.
- [`SafeRepr`](../bin/flowtrace.py) turns a value into short text. It stops at large values, hides secret-looking names, and never lets an error in your object's own `__repr__` reach your program.

### 5. Each service sends its recording

- [`to_doc`](../bin/flowtrace.py) makes the JSON document. [`toDoc`](../bin/untangle-node.mjs) makes the same format in Node. This shared format is what lets the rest of Untangle ignore which language a service is in.
- [`Collector`](../bin/flowtrace.py) sends it to Untangle. [`Writer`](../bin/flowtrace.py) does so from a thread of its own, so the request doesn't wait.

*Try it:* on the Recorded page, open a request with **Debug**, then change `/debug` in the address to `/api/debug`. That's the raw data. Everything on screen comes from it.

### 6. Untangle stores it

- [`ingestHandler`](../server/local.js) takes the recording, if it comes with the right token.
- [`RecordingStore`](../server/store.js) keeps it in one SQLite file per project, under `~/.untangled/` and not in your repository. `add` saves the document compressed beside a short summary, `prune` applies the limits, and `settle` folds repeated polling.

### 7. The page lists it

- [`refresh`](../public/js/runs.js) asks for the list every two seconds.
- [`summarizeRecordings`](../public/js/trace.js) groups the recordings by trace id. Three recordings become one row: `POST /checkout`, gateway → orders → payments.

### 8. It becomes a diagram

- [`stitchRecordings`](../public/js/trace.js) joins the recordings: a hop's id in one is the `parentSpan` of another. [`stitchTrace`](../public/js/trace.js) walks the calls in order and writes Mermaid text, with `%% code:` comments that say which file and line each arrow came from.
- [`drawHit`](../server/runs.js) saves it as a `.mmd` file in `untangled-diagrams/`.
- [`build`](../public/js/editor.js) in the editor turns the text into a model, and [`toMermaid`](../public/js/editor.js) turns the model back into text. [EDITOR.md](EDITOR.md) is the tour of that file.

*Try it:* open the `.mmd` in a text editor. It's plain Mermaid, so GitHub draws it too.

For documentation there's `untangled docs`: [`writeDocs`](../server/docs.js) picks one recording of each route and draws it the same way, after [`bare`](../server/docs.js) has made a copy without the values.

### 9. Or you step through it

- [`prepare`](../public/js/debugmodel.js) turns a recording into a list of steps. [`stepOver`](../public/js/debugmodel.js), [`stepInto`](../public/js/debugmodel.js) and [`stepOut`](../public/js/debugmodel.js) only move an index in that list, which is why going backwards is as easy as going forwards.
- [`variablesAt`](../public/js/debugmodel.js) rebuilds the variables at a step from the changes before it.
- [`drawSource`](../public/js/debug.js) shows the code. `debugmodel.js` never touches the page and `debug.js` draws it, so the logic can be tested without a browser.

## Decisions worth being able to explain

| Decision | Why | What it costs |
| --- | --- | --- |
| Record, then replay | Nothing pauses, so it works across services and with timeouts, and you can step backwards | You can't change a variable or run an expression |
| `sys.settrace` in Python | Works on every Python version, with no changes to your code | It's slow in loops, so a line's variables are only taken the first 50 times it runs |
| Rewriting files in Node | Node has no equivalent of `settrace`; its debugger protocol would pause the program | Code that sends a function's own text elsewhere sends the rewritten text |
| `traceparent` | It's a standard, so services that use OpenTelemetry can join in | Something between two services that drops the header breaks the link |
| Diagrams are Mermaid text | They work in GitHub, in Git diffs and in every other Mermaid tool | Anything Untangle adds has to fit in a `%%` comment |
| Recordings outside the project | Nothing to put in `.gitignore`, and no clutter | You need Untangle to look at them |
| No build step, no framework | Edit a file, reload the page | `editor.js` is one long file |

## Where the size is

You don't need to read everything. Three files are most of the code:

- **`bin/flowtrace.py`** is mostly library support: one `install_…_hooks` function for each family. Read the `Request` and `Recorder` classes, then one hooks function. The others follow the same pattern.
- **`public/js/editor.js`** is the diagram editor. It has nothing to do with recording.
- **`public/js/trace.js`** joins recordings and writes diagrams.

## First changes to make yourself

In order, from small to large. Each one touches a part of the tour.

1. **A Mermaid theme picker.** Mermaid has the themes `default`, `neutral`, `dark`, `forest` and `base`.
   - See it work first: put these lines at the top of a pie chart's `.mmd` file and open it. The editor already draws the theme, and keeps the lines when it saves.

     ```
     ---
     config:
       theme: forest
     ---
     ```

   - Then find [`mermaidSVG`](../public/js/editor.js), where `theme:` is chosen from light or dark. That's the default for a diagram that doesn't name a theme.
   - Now add a `<select>` to the toolbar in `public/editor.html` that writes those lines for you. The model keeps the lines above a diagram in `M.pre`, and a diagram drawn by Mermaid keeps its whole text in `M.src`. Make the change inside [`mutate`](../public/js/editor.js), so undo and saving work.
   - Flowcharts, sequence, ER, class and state diagrams are drawn by Untangle's own code, so there the theme only shows in **Mermaid view**.
2. **A column on the Recorded page.** Show how many database queries each request made. The summary comes from [`recordingSummary`](../public/js/trace.js), and the page draws it in [`render`](../public/js/runs.js).
3. **A slow-call marker in the debugger's Trace view.** Color calls that took more than half of the request, in [`drawTrace`](../public/js/debug.js).
4. **Support for another library.** Read [`install_redis_hooks`](../bin/flowtrace.py), then do the same for a client that isn't covered yet. On the Node side, `node-redis` is missing: [`ioredisHooks`](../bin/untangle-node.mjs) is the one to copy from.

Write the test first, or at least in the same change. Run it with:

```bash
npm test
```
