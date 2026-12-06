"""Records how a Python program runs: which of your functions call which, with their arguments, return
values, exceptions and the lines of code involved. Started by `untangled run` (bin/untangle.js), which turns
the recording into a sequence diagram you can step through like a debugger (public/js/trace.js).

    python3 flowtrace.py --out run.json [--root DIR] [--max-calls N] script.py [args...]
    python3 flowtrace.py --out run.json -m package.module [args...]
    python3 flowtrace.py --requests --runs DIR [--service NAME] app.py      (a server: one recording per request)

How it works: sys.settrace (and threading.settrace, for new threads) is the hook debuggers use. Python calls our
tracer for every function call; we only record functions whose file is inside --root (your project), so the
standard library and installed packages are left out. Line-by-line events are switched off, so the program
runs at close to normal speed.

Requests (--requests). A request starts when a WSGI app is called (a function taking environ and start_response:
Flask, Django, Bottle, Pyramid, wsgiref; the outermost one wins) or when Python's own http.server handles
one. Everything the request calls, in that thread, goes into its own recording, written to the --runs folder
as soon as the request ends. Code outside requests (start-up, background jobs) isn't recorded.

Across services. Every recording has a trace id and a span id (the W3C traceparent format OpenTelemetry uses).
An incoming request with a `traceparent` header continues that trace. Outgoing HTTP calls made through
http.client (urllib, requests, urllib3 and most clients built on them) get a traceparent header added, and are
saved as "hops" with the call and the line of your code that made them. `untangled runs` then joins the
recordings of one trace, from every service, into one diagram (stitchRecordings in public/js/trace.js).

What is skipped, on purpose:
  - code that runs while a module is imported, and class bodies (definitions, not behaviour)
  - comprehensions, lambdas and generator expressions: calls inside them are shown as made by the enclosing function
  - asyncio: coroutines of many requests share one thread, so their calls can't be told apart this way
Only the standard library is used, so it works on any Python 3.8 or newer. The output format is described in
docs/ARCHITECTURE.md ("Recorded Python runs"). """
import argparse
import http.client
import itertools
import json
import linecache
import os
import re
import reprlib
import runpy
import sys
import threading
import time
import traceback

THIS = os.path.realpath(__file__)
CO_OPTIMIZED = 0x0001  # set on functions, comprehensions and lambdas; not on module or class bodies
TRACEPARENT = re.compile(r"^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$")
# Names whose values must never end up in a recording (diagrams get committed and shared).
_SECRET_WORDS = re.compile(r"(^|_)(pass|passwd|password|pwd|secret|token|apikey|api_key|key_secret|authorization|auth|cookie|cookies"
                           r"|credential|credentials|private_key|privatekey|session|session_id|sessionid|signature)($|_)")


class _Secret:
    """search(name): is this an argument or dict key whose value must be hidden? Matches whole words in
    snake_case or camelCase ("password", "apiKey", "access_token", "Authorization"), not "author"."""
    @staticmethod
    def search(name):
        words = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(name)).replace("-", "_").lower()
        return _SECRET_WORDS.search(words)


SECRET = _Secret()


class SafeRepr(reprlib.Repr):
    """reprlib with dict values under secret-looking keys hidden, and WSGI environ dicts (which hold the
    server's environment variables) never shown."""

    def repr_dict(self, obj, level):
        if "REQUEST_METHOD" in obj and "wsgi.version" in obj:
            return "<WSGI request>"
        shown = {k: ("<hidden>" if isinstance(k, str) and SECRET.search(k) else v) for k, v in list(obj.items())[:self.maxdict + 1]}
        return super().repr_dict(shown, level)  # one item more than maxdict, so reprlib still adds "..."


_repr = SafeRepr()
_repr.maxstring, _repr.maxother, _repr.maxlist, _repr.maxdict, _repr.maxlevel = 40, 40, 4, 4, 2


def short(value):
    """A short, safe repr: objects with a broken __repr__ don't stop the recording, and the default
    "<module.Thing object at 0x7f...>" becomes just "<Thing>"."""
    if callable(value) and not isinstance(value, type) and getattr(value, "__qualname__", None):
        return "<%s>" % value.__qualname__  # functions and methods by name, not "<bound method ... at 0x7f...>"
    try:
        text = _repr.repr(value)
    except Exception:
        text = "<%s>" % type(value).__name__
    if re.search(r"\bat 0x[0-9a-f]{4,}", text):
        text = "<%s>" % type(value).__name__
    return text if len(text) <= 60 else text[:57] + "..."


def describe_error(exc_type, exc):
    """ "CardDeclined: insufficient funds", from the exception's message rather than its repr."""
    try:
        message = str(exc)
    except Exception:
        message = ""
    message = message if len(message) <= 80 else message[:77] + "..."
    return "%s: %s" % (exc_type.__name__, message) if message else exc_type.__name__


def new_id(nbytes):
    return os.urandom(nbytes).hex()


def now_ms():
    return round(time.time() * 1000, 3)


class Request:
    """One recording: an incoming HTTP request (--requests), or the whole run."""

    def __init__(self, kind, frame=None):
        self.kind = kind                  # "run", "wsgi" or "http.server"
        self.frame = frame                # the frame whose return ends the request
        self.root_rec = None              # set when that frame is the project's own function (a WSGI app in the project)
        self.calls, self.hops = [], []
        self.ids = itertools.count(1)
        self.t0, self.wall = time.perf_counter(), now_ms()
        self.method = self.path = self.trace = self.parent_span = None
        self.span = new_id(8)
        self.truncated = False

    def fill(self, method, path, traceparent):
        self.method, self.path = method, path
        m = TRACEPARENT.match(str(traceparent or "").strip().lower())
        if m:
            self.trace, self.parent_span = m.group(1), m.group(2)

    def trace_id(self):
        if not self.trace:
            self.trace = new_id(16)
        return self.trace

    def since(self, t):
        return round((t - self.t0) * 1000, 3)


class ThreadState:
    """Per thread: the frames being run (innermost last) and the request being recorded."""
    __slots__ = ("stack", "req")

    def __init__(self):
        self.stack, self.req = [], None


SKIP = object()  # a frame whose calls are not recorded (imports, class bodies)


class Recorder:
    def __init__(self, root, max_calls, main_file, service, requests=False, on_request=None):
        self.root = os.path.realpath(root)
        self.max_calls = max_calls
        self.main_file = os.path.realpath(main_file) if main_file else None
        self.service = service
        self.requests = requests
        self.on_request = on_request
        self.run = None if requests else Request("run")
        self._tl = threading.local()
        self._inside = {}  # file name -> is it part of the project?

    # ---- helpers ----
    def state(self):
        s = getattr(self._tl, "s", None)
        if s is None:
            s = self._tl.s = ThreadState()
        return s

    def current(self, s):
        return s.req if self.requests else self.run

    def inside(self, filename):
        hit = self._inside.get(filename)
        if hit is None:
            real = os.path.realpath(filename) if filename and not filename.startswith("<") else ""
            hit = bool(real) and real != THIS and real.startswith(self.root + os.sep) and \
                "site-packages" not in real and "dist-packages" not in real
            self._inside[filename] = hit
        return hit

    def rel(self, filename):
        return os.path.relpath(os.path.realpath(filename), self.root).replace(os.sep, "/")

    @staticmethod
    def code_line(filename, line):
        return linecache.getline(filename, line).strip()[:160] if line else ""

    @staticmethod
    def parent(s):
        """The nearest recorded frame still running in this thread: who made this call."""
        for rec in reversed(s.stack):
            if isinstance(rec, dict):
                return rec
            if rec is SKIP:
                return SKIP
            if isinstance(rec, Request):
                return None
        return None

    @staticmethod
    def entry(frame, code):
        """Is this frame the start of an HTTP request? Returns a Request, or None."""
        names = code.co_varnames[:code.co_argcount]
        if "start_response" in names and ("environ" in names or "env" in names):  # a WSGI app: app(environ, start_response)
            env = frame.f_locals.get("environ", frame.f_locals.get("env"))
            if isinstance(env, dict) and "REQUEST_METHOD" in env and "PATH_INFO" in env:
                req = Request("wsgi", frame)
                query = env.get("QUERY_STRING")
                req.fill(env.get("REQUEST_METHOD"), (env.get("PATH_INFO") or "/") + ("?" + query if query else ""), env.get("HTTP_TRACEPARENT"))
                return req
        elif code.co_name == "handle_one_request" and code.co_filename.replace("\\", "/").endswith("http/server.py"):
            return Request("http.server", frame)  # method and path are known once the handler runs (see record)
        return None

    # ---- the trace functions ----
    def tracer(self, frame, event, arg):
        """Global trace function: Python calls it for every new frame (event "call")."""
        if event != "call":
            return None
        code = frame.f_code
        s = self.state()
        if self.requests and s.req is None:
            req = self.entry(frame, code)
            if req is not None:
                s.req = req
                if not self.inside(code.co_filename):
                    s.stack.append(req)  # the server's own frame: its return ends the request
                    frame.f_trace_lines = False
                    return self.local
        if not self.inside(code.co_filename):
            return None
        req = self.current(s)
        if req is None:
            return None  # --requests: code outside a request isn't recorded
        name = code.co_name
        is_main = not self.requests and name == "<module>" and os.path.realpath(code.co_filename) == self.main_file
        parent = self.parent(s)
        # Skipped: imports running a module's top level, class bodies, and anything they call.
        # A class body, like a module, is code that isn't an optimized function (no CO_OPTIMIZED flag).
        if parent is SKIP or (name == "<module>" and not is_main) or (name != "<module>" and not code.co_flags & CO_OPTIMIZED):
            s.stack.append(SKIP)
            return self.local
        # Comprehensions, lambdas, generator expressions: transparent.
        if name.startswith("<") and not is_main:
            s.stack.append(None)
            return self.local
        if len(req.calls) >= self.max_calls:
            req.truncated = True
            return None
        rec = self.record(frame, parent, is_main, req)
        if req.frame is frame:
            req.root_rec = rec
        s.stack.append(rec)
        frame.f_trace_lines = False
        return self.local

    def record(self, frame, parent, is_main, req):
        code = frame.f_code
        caller = frame.f_back
        locs = frame.f_locals
        arg_names = code.co_varnames[:code.co_argcount + code.co_kwonlyargcount]
        args = [] if is_main else [(n, "<hidden>" if SECRET.search(n) else short(locs[n])) for n in arg_names if n not in ("self", "cls") and n in locs]
        owner = locs.get("self", locs.get("cls"))
        cls = (owner if isinstance(owner, type) else type(owner)).__name__ if owner is not None else None
        if req.kind == "http.server" and req.method is None and owner is not None and hasattr(owner, "command") and hasattr(owner, "headers"):
            headers = getattr(owner, "headers", None)
            req.fill(getattr(owner, "command", None), getattr(owner, "path", None), headers.get("traceparent") if headers is not None else None)
        qualname = getattr(code, "co_qualname", None) or (cls + "." + code.co_name if cls else code.co_name)
        rec = {
            "id": next(req.ids),
            "parent": parent["id"] if parent else None,
            "module": frame.f_globals.get("__name__", "?"),
            "cls": cls,
            "name": "<script>" if is_main else code.co_name,
            "qualname": qualname,
            "file": self.rel(code.co_filename),
            "line": code.co_firstlineno,
            "args": args,
            "start": time.perf_counter(),
        }
        if caller is not None and self.inside(caller.f_code.co_filename):
            rec["callFile"] = self.rel(caller.f_code.co_filename)
            rec["callLine"] = caller.f_lineno
            rec["callCode"] = self.code_line(caller.f_code.co_filename, caller.f_lineno)
        rec["defCode"] = self.code_line(code.co_filename, code.co_firstlineno)
        req.calls.append(rec)
        return rec

    def local(self, frame, event, arg):
        """Local trace function of a frame we follow: exceptions and the return."""
        s = self.state()
        top = s.stack[-1] if s.stack else None
        if event == "exception":
            if isinstance(top, dict):
                # Remember where it was raised; if the frame ends at this same instruction, it didn't catch it.
                top["_raised"] = (frame.f_lasti, describe_error(arg[0], arg[1]))
        elif event == "return":
            if not s.stack:
                return None
            rec = s.stack.pop()
            if isinstance(rec, Request):
                self.finish(rec, s)
            elif isinstance(rec, dict):
                rec["end"] = time.perf_counter()
                rec["returnLine"] = frame.f_lineno
                rec["returnCode"] = self.code_line(frame.f_code.co_filename, frame.f_lineno)
                raised = rec.pop("_raised", None)
                if raised and raised[0] == frame.f_lasti and arg is None:
                    rec["error"] = raised[1]
                elif rec["name"] != "<script>":
                    rec["returns"] = short(arg)
                if self.requests and s.req is not None and rec is s.req.root_rec:
                    self.finish(s.req, s)
        return self.local

    def finish(self, req, s):
        s.req = None
        if req.method is None and not req.calls:
            return  # not a request after all (a connection that sent nothing, a health probe outside the project)
        if self.on_request:
            try:
                self.on_request(req)
            except Exception:
                traceback.print_exc()

    # ---- outgoing HTTP calls (see install_http_hooks) ----
    def outgoing(self, conn, method, url):
        s = self.state()
        req = self.current(s)
        if req is None:
            return
        span = new_id(8)
        conn.putheader("traceparent", "00-%s-%s-01" % (req.trace_id(), span))
        caller = next((r for r in reversed(s.stack) if isinstance(r, dict)), None)
        f = sys._getframe(1)
        while f is not None and not self.inside(f.f_code.co_filename):  # the line of the project's code that made the call
            f = f.f_back
        port = getattr(conn, "port", None)
        hop = {"span": span, "method": method, "host": "%s%s" % (conn.host, ":%s" % port if port else ""),
               "path": url if url.startswith("/") else (re.sub(r"^[a-z]+://[^/]+", "", url) or "/"),
               "caller": caller["id"] if caller else None, "at": req.since(time.perf_counter())}
        if f is not None:
            hop.update(callFile=self.rel(f.f_code.co_filename), callLine=f.f_lineno, callCode=self.code_line(f.f_code.co_filename, f.f_lineno))
        req.hops.append(hop)
        conn._untangle = (req, hop)

    def to_doc(self, req, command, end=None):
        end = end or time.perf_counter()
        for c in req.calls:  # milliseconds since the request (or run) started; anything still open ended now
            c.pop("_raised", None)
            c["start"] = req.since(c["start"])
            c["end"] = req.since(c.get("end", end))
        return {"format": "untangle-code-trace", "version": 2, "language": "python", "python": sys.version.split()[0],
                "service": self.service, "root": self.root, "command": command,
                "trace": req.trace_id(), "span": req.span, "parentSpan": req.parent_span,
                "request": {"method": req.method, "path": req.path} if req.kind != "run" else None,
                "startedAt": req.wall, "duration": req.since(end), "truncated": req.truncated,
                "hops": req.hops, "calls": req.calls}


def install_http_hooks(rec):
    """Adds traceparent to outgoing http.client requests and records each one as a hop. HTTPS connections,
    urllib, requests and urllib3 all go through HTTPConnection.putrequest and getresponse."""
    conn_cls = http.client.HTTPConnection
    orig_put, orig_get = conn_cls.putrequest, conn_cls.getresponse

    def putrequest(self, method, url, *args, **kwargs):
        orig_put(self, method, url, *args, **kwargs)
        try:
            rec.outgoing(self, method, url)
        except Exception:
            pass  # never break the program's own request

    def getresponse(self, *args, **kwargs):
        pending = getattr(self, "_untangle", None)
        self._untangle = None
        try:
            resp = orig_get(self, *args, **kwargs)
        except BaseException as e:
            if pending:
                pending[1].update(end=pending[0].since(time.perf_counter()), error=describe_error(type(e), e))
            raise
        if pending:
            pending[1].update(end=pending[0].since(time.perf_counter()), status=resp.status)
        return resp

    conn_cls.putrequest, conn_cls.getresponse = putrequest, getresponse


def write_json(path, doc):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(doc, f, indent=1)
    os.replace(tmp, path)


def main(argv):
    p = argparse.ArgumentParser(prog="flowtrace", description="Record the calls a Python program makes.")
    p.add_argument("--out", help="where to write the recording of the whole run (JSON)")
    p.add_argument("--requests", action="store_true", help="record each incoming HTTP request separately (for servers)")
    p.add_argument("--runs", help="folder for recordings that `untangled runs` joins across services")
    p.add_argument("--service", help="this program's name in joined diagrams (default: the folder's name)")
    p.add_argument("--root", default=os.getcwd(), help="only record code inside this folder (default: current folder)")
    p.add_argument("--max-calls", type=int, default=3000, help="stop recording after this many calls (per request with --requests)")
    p.add_argument("-m", dest="module", help="run a module, like python -m")
    p.add_argument("target", nargs="?", help="the script to run")
    p.add_argument("args", nargs=argparse.REMAINDER, help="arguments for the script")
    opts = p.parse_args(argv)
    if not opts.module and not opts.target:
        p.error("give a script to run, or -m module")
    if opts.requests and not opts.runs:
        p.error("--requests needs --runs DIR")
    if not opts.requests and not opts.out:
        p.error("give --out FILE")

    if opts.module:
        args = ([opts.target] if opts.target else []) + opts.args
        main_file = None
        try:
            import importlib.util
            spec = importlib.util.find_spec(opts.module)
            main_file = spec.origin if spec else None
        except Exception:
            pass
        sys.argv = [opts.module] + args
        sys.path[0] = os.getcwd()  # as `python -m` does (otherwise it would be this tracer's folder)
        run = lambda: runpy.run_module(opts.module, run_name="__main__", alter_sys=True)
        command = ["-m", opts.module] + args
    else:
        main_file = opts.target
        sys.argv = [opts.target] + opts.args
        sys.path[0] = os.path.dirname(os.path.abspath(opts.target))  # as `python script.py` does
        run = lambda: runpy.run_path(opts.target, run_name="__main__")
        command = [opts.target] + opts.args

    service = opts.service or os.path.basename(os.path.realpath(opts.root)) or "service"
    if opts.runs:
        os.makedirs(opts.runs, exist_ok=True)
    count = [0]

    def save_request(req):
        doc = rec.to_doc(req, command)
        path = os.path.join(opts.runs, "%s-%s-%s.json" % (doc["trace"], re.sub(r"[^\w.-]+", "-", service), req.span))
        write_json(path, doc)
        count[0] += 1
        sys.stderr.write("untangled: recorded %s %s (%d calls)\n" % (req.method or "?", req.path or "", len(req.calls)))

    rec = Recorder(opts.root, opts.max_calls, main_file, service, opts.requests, save_request)
    install_http_hooks(rec)
    status, failure = 0, None
    threading.settrace(rec.tracer)
    sys.settrace(rec.tracer)
    try:
        run()
    except SystemExit as e:
        status = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    except KeyboardInterrupt:
        status = 0 if opts.requests else 130  # Ctrl+C is how a server is stopped
        if not opts.requests:
            failure = "KeyboardInterrupt"
    except BaseException as e:
        status, failure = 1, "%s: %s" % (type(e).__name__, e)
        traceback.print_exc()
    finally:
        sys.settrace(None)
        threading.settrace(None)

    if opts.requests:
        sys.stderr.write("untangled: %d request%s recorded in %s\n" % (count[0], "" if count[0] == 1 else "s", opts.runs))
        return status
    doc = rec.to_doc(rec.run, command)
    doc.update(exitCode=status, failure=failure)
    write_json(opts.out, doc)
    if opts.runs and doc["hops"]:  # a script that called services: the start of a trace other services continue
        write_json(os.path.join(opts.runs, "%s-%s-%s.json" % (doc["trace"], re.sub(r"[^\w.-]+", "-", service), rec.run.span)), doc)
    return status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
