"""Records how a Python program runs: which of your functions call which, with their arguments, return
values, exceptions and the lines of code involved. Started by `untangled run` (bin/untangle.js), which turns
the recording into a sequence diagram you can step through like a debugger (public/js/trace.js).

    python3 flowtrace.py --out run.json [--root DIR] [--max-calls N] script.py [args...]
    python3 flowtrace.py --out run.json -m package.module [args...]
    python3 flowtrace.py --requests --runs DIR [--service NAME] app.py      (a server: one recording per request)
    python3 flowtrace.py attach PID --runs DIR [--lines]                   (a program already running: Python 3.14+)
    python3 flowtrace.py detach PID

How it works: sys.settrace (and threading.settrace, for new threads) is the hook debuggers use. Python calls our
tracer for every function call; we only record functions whose file is inside --root (your project), so the
standard library and installed packages are left out. Line-by-line events are off unless --lines is given,
so the program runs at close to normal speed.

Lines (--lines). Inside your own functions, every line is recorded as a step, as a debugger would stop on it:
the line about to run, and the local variables that changed since the previous line in that call (and
self's attributes), so the debugger page (public/js/debug.js) can show each variable's value at every line.
Where an exception was raised and what each call returned are steps too. Steps are capped (--max-steps).

Requests (--requests). A request starts when an ASGI app is called (a function taking scope, receive and send,
with an http scope: FastAPI, Starlette, Django async), when a WSGI app is called (environ and start_response:
Flask, Django, Bottle, Pyramid, wsgiref; the outermost one wins) or when Python's own http.server handles
one. Everything the request calls, in that thread, goes into its own recording, written to the --runs folder
as soon as the request ends. Code outside requests (start-up, background jobs) isn't recorded.

Across services. Every recording has a trace id and a span id (the W3C traceparent format OpenTelemetry uses).
An incoming request with a `traceparent` header continues that trace. Outgoing HTTP calls made through
http.client (urllib, requests, urllib3 and most clients built on them) get a traceparent header added, and are
saved as "hops" with the call and the line of your code that made them. httpx (sync and async) is covered too.

Kafka (aiokafka, kafka-python, confluent-kafka). Sending adds a traceparent message header and records a "kafka"
hop. With --requests, each message a consumer receives becomes its own recording, from receiving it until the
consumer asks for the next one, continuing the trace that published it (install_kafka_hooks). `untangled runs` then joins the
recordings of one trace, from every service, into one diagram (stitchRecordings in public/js/trace.js).

Celery. Sending a task (delay, apply_async, send_task) adds a traceparent message header and records a "celery"
hop; with --requests, each task a worker runs is its own recording, continuing that trace, with its final state
(install_celery_hooks). Prefork workers work: the pool's processes are forked with the recorder in place.

gRPC (grpcio, sync and grpc.aio). Channels add traceparent to each call's metadata and record a "grpc" hop with
its status code; with --requests, every call a grpc server handles is its own recording (install_grpc_hooks).

asyncio (FastAPI, Starlette, any ASGI app under uvicorn). Requests are told apart with a context variable, as
each runs in its own task; who called whom comes from the frame chain, which follows awaits; a coroutine run in
its own task (asyncio.gather, create_task) is attached to the call that created it; and a request ends when its
task does. FastAPI's sync endpoints run in a thread pool that copies the context, so they are attached too.

Attaching (attach PID). Python 3.14's sys.remote_exec asks a running program to run a small script the next time
its main thread runs Python code. The script loads this file in the program and starts recording as --requests
does (start_attached): the tracer is set in every thread (threading.settrace_all_threads), so the calls they make
from then on are followed, and each request, task or message that starts afterwards is recorded. detach stops it
(stop_attached). gRPC servers and channels made before attaching aren't hooked.

What is skipped, on purpose:
  - code that runs while a module is imported, and class bodies (definitions, not behaviour)
  - comprehensions, lambdas and generator expressions: calls inside them are shown as made by the enclosing function
Only the standard library is used, so it works on any Python 3.8 or newer. The output format is described in
docs/ARCHITECTURE.md ("Recorded Python runs"). """
import argparse
import atexit
import collections
import contextvars
import dis
import functools
import http.client
import importlib
import inspect
import io
import itertools
import json
import linecache
import os
import re
import reprlib
import runpy
import struct
import sys
import threading
import time
import traceback
import types
import urllib.parse
import warnings
import zlib

THIS = os.path.realpath(__file__)
CO_OPTIMIZED = 0x0001  # set on functions, comprehensions and lambdas; not on module or class bodies
TRACEPARENT = re.compile(r"^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$")
# Names whose values must never end up in a recording (diagrams get committed and shared).
_SECRET_WORDS = re.compile(r"(^|_)(pass|passwd|password|passphrase|passcode|pwd|pw|otp|jwt|cvv|cvc|ssn|iban|credit_card|card_number|cc_number|secret|token|apikey|api_key|key_secret|authorization|auth|cookie|cookies"
                           r"|credential|credentials|private_key|privatekey|session|session_id|sessionid|signature)($|_)")


_CAMEL = re.compile(r"([a-z0-9])([A-Z])")


class _Secret:
    """search(name): is this an argument or dict key whose value must be hidden? Matches whole words in
    snake_case or camelCase ("password", "apiKey", "access_token", "Authorization"), not "author". The answer
    for each name is kept: the same keys come up in every value recorded."""
    def __init__(self):
        self.known = {}

    def search(self, name):
        hit = self.known.get(name)
        if hit is None:
            hit = bool(_SECRET_WORDS.search(_CAMEL.sub(r"\1_\2", str(name)).replace("-", "_").lower()))
            if len(self.known) < 20000 and isinstance(name, str):
                self.known[name] = hit
        return hit


SECRET = _Secret()

# A value seen under a secret name (a login's "password", a token's argument) is hidden wherever else it turns up, as args,
# v or key: whole, as soon as it's known (repr_str); in anything of the same request, once that's done (json_text).
KNOWN = {}  # the last 3,000 of them


def noted(value):
    """What to show for the value of a secret name, which is remembered. Not a plain word: hiding it would take others with it."""
    if isinstance(value, (bytes, bytearray)) and len(value) <= 4096:
        try:
            value = bytes(value).decode()
        except UnicodeDecodeError:
            return "<hidden>"
    if isinstance(value, str) and 6 <= len(value) <= 4096 and (len(value) >= 16 or not value.isalpha()) and not value.startswith(("<hidden>", "http:", "https:")):
        value = str(value)
        if value not in KNOWN:
            if len(KNOWN) >= 3000:
                KNOWN.pop(next(iter(KNOWN)), None)
            KNOWN[value] = True
        req = CURRENT.get()
        if req is not None and len(req.secrets) < 40:
            req.secrets.add(value)
    return "<hidden>"

# A payment card's number, whatever it's called: 15 or 16 digits, perhaps in groups, whose check digit is right.
_CARD = re.compile(r"(?<![\w.])[3-6]\d{3}([ -]?)(?:\d{4}\1\d{4}\1\d{4}|\d{6}\1\d{5})(?![\w.])")


def hide_cards(text):
    def card(m):
        digits = [int(c) for c in m.group(0) if c.isdigit()]
        total = sum(d if i % 2 == 0 else (2 * d - 9 if d > 4 else 2 * d) for i, d in enumerate(reversed(digits)))
        return "<hidden>" if total % 10 == 0 else m.group(0)
    return _CARD.sub(card, text)


_DICTS = (dict,)
_SEQS = (list, tuple, set, frozenset, collections.deque)


def _fingerprint(x, budget=48):
    """What the text of x is made of, as identities: the same fingerprint means the same text. It follows the
    text: the insides of containers 3 levels down (maxlevel), 10 items of each list, dict or set and their
    lengths (maxlist, maxdict), an object's attributes (its __dict__), in the order the text shows them, and
    stops after budget values, about what the 300 characters of a variable's text show. A value that can't change (str, int...) by its identity. None when x can't be looked
    into (no __dict__, or a large one): its text is made each time. Inside one, such an object counts by
    identity alone; a change to its insides goes unseen."""
    out = []
    stack = [(x, 1)]
    while stack and budget > 0:
        v, level = stack.pop()
        t = type(v)
        if t in _IMMUTABLE:
            out.append(id(v))
            continue
        if t is list or t is tuple:
            out += (id(v), len(v))
            if level > 3:  # as reprlib with maxlevel 3: what a container 3 down holds still shows
                continue
            inside = v[:10]
        elif t is dict or (t not in _SEQS and isinstance(v, _DICTS)):
            out += (id(v), len(v))
            if level > 3:
                continue
            out.extend(map(id, itertools.islice(v, 10)))
            inside = list(itertools.islice(v.values(), 10))
        elif t in _SEQS or isinstance(v, _SEQS):
            out += (id(v), len(v))
            if level > 3:
                continue
            inside = list(itertools.islice(v, 10))
        else:
            look = _LOOK.get(t)
            if look is None:
                look = _look_into(t)
            if look == 0:  # shown as "<Vault>", whatever is in it
                out.append(id(v))
                continue
            d = None
            if t.__dictoffset__:  # (checked first: an exception for each object without one would cost more)
                try:
                    d = object.__getattribute__(v, "__dict__")
                except Exception:
                    d = None
            if type(d) is not dict or len(d) > 40:
                if level == 1:
                    return None
                out.append(id(v))
                continue
            out += (id(t), id(v), len(d))
            if level > 3:
                continue
            inside = list(itertools.islice(d.values(), 20))
            if look == 1:  # a library's: its own attributes, and how much is in those
                out.extend([id(i) if type(i) not in _SIZED else (id(i), len(i)) for i in inside])
                budget -= 4
                continue
        # the values themselves in one go, in C; then what can change inside those, in the order the text shows them
        out.extend(map(id, inside))
        budget -= len(inside) + 1
        level += 1
        stack.extend([(item, level) for item in reversed(inside) if type(item) not in _IMMUTABLE])
    return tuple(out)


_LOOK = {}  # type -> how far _fingerprint looks into it
_SIZED = frozenset((list, dict, set, collections.deque))
_LIBRARY = re.compile(r"[\\/](site-packages|dist-packages|lib[\\/]python\d[\d.]*|Lib)[\\/]")


def _look_into(t):
    """0: its text doesn't depend on what's in it (object's own repr); 1: a class of a library; 2: one of yours."""
    look = 2
    try:
        if t.__repr__ is object.__repr__:
            look = 0
        elif t.__module__ == "builtins" or _LIBRARY.search(getattr(sys.modules.get(t.__module__), "__file__", None) or ""):
            look = 1
    except Exception:
        pass
    if len(_LOOK) < 20000:
        _LOOK[t] = look
    return look


_QUICK = {}  # type -> how its standard repr is made ("pydantic", "dataclass"), or False: see _quick_fields


def _quick_fields(x):
    """The (name, value) pairs a pydantic model's or a dataclass's own repr would show, when the class keeps that
    repr, so SafeRepr can write the start of it without the whole repr (which it cuts to a few dozen characters
    anyway); None otherwise (its own __repr__, computed or extra fields)."""
    cls = type(x)
    kind = _QUICK.get(cls)
    if kind is None:
        kind = False
        try:
            base = next((b for b in cls.__mro__ if b.__name__ == "BaseModel" and b.__module__.startswith("pydantic")), None)
            if base is not None and cls.__repr__ is base.__repr__ and isinstance(getattr(cls, "__pydantic_fields__", None), dict) \
                    and not getattr(cls, "__pydantic_computed_fields__", None):
                kind = "pydantic"
            elif getattr(getattr(cls, "__dataclass_params__", None), "repr", False) and hasattr(cls.__repr__, "__wrapped__"):
                kind = "dataclass"  # the generated __repr__ (wrapped by reprlib.recursive_repr), not one the class defines
        except Exception:
            pass
        if len(_QUICK) < 5000:
            _QUICK[cls] = kind
    try:
        if kind == "pydantic":
            if getattr(x, "__pydantic_extra__", None):
                return None
            info = cls.__pydantic_fields__
            return cls.__name__, [(k, v) for k, v in object.__getattribute__(x, "__dict__").items() if k not in info or info[k].repr]
        if kind == "dataclass":
            return cls.__qualname__, [(f.name, getattr(x, f.name)) for f in sys.modules["dataclasses"].fields(x) if f.repr]
    except Exception:
        pass
    return None


class Brake:
    """A recorder must not bring the program down. While recording has taken more than SHARE of the last second or so and
    other requests are being answered, those that start are recorded without their lines (Request.light); one that has
    cost BUDGET ms keeps its steps, without more variables. UNTANGLE_BUDGET_MS=0: no brake."""
    SHARE = 0.35

    def __init__(self, budget):
        self.budget = budget or float("inf")
        self.at = self.cost = self.last = 0.0

    def spent(self, req, seconds, now):
        ms = seconds * 1000
        if req is not None:
            req.cost += ms
        if now - self.at > 1:
            self.last = self.cost / 1000 / (now - self.at) if now - self.at < 2 else 0.0
            self.at, self.cost = now, 0.0
        self.cost += ms

    def on(self):
        age = time.perf_counter() - self.at
        return self.budget != float("inf") and age < 2 and (self.last > self.SHARE or (self.cost > 150 and self.cost / 1000 / max(age, 0.4) > self.SHARE))


_IMMUTABLE = frozenset((str, int, float, bool, bytes, type(None), complex))
_BY_VALUE = frozenset((str, int, bool, bytes, type(None)))  # equal values have the same text (not float: -0.0 == 0.0)


class SafeRepr(reprlib.Repr):
    """reprlib with dict values under secret-looking keys hidden, the same in text that holds JSON or a form
    ('{"token": "..."}', "password=..."), and WSGI environ dicts (which hold the server's environment variables)
    never shown. The text of an object whose insides haven't changed (_fingerprint), and of a long string, is
    remembered: the debugger takes every variable at every line, and a loop filling a list of pydantic models
    would otherwise repr each model again at each line. memo holds the objects (so their ids aren't reused); the
    recorder empties it when a request ends."""

    def __init__(self):
        super().__init__()
        self.memo = {}  # id(x) -> (x, fingerprint, text)

    def _remembered(self, x, fp):
        hit = self.memo.get(id(x))
        return hit[2] if hit is not None and hit[0] is x and hit[1] == fp else None

    def _remember(self, x, fp, text):
        if len(self.memo) >= 4000:
            self.memo.clear()
        self.memo[id(x)] = (x, fp, text)
        return text

    def repr_str(self, x, level):
        if KNOWN and 6 <= len(x) <= 4096 and x in KNOWN:
            return "'<hidden>'"
        if (":" in x and '"' in x) or "=" in x:
            if len(x) > 60:
                hit = self._remembered(x, None)
                if hit is not None:
                    return hit
                return self._remember(x, None, super().repr_str(hide_in_text(x[:5000]), level))
            x = hide_in_text(x)
        shown = super().repr_str(x, level)
        return hide_cards(shown) if len(shown) > 16 else shown

    def repr_bytes(self, x, level):
        """bytes holding JSON or a form (a body, a message part) get the same treatment as text."""
        if (b":" in x and b'"' in x) or b"=" in x:
            try:
                x = type(x)(hide_in_text(bytes(x[:5000]).decode("utf-8")).encode("utf-8"))
            except (UnicodeDecodeError, TypeError, ValueError):
                pass
        return self._cut(repr(x))

    repr_bytearray = repr_bytes

    def repr_instance(self, x, level):
        """Any other object: its repr, with name=value pairs under secret-looking names hidden (dataclasses,
        pydantic and Strawberry types: "User(name='bob', password='<hidden>')"), before it is cut short."""
        look = _LOOK.get(type(x))
        if (look if look is not None else _look_into(type(x))) == 0:
            return "<%s>" % type(x).__name__
        fp = _fingerprint(x)
        if fp is not None:
            fp = (level, fp)  # deeper inside a value, fewer of its own insides are shown
            hit = self._remembered(x, fp)
            if hit is not None:
                return hit
        quick = _quick_fields(x)
        if quick is not None:  # a pydantic model or dataclass: as its repr would start, without the rest of it
            name, pairs = quick
            parts, size = [], len(name)
            for k, v in pairs:
                parts.append("%s=%s" % (k, "'%s'" % noted(v) if SECRET.search(k) else self.repr1(v, level - 1)))
                size += len(parts[-1]) + 2
                if size > self.maxother * 3 and len(parts) < len(pairs):
                    parts.append("...")
                    break
            s = self._cut("%s(%s)" % (name, ", ".join(parts)))
            return self._remember(x, fp, s) if fp is not None else s
        try:
            if hasattr(x, "MergeFrom"):  # protobuf: a message can hold thousands of others
                if hasattr(x, "ListFields"):
                    left = [self.maxother * 4]
                    s = repr(trimmed(x, left, hide=True))
                    return s[:self.maxother - 3] + "..." if left[0] <= 0 else self._cut(s)
                return self.repr_dict(x, level) if hasattr(x, "items") else self._repr_iterable(x, level, "[", "]", self.maxlist)
            s = repr(x)
        except Exception:
            return "<%s>" % type(x).__name__
        if "=" in s:
            s = _KW_PAIR.sub(lambda m: m.group(1) + m.group(2) + "'<hidden>'" if SECRET.search(m.group(1)) else m.group(0), s[:5000])
        s = self._cut(s)
        return self._remember(x, fp, s) if fp is not None else s

    def _cut(self, s):
        if len(s) > self.maxother:
            i = max(0, (self.maxother - 3) // 2)
            j = max(0, self.maxother - 3 - i)
            s = s[:i] + "..." + s[len(s) - j:]
        return s

    # Containers as reprlib shows them, but no further than the text is kept (enough): what comes after is cut anyway, and
    # a page's data can be a thousand times that
    enough = 320

    def repr_dict(self, obj, level):
        if "REQUEST_METHOD" in obj and "wsgi.version" in obj:
            return "<WSGI request>"
        n = len(obj)
        if n == 0 or level <= 0:
            return "{}" if n == 0 else "{...}"
        keys = list(itertools.islice(obj, self.maxdict + 1))
        try:
            keys.sort()
        except Exception:
            pass
        parts, size = [], 0
        for k in keys[:self.maxdict]:
            v = obj[k]
            shown = "'%s'" % noted(v) if isinstance(k, str) and SECRET.search(k) else self.repr1(v, level - 1)
            parts.append("%s: %s" % (self.repr1(k, level - 1), shown))
            size += len(parts[-1]) + 2
            if size > self.enough:
                break
        if n > self.maxdict:
            parts.append("...")
        return "{%s}" % ", ".join(parts)

    def _repr_iterable(self, x, level, left, right, maxiter, trail=""):
        n = len(x)
        if level <= 0 and n:
            return left + "..." + right
        parts, size = [], 0
        for v in itertools.islice(x, maxiter):
            parts.append(self.repr1(v, level - 1))
            size += len(parts[-1]) + 2
            if size > self.enough:
                break
        if n > maxiter:
            parts.append("...")
        return left + ", ".join(parts) + (trail if n == 1 and trail else "") + right


_repr = SafeRepr()
_repr.maxstring, _repr.maxother, _repr.maxlist, _repr.maxdict, _repr.maxlevel, _repr.enough = 40, 40, 4, 4, 2, 70
_var_repr = SafeRepr()  # variables in the debugger: a bit more of each value than in a diagram's arguments
_var_repr.maxstring, _var_repr.maxother, _var_repr.maxlist, _var_repr.maxdict, _var_repr.maxlevel = 120, 80, 10, 10, 3
MISSING = object()


# "at 0x7f..." of a default repr; on Windows the address is upper case and 16 digits, long enough for reprlib to cut
# the middle out ("<__main__.Inventor...0x0000029C7DB739B0>")
DEFAULT_REPR = re.compile(r"(\bat |\.\.\.)0x[0-9a-fA-F]{4,}")


def short(value):
    """A short, safe repr: objects with a broken __repr__ don't stop the recording, and the default
    "<module.Thing object at 0x7f...>" becomes just "<Thing>"."""
    if callable(value) and not isinstance(value, type) and getattr(value, "__qualname__", None):
        return "<%s>" % value.__qualname__  # functions and methods by name, not "<bound method ... at 0x7f...>"
    try:
        text = _repr.repr(value)
    except Exception:
        text = "<%s>" % type(value).__name__
    if DEFAULT_REPR.search(text):
        text = "<%s>" % type(value).__name__
    return text if len(text) <= 60 else text[:57] + "..."


def var_text(value):
    """A variable's value for the debugger: like short(), longer."""
    if callable(value) and not isinstance(value, type) and getattr(value, "__qualname__", None):
        return "<%s>" % value.__qualname__
    try:
        text = _var_repr.repr(value)
    except Exception:
        text = "<%s>" % type(value).__name__
    if DEFAULT_REPR.search(text):
        text = "<%s>" % type(value).__name__
    return text if len(text) <= 300 else text[:297] + "..."


def describe_error(exc_type, exc):
    """ "CardDeclined: insufficient funds", from the exception's message rather than its repr."""
    try:
        code, details = getattr(exc, "code", None), getattr(exc, "details", None)
        if callable(code) and callable(details) and type(exc).__name__.endswith("RpcError"):  # grpc: its status
            code = code()
            message = "%s %s" % (getattr(code, "name", code), details() or "")
        else:
            message = str(exc)
    except Exception:
        message = ""
    message = " ".join(message.split())
    if len(message) > 5:
        message = hide_in_text(message[:2000])
    message = message if len(message) <= 80 else message[:77] + "..."
    return "%s: %s" % (exc_type.__name__, message) if message else exc_type.__name__


def new_id(nbytes):
    return os.urandom(nbytes).hex()


def now_ms():
    return round(time.time() * 1000, 3)


def _int_env(name, default):
    try:
        return max(0, int(os.environ.get(name, "").strip() or default))
    except ValueError:
        return default


# --lines: how many times a line's variables are taken in one request (in one call, or across calls of a function
# called in a loop). Later runs are steps without them: taking them costs about ten times the step, and a permission
# check looping over grants runs thousands of lines. 0: always.
VARS_PER_LINE = _int_env("UNTANGLE_VARS_PER_LINE", 50)
BRAKE = Brake(_int_env("UNTANGLE_BUDGET_MS", 150))
MAX_FN_LINES = 400  # --lines: of each function that ran, the source kept in the recording (the file may not be where it is viewed)


class Request:
    """One recording: an incoming HTTP request (--requests), or the whole run."""

    def __init__(self, kind, frame=None):
        self.kind = kind                  # "run", "wsgi", "http.server", "asgi", "kafka", "grpc", "celery", a task queue's or broker's
                                          # name ("rq", "rabbitmq"...), "job" (APScheduler) or "call" (an --entry function)
        self.frame = frame                # the entry frame: a request ends when it returns (or, for asgi, when its task ends)
        self.root_rec = None              # set when that frame is the project's own function (an app in the project)
        self.calls, self.hops, self.frames = [], [], []
        self.ids = itertools.count(1)
        self.t0, self.wall = time.perf_counter(), now_ms()
        self.method = self.path = self.trace = self.parent_span = None
        self.span = new_id(8)
        self.truncated = self.done = False
        self.messaging = None             # Kafka: {system, topic, partition, offset, key, group, count}; Celery: {system, task, id, queue, retries}
        self.status = self.error = None   # gRPC: its status code ("OK", "NOT_FOUND"...); Celery: the task's state; and what failed
        self.sql_count, self.sql_skipped = 0, 0  # SQL queries recorded as hops, and those past MAX_SQL
        self.steps = []                   # --lines: {c: call id, l: line, v?: changed variables, x?: raised, r?/p?: returned or paused}
        self.sources = {}                 # --lines: file -> {line: its text}: each function that ran, whole (see Recorder.fn_lines)
        self.fns = {}                     # --lines: id(code) -> code, for the functions whose source is in sources already
        self.hits = {}                    # --lines: id(code) -> {line: times it ran} (Recorder.vars_per_line; the code is in fns)
        self.var_memo = {}                # --lines: (id(code), variable) -> (fingerprint, text) (Recorder.variables)
        self.steps_truncated = False
        self.bodies = None                # asgi: [request body tap, response body tap]
        self.headers = None               # asgi: [request headers, response headers], as [[name, value], ...]
        self.streaming = False            # wsgi: the app returned, the server is still sending the body it streams
        self.parts, self.first_part = 0, None  # response body parts sent (asgi, streamed wsgi), and when the first went
        self.disconnected = False         # asgi: the client went away before the response was finished
        self.response_done = False        # asgi: the last part of the response was sent (more_body false)
        self.ws = None                    # a WebSocket connection: its messages [{d: "in" | "out", t: ms, m: text}]
        self.ws_count = 0                 # all its messages, kept or not
        self.close = None                 # how it closed: {code, by: "client" | "server", reason?}
        self.protocol = None              # its subprotocol, as accepted ("graphql-transport-ws")
        self.sse = None                   # asgi: answered with server-sent events: {events: [{t, m}], eventCount}
        self.c_stream = None              # wsgi under a server in C (uWSGI): what c_stream_frame has seen of the body
        self.job = None                   # a scheduled job's run (APScheduler): {id, trigger, scheduled, result}
        self.scope = self.environ = None  # asgi's scope, wsgi's environ: where a framework leaves the route it matched
        self.cost, self.light, self.counted = 0.0, False, False  # ms spent recording it; see Brake
        self.secrets = set()              # values seen under secret names: see noted
        self.route = self.view = None     # that route, when it was seen on the way (see note_route); Django's view: (name, module)
        self.web_request = None           # Django's request object

    def ws_message(self, direction, msg):
        """A WebSocket message received (websocket.receive) or sent (websocket.send)."""
        self.ws_count += 1
        if not BODIES or len(self.ws) >= MAX_WS_MESSAGES:
            return
        text, data = msg.get("text"), msg.get("bytes")
        if text is None and data is None:
            return
        self.ws.append({"d": direction, "t": self.since(time.perf_counter()), "m": ws_text(text if text is not None else data)})

    def sent_part(self, data):
        if data:
            self.parts += 1
            if self.first_part is None:
                self.first_part = time.perf_counter() - self.t0

    def fill(self, method, path, traceparent):
        self.method, self.path = method, hide_query(path) if isinstance(path, str) and "?" in path else path
        m = TRACEPARENT.match(str(traceparent or "").strip().lower())
        if m:
            self.trace, self.parent_span = m.group(1), m.group(2)

    def trace_id(self):
        if not self.trace:
            self.trace = new_id(16)
        return self.trace

    def since(self, t):
        return round((t - self.t0) * 1000, 3)


NO_RESULT = object()  # a task that ended without a result to show (task_ended)
# Set while a call already recorded as a hop of its own runs (an SQS API call, whose HTTP request isn't drawn too).
UNDER_HOP = contextvars.ContextVar("untangle_under_hop", default=False)

# The request being recorded. A context variable, not a thread-local: under asyncio many requests share one
# thread, each in its own task with its own context, and Starlette copies the context into the thread pool
# that runs FastAPI's sync endpoints. New threads start with an empty context.
CURRENT = contextvars.ContextVar("untangle_request", default=None)
# The recorded call running right now, as (request, record). asyncio.gather and create_task copy the context
# when they create a task, so a coroutine run in a new task can still find the call that started it.
RUNNING = contextvars.ContextVar("untangle_running", default=None)
SKIP = object()         # a frame whose calls are not recorded (imports, class bodies)
TRANSPARENT = object()  # comprehensions, lambdas, generator expressions: their calls belong to the enclosing function
OUTSIDE = object()      # a project coroutine or generator that started outside any request (a consumer loop, a
                        # lifespan handler): its later resumes aren't new calls of whatever request is current then
GEN = 0x20 | 0x80 | 0x100 | 0x200  # CO_GENERATOR, CO_COROUTINE, CO_ITERABLE_COROUTINE, CO_ASYNC_GENERATOR
AWAIT_MACHINERY = (StopIteration, StopAsyncIteration, GeneratorExit)  # raised by Python itself at every await
RETURNS = {dis.opmap[n] for n in ("RETURN_VALUE", "RETURN_CONST") if n in dis.opmap}
PAUSES = {dis.opmap[n] for n in ("YIELD_VALUE", "RESUME") if n in dis.opmap}  # 3.13 reports a pause at the RESUME after the yield


def exits_by_exception(frame, raised, arg):
    """At a "return" event (arg None either way): did the frame end by an exception it raised or let through,
    rather than return None? It did if it stopped anywhere but a RETURN instruction (and isn't a generator or
    coroutine pausing). Where it stopped isn't always where the exception was seen: one raised inside a
    comprehension (inlined since 3.12) leaves through the comprehension's cleanup code, which re-raises it."""
    if not raised or arg is not None:
        return False
    try:
        op = frame.f_code.co_code[frame.f_lasti]
    except Exception:
        return raised[0] == frame.f_lasti
    if op in RETURNS:
        return False
    return not (frame.f_code.co_flags & GEN and op in PAUSES)


def frame_finished(frame, m):
    """At a "return" event of a generator or coroutine: is it done (returned, or raised), rather than pausing at a
    yield or an await? A pause stops at YIELD_VALUE (or, on 3.13, the RESUME after it); a return at RETURN_*."""
    try:
        if frame.f_code.co_code[frame.f_lasti] in RETURNS:
            return True
    except Exception:
        return True
    return bool(m.get("error"))


TEMPLATE_FILE = re.compile(r"\.(html?|xhtml|xml|txt|jinja2?|j2|tpl|tmpl|mako|md|svg|css|js|json|ya?ml|sql)$", re.I)


class Recorder:
    """Who called whom comes from the live frame chain (frame.f_back), not a stack per thread: when coroutine A
    awaits B, B's frame points back to A's while it runs. self.frames maps every frame being followed to its
    record (or SKIP, TRANSPARENT, or the Request whose entry it is). Generators and coroutines pause and resume:
    a resume calls the tracer again with the same frame, so it is recognised instead of counted as a new call,
    and their result is whatever the last "return" event said by the time the request ends."""

    def __init__(self, root, max_calls, main_file, service, requests=False, on_request=None, lines=False, max_steps=20000):
        # The recorder's own frames, and what it calls while a function of yours is entered, are on the same stack: without
        # this, code that recurses to within a few calls of the limit would fail only when it's recorded
        sys.setrecursionlimit(sys.getrecursionlimit() + 100)
        self.root = os.path.realpath(root)
        self._packages, self._alias = None, {}  # your packages installed into site-packages: see installed_copy
        self._rel = {}  # filename -> its path relative to root, as recordings name it
        self._root_case = os.path.normcase(os.path.join(self.root, ""))  # normcase: C: and c: are the same folder on Windows
        self.max_calls = max_calls
        self.lines = lines
        self.max_steps = max_steps
        self.vars_per_line = VARS_PER_LINE  # with --lines: take a line's variables this many times a request (0: always)
        self.fn_cache = {}  # id(code) -> (code, its lines [(line, text)]): the debugger shows the whole function even without the file
        # id(code) of the ASGI servers' receive and send -> (that code, "receive" or "send"); WSGI's start_response and write.
        # By id: hashing a code object hashes its bytecode and constants every time, and this is looked up on every call.
        self.asgi_codes = {}
        # id(code) -> code of library code (outside root) that is never the start of a request nor one of the codes
        # above: Python calls the trace function for each of its calls, and it can return at once. The code is kept,
        # so its id isn't reused for code of yours compiled later.
        self.lib_codes = {}
        self.wsgi_writers = {}  # id(the object a WSGI server's write belongs to) -> (that object, its request)
        self.c_streams = {}     # thread id -> the WSGI request whose streamed body a server in C (uWSGI) is sending
        self.main_file = os.path.realpath(main_file) if main_file else None
        self.service = service
        self.requests = requests
        self.on_request = on_request
        self.run = None if requests else Request("run")
        self.frames = {}
        self.open_messages = set()  # Kafka message recordings still being processed (finished at exit)
        self.stopped = False        # set at exit: threads still running (grpc's, a server's) must stop calling in
        self.detached = False       # untangled attach, then detach: requests still open aren't saved
        self.active = 0    # requests being recorded
        self._inside = {}  # file name -> is it part of the project?
        self._templates = {}  # a template's file -> is it the project's
        self.entries = None  # --entry: a function's qualified name -> the modules it's wanted in (None: any)

    # ---- helpers ----
    def set_entries(self, names):
        """--entry module:function (or module:Class.method), or the qualified name alone (any module)."""
        for name in names or ():
            module, sep, qual = str(name).strip().rpartition(":")
            if qual:
                self.entries = self.entries or {}
                self.entries.setdefault(qual, set()).add(module if sep and module else None)

    def entry_call(self, frame, code):
        """A call of an --entry function outside any request: a recording of its own, ended when it returns."""
        qual = getattr(code, "co_qualname", None) or code.co_name
        modules = self.entries.get(qual)
        if modules is None:
            return None
        module = module_name(frame)
        if module in ("__main__", "__mp_main__"):  # the script itself (in a spawned child too): named after its file (jobs.py: jobs)
            module = os.path.splitext(os.path.basename(code.co_filename))[0] or module
        if None not in modules and module not in modules:
            return None
        req = Request("call", frame)
        req.fill("CALL", "%s:%s" % (module, qual), None)
        return req

    def current(self):
        if self.stopped:
            return None  # after exit, or detached: the hooks that stay installed do nothing
        return CURRENT.get() if self.requests else self.run

    def inside(self, filename):
        hit = self._inside.get(filename)
        if hit is None:
            real = os.path.realpath(filename) if filename and not filename.startswith("<") else ""
            hit = bool(real) and real != THIS and os.path.normcase(real).startswith(self._root_case) and \
                "site-packages" not in real and "dist-packages" not in real and os.path.isfile(real) and not TEMPLATE_FILE.search(real)
            # (a file that isn't there: code compiled under a made-up name, such as Sanic's TouchUp naming it after the method;
            # a template's: Jinja compiles it under its own name, but the lines aren't the template's, see template_line)
            if not hit and real and ("site-packages" in real or "dist-packages" in real):
                hit = self.installed_copy(real)
            self._inside[filename] = hit
        return hit

    def installed_copy(self, real):
        """Your own package installed into site-packages (pip install ., uv sync --no-editable in a Docker image) is
        recorded when its source is also in the project: the file there is the one shown."""
        if self._packages is None:
            self._packages = self.find_packages()
        parts = real.replace(os.sep, "/").split("-packages/", 1)[1].split("/")
        src = self._packages.get(parts[0])
        if not src or len(parts) < 2:
            return False
        mine = os.path.join(src, *parts[1:])
        if not os.path.isfile(mine):
            return False
        self._alias[real] = mine
        return True

    def find_packages(self):
        """The top-level packages in the project: {name: folder} (a folder with __init__.py whose parent has none)."""
        found, seen = {}, 0
        skip = {"node_modules", "site-packages", "dist-packages", "__pycache__", "build", "dist"}
        for here, dirs, files in os.walk(self.root):
            depth = here[len(self.root):].count(os.sep)
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in skip and not d.endswith((".egg-info", ".dist-info"))
                       and d not in ("venv", "env") and depth < 5]
            seen += 1
            if seen > 5000:
                break
            if "__init__.py" in files and here != self.root and not os.path.isfile(os.path.join(os.path.dirname(here), "__init__.py")):
                found.setdefault(os.path.basename(here), here)
                dirs[:] = []  # its subpackages come with it
        return found

    def rel(self, filename):
        hit = self._rel.get(filename)
        if hit is None:
            real = os.path.realpath(filename)
            hit = self._rel[filename] = os.path.relpath(self._alias.get(real, real), self.root).replace(os.sep, "/")
        return hit

    @staticmethod
    def code_line(filename, line):
        return linecache.getline(filename, line).strip()[:160] if line else ""

    def template_line(self, f):
        """(file, line) in a template of the project, if this frame is rendering that: Jinja's compiled code, or a
        node of Django's. A query a template makes ({{ book.author.name }}) is made there, not where render() is."""
        try:
            jinja = f.f_globals.get("__jinja_template__")
            if jinja is not None:
                name, line = jinja.filename, jinja.get_corresponding_lineno(f.f_lineno)
            elif f.f_code.co_name == "render_annotated" and f.f_code.co_filename.replace("\\", "/").endswith("django/template/base.py"):
                node = f.f_locals["self"]
                name, line = node.origin.name, node.token.lineno
            else:
                return None
            hit = self._templates.get(name)
            if hit is None:
                real = os.path.realpath(name)
                hit = self._templates[name] = os.path.normcase(real).startswith(self._root_case) and "site-packages" not in real and os.path.isfile(real)
            return (name, line) if hit and line else None
        except Exception:
            return None

    def site(self, f):
        """The nearest line of yours from this frame up: (file, line) in your code, or in a template it's rendering."""
        while f is not None:
            if self.inside(f.f_code.co_filename):
                return f.f_code.co_filename, f.f_lineno
            at = self.template_line(f)
            if at is not None:
                return at
            f = f.f_back
        return None

    def parent(self, frame):
        """The nearest followed frame up the chain: the call that made this one (None at a request's edge)."""
        f, n = frame, 0
        while f is not None and n < 300:
            m = self.frames.get(f)
            if m is not None and m is not TRANSPARENT:
                if isinstance(m, dict):
                    return m
                return SKIP if m is SKIP else None  # a Request: the edge of the request
            f, n = f.f_back, n + 1
        return None

    def follow(self, frame, marker, req):
        self.frames[frame] = marker
        if req is not None and frame.f_code.co_flags & GEN:
            req.frames.append(frame)  # paused generators and coroutines, let go of when the request ends (others: on return)
        frame.f_trace_lines = self.lines and isinstance(marker, dict)
        return self.local

    @staticmethod
    def could_be_entry(code):
        """Could a call of this code start a request (entry)? Decided from the code alone, as entry first does."""
        names = code.co_varnames[:code.co_argcount]
        return ("scope" in names and "receive" in names and "send" in names) or \
            ("start_response" in names and ("environ" in names or "env" in names)) or code.co_name == "handle_one_request"

    @staticmethod
    def entry(frame, code):
        """Is this frame the start of an HTTP request? Returns a Request, or None."""
        names = code.co_varnames[:code.co_argcount]
        if "scope" in names and "receive" in names and "send" in names:  # an ASGI app: FastAPI, Starlette, Django async...
            scope = frame.f_locals.get("scope")
            if isinstance(scope, dict) and scope.get("type") in ("http", "websocket"):
                req = Request("asgi", frame)
                if scope.get("type") == "websocket":
                    req.ws = []
                headers = {}
                for pair in scope.get("headers") or []:
                    try:
                        headers[bytes(pair[0]).decode("latin-1").lower()] = bytes(pair[1]).decode("latin-1")
                    except Exception:
                        pass
                query = scope.get("query_string") or b""
                req.fill("WS" if req.ws is not None else scope.get("method"), (scope.get("path") or "/") + ("?" + query.decode("latin-1") if query else ""), headers.get("traceparent"))
                return req
        elif "start_response" in names and ("environ" in names or "env" in names):  # a WSGI app: app(environ, start_response)
            env = frame.f_locals.get("environ", frame.f_locals.get("env"))
            if isinstance(env, dict) and "REQUEST_METHOD" in env and "PATH_INFO" in env:
                req = Request("wsgi", frame)
                query = env.get("QUERY_STRING")
                req.fill(env.get("REQUEST_METHOD"), (env.get("PATH_INFO") or "/") + ("?" + query if query else ""), env.get("HTTP_TRACEPARENT"))
                return req
        elif code.co_name == "handle_one_request" and code.co_filename.replace("\\", "/").endswith("http/server.py"):
            return Request("http.server", frame)  # method and path are known once the handler runs (see record)
        return None

    def watch_task(self, req):
        """An ASGI request ends when the asyncio task running it does (uvicorn runs each request in its own task)."""
        try:
            import asyncio
            task = asyncio.current_task()
        except Exception:
            task = None
        if task is not None:
            task.add_done_callback(lambda _t: self.finish(req))

    def watch_asgi(self, frame, req):
        """Notes the code of the receive and send the server passed in, so their calls can be seen (asgi_message)."""
        try:
            loc = frame.f_locals
            req.scope = loc.get("scope")
            headers = {}
            for pair in (loc.get("scope") or {}).get("headers") or []:
                headers[bytes(pair[0]).decode("latin-1").lower()] = bytes(pair[1]).decode("latin-1")
            if HEADERS:
                req.headers = [header_pairs((loc.get("scope") or {}).get("headers") or []), None]
            if BODIES:
                req.bodies = [BodyTap(headers.get("content-type", ""), headers.get("content-encoding")), None]
            for name in ("receive", "send"):
                fn = loc.get(name)
                code = getattr(getattr(fn, "__func__", fn), "__code__", None)
                if code is None and fn is not None:
                    # not Python code (granian's send is in Rust, daphne's a functools.partial): the app gets a
                    # wrapper in Python instead, whose calls are seen like any server's
                    wrapper = asgi_wrapper(name, fn)
                    set_local(frame, name, wrapper)
                    code = wrapper.__code__
                if code is not None:
                    self.asgi_codes.setdefault(id(code), (code, name))
                    self.lib_codes.pop(id(code), None)
        except Exception:
            pass

    def watch_wsgi(self, frame, req):
        """A WSGI request: its headers from the environ, its body through a copy of wsgi.input, and the code of
        start_response, whose call gives the response's status and headers (wsgi_started)."""
        try:
            loc = frame.f_locals
            env = req.environ = loc.get("environ", loc.get("env"))
            pairs = [("Content-Type", env["CONTENT_TYPE"])] if env.get("CONTENT_TYPE") else []
            pairs += [("Content-Length", env["CONTENT_LENGTH"])] if env.get("CONTENT_LENGTH") else []
            pairs += [(k[5:].replace("_", "-").title(), v) for k, v in env.items() if k.startswith("HTTP_") and isinstance(v, str)]
            if HEADERS:
                req.headers = [header_pairs(pairs), None]
            if BODIES:
                req.bodies = [BodyTap(env.get("CONTENT_TYPE", ""), env.get("HTTP_CONTENT_ENCODING")), None]
                if env.get("wsgi.input") is not None and not isinstance(env["wsgi.input"], TeeReader):
                    env["wsgi.input"] = TeeReader(env["wsgi.input"], req.bodies[0])
            fn = loc.get("start_response")
            code = getattr(getattr(fn, "__func__", fn), "__code__", None)
            if code is not None:
                self.asgi_codes.setdefault(id(code), (code, "start_response"))
                self.lib_codes.pop(id(code), None)
            elif code is None and callable(fn) and not getattr(fn, "_untangle_wrapped", False):
                set_local(frame, "start_response", self.c_start_response(req, fn))  # a server in C (uWSGI): nothing to trace
        except Exception:
            pass

    def c_start_response(self, req, start_response):
        """In place of a start_response written in C (uWSGI's), which the tracer can't see: notes the status and
        headers, and taps the write it gives back."""
        rec = self

        def wrapped(status, headers, exc_info=None):
            write = start_response(status, headers, exc_info) if exc_info is not None else start_response(status, headers)
            rec.wsgi_response(req, status, headers)

            def tapped_write(data):
                if req.bodies is not None and req.bodies[1] is not None and isinstance(data, (bytes, bytearray)):
                    req.sent_part(bytes(data))
                    req.bodies[1].add(bytes(data))
                return write(data)
            return tapped_write
        wrapped._untangle_wrapped = True
        return wrapped

    def c_stream_frame(self, req, frame, inner):
        """A frame a server in C called directly while sending req's streamed body: the iterable's __next__ (a
        generator resuming, Werkzeug's ClosingIterator), what that calls through C (Django's map(make_bytes, ...)),
        or close(). The bytes they return are the chunks it sends; a chunk passed on unchanged by a frame given the
        last one is counted once. The stream ends when the iterable is used up (a generator returning, StopIteration),
        and the client went away when it is closed (GeneratorExit, close()) before that: uWSGI stops when a write
        fails, so the events in the last chunk, the one it couldn't send, never went out."""
        state = req.c_stream
        passing = any(v is state["last"] for v in frame.f_locals.values()) if state["last"] is not None else False

        def local(f, event, arg):
            nonlocal inner
            if inner is not None:
                inner = inner(f, event, arg)
            if req.done:
                return None
            if event == "exception":
                if issubclass(arg[0], StopIteration):
                    state["used_up"] = True
                elif issubclass(arg[0], GeneratorExit) and not state["used_up"]:
                    self.c_stream_gone(req)
                elif not issubclass(arg[0], AWAIT_MACHINERY):
                    state["raised"] = True
            elif event == "return":
                if f.f_code.co_name == "close":
                    if not state["used_up"]:
                        self.c_stream_gone(req)
                    self.end_c_stream(req)
                elif isinstance(arg, (bytes, bytearray)) and arg:
                    if not (passing and state["counted"] is not None and (arg is state["counted"] or bytes(arg) == state["counted"])):
                        state["counted"] = bytes(arg)
                        state["kept"] = (req.sse.get("eventCount", 0), len(req.sse.get("events") or [])) if req.sse is not None else None
                        req.sent_part(bytes(arg))
                        if req.bodies is not None and req.bodies[1] is not None:
                            req.bodies[1].add(bytes(arg))
                    state["last"] = arg
                elif arg is not None:
                    state["last"] = arg  # a str a later frame turns into bytes
                elif f.f_code.co_flags & 0x20 and (state["raised"] or req.disconnected or getattr(f, "f_lasti", -1) >= 0):
                    state["used_up"] = state["used_up"] or not (state["raised"] or req.disconnected)  # a generator that returned
                    self.end_c_stream(req)
                if state["used_up"]:
                    self.end_c_stream(req)
            return local
        return local

    @staticmethod
    def c_stream_gone(req):
        """The client went away while uWSGI was sending req's body: the events in the chunk it failed to send never went out."""
        if req.disconnected:
            return
        req.disconnected = True
        kept = req.c_stream.get("kept")
        if kept is not None and req.sse is not None and req.sse.get("eventCount", 0) > kept[0]:
            req.sse["eventCount"] = kept[0]
            del req.sse["events"][kept[1]:]

    def end_c_stream(self, req):
        if self.c_streams.get(threading.get_ident()) is req:
            del self.c_streams[threading.get_ident()]
        if req.streaming:
            req.streaming = False
            self.finish(req)

    def wsgi_started(self, frame):
        req = CURRENT.get()
        if req is None or req.kind != "wsgi" or req.done:
            return None
        try:
            loc = frame.f_locals
            status = next((v for v in loc.values() if isinstance(v, str) and re.match(r"^\d{3}\b", v)), None)
            headers = next((v for v in loc.values() if isinstance(v, list) and all(isinstance(p, tuple) and len(p) == 2 for p in v)), [])
            self.wsgi_response(req, status, headers)
        except Exception:
            pass
        if req.bodies is None:
            return None

        def returned(f, event, arg):  # start_response gives back the server's write: the body the app streams goes through it
            if event == "return":
                self.wsgi_writer(req, arg)
            return returned
        frame.f_trace_lines = False
        return returned

    @staticmethod
    def wsgi_response(req, status, headers):
        """start_response's status ("201 Created") and headers: the response's, and its body's tap."""
        try:
            if isinstance(status, str) and re.match(r"^\d{3}\b", status):
                req.status = int(status[:3])
            if req.headers is not None:
                req.headers[1] = header_pairs(headers)
            if req.bodies is not None:
                h = {str(k).lower(): str(v) for k, v in headers}
                req.bodies[1] = response_tap(req, h.get("content-type", ""), h.get("content-encoding"))
        except Exception:
            pass

    def wsgi_writer(self, req, write):
        """Notes a WSGI server's write (wsgiref, gunicorn, waitress: a method; Werkzeug: a function using its handler,
        `self`), so a body streamed through it after the app returned is kept (wsgi_write)."""
        try:
            fn = getattr(write, "__func__", write)
            code = getattr(fn, "__code__", None)
            owner = getattr(write, "__self__", None)
            if owner is None and code is not None and getattr(fn, "__closure__", None):
                owner = dict(zip(code.co_freevars, (c.cell_contents for c in fn.__closure__))).get("self")
            if code is None or owner is None or code.co_argcount < 1:
                return
            self.asgi_codes.setdefault(id(code), (code, "wsgi_write"))
            self.lib_codes.pop(id(code), None)
            self.wsgi_writers[id(owner)] = (owner, req)
        except Exception:
            pass

    def wsgi_write(self, frame):
        try:
            loc = frame.f_locals
            entry = self.wsgi_writers.get(id(loc.get("self")))
            if entry is None or entry[0] is not loc.get("self"):
                return None
            req = entry[1]
            if req.streaming and req.bodies is not None and req.bodies[1] is not None:
                code = frame.f_code
                data = loc.get(code.co_varnames[code.co_argcount - 1])
                kept = (req.sse.get("eventCount", 0), len(req.sse.get("events") or [])) if req.sse is not None else None
                if isinstance(data, (bytes, bytearray, memoryview)):
                    req.sent_part(bytes(data))
                    req.bodies[1].add(bytes(data))

                def gone(f, event, arg):  # the socket refused it: the client went away (a stream it stopped reading)
                    if event == "exception" and (issubclass(arg[0], (BrokenPipeError, ConnectionResetError, ConnectionAbortedError))
                                                 or arg[0].__name__ == "ClientDisconnected"):  # waitress's
                        req.disconnected = True
                        if kept is not None and req.sse.get("eventCount", 0) > kept[0]:  # the events in it never went out
                            req.sse["eventCount"] = kept[0]
                            del req.sse["events"][kept[1]:]
                    return gone
                frame.f_trace_lines = False
                return gone
        except Exception:
            pass
        return None

    def stream_wsgi(self, req, frame):
        """The app returned a body to be streamed: the request goes on until the server function that called the app
        (which sends it, wsgi_write) returns. A generator app calls start_response only once it is iterated, so its
        write may be noted later. False when a server in C (uWSGI) called the app: nothing in Python sends the body."""
        parent = frame.f_back if frame is not None else None
        if parent is not None and parent.f_code.co_filename.replace("\\", "/").endswith("granian/wsgi.py"):
            req.streaming = True  # granian: its glue hands the body to Rust, which pulls the chunks (install_granian_hooks)
            return True
        if parent is None:  # a server in C (uWSGI) called the app, and will pull the chunks itself (c_stream_frame)
            tid = threading.get_ident()
            old = self.c_streams.get(tid)
            if old is not None and old is not req:
                self.end_c_stream(old)
            req.streaming = True
            req.c_stream = {"last": None, "counted": None, "used_up": False, "raised": False}
            self.c_streams[tid] = req
            return True
        req.streaming = True
        prev = parent.f_trace
        if prev is None:
            parent.f_trace_lines = False

        def ended(f, event, arg):
            nonlocal prev
            if prev is not None:
                prev = prev(f, event, arg)
            if event == "return" and req.streaming:
                req.streaming = False
                self.finish(req)
            return ended
        parent.f_trace = ended
        return True

    def asgi_message(self, frame, which):
        req = CURRENT.get()
        if req is None or req.kind != "asgi" or req.done:
            return None
        if which == "send":
            try:
                msg = next((v for v in frame.f_locals.values() if isinstance(v, dict) and "type" in v), None)
                kind = msg and msg.get("type")
                if kind == "http.response.start":
                    req.status = msg.get("status")
                    if req.headers is not None:
                        req.headers[1] = header_pairs(msg.get("headers") or [])
                    if req.bodies is not None:
                        h = {bytes(k).decode("latin-1").lower(): bytes(v).decode("latin-1") for k, v in msg.get("headers") or []}
                        req.bodies[1] = response_tap(req, h.get("content-type", ""), h.get("content-encoding"))
                elif kind == "websocket.send" and req.ws is not None:
                    req.ws_message("out", msg)
                elif kind == "websocket.accept" and req.ws is not None:
                    req.status = 101
                    if msg.get("subprotocol"):
                        req.protocol = str(msg["subprotocol"])
                    if req.headers is not None and msg.get("headers"):
                        req.headers[1] = header_pairs(msg.get("headers"))
                elif kind == "websocket.close" and req.ws is not None:
                    if req.status is None:
                        req.status = 403  # closed before it was accepted: the handshake is refused
                    if req.close is None:
                        req.close = {"code": msg.get("code", 1000), "by": "server"}
                        if msg.get("reason"):
                            req.close["reason"] = short(msg.get("reason")).strip("'\"")
                elif kind == "http.response.body":
                    req.sent_part(msg.get("body"))
                    req.response_done = not msg.get("more_body", False)
                    if req.bodies is not None and req.bodies[1] is not None:
                        req.bodies[1].add(msg.get("body"))
            except Exception:
                pass
            return None
        def returned(f, event, arg):  # receive() returns {"type": "http.request", "body": ..., "more_body": ...}
            if event == "return" and isinstance(arg, dict):
                if arg.get("type") == "http.request" and req.bodies is not None:
                    req.bodies[0].add(arg.get("body"))
                elif arg.get("type") == "websocket.receive" and req.ws is not None and not req.done:
                    req.ws_message("in", arg)
                elif arg.get("type") == "websocket.disconnect" and req.ws is not None and req.close is None and not req.done:
                    req.close = {"code": arg.get("code", 1005), "by": "client"}
                elif arg.get("type") == "http.disconnect" and req.status is not None and not req.response_done and not req.done:
                    req.disconnected = True  # while the response was being sent (a stream the client stopped reading)
            return returned
        frame.f_trace_lines = False
        return returned

    # ---- the trace functions ----
    def tracer(self, frame, event, arg):
        """Global trace function: Python calls it for every new frame, and again each time a generator or
        coroutine resumes (event "call"). While a server in C (uWSGI) is sending a streamed WSGI body, the frames
        it calls directly (no Python frame below them) are watched for the chunks they hand it (c_stream_frame)."""
        if self.c_streams and frame.f_back is None and event == "call":
            req = self.c_streams.get(threading.get_ident())
            if req is not None:
                return self.c_stream_frame(req, frame, self._tracer(frame, event, arg))
        if id(frame.f_code) in self.lib_codes:
            return None  # most calls in a request are into libraries (pydantic, starlette, httpx): nothing to do
        return self._tracer(frame, event, arg)

    def _tracer(self, frame, event, arg):
        if event != "call" or self.stopped:
            return None
        known = self.frames.get(frame)
        if known is OUTSIDE:
            return None
        if known is not None:  # a coroutine or generator resuming
            if isinstance(known, dict):
                RUNNING.set((self.current(), known))
            frame.f_trace_lines = self.lines and isinstance(known, dict)
            return self.local
        code = frame.f_code
        current = CURRENT.get() if self.requests else None
        if current is not None and current.done and current.kind != "asgi":
            CURRENT.set(None)  # a sync request another thread finished (granian's body, sent from Rust's thread)
            current = None
        if current is not None and current.kind == "http.server" and current.method is None and not current.done:
            # a WSGI server built on http.server (Werkzeug's, behind `flask run` and app.run()): the request is the WSGI one
            inner = self.entry(frame, code)
            if inner is not None and inner.kind == "wsgi":
                current.kind = "wsgi"
                current.method, current.path, current.trace, current.parent_span = inner.method, inner.path, inner.trace, inner.parent_span
                self.watch_wsgi(frame, current)
                current.streaming = True  # it ends when the handler does, after the body is sent: all of it comes through write
        elif self.requests and current is None:
            req = self.entry(frame, code)
            if req is None and self.entries is not None and self.inside(code.co_filename):
                req = self.entry_call(frame, code)
            if req is not None:
                CURRENT.set(req)
                req.light = self.lines and self.active >= 2 and BRAKE.on()
                req.counted = True
                self.active += 1
                if req.kind == "asgi":
                    self.watch_task(req)
                    self.watch_asgi(frame, req)
                elif req.kind == "wsgi":
                    self.watch_wsgi(frame, req)
                if not self.inside(code.co_filename):
                    return self.follow(frame, req, req)  # the server's own frame
        if self.asgi_codes:  # the server's receive or send (ASGI), start_response (WSGI): the response's status, headers, body
            hit = self.asgi_codes.get(id(code))
            which = hit[1] if hit is not None and hit[0] is code else None
            if which is not None:
                if which == "start_response":
                    return self.wsgi_started(frame)
                return self.wsgi_write(frame) if which == "wsgi_write" else self.asgi_message(frame, which)
        if not self.inside(code.co_filename):
            if not self.could_be_entry(code) and len(self.lib_codes) < 200000:
                self.lib_codes[id(code)] = code
            return None
        req = self.current()
        if req is None or req.done:  # --requests: code outside a request isn't recorded
            if code.co_flags & GEN:
                self.frames[frame] = OUTSIDE
            return None
        if req.truncated:  # its calls are full: nothing more to follow
            return None
        name = code.co_name
        is_main = not self.requests and name == "<module>" and os.path.realpath(code.co_filename) == self.main_file
        parent = self.parent(frame.f_back)
        from_task = False
        if parent is None:  # nothing up the frame chain: a coroutine in its own task (gather, create_task)?
            running = RUNNING.get()
            if running is not None and running[0] is req:
                parent, from_task = running[1], isinstance(running[1], dict)
        # Skipped: imports running a module's top level, class bodies, and anything they call.
        # A class body, like a module, is code that isn't an optimized function (no CO_OPTIMIZED flag).
        if parent is SKIP or (name == "<module>" and not is_main) or (name != "<module>" and not code.co_flags & CO_OPTIMIZED):
            return self.follow(frame, SKIP, req)
        if name.startswith("<") and not is_main:
            return self.follow(frame, TRANSPARENT, req)
        if len(req.calls) >= self.max_calls:
            req.truncated = True
            return None
        t0 = time.perf_counter()
        rec = self.record(frame, parent, is_main, req, from_task)
        now = time.perf_counter()
        BRAKE.spent(req, now - t0, now)
        rec["_parent"] = parent if isinstance(parent, dict) else None
        RUNNING.set((req, rec))
        if req.frame is frame:
            req.root_rec = rec
        return self.follow(frame, rec, req)

    def record(self, frame, parent, is_main, req, from_task=False):
        code = frame.f_code
        caller = frame.f_back
        locs = frame.f_locals
        arg_names = code.co_varnames[:code.co_argcount + code.co_kwonlyargcount]
        args = [] if is_main else [(n, noted(locs[n]) if SECRET.search(n) else short(locs[n])) for n in arg_names if n not in ("self", "cls") and n in locs]
        owner = locs.get("self", locs.get("cls"))
        cls = (owner if isinstance(owner, type) else type(owner)).__name__ if owner is not None else None
        if req.kind == "http.server" and req.method is None and owner is not None and hasattr(owner, "command") and hasattr(owner, "headers"):
            headers = getattr(owner, "headers", None)
            req.fill(getattr(owner, "command", None), getattr(owner, "path", None), headers.get("traceparent") if headers is not None else None)
            watch_handler(owner, req)
        if req.route is None and len(req.calls) < 50 and req.kind != "run":
            note_route(req, locs)
        qualname = getattr(code, "co_qualname", None) or (cls + "." + code.co_name if cls else code.co_name)
        rec = {
            "id": next(req.ids),
            "parent": parent["id"] if isinstance(parent, dict) else None,
            "module": module_name(frame),
            "cls": cls,
            "name": "<script>" if is_main else code.co_name,
            "qualname": qualname,
            "file": self.rel(code.co_filename),
            "line": code.co_firstlineno,
            "args": args,
            "start": time.perf_counter(),
        }
        if code.co_flags & 0x80:
            rec["async"] = True
        # the line that made the call: the nearest project frame up the chain (for a coroutine, the one awaiting it);
        # in a task of its own, the frame of the call that created the task, paused at that line
        f = self.frame_of(parent) if from_task else None
        at = self.site(caller if f is None else f)
        if at is not None and (parent is not None or (caller is not None and at[0] == caller.f_code.co_filename and at[1] == caller.f_lineno)):
            rec["callFile"] = self.rel(at[0])
            rec["callLine"] = at[1]
            rec["callCode"] = self.code_line(*at)
        rec["defCode"] = self.code_line(code.co_filename, code.co_firstlineno)
        if self.lines:
            rec["step"] = len(req.steps)  # its first step's index
        req.calls.append(rec)
        return rec

    # ---- lines (--lines) ----
    def variables(self, frame, memo=None):
        """The frame's local variables as text (and self's attributes as "self.name"); secrets hidden. memo
        ((id(code), name) -> (fingerprint, text), kept for the request) gives the text of a value that is the
        same as the last time this function's variable of that name was taken, at this call's previous line or
        in an earlier call (a function called in a loop), without making it again: a str or int that is equal,
        anything else that is the same object with the same insides (_fingerprint)."""
        code = frame.f_code
        module = code.co_name == "<module>"
        out = {}
        try:
            items = list(frame.f_locals.items())
        except Exception:
            return out
        cid = id(code)

        def text(name, value):
            if SECRET.search(name.rpartition(".")[2]):
                return noted(value)
            if memo is None:
                return var_text(value)
            t = type(value)
            if t in _BY_VALUE:
                fp = (t, value) if (t is not str and t is not bytes) or len(value) <= 1000 else None
            elif t in _IMMUTABLE:
                fp = None
            else:
                f = _fingerprint(value)
                fp = (t, id(value), f) if f is not None else None
            if fp is None:
                return var_text(value)
            key = (cid, name)
            hit = memo.get(key)
            if hit is not None and hit[0] == fp:
                return hit[1]
            out_text = var_text(value)
            memo[key] = (fp, out_text)
            return out_text

        for name, value in items:
            if name.startswith("__") or not name.isidentifier() or (module and (isinstance(value, (types.ModuleType, type)) or callable(value))):
                continue  # at a script's top level: imports, functions and classes aren't variables to watch
            out[name] = text(name, value)
            if name == "self" and not module:
                try:
                    attrs = list(vars(value).items())[:20]
                except TypeError:
                    attrs = []
                for a, v in attrs:
                    if not a.startswith("__") and not (callable(v) and not isinstance(v, type)):
                        out["self." + a] = text("self." + a, v)
        return out

    def step(self, frame, m, kind=None, value=None):
        """One stop of the debugger: the line about to run with the variables that changed (kind None), where
        an exception was raised ("x"), or a return ("r"; "p" for a generator or coroutine, which may be pausing)."""
        req = self.current()
        if req is None or req.done or not self.lines:
            return
        if req.light:
            frame.f_trace_lines = False
            return
        if len(req.steps) >= self.max_steps:
            req.steps_truncated = True
            frame.f_trace_lines = False  # full: the rest of this call runs without a stop at every line
            return
        line = frame.f_lineno
        s = {"c": m["id"], "l": line}
        code = frame.f_code
        if self.vars_per_line:
            hits = req.hits.get(id(code))
            if hits is None:
                hits = req.hits[id(code)] = {}
            hits[line] = n = hits.get(line, 0) + 1
            if n > self.vars_per_line or req.cost > BRAKE.budget:
                # A loop: this line has run vars_per_line times in this request already (in one call, or in a
                # function called that often). The step is kept (stepping still goes through every turn) but without
                # taking the variables again, which costs ten times more than the step. They're taken again at the
                # first line that isn't one of these (after the loop), as what changed since they last were.
                s["q"] = 1
                if kind is not None:
                    s[kind] = value
                req.steps.append(s)
                return
        t0 = time.perf_counter()
        now = self.variables(frame, req.var_memo)  # what the previous line changed (at a return: what the last line did)
        t1 = time.perf_counter()
        BRAKE.spent(req, t1 - t0, t1)
        prev = m.get("_vars") or {}
        changed = {k: v for k, v in now.items() if prev.get(k, MISSING) != v}
        changed.update({k: None for k in prev if k not in now})  # deleted (del x)
        m["_vars"] = now
        if changed:
            s["v"] = changed
        if kind is not None:
            s[kind] = value
        req.steps.append(s)
        src = req.sources.setdefault(m["file"], {})
        if id(code) not in req.fns:
            req.fns[id(code)] = code
            for n, t in self.fn_lines(code):
                src.setdefault(n, t)
        if line not in src:
            src[line] = linecache.getline(code.co_filename, line).rstrip("\r\n")[:240]

    def fn_lines(self, code):
        """The source of the function code is, from its decorators to its last line (blank lines and comments
        inside it too), at most MAX_FN_LINES lines: so the debugger can show the whole function when the file
        isn't where it runs (code in a container that isn't mounted). Nothing for a module or class body."""
        hit = self.fn_cache.get(id(code))
        got = hit[1] if hit is not None and hit[0] is code else None
        if got is None:
            got = []
            try:
                fname, first = code.co_filename, code.co_firstlineno
                text = lambda n: linecache.getline(fname, n).rstrip("\r\n")
                at = first
                while text(at).lstrip().startswith("@"):
                    at += 1
                head = text(at)
                if code.co_name != "<module>" and re.match(r"\s*(async\s+)?def\s", head):
                    base = len(head) - len(head.lstrip())
                    last, n = at, at + 1
                    while n - first < MAX_FN_LINES:
                        t = linecache.getline(fname, n)
                        if not t:
                            break  # the end of the file
                        t = t.rstrip("\r\n")
                        if t.strip() and len(t) - len(t.lstrip()) <= base and not re.match(r"\s*[)\]}]", t):
                            break  # the next statement at the def's level: the function has ended
                        if t.strip():
                            last = n
                        n += 1
                    got = [(k, text(k)[:240]) for k in range(first, last + 1)]
            except Exception:
                got = []
            self.fn_cache[id(code)] = (code, got)
        return got

    def local(self, frame, event, arg):
        """Local trace function of a frame we follow: exceptions and returns (for a coroutine, also its pauses),
        and with --lines each line."""
        if self.stopped:
            return None
        m = self.frames.get(frame)
        if event == "line":
            if isinstance(m, dict):
                self.step(frame, m)
        elif event == "exception":
            if isinstance(m, dict) and not issubclass(arg[0], AWAIT_MACHINERY):
                # Remember where it was raised; if the frame ends at this same instruction, it didn't catch it.
                m["_raised"] = (frame.f_lasti, describe_error(arg[0], arg[1]))
                if self.lines:
                    self.step(frame, m, "x", m["_raised"][1])
        elif event == "return":
            gen = frame.f_code.co_flags & GEN
            if isinstance(m, Request):
                if not gen:
                    self.frames.pop(frame, None)
                    if not (m.kind == "wsgi" and wsgi_result(m, arg) and self.stream_wsgi(m, frame)):
                        self.finish(m)  # a sync entry; an async one ends with its task
            elif isinstance(m, dict):
                RUNNING.set((self.current(), m.get("_parent")) if m.get("_parent") else None)  # back to the caller
                m["end"] = time.perf_counter()
                m["returnLine"] = frame.f_lineno
                m["returnCode"] = self.code_line(frame.f_code.co_filename, frame.f_lineno)
                raised = m.get("_raised")
                if exits_by_exception(frame, raised, arg):
                    m["error"] = raised[1]
                    m.pop("returns", None)
                else:
                    m.pop("error", None)
                    if m["name"] != "<script>":
                        m["returns"] = short(arg)  # for a paused coroutine this is overwritten when it resumes and returns
                if self.lines:
                    if m.get("error"):
                        self.step(frame, m, "e", m["error"])  # leaves by the exception
                    else:
                        self.step(frame, m, "p" if gen else "r", None if m["name"] == "<script>" else var_text(arg))
                if not gen:
                    m.pop("_raised", None)
                    self.frames.pop(frame, None)
                    req = self.current()
                    if self.requests and req is not None and m is req.root_rec:
                        if req.kind == "call":
                            req.error = m.get("error")
                        if not (req.kind == "wsgi" and wsgi_result(req, arg) and self.stream_wsgi(req, frame)):
                            self.finish(req)
                elif self.requests:  # an --entry coroutine or generator: its recording ends when it's done, not at a pause
                    req = self.current()
                    if req is not None and req.kind == "call" and m is req.root_rec and frame_finished(frame, m):
                        self.frames.pop(frame, None)
                        req.error = m.get("error")
                        self.finish(req)
            elif not gen:
                self.frames.pop(frame, None)
        return self.local

    def finish(self, req):
        if req.done:
            return
        req.done = True
        if req.counted:
            self.active -= 1
        req.streaming = False
        if self.wsgi_writers:
            for k in [k for k, (_, r) in self.wsgi_writers.items() if r is req]:
                del self.wsgi_writers[k]
        if self.detached:
            return
        if req.kind != "asgi" and CURRENT.get() is req:
            CURRENT.set(None)  # sync requests: the thread may serve the next one (an asgi task's context ends with it)
        for f in req.frames:
            self.frames.pop(f, None)
        req.frames = []
        for r in (_repr, _var_repr, _payload_repr):
            r.memo.clear()  # the objects it held, for repr texts, go back to the program
        if req.method is None and not req.calls:
            return  # not a request after all (a connection that sent nothing)
        if not RECORD_HEALTH and req.method in ("GET", "HEAD") and HEALTH_PATH.match((req.path or "").split("?", 1)[0]):
            return  # a health check (Docker's, a load balancer's, every few seconds): not worth a recording
        if self.on_request:
            try:
                self.on_request(req)
            except Exception:
                traceback.print_exc()

    # ---- outgoing calls (see install_http_hooks, install_kafka_hooks, install_grpc_hooks) ----
    def callsite(self, req):
        """Who is making an outgoing call: the nearest recorded call up the stack, and the nearest frame in the
        project (the line of your code). grpc.aio runs client interceptors in a task of their own, with no
        project frames above them; there the call running when that task was created (RUNNING) is used, and
        its frame, paused at the line that awaits the call."""
        f = sys._getframe(2)
        caller, at = None, self.site(f)
        while f is not None and caller is None:
            m = self.frames.get(f)
            if isinstance(m, dict):
                caller = m
            f = f.f_back
        if caller is None:
            running = RUNNING.get()
            if running is not None and running[0] is req and isinstance(running[1], dict):
                caller = running[1]
                # a project frame found above this task is whatever started the event loop (asyncio.run), not the call
                of = self.frame_of(caller)
                at = self.site(of) if of is not None else at
        return caller, at

    def frame_of(self, rec):
        return next((f for f, m in list(self.frames.items()) if m is rec), None)

    def new_hop(self, req, fields):
        caller, at = self.callsite(req)
        hop = dict(fields, caller=caller["id"] if caller else None, at=req.since(time.perf_counter()))
        if self.lines:
            hop["step"] = len(req.steps)  # made during the step before this index (the debugger shows it there)
        if at is not None:
            hop.update(callFile=self.rel(at[0]), callLine=at[1], callCode=self.code_line(*at))
        req.hops.append(hop)
        return hop

    def start_hop(self, method, host, path, set_header, kind=None, scheme=None):
        """An outgoing HTTP (or gRPC) call: adds traceparent, notes who made it and from which line. Returns a
        handle for end_hop, or None."""
        req = self.current()
        if req is None or req.done or UNDER_HOP.get():
            return None
        span = new_id(8)
        set_header("traceparent", "00-%s-%s-01" % (req.trace_id(), span))
        fields = {"span": span, "method": method, "host": host, "path": path or "/"}
        if kind:
            fields = dict(kind=kind, **fields)
        if scheme:
            fields["scheme"] = scheme
        return req, self.new_hop(req, fields)

    @staticmethod
    def end_hop(pending, status=None, error=None):
        if pending:
            req, hop = pending
            hop["end"] = req.since(time.perf_counter())
            if error is not None:
                hop["error"] = describe_error(type(error), error)
            else:
                hop["status"] = status

    # ---- Kafka (see install_kafka_hooks) ----
    def start_publish(self, topic, key, value=None, headers=None):
        """A message being sent: notes the hop (with its payload and headers) and returns the traceparent header
        value to add (or None)."""
        req = self.current()
        if req is None or req.done:
            return None
        span = new_id(8)
        hop = self.new_hop(req, {"span": span, "kind": "kafka", "topic": str(topic)})
        hop["end"] = hop["at"]
        if key is not None:
            hop["key"] = key_text(key)
        traceparent = "00-%s-%s-01" % (req.trace_id(), span)
        message_details(hop, value, list(with_traceparent(headers, traceparent)) if HEADERS else None)
        return traceparent

    def message_done(self, consumer):
        """The consumer asks for the next message: the previous one has been processed."""
        req = getattr(consumer, "_untangle_msg", None)
        if req is not None:
            try:
                consumer._untangle_msg = None
            except Exception:
                pass
            self.open_messages.discard(req)
            self.finish(req)

    def message_start(self, consumer, records, group=None):
        """Messages received: everything until the next fetch is their processing, recorded on its own and
        continuing the producer's trace (from the first message's traceparent header, for a batch)."""
        if not self.requests or not records or self.stopped:
            return
        current = CURRENT.get()
        if current is not None and current.kind != "kafka":
            return  # consumed inside an HTTP request: it belongs to that request
        first = records[0]
        req = Request("kafka")
        req.fill("CONSUME", first["topic"], first.get("traceparent"))
        req.messaging = {"system": "kafka", "topic": first["topic"], "partition": first.get("partition"),
                         "offset": first.get("offset"), "key": first.get("key"), "group": group, "count": len(records)}
        if first.get("eventId"):
            req.messaging["eventId"] = first["eventId"]
        message_details(req.messaging, first.get("_value"), first.get("_headers"))  # the first message's, for a batch
        try:
            consumer._untangle_msg = req
        except Exception:
            return
        self.open_messages.add(req)
        CURRENT.set(req)

    # ---- task queues and message brokers other than Celery and Kafka (see install_queue_hooks) ----
    def task_sent(self, system, task, task_id, queue, args=None, eta=None):
        """A task queued (RQ, Dramatiq, arq): a "task" hop {system, task, id, queue, args}. Returns the traceparent
        to send with it, or None outside a recording."""
        req = self.current()
        if req is None or req.done:
            return None
        span = new_id(8)
        hop = self.new_hop(req, {"span": span, "kind": "task", "system": system, "task": str(task), "queue": str(queue or "default")})
        hop["end"] = hop["at"]
        if task_id:
            hop["id"] = str(task_id)
        if BODIES and args:
            hop["args"] = args
        if eta:
            hop["eta"] = str(eta)
        return "00-%s-%s-01" % (req.trace_id(), span)

    def task_started(self, system, task, task_id, queue, traceparent, args=None, retries=0):
        """A worker starts a task: its own recording, continuing the sender's trace. Returns (request, token) for
        task_ended, or None (not --requests, or run inside a request, which it is then part of)."""
        if not self.requests or self.stopped:
            return None
        current = CURRENT.get()
        if current is not None and not current.done and current.kind != system:
            return None
        req = Request(system)
        req.fill("TASK", str(task), traceparent)
        req.messaging = {"system": system, "task": str(task), "id": str(task_id) if task_id else None, "queue": queue, "retries": retries or 0}
        if BODIES and args:
            req.messaging["args"] = args
        return req, CURRENT.set(req)

    def task_ended(self, started, error=None, result=NO_RESULT):
        if not started:
            return
        req, token = started
        if error is not None:
            req.status = "FAILURE"
            req.error = describe_error(type(error), error)
        else:
            req.status = "SUCCESS"
            if BODIES and result is not NO_RESULT:
                req.messaging["result"] = var_text(result)
        self.finish(req)
        try:
            CURRENT.reset(token)
        except Exception:
            CURRENT.set(None)

    def message_sent(self, system, topic, key=None, value=None, headers=None, where=None, count=1, hop_out=None):
        """A message published (RabbitMQ, SQS, NATS, Redis Streams, Pub/Sub, Service Bus): a "message" hop {system,
        topic, key, payload, headers}. Returns the traceparent to send with it, or None outside a recording; the hop
        is appended to hop_out, for what is known once it's sent (a Redis stream entry's id)."""
        req = self.current()
        if req is None or req.done:
            return None
        span = new_id(8)
        hop = self.new_hop(req, {"span": span, "kind": "message", "system": system, "topic": str(topic)})
        hop["end"] = hop["at"]
        if where:
            hop["where"] = where
        if count > 1:
            hop["count"] = count
        if key not in (None, ""):
            hop["key"] = key_text(key)
        traceparent = "00-%s-%s-01" % (req.trace_id(), span)
        message_details(hop, value, list(with_traceparent(headers, traceparent)) if HEADERS else None)
        if hop_out is not None:
            hop_out.append(hop)
        return traceparent

    def message_received(self, system, topic, traceparent, key=None, value=None, headers=None, count=1, extra=None):
        """A message (or a batch) received outside any request: its processing is a recording of its own,
        continuing the publisher's trace. Returns the request, for message_finished, or None."""
        if not self.requests or self.stopped:
            return None
        current = CURRENT.get()
        if current is not None and not current.done and current.kind != system:
            return None  # received inside a request: part of it
        req = Request(system)
        req.fill("CONSUME", str(topic), traceparent)
        req.messaging = {"system": system, "topic": str(topic), "count": count}
        if key not in (None, ""):
            req.messaging["key"] = key_text(key)
        if extra:
            req.messaging.update({k: v for k, v in extra.items() if v is not None})
        message_details(req.messaging, value, headers)
        self.open_messages.add(req)
        return req

    def message_finished(self, req, error=None):
        if req is None or req.done:
            return
        if error is not None and not isinstance(error, AWAIT_MACHINERY):
            req.error = describe_error(type(error), error)
        self.open_messages.discard(req)
        self.finish(req)

    def request_doc(self, req):
        if req.kind == "run":
            return None
        doc = {"method": req.method, "path": req.path}
        route = route_of(req)
        if route:
            doc["route"] = route
        if req.view:
            name, module, file = req.view
            doc["view"] = {"name": name, "module": module, "file": self.rel(file) if file and self.inside(file) else None}
        if req.status is not None:
            doc["status"] = req.status
        if req.error:
            doc["error"] = req.error
        if req.job:
            doc["job"] = req.job
        for pairs, field in zip(req.headers or (), ("requestHeaders", "responseHeaders")):
            if pairs:
                doc[field] = pairs
        for tap, field in zip(req.bodies or (), ("requestBody", "responseBody")):
            t = tap.text() if tap is not None else None
            if t:
                doc[field] = t
        if req.parts > 1:  # a streamed response: in how many parts, and how soon the first went out
            doc["responseParts"] = req.parts
            doc["firstPartMs"] = round(req.first_part * 1000, 1)
        if req.disconnected:
            doc["disconnected"] = True
        if req.sse is not None:  # server-sent events: each as it was sent
            doc["events"] = req.sse.get("events", [])
            doc["eventCount"] = req.sse.get("eventCount", 0)
            if req.sse.get("multipart"):
                doc["multipart"] = True
        if req.ws is not None:  # a WebSocket connection: its messages, how many there were, and how it closed
            doc["messages"] = req.ws
            doc["messageCount"] = req.ws_count
            if req.close:
                doc["close"] = req.close
            if req.protocol:
                doc["protocol"] = req.protocol
        return doc

    def to_doc(self, req, command, end=None):
        inside = CURRENT.set(req)  # the bodies are read now: secrets in them are this request's
        try:
            return self._to_doc(req, command, end or time.perf_counter())
        finally:
            CURRENT.reset(inside)

    def _to_doc(self, req, command, end):
        for h in req.hops:
            finish_bodies(h)
            finish_ws(h)
        for c in req.calls:  # milliseconds since the request (or run) started; anything still open ended now
            c.pop("_raised", None)
            c.pop("_parent", None)
            c.pop("_vars", None)
            c["start"] = req.since(c["start"])
            c["end"] = req.since(c.get("end", end))
        return {"format": "untangle-code-trace", "version": 2, "language": "python", "python": sys.version.split()[0],
                "service": self.service, "root": getattr(self, "host_root", None) or self.root, "command": command,
                "trace": req.trace_id(), "span": req.span, "parentSpan": req.parent_span,
                "request": self.request_doc(req),
                "startedAt": req.wall, "duration": req.since(end), "truncated": req.truncated,
                "messaging": req.messaging, "hops": req.hops, "calls": req.calls,
                **({"sqlSkipped": req.sql_skipped} if req.sql_skipped else {}),
                **({"steps": req.steps, "sources": req.sources, "stepsTruncated": req.steps_truncated, "varsPerLine": self.vars_per_line} if self.lines and not req.light else {"light": True} if req.light else {}),
                "_secrets": tuple(req.secrets)}  # the last: see json_text


# ---- the route a request matched: "/users/{id}" for /users/42, so untangled docs can tell routes from paths ----
_ROUTE_PARTS = (re.compile(r"\(\?P<(\w+)>(?:[^()\\]|\\.|\((?:[^()\\]|\\.)*\))*\)"),  # Django's re_path: (?P<id>[0-9]+)
                re.compile(r"<(?:[^<>:]+:)?([^<>:]+)>"),                                # Flask, Django: <int:id>
                re.compile(r"\{([^{}:]+):[^{}]*\}"))                                    # Starlette, aiohttp: {id:int}


def note_route(req, locs):
    """Django, aiohttp and Sanic keep the route on the request object, which your view is given as "request"; Flask on
    its own, in the environ until the request ends."""
    r = locs.get("request", locs.get("req"))
    kind = type(r).__module__.split(".")[0]
    try:
        own = req.environ.get("werkzeug.request") if isinstance(req.environ, dict) else None
        rule = getattr(getattr(own, "url_rule", None), "rule", None)
        if isinstance(rule, str):
            req.route = (own.script_root or "") + rule
            req.view = view_of(sys.modules["flask"].current_app.view_functions.get(own.url_rule.endpoint))
            return
        if kind in ("django", "rest_framework"):
            req.web_request = r  # a middleware's call: which view it is isn't known yet
            m = getattr(r, "resolver_match", None)
            if m is not None and m.route is not None:
                req.route = "/" + m.route.lstrip("^/")
                req.view = view_of(m.func)
        elif kind == "aiohttp":
            res = getattr(getattr(getattr(r, "match_info", None), "route", None), "resource", None)
            req.route = getattr(res, "canonical", None)
        elif kind == "sanic":
            t = getattr(r, "uri_template", None)
            req.route = "/" + re.sub(r"<([^<>:]+):[^<>]+>", r"{\1}", t).lstrip("/") if isinstance(t, str) else None  # <id:int>
    except Exception:
        pass


def view_of(view):
    """What a route runs, as its framework says: (name, module, file). A class of yours may run none of your functions
    (Django's ListView), and one of a library's (its login page) isn't yours."""
    if view is None:
        return None
    while hasattr(view, "func") and not hasattr(view, "__qualname__"):  # functools.partial
        view = view.func
    view = getattr(view, "view_class", None) or getattr(view, "cls", None) or view  # Django's and Flask's; REST framework's
    if not hasattr(view, "__qualname__"):
        view = type(view)
    module = getattr(view, "__module__", None)
    return view.__qualname__, module, getattr(sys.modules.get(module), "__file__", None)


def route_of(req):
    """The route the web framework matched, its parameters as {name}; None when it isn't known (http.server, a 404)."""
    try:
        path = (req.path or "").partition("?")[0]
        if req.route is None and req.kind == "wsgi" and req.web_request is None and req.frame is not None:
            req.web_request = req.frame.f_locals.get("request")  # Django's handler, when no function of yours was given it
        if req.route is None and req.web_request is not None:
            note_route(req, {"request": req.web_request})
        route = req.route
        if route is None and isinstance(req.scope, dict):
            route = route_in_scope(req.scope, path)
            req.view = view_of(req.scope.get("endpoint"))
        if not isinstance(route, str) or not route:
            return None
        for part in _ROUTE_PARTS:
            route = part.sub(r"{\1}", route)
        return route.rstrip("$") or "/"
    except Exception:
        return None


def route_in_scope(scope, path):
    """FastAPI leaves the route in the scope; Starlette only the function it chose and the path's parameters."""
    if "endpoint" not in scope and "route" not in scope:
        return None
    segments = path.split("/")
    given = getattr(scope.get("route"), "path", None)
    if isinstance(given, str):
        parts = given.split("/")[1:]
        start = len(segments) - len(parts)  # more of them in the path: the app is mounted under the first ones
        if start >= 1 and all(p.startswith("{") or p == s for p, s in zip(parts, segments[start:])):
            head, tail = segments[:start], parts
        else:
            head, tail = segments, []
    else:
        head, tail = segments, []
    for name, value in reversed(list((scope.get("path_params") or {}).items())):
        if any(re.match(r"\{%s[:}]" % re.escape(name), p) for p in tail):
            continue
        text = str(value)
        for i in range(len(head) - 1, 0, -1):
            if urllib.parse.unquote(head[i]) == text:
                head[i] = "{%s}" % name
                break
        else:
            whole = "/".join(head)
            if "/" in text and whole.endswith(text):  # {rest:path}
                head = (whole[:-len(text)] + "{%s}" % name).split("/")
    return "/".join(head + tail)


# Query parameters whose values are hidden, besides secret-looking names: API keys (?key=), signatures, OAuth codes.
QUERY_SECRETS = {"key", "sig", "code", "appid", "x-amz-credential"}
DEFAULT_PORTS = {"http": 80, "https": 443, "ws": 80, "wss": 443}


def hide_query(path):
    """A request target with the values of secret-looking query parameters replaced: /v1/x?api_key=<hidden>&q=1"""
    path = str(path or "/")
    base, sep, query = path.partition("?")
    if not sep:
        return path
    parts = []
    for item in query.split("&"):
        name, eq, value = item.partition("=")
        bare = urllib.parse.unquote_plus(name)
        secret = eq and value and (SECRET.search(bare) or bare.lower() in QUERY_SECRETS)
        parts.append("%s=%s" % (name, noted(urllib.parse.unquote_plus(value))) if secret else item)
    return base + "?" + "&".join(parts)


def http_where(scheme, host, port, target):
    """(scheme, "host[:port]", path with secrets hidden) of a request. target may be a whole URL (a request sent
    to a proxy); default ports are left out, and so is any user:password in it."""
    if target and not target.startswith("/") and "://" in target:
        u = urllib.parse.urlsplit(target)
        scheme, host, port = u.scheme or scheme, u.hostname or host, u.port
        target = (u.path or "/") + ("?" + u.query if u.query else "")
    host = str(host or "").rsplit("@", 1)[-1]
    if ":" in host and not host.startswith("["):
        host = "[%s]" % host  # IPv6
    shown = host + (":%s" % port if port and port != DEFAULT_PORTS.get(scheme) else "")
    return scheme, shown, hide_query(target or "/")


# Request and response bodies of HTTP calls (UNTANGLE_BODIES=0 turns them off): the first MAX_BODY_BYTES are kept,
# and shown as text of at most MAX_BODY_TEXT characters, with values under secret-looking names hidden.
BODIES = os.environ.get("UNTANGLE_BODIES", "1").strip().lower() not in ("0", "false", "no", "off")
MAX_BODY_BYTES, MAX_BODY_TEXT = 64 * 1024, 4000
_TEXT_TYPES = ("json", "xml", "x-www-form-urlencoded", "javascript", "graphql", "yaml", "csv", "x-ndjson")
_KW_PAIR = re.compile(r"(?<![\w.])(\w+)(\s*=\s*)('(?:[^'\\]|\\.)*'|\"(?:[^\"\\]|\\.)*\"|[^,)\s]+)")  # name=value in a repr
_GQL_ARG = re.compile(r'(?<![\w$])(\w+)(\s*:\s*)("(?:[^"\\]|\\.)*")')  # name: "literal" in a GraphQL document
_JSON_PAIR = re.compile(r'"((?:[^"\\]|\\.)*)"(\s*:\s*)("(?:[^"\\]|\\.)*"?|[^,}\]\s{\[][^,}\]\s]*)')  # not an object or list: the pairs inside it are matched themselves
_FORM_PAIR = re.compile(r"(?<![\w.-])([\w.-]+)=([^&\s]+)")


# Headers of HTTP calls and requests (UNTANGLE_HEADERS=0 turns them off); values of secret-looking ones are hidden
# (Authorization, Cookie, Set-Cookie, X-Api-Key...), keeping an Authorization header's scheme ("Bearer <hidden>").
# Health checks aren't recorded: GET /health, /healthz, /ready, /livez, /ping, /metrics... (also under one prefix,
# /api/health). UNTANGLE_RECORD_HEALTH=1 records them too.
HEALTH_PATH = re.compile(r"^(/[\w.-]+)?/(health|healthz|healthcheck|health-check|ready|readyz|readiness|live|livez|liveness|ping|metrics)/?$", re.I)
RECORD_HEALTH = os.environ.get("UNTANGLE_RECORD_HEALTH", "").strip().lower() in ("1", "true", "yes", "on")
HEADERS = os.environ.get("UNTANGLE_HEADERS", "1").strip().lower() not in ("0", "false", "no", "off")
MAX_HEADERS, MAX_HEADER_VALUE = 60, 300
_AUTH_SCHEME = re.compile(r"^([A-Za-z][\w-]*)\s+\S")


def _header_text(v):
    """A header name or value as text: UTF-8 (Kafka headers), or Latin-1 (HTTP)."""
    if isinstance(v, (bytes, bytearray, memoryview)):
        v = bytes(v)
        try:
            return v.decode("utf-8")
        except UnicodeDecodeError:
            return v.decode("latin-1")
    return "" if v is None else str(v)


def header_pairs(items):
    """[[name, value], ...] from (name, value) pairs (str or bytes), secrets hidden, at most MAX_HEADERS."""
    out = []
    for name, value in items:
        name = _header_text(name)
        value = _header_text(value)
        if SECRET.search(name):
            scheme = _AUTH_SCHEME.match(value) if name.lower() in ("authorization", "proxy-authorization") else None
            if "cookie" in name.lower():
                for part in re.split(r";\s*", value):
                    part = part.partition("=")[2]
                    if len(part) >= 16:
                        noted(part)
            else:
                noted(value[len(scheme.group(1)):].strip() if scheme else value)
            value = (scheme.group(1) + " " if scheme else "") + "<hidden>"
        else:
            if "=" in value:  # a Referer or Location with a token in its query
                value = hide_in_text(value)
            if len(value) > MAX_HEADER_VALUE:
                value = value[:MAX_HEADER_VALUE - 1] + "…"
        out.append([name, value])
        if len(out) >= MAX_HEADERS:
            break
    return out


class BodyTap:
    """Collects the first MAX_BODY_BYTES of a body as it is sent or read."""
    __slots__ = ("buf", "more", "kind", "encoding", "note")

    def __init__(self, kind=None, encoding=None):
        self.buf, self.more, self.kind, self.encoding, self.note = bytearray(), False, kind, encoding, None

    def add(self, data):
        if not data:
            return
        if isinstance(data, str):
            data = data.encode("utf-8", "replace")
        try:
            data = memoryview(data).cast("B")
        except Exception:
            return
        room = MAX_BODY_BYTES - len(self.buf)
        if len(data) > room:
            self.more = True
        if room > 0:
            self.buf += data[:room]

    def text(self):
        if self.note:
            return self.note
        return body_text(bytes(self.buf), self.kind, self.encoding, self.more) if self.buf else None


def hide_secrets(value):
    """A parsed JSON body with the values under secret-looking keys replaced."""
    if isinstance(value, dict):
        return {k: noted(v) if SECRET.search(k) else hide_gql(v) if k == "query" and isinstance(v, str) else hide_secrets(v)
                for k, v in value.items()}
    if isinstance(value, list):
        return [hide_secrets(v) for v in value]
    return value


def hide_gql(document):
    """A GraphQL document (a request's "query") with string literals passed to secret-looking arguments hidden:
    login(password: "...") (variables, the usual way, are hidden as JSON)."""
    return _GQL_ARG.sub(lambda m: '%s%s"<hidden>"' % (m.group(1), m.group(2)) if SECRET.search(m.group(1)) else m.group(0), document)


_JSON_OPEN = re.compile(r'"((?:[^"\\]|\\.)*)"\s*:\s*[{\[]')


def _hide_nested(text):
    """An object or list under a secret name ("credentials": {...}) as "<hidden>", up to its closing bracket (or
    the end of text cut short)."""
    out, pos = [], 0
    for m in _JSON_OPEN.finditer(text):
        if m.start() < pos or not SECRET.search(m.group(1)):
            continue
        depth, i, quoted = 0, m.end() - 1, False
        while i < len(text):
            ch = text[i]
            if quoted:
                if ch == "\\":
                    i += 1
                elif ch == '"':
                    quoted = False
            elif ch == '"':
                quoted = True
            elif ch in "{[":
                depth += 1
            elif ch in "}]":
                depth -= 1
                if depth == 0:
                    break
            i += 1
        out.append(text[pos:m.end() - 1] + '"<hidden>"')
        pos = i + 1
    return "".join(out) + text[pos:] if out else text


def hide_in_text(text):
    """Text that isn't whole JSON (cut short, XML, plain): "name": value and name=value pairs with secret names hidden."""
    text = hide_cards(_hide_nested(text) if "{" in text or "[" in text else text)
    text = _JSON_PAIR.sub(lambda m: '"%s"%s"<hidden>"' % (m.group(1), m.group(2)) if SECRET.search(m.group(1)) else m.group(0), text)
    return _FORM_PAIR.sub(lambda m: "%s=<hidden>" % m.group(1) if SECRET.search(m.group(1)) or m.group(1).lower() in QUERY_SECRETS else m.group(0), text)


def body_text(data, content_type=None, encoding=None, more=False):
    """A body as text to show: JSON (secrets hidden), a form, other text, or "<1234 bytes, image/png>"."""
    if not data:
        return None
    enc = str(encoding or "").lower().strip()
    if enc in ("gzip", "x-gzip", "deflate"):
        try:
            d = zlib.decompressobj(31 if "gzip" in enc else 15)
            data = d.decompress(data, MAX_BODY_BYTES)
        except zlib.error:
            try:
                data = zlib.decompressobj(-15).decompress(data, MAX_BODY_BYTES)  # raw deflate
            except zlib.error:
                return "<%d bytes, %s>" % (len(data), enc)
    elif enc and enc != "identity":
        return "<%d bytes, %s-compressed>" % (len(data), enc)
    ct = str(content_type or "").lower()
    kind = ct.split(";")[0].strip()
    if kind.startswith("multipart/"):
        return "<%s, %d bytes>" % (kind, len(data))
    sample = data[:512]
    looks_text = b"\0" not in sample and (not kind or kind.startswith("text/") or any(t in kind for t in _TEXT_TYPES))
    if looks_text and not kind:  # nothing says what it is (a Kafka message): only if it reads as UTF-8 text
        try:
            sample.decode("utf-8")
        except UnicodeDecodeError as e:
            looks_text = e.start >= len(sample) - 3 and len(data) > len(sample)  # a character cut at the end
        looks_text = looks_text and sum(c < 32 and c not in (9, 10, 13) for c in sample) <= len(sample) // 20
    if not looks_text:
        return "<%d bytes%s>" % (len(data), ", " + kind if kind else "")
    charset = re.search(r"charset=([\w.-]+)", ct)
    try:
        text = data.decode(charset.group(1) if charset else "utf-8", "replace")
    except LookupError:
        text = data.decode("utf-8", "replace")
    shown = None
    if kind == "text/event-stream":
        shown = sse_text(text)
    if shown is None and not more and ("json" in kind or text.lstrip()[:1] in ("{", "[")):  # whatever it says it is: curl -d calls it a form
        try:
            shown = hide_cards(json.dumps(hide_secrets(json.loads(text)), ensure_ascii=False))
        except (ValueError, RecursionError):
            shown = None
    if shown is None and "x-www-form-urlencoded" in kind:
        shown = hide_query("?" + text)[1:]
    if shown is None:
        shown = hide_in_text(text)
    if len(shown) > MAX_BODY_TEXT:
        shown, more = shown[:MAX_BODY_TEXT], True
    return shown + (" … (%d+ bytes, the rest not kept)" % len(data) if more else "")


MAX_EVENTS = 50
MAX_WS_MESSAGES = 200  # WebSocket messages kept per connection (all are counted)
MAX_WS_TEXT = 2000     # characters kept of each


def ws_text(message):
    """A WebSocket message as text to show: JSON with secrets hidden, other text, or "<N bytes>"."""
    if isinstance(message, str):
        shown = body_text(message.encode("utf-8", "replace"), "application/json" if message.lstrip()[:1] in ("{", "[") else "text/plain")
    elif isinstance(message, (bytes, bytearray, memoryview)):
        shown = body_text(bytes(message))  # text when it reads as text, else "<N bytes>"
    else:
        shown = "<sent in fragments>"  # an iterable of parts (websockets sends one message in several frames)
    if shown and len(shown) > MAX_WS_TEXT:
        shown = shown[:MAX_WS_TEXT] + " …"
    return shown or ""


class WsClient:
    """An outgoing WebSocket connection (install_websocket_hooks, install_aiohttp_hooks): its hop gets every message
    both ways ({d: "out" | "in", t, m}, as for an incoming connection), messageCount, and how it closed (close:
    {code, by: "client" (this program) | "server", reason?}, with "end" set then). probe(conn) tells how a connection
    closed that nobody saw closing: (code, by, reason), or None while it is open."""

    def __init__(self, pending, conn, probe):
        self.req, self.hop = pending
        self.conn, self.probe = conn, probe
        self.hop.update(messages=[], messageCount=0)
        self.hop["_ws"] = self
        self.sending = False  # inside a send that calls another send method (aiohttp's send_json calls send_str)
        try:
            conn._untangle_ws = self
        except Exception:
            pass

    def message(self, direction, message, t=None):
        req, hop = self.req, self.hop
        if req.done:
            return
        hop["messageCount"] += 1
        if BODIES and len(hop["messages"]) < MAX_WS_MESSAGES:
            hop["messages"].append({"d": direction, "t": req.since(t or time.perf_counter()), "m": ws_text(message)})

    def closed(self, code, by=None, reason=None, final=False):
        if "close" in self.hop or (self.req.done and not final):
            return
        c = {"code": code if code is not None else 1005}
        if by:
            c["by"] = by
        if reason:
            c["reason"] = _header_text(reason)[:200]
        self.hop["close"] = c
        self.hop["end"] = self.req.since(time.perf_counter())

    def check(self, final=False):
        if "close" in self.hop:
            return
        try:
            how = self.probe(self.conn)
        except Exception:
            how = None
        if how:
            self.closed(*how, final=final)


def ws_opened(pending, conn, probe, status=101, request_headers=None, response_headers=None, protocol=None):
    """The handshake of an outgoing WebSocket connection succeeded: the hop stays open until it closes. protocol: the
    subprotocol the server chose ("graphql-transport-ws")."""
    if not pending:
        return None
    req, hop = pending
    hop["status"] = status
    if protocol:
        hop["protocol"] = str(protocol)
    hop["connectMs"] = round(req.since(time.perf_counter()) - hop["at"], 3)
    if HEADERS:
        try:
            if request_headers:
                hop["requestHeaders"] = header_pairs(request_headers)
            if response_headers:
                hop["responseHeaders"] = header_pairs(response_headers)
        except Exception:
            pass
    return WsClient(pending, conn, probe)


def ws_failed(pending, error):
    """The handshake failed: refused (with the HTTP status the server answered), or no connection at all."""
    if pending:
        req, hop = pending
        hop["end"] = req.since(time.perf_counter())
        hop["error"] = describe_error(type(error), error)
        resp = getattr(error, "response", None)
        status = getattr(resp, "status_code", None) or getattr(error, "status_code", None) or getattr(error, "status", None)
        if isinstance(status, int):
            hop["status"] = status


def finish_ws(hop):
    """When the recording is saved: how a connection closed that nobody saw closing, or that it is still open; and an
    event stream still being read."""
    sse = hop.pop("_sse", None)
    if sse is not None and not sse.done:
        hop["open"] = True
    tap = hop.pop("_ws", None)
    if tap is not None:
        tap.check(final=True)
        if "close" not in hop:
            hop["open"] = True


def sse_event(block):
    """One server-sent event (its lines, up to a blank line): its data (parsed when it is JSON, secrets hidden), or
    {"event", "id", "data"} when it has more than data; None when it is only comments (a keep-alive)."""
    ev, data = {}, []
    for ln in block.splitlines():
        if not ln or ln.startswith(":"):
            continue
        name, _, value = ln.partition(":")
        value = value[1:] if value.startswith(" ") else value
        if name == "data":
            data.append(value)
        elif name in ("event", "id", "retry"):
            ev[name] = value
    if not data and not ev:
        return None
    d = "\n".join(data)
    try:
        d = hide_secrets(json.loads(d)) if d[:1] in ("{", "[") else hide_in_text(d)
    except ValueError:
        d = hide_in_text(d)
    return d if not ev else dict(ev, data=d)


def multipart_boundary(content_type):
    """The boundary of a multipart/mixed response (a GraphQL multipart subscription, or @defer's incremental
    delivery), or None."""
    kind, _, params = str(content_type or "").partition(";")
    if kind.strip().lower() != "multipart/mixed":
        return None
    m = re.search(r'(?i)(?:^|;)\s*boundary\s*=\s*("[^"]+"|[^;,\s]+)', params)
    return m.group(1).strip('"') if m else None


def is_event_stream(content_type):
    """A response read event by event: server-sent events (text/event-stream), or the parts of a multipart/mixed one."""
    return str(content_type or "").split(";")[0].strip().lower() == "text/event-stream" or bool(multipart_boundary(content_type))


_EVENT_END = re.compile(rb"\r?\n\r?\n")


class EventTap(BodyTap):
    """The response tap of an outgoing call answered with server-sent events (text/event-stream). Besides the body,
    each event as the program reads it goes to hop["events"] ({t: ms since the recording started, m: text}, at most
    MAX_WS_MESSAGES, eventCount counting all), and the hop lasts until the stream ends: "ended" is "server" (it
    finished the stream) or "client" (this program stopped reading or closed it), with "end" then; the time to the
    response's headers is "headersMs". One still being read when the recording is saved is marked "open".
    A multipart/mixed response (GraphQL's multipart subscriptions, @defer) is split at its boundary instead, each
    part's body an event, "multipart" set; empty parts and {} (a heartbeat) aren't kept."""
    __slots__ = ("req", "hop", "rest", "inflate", "done", "last", "delim", "after")

    def __init__(self, pending, kind=None, encoding=None):
        BodyTap.__init__(self, kind, encoding)
        self.req, self.hop = pending
        self.rest, self.done, self.last = b"", False, None
        boundary = multipart_boundary(kind)
        self.delim = ("--" + boundary).encode("latin-1", "replace") if boundary else None
        self.after = False  # just past a delimiter: "--" next would close the stream
        enc = str(encoding or "").lower().strip()
        self.inflate = zlib.decompressobj(31 if "gzip" in enc else 15) if enc in ("gzip", "x-gzip", "deflate") else None
        hop = self.hop
        if "end" in hop:
            hop["headersMs"] = round(hop.pop("end") - hop["at"], 3)
        hop.update(events=[], eventCount=0)
        if self.delim:
            hop["multipart"] = True
        hop["_sse"] = self

    def add(self, data):
        BodyTap.add(self, data)
        if self.done or self.req.done or not data:
            return
        try:
            data = data.encode("utf-8", "replace") if isinstance(data, str) else bytes(data)
            if self.inflate is not None:
                data = self.inflate.decompress(data)
            self.rest += data
            self.last = time.perf_counter()
            while self.delim:  # multipart: the text up to each delimiter is a part, kept as it arrives; "--" after one closes the stream
                if self.after:
                    if len(self.rest) < 2:
                        break
                    if self.rest.startswith(b"--"):
                        self.rest, self.delim = b"", False  # nothing after the close delimiter counts
                        return
                    self.after = False
                i = self.rest.find(self.delim)
                if i < 0:
                    break
                part, self.rest = self.rest[:i], self.rest[i + len(self.delim):]
                self._part(part)
                self.after = True
            while self.delim is None:
                m = _EVENT_END.search(self.rest)
                if not m:
                    break
                block, self.rest = self.rest[:m.start()], self.rest[m.end():]
                self._event(block)
            if len(self.rest) > MAX_BODY_BYTES:  # an event that never ends: don't keep growing
                self.rest = b""
        except Exception:
            pass

    def _part(self, raw):
        """One part of a multipart response: its headers, a blank line, its body (Strawberry starts the stream with a
        part and no delimiter before it, so the text before the first one counts too)."""
        raw = raw.strip(b"\r\n")
        head, sep, body = raw.partition(b"\r\n\r\n")
        if not sep or b":" not in head.split(b"\r\n", 1)[0]:
            body = raw  # no headers
        text = body.decode("utf-8", "replace").strip()
        if not text:
            return
        try:
            value = json.loads(text) if text[:1] in ("{", "[") else None
        except ValueError:
            value = None
        if value == {}:
            return  # a heartbeat
        self._keep(hide_secrets(value) if value is not None else hide_in_text(text))

    def _event(self, block):
        ev = sse_event(block.decode("utf-8", "replace"))
        if ev is None:
            return
        self._keep(ev)

    def _keep(self, ev):
        hop = self.hop
        hop["eventCount"] += 1
        if len(hop["events"]) < MAX_WS_MESSAGES:
            shown = ev if isinstance(ev, str) else json.dumps(ev, ensure_ascii=False)
            hop["events"].append({"t": self.req.since(self.last), "m": shown if len(shown) <= MAX_WS_TEXT else shown[:MAX_WS_TEXT] + " …"})

    def ended(self, by):
        if self.done or self.req.done:
            return
        if self.delim is None and self.rest.strip() and b"data:" in self.rest:  # an event read up to its data (line by line), not its end
            try:
                self._event(self.rest)
            except Exception:
                pass
        self.rest = b""
        self.done = True
        self.hop["ended"] = by
        self.hop["end"] = self.req.since(time.perf_counter())


class EndWatch:
    """In place of an http.client response's socket file (resp.fp), for an event stream: notes when the server ends
    it, at the last chunk ("0" as the chunk size, which http.client and urllib3 read with readline) or at EOF."""
    __slots__ = ("_fp", "_tap", "_chunked")

    def __init__(self, fp, tap, chunked):
        self._fp, self._tap, self._chunked = fp, tap, chunked

    def readline(self, *args):
        line = self._fp.readline(*args)
        if not line or (self._chunked and line.split(b";", 1)[0].strip() == b"0"):
            self._tap.ended("server")
        return line

    def read(self, *args):
        data = self._fp.read(*args)
        if not data and (not args or args[0] is None or args[0] != 0):
            self._tap.ended("server")
        return data

    def read1(self, *args):
        data = self._fp.read1(*args)
        if not data and (not args or args[0] != 0):
            self._tap.ended("server")
        return data

    def readinto(self, b):
        n = self._fp.readinto(b)
        if not n and len(b):
            self._tap.ended("server")
        return n

    def __getattr__(self, name):
        return getattr(self._fp, name)


def sse_text(text):
    """Server-sent events as a JSON list, one entry per event: its data (parsed when it is JSON, secrets hidden), or
    {"event", "id", "data"} when it has more than data; then " (N events)". None when nothing in it is an event."""
    events = [e for e in (sse_event(block) for block in re.split(r"\r?\n\r?\n", text)) if e is not None]
    if not events:
        return None
    n = len(events)
    return json.dumps(events[:MAX_EVENTS], ensure_ascii=False) + (" (%d event%s%s)" % (n, "" if n == 1 else "s", ", the first %d shown" % MAX_EVENTS if n > MAX_EVENTS else ""))


def body_taps(hop):
    """The (request, response) taps of a hop, made on first use; None when bodies aren't recorded."""
    if not BODIES or hop is None:
        return None
    taps = hop.get("_body")
    if taps is None:
        taps = hop["_body"] = [BodyTap(), None]
    return taps


def finish_bodies(hop):
    """Turns a hop's taps into requestBody and responseBody text (when the recording is saved)."""
    taps = hop.pop("_body", None)
    if not taps:
        return
    for tap, field in zip(taps, ("requestBody", "responseBody")):
        try:
            t = tap.text() if tap is not None else None
        except Exception:
            t = None
        if t:
            hop[field] = t


def tee_reads(obj, tap, names):
    """Wraps obj's read methods (on the instance) so what is read also goes to tap; reads that call each other
    count once."""
    busy = [0]

    def wrap(orig, into=False):
        def reader(*args, **kwargs):
            busy[0] += 1
            try:
                got = orig(*args, **kwargs)
            finally:
                busy[0] -= 1
            if busy[0] == 0:
                try:
                    if into:
                        if got:
                            tap.add(memoryview(args[0])[:got])
                    else:
                        tap.add(got)
                except Exception:
                    pass
            return got
        return reader

    for name in names:
        orig = getattr(obj, name, None)
        if orig is not None:
            try:
                setattr(obj, name, wrap(orig, into=name.startswith("readinto")))
            except Exception:
                pass


class TeeReader:
    """A file-like request body (wsgi.input, a handler's rfile): what is read also goes to a tap."""
    def __init__(self, inner, tap):
        self._inner, self._tap = inner, tap

    def _keep(self, data):
        if self._tap is not None and data:
            self._tap.add(data)
        return data

    def read(self, *args):
        return self._keep(self._inner.read(*args))

    def read1(self, *args):
        read1 = getattr(self._inner, "read1", None)
        return self._keep(read1(*args) if read1 is not None else self._inner.read(*args))

    def readline(self, *args):
        return self._keep(self._inner.readline(*args))

    def readlines(self, *args):
        lines = self._inner.readlines(*args)
        for line in lines:
            self._keep(line)
        return lines

    def readinto(self, b):
        """Also for a stream without readinto of its own (uWSGI's input): what read gives, copied in."""
        if hasattr(self._inner, "readinto"):
            n = self._inner.readinto(b)
        else:
            data = self._inner.read(len(b))
            n = len(data)
            memoryview(b)[:n] = data
        if n:
            self._keep(memoryview(b)[:n])
        return n

    def __iter__(self):
        for line in self._inner:
            yield self._keep(line)

    def __getattr__(self, name):
        return getattr(self._inner, name)


class TeeWriter:
    """A handler's wfile: the response written to it (status line, headers, then the body) is read as it goes."""
    def __init__(self, inner, req):
        self._inner, self.req, self._head = inner, req, b""

    def write(self, data):
        try:
            self._see(bytes(data))
        except Exception:
            pass
        return self._inner.write(data)

    def _see(self, data):
        req = self.req
        if req is None:
            return
        if self._head is not None:
            self._head += data
            head, sep, body = self._head.partition(b"\r\n\r\n")
            if not sep:
                if len(self._head) > 65536:
                    self._head = None
                return
            self._head = None
            lines = head.split(b"\r\n")
            m = re.match(rb"^HTTP/[\d.]+ (\d{3})", lines[0])
            if m:
                req.status = int(m.group(1))
            fields = http.client.parse_headers(io.BytesIO(b"\r\n".join(lines[1:]) + b"\r\n\r\n"))
            if req.headers is not None:
                req.headers[1] = header_pairs(fields.items())
            if req.bodies is not None:
                req.bodies[1] = response_tap(req, fields.get("Content-Type", ""), fields.get("Content-Encoding"))
            data = body
        if req.bodies is not None and req.bodies[1] is not None:
            req.bodies[1].add(data)

    def __getattr__(self, name):
        return getattr(self._inner, name)


def watch_handler(handler, req):
    """An http.server request (BaseHTTPRequestHandler): its headers, and its rfile and wfile read as they are used."""
    try:
        if HEADERS:
            req.headers = [header_pairs(handler.headers.items()), None]
        if BODIES:
            req.bodies = [BodyTap(handler.headers.get("Content-Type", ""), handler.headers.get("Content-Encoding")), None]
            if isinstance(handler.rfile, TeeReader):  # the next request on a kept-alive connection
                handler.rfile._tap = req.bodies[0]
            else:
                handler.rfile = TeeReader(handler.rfile, req.bodies[0])
        if isinstance(handler.wfile, TeeWriter):
            handler.wfile.req, handler.wfile._head = req, b""
        elif BODIES or HEADERS:
            handler.wfile = TeeWriter(handler.wfile, req)
    except Exception:
        pass


def module_name(frame):
    """A frame's module; for a file uWSGI loaded with --wsgi-file (named "uwsgi_file_<its path>"), the file's name.
    In a process multiprocessing spawned, the script runs as __mp_main__: it's the script all the same (__main__)."""
    name = frame.f_globals.get("__name__", "?")
    if name == "__mp_main__":
        return "__main__"
    if isinstance(name, str) and name.startswith("uwsgi_file_"):
        return os.path.splitext(os.path.basename(frame.f_code.co_filename))[0] or name
    return name


def set_local(frame, name, value):
    """Changes a variable of a running frame: write-through on Python 3.13+ (PEP 667); before, the dict copy is
    written back with PyFrame_LocalsToFast."""
    locs = frame.f_locals
    locs[name] = value
    if sys.version_info < (3, 13):
        import ctypes
        ctypes.pythonapi.PyFrame_LocalsToFast(ctypes.py_object(frame), ctypes.c_int(0))


def asgi_wrapper(name, fn):
    """A Python receive or send around the server's own (asgi_message sees the calls of its code)."""
    if name == "send":
        async def send(message):
            return await fn(message)
        return send

    async def receive():
        return await fn()
    return receive


def response_tap(req, content_type, encoding):
    """The tap for the response a server sends: an EventTap, keeping each event (or part) with when it went out,
    for server-sent events and multipart streams; a BodyTap for anything else."""
    if is_event_stream(content_type):
        req.sse = {}
        return EventTap((req, req.sse), content_type, encoding)
    return BodyTap(content_type, encoding)


def wsgi_result(req, result):
    """A WSGI app's response body, when it can be read without using it up: a list or tuple of bytes, Django's
    HttpResponse (.content), or Werkzeug's ClosingIterator over a list (Flask). True when it is streamed (a
    generator, Flask's stream_with_context, Django's StreamingHttpResponse): then it is kept as the server sends it."""
    if result is None:
        return False
    tap = req.bodies[1] if req.bodies is not None else None  # None until start_response: a generator app calls it later
    try:
        parts = None
        if isinstance(result, (list, tuple)):
            parts = result
        elif hasattr(result, "content") and not getattr(result, "streaming", False) and isinstance(getattr(result, "content", None), bytes):
            parts = [result.content]
        else:
            for cb in getattr(result, "_callbacks", None) or ():  # Werkzeug's ClosingIterator: its Response's close
                owner = getattr(cb, "__self__", None)
                if owner is not None and getattr(owner, "is_sequence", False) and callable(getattr(owner, "get_data", None)):
                    parts = [owner.get_data()]
                    break
            it = getattr(getattr(result, "_next", None), "__self__", None)
            if parts is None and type(it).__name__ in ("list_iterator", "tuple_iterator"):
                reduced = it.__reduce__()  # (iter, (the list,), position): read without moving the iterator
                parts = list(reduced[1][0])[reduced[2] if len(reduced) > 2 else 0:]
        if parts is None:
            return True
        for part in parts:
            if tap is not None and isinstance(part, (bytes, bytearray)):
                tap.add(part)
    except Exception:
        pass
    return False


def install_http_hooks(rec):
    """Adds traceparent to outgoing HTTP calls and records each one as a hop:
       - http.client: HTTPS connections, urllib, requests and urllib3 all go through HTTPConnection.putrequest
       - httpx (what FastAPI services usually use, and SDKs such as OpenAI's), sync and async, through its
         transports' handle_request
       - aiohttp, through ClientSession._request"""
    conn_cls = http.client.HTTPConnection
    orig_put, orig_get = conn_cls.putrequest, conn_cls.getresponse
    https_cls = getattr(http.client, "HTTPSConnection", None)

    def putrequest(self, method, url, *args, **kwargs):
        orig_put(self, method, url, *args, **kwargs)
        try:
            scheme = "https" if https_cls is not None and isinstance(self, https_cls) else "http"
            if getattr(self, "_tunnel_host", None):  # HTTPS through a proxy: the real host, not the proxy
                host, port = self._tunnel_host, getattr(self, "_tunnel_port", None)
            else:
                host, port = self.host, getattr(self, "port", None)
            scheme, host, path = http_where(scheme, host, port, url)
            self._untangle = rec.start_hop(method, host, path, self.putheader, scheme=scheme)
            self._untangle_head = False  # the request line and headers not sent yet
        except Exception:
            self._untangle = None  # never break the program's own request

    def getresponse(self, *args, **kwargs):
        pending, self._untangle = getattr(self, "_untangle", None), None
        try:
            resp = orig_get(self, *args, **kwargs)
        except BaseException as e:
            rec.end_hop(pending, error=e)
            raise
        rec.end_hop(pending, status=resp.status)
        if pending and HEADERS:
            try:
                pending[1]["responseHeaders"] = header_pairs(resp.getheaders())
            except Exception:
                pass
        taps = body_taps(pending[1]) if pending else None
        if taps is not None:
            try:
                ctype, enc = resp.getheader("Content-Type"), resp.getheader("Content-Encoding")
                if is_event_stream(ctype):  # server-sent events: each as it's read, until the stream ends
                    tap = taps[1] = EventTap(pending, ctype, enc)
                    resp.fp = EndWatch(resp.fp, tap, bool(getattr(resp, "chunked", False)))
                    orig_close = resp.close

                    def close():
                        tap.ended("client")  # unless the server had ended it
                        return orig_close()
                    resp.close = close
                else:
                    taps[1] = BodyTap(ctype, enc)
                tee_reads(resp, taps[1], ("read", "read1", "readinto", "readline", "_safe_read"))
            except Exception:
                pass
        return resp

    orig_send = conn_cls.send

    def send(self, data):
        pending = getattr(self, "_untangle", None)
        if pending is not None:
            try:
                taps, hop = body_taps(pending[1]), pending[1]
                if hasattr(data, "read"):
                    if taps is not None:
                        taps[0].note = "<streamed from a file>"
                elif isinstance(data, (bytes, bytearray, memoryview)):
                    body = bytes(data)
                    if not getattr(self, "_untangle_head", True):  # the request line and headers come first, maybe with the body
                        self._untangle_head = True
                        head, sep, body = body.partition(b"\r\n\r\n")
                        fields = http.client.parse_headers(io.BytesIO(head.split(b"\r\n", 1)[-1] + b"\r\n\r\n"))
                        if HEADERS:
                            hop["requestHeaders"] = header_pairs(fields.items())
                        if taps is not None:
                            taps[0].kind, taps[0].encoding = fields.get("Content-Type", ""), fields.get("Content-Encoding")
                    if taps is not None:
                        taps[0].add(body)
            except Exception:
                pass
        return orig_send(self, data)

    conn_cls.send = send

    orig_end = conn_cls.endheaders

    def endheaders(self, *args, **kwargs):
        try:
            return orig_end(self, *args, **kwargs)  # connects and sends: where a refused connection fails
        except BaseException as e:
            pending, self._untangle = getattr(self, "_untangle", None), None
            rec.end_hop(pending, error=e)
            raise

    conn_cls.putrequest, conn_cls.getresponse, conn_cls.endheaders = putrequest, getresponse, endheaders

    def httpx_hooks():
        import httpx

        def begin(request):
            try:
                url = request.url
                path = url.raw_path.decode("ascii", "replace") if isinstance(url.raw_path, bytes) else str(url.raw_path)
                scheme, host, path = http_where(url.scheme, url.host, url.port, path)
                return rec.start_hop(request.method, host, path, lambda k, v: request.headers.__setitem__(k, v), scheme=scheme)
            except Exception:
                return None

        class TapStream(httpx.SyncByteStream):
            def __init__(self, inner, tap):
                self.inner, self.tap = inner, tap

            def __iter__(self):
                for chunk in self.inner:
                    self.tap.add(chunk)
                    yield chunk
                if isinstance(self.tap, EventTap):
                    self.tap.ended("server")

            def close(self):
                if isinstance(self.tap, EventTap):
                    self.tap.ended("client")  # unless the server had ended it
                self.inner.close()

        class AsyncTapStream(httpx.AsyncByteStream):
            def __init__(self, inner, tap):
                self.inner, self.tap = inner, tap

            async def __aiter__(self):
                async for chunk in self.inner:
                    self.tap.add(chunk)
                    yield chunk
                if isinstance(self.tap, EventTap):
                    self.tap.ended("server")

            async def aclose(self):
                if isinstance(self.tap, EventTap):
                    self.tap.ended("client")
                await self.inner.aclose()

        def request_body(pending, request):
            taps = body_taps(pending[1]) if pending else None
            if taps is not None:
                try:
                    taps[0].kind, taps[0].encoding = request.headers.get("content-type", ""), request.headers.get("content-encoding")
                    taps[0].add(request.content)
                except Exception:
                    taps[0].note = "<streamed>"  # a generator or file: not read here
            return taps

        def response_body(taps, resp, wrapper, pending=None):
            if taps is not None:
                try:
                    ctype, enc = resp.headers.get("content-type"), resp.headers.get("content-encoding")
                    taps[1] = EventTap(pending, ctype, enc) if pending and is_event_stream(ctype) else BodyTap(ctype, enc)
                    resp.stream = wrapper(resp.stream, taps[1])
                except Exception:
                    pass

        def keep_headers(pending, request=None, resp=None):
            if pending and HEADERS:
                try:
                    if request is not None:
                        pending[1]["requestHeaders"] = header_pairs(request.headers.multi_items())
                    if resp is not None:
                        pending[1]["responseHeaders"] = header_pairs(resp.headers.multi_items())
                except Exception:
                    pass

        sync_orig = httpx.HTTPTransport.handle_request

        def handle_request(self, request):
            pending = begin(request)
            keep_headers(pending, request)
            taps = request_body(pending, request)
            try:
                resp = sync_orig(self, request)
            except BaseException as e:
                rec.end_hop(pending, error=e)
                raise
            rec.end_hop(pending, status=resp.status_code)
            keep_headers(pending, resp=resp)
            response_body(taps, resp, TapStream, pending)
            return resp

        async_orig = httpx.AsyncHTTPTransport.handle_async_request

        async def handle_async_request(self, request):
            pending = begin(request)
            keep_headers(pending, request)
            taps = request_body(pending, request)
            try:
                resp = await async_orig(self, request)
            except BaseException as e:
                rec.end_hop(pending, error=e)
                raise
            rec.end_hop(pending, status=resp.status_code)
            keep_headers(pending, resp=resp)
            response_body(taps, resp, AsyncTapStream, pending)
            return resp

        httpx.HTTPTransport.handle_request = handle_request
        httpx.AsyncHTTPTransport.handle_async_request = handle_async_request
    when_imported("httpx", httpx_hooks)


class ContentTap:
    """In place of an aiohttp response's content (a StreamReader, whose methods can't be wrapped: it has __slots__),
    for an event stream: what the program reads goes to an EventTap, and a read that finds the end means the server
    ended the stream. Everything else goes to the real reader."""

    def __init__(self, inner, tap):
        self._inner, self._tap, self._busy = inner, tap, 0

    def _wrap(name):
        async def reader(self, *args, **kwargs):
            self._busy += 1
            try:
                got = await getattr(self._inner, name)(*args, **kwargs)
            finally:
                self._busy -= 1
            if self._busy == 0:
                data = got[0] if isinstance(got, tuple) else got  # readchunk: (data, end of chunk)
                if data:
                    self._tap.add(data)
                elif self._inner.at_eof():
                    self._tap.ended("server")
            return got
        reader.__name__ = name
        return reader
    readline, readuntil, read = _wrap("readline"), _wrap("readuntil"), _wrap("read")
    readany, readchunk, readexactly = _wrap("readany"), _wrap("readchunk"), _wrap("readexactly")
    del _wrap

    def __aiter__(self):  # async for line in resp.content
        return self._lines()

    async def _lines(self):
        while True:
            line = await self.readline()
            if not line:
                return
            yield line

    async def iter_chunked(self, n):
        while True:
            data = await self.read(n)
            if not data:
                return
            yield data

    async def iter_any(self):
        while True:
            data = await self.readany()
            if not data:
                return
            yield data

    async def iter_chunks(self):
        while True:
            got = await self.readchunk()
            if got == (b"", False):
                return
            yield got

    def __getattr__(self, name):
        return getattr(self._inner, name)


def watch_aiohttp_events(resp, taps, pending):
    """An aiohttp response with server-sent events: resp.content becomes a ContentTap, and releasing or closing the
    response before the end means this program stopped reading."""
    tap = taps[1] = EventTap(pending, resp.headers.get("Content-Type"))  # aiohttp has already decompressed it
    content = resp.content
    resp.content = ContentTap(content, tap)
    for name in ("release", "close"):
        orig = getattr(resp, name, None)
        if orig is not None:
            def stop(*args, _orig=orig, **kwargs):
                if content.at_eof():  # everything the server sent was read: it had ended the stream
                    tap.ended("server")
                tap.ended("client")  # unless the server had ended it
                return _orig(*args, **kwargs)
            setattr(resp, name, stop)


WS_DIAL = contextvars.ContextVar("untangle_ws_dial", default=None)  # aiohttp: inside ws_connect, [its pending hop]


def install_aiohttp_hooks(rec):
    """aiohttp's client: every request goes through ClientSession._request (session.get(), .post(), ...). ws_connect
    sends its handshake through it too: that request becomes a "ws" hop (see WsClient), and the connection's
    ClientWebSocketResponse notes its messages and how it closed."""
    def aiohttp_hooks():
        import aiohttp
        from multidict import CIMultiDict
        from yarl import URL
        cls = aiohttp.ClientSession
        if getattr(cls._request, "_untangle", False):
            return
        orig = cls._request

        async def _request(self, method, str_or_url, *args, **kwargs):
            pending, dial = None, WS_DIAL.get()
            if dial is not None:
                if dial:  # a second request inside ws_connect (a redirect): not the handshake
                    dial = None
                else:
                    WS_DIAL.set(None)
            try:
                url = URL(str_or_url) if not isinstance(str_or_url, URL) else str_or_url
                base = getattr(self, "_base_url", None)
                if base is not None and not url.is_absolute():
                    url = base.join(url)
                if kwargs.get("params"):
                    url = url.extend_query(kwargs["params"])
                headers = CIMultiDict(kwargs.get("headers") or {})  # a copy: the caller's headers stay as they were
                scheme, host, path = http_where(url.scheme, url.host, url.port, url.raw_path_qs)
                if dial is not None:
                    scheme = {"http": "ws", "https": "wss"}.get(scheme, scheme)
                    pending = rec.start_hop("WS", host, path, headers.__setitem__, kind="ws", scheme=scheme)
                    dial.append(pending)
                else:
                    pending = rec.start_hop(str(method).upper(), host, path, headers.__setitem__, scheme=scheme)
                if pending is not None:
                    kwargs["headers"] = headers
            except Exception:
                pending = None
            taps = body_taps(pending[1]) if pending and dial is None else None
            if taps is not None:
                try:
                    given = kwargs.get("headers") or {}
                    if kwargs.get("json") is not None:
                        taps[0].kind = "application/json"
                        taps[0].add(json.dumps(kwargs["json"], default=str))
                    elif isinstance(kwargs.get("data"), (bytes, bytearray, str)):
                        taps[0].kind = given.get("Content-Type", "")
                        taps[0].add(kwargs["data"])
                    elif isinstance(kwargs.get("data"), dict):
                        taps[0].kind = "application/x-www-form-urlencoded"
                        taps[0].add(urllib.parse.urlencode(kwargs["data"]))
                    elif kwargs.get("data") is not None:
                        taps[0].note = "<streamed>"
                except Exception:
                    pass
            try:
                resp = await orig(self, method, str_or_url, *args, **kwargs)
            except BaseException as e:
                rec.end_hop(pending, error=e)
                raise
            if dial is not None and pending:  # the WebSocket handshake: the hop lasts until the connection closes
                pending[1]["status"] = resp.status
            else:
                rec.end_hop(pending, status=resp.status)
            if pending and HEADERS:
                try:  # what was really sent: the session's defaults and aiohttp's own (Host, User-Agent...) included
                    pending[1]["requestHeaders"] = header_pairs(resp.request_info.headers.items())
                    pending[1]["responseHeaders"] = header_pairs(resp.headers.items())
                except Exception:
                    pass
            if taps is not None and is_event_stream(resp.headers.get("Content-Type")):
                try:
                    watch_aiohttp_events(resp, taps, pending)
                except Exception:
                    pass
            elif taps is not None:
                try:
                    tap = taps[1] = BodyTap(resp.headers.get("Content-Type"))  # aiohttp has already decompressed it
                    read = resp.read

                    async def read_and_keep():
                        body = await read()
                        if not tap.buf:
                            tap.add(body)
                        return body
                    resp.read = read_and_keep  # json() and text() call it too
                except Exception:
                    pass
            return resp

        _request._untangle = True
        cls._request = _request

        orig_ws = getattr(cls, "_ws_connect", None)
        WSR = getattr(aiohttp, "ClientWebSocketResponse", None)
        if orig_ws is None or WSR is None:
            return

        async def _ws_connect(self, url, *args, **kwargs):
            dial = []
            token = WS_DIAL.set(dial)
            try:
                ws = await orig_ws(self, url, *args, **kwargs)
            except BaseException as e:
                if dial and dial[0]:
                    req, hop = dial[0]
                    if "error" not in hop:
                        hop["end"] = req.since(time.perf_counter())
                        hop["error"] = describe_error(type(e), e)
                raise
            finally:
                WS_DIAL.reset(token)
            if dial and dial[0]:
                ws_opened(dial[0], ws, lambda w: (w.close_code or 1006, None, None) if w.closed else None, dial[0][1].get("status", 101),
                          protocol=getattr(ws, "protocol", None))
            return ws
        functools.update_wrapper(_ws_connect, orig_ws)
        cls._ws_connect = _ws_connect

        from aiohttp import WSMsgType

        def tap_of(ws):
            return ws.__dict__.get("_untangle_ws") if hasattr(ws, "__dict__") else None

        def sender(name):
            orig_send = getattr(WSR, name)

            async def send(self, data, *args, **kwargs):
                tap = tap_of(self)
                if tap is None or tap.sending or (name == "send_frame" and (args[:1] or [kwargs.get("opcode")])[0] not in (WSMsgType.TEXT, WSMsgType.BINARY)):
                    return await orig_send(self, data, *args, **kwargs)
                t, tap.sending = time.perf_counter(), True
                try:
                    result = await orig_send(self, data, *args, **kwargs)
                finally:
                    tap.sending = False
                if name == "send_json":
                    data = kwargs.get("dumps", json.dumps)(data)
                elif name == "send_frame" and args[:1] == (WSMsgType.TEXT,) and isinstance(data, (bytes, bytearray)):
                    data = bytes(data).decode("utf-8", "replace")
                tap.message("out", data, t)
                return result
            functools.update_wrapper(send, orig_send)
            setattr(WSR, name, send)
        for name in ("send_str", "send_bytes", "send_json", "send_frame"):
            if hasattr(WSR, name):
                sender(name)
        orig_receive, orig_close = WSR.receive, WSR.close

        async def receive(self, *args, **kwargs):
            msg = await orig_receive(self, *args, **kwargs)
            tap = tap_of(self)
            if tap is not None:
                if msg.type in (WSMsgType.TEXT, WSMsgType.BINARY):
                    tap.message("in", msg.data)
                elif msg.type == WSMsgType.CLOSE:
                    c = tap.hop.get("close")
                    if c is not None and c.get("by") == "server" and msg.extra and "reason" not in c:
                        c["reason"] = str(msg.extra)[:200]
                elif msg.type in (WSMsgType.CLOSED, WSMsgType.ERROR):
                    tap.check()
            return msg

        async def close(self, *args, **kwargs):
            tap = tap_of(self)
            if tap is not None and "close" not in tap.hop and not getattr(self, "_closed", False):
                if getattr(self, "_closing", False) and getattr(self, "_close_code", None) is not None:
                    tap.closed(self._close_code, "server")  # receive() got the server's close and answers it (autoclose)
                else:
                    reason = kwargs.get("message") or b""
                    tap.closed(kwargs.get("code", 1000), "client", reason or None)
            return await orig_close(self, *args, **kwargs)
        for name, fn, wrapped in (("receive", receive, orig_receive), ("close", close, orig_close)):
            functools.update_wrapper(fn, wrapped)
            setattr(WSR, name, fn)
    when_imported("aiohttp", aiohttp_hooks)


def _ws_close_state(p):
    """How a websockets connection closed, from its protocol object (the new API's conn.protocol, or the legacy
    connection itself): (code, by, reason), or None while it's open."""
    rcvd, sent, first = getattr(p, "close_rcvd", None), getattr(p, "close_sent", None), getattr(p, "close_rcvd_then_sent", None)
    if first is not None:  # the closing handshake happened: True when the server started it
        frame = rcvd if first else sent
        return (getattr(frame, "code", 1005), "server" if first else "client", getattr(frame, "reason", None))
    state = getattr(p, "state", None)
    if state is not None and getattr(state, "name", "") == "CLOSED":
        if sent is not None:
            return (sent.code, "client", sent.reason)
        if rcvd is not None:
            return (rcvd.code, "server", rcvd.reason)
        return (1006, None, None)  # the connection was lost without a closing handshake
    return None


def _ws_extra_headers(given, added):
    """The handshake headers given to websockets (None, a dict, websockets' Headers, or pairs) plus ours, as pairs."""
    if not added:
        return given
    if given is None:
        items = []
    elif hasattr(given, "raw_items"):
        items = list(given.raw_items())
    elif hasattr(given, "items"):
        items = list(given.items())
    else:
        items = list(given)
    return items + added


def _ws_wrap_messages(rec, cls, is_async, closed_error):
    """send, recv and close of a websockets client connection class (asyncio, sync or legacy): note the messages
    and how it closed, on connections that have a WsClient. The server's connections are other classes."""
    if getattr(cls.send, "_untangle", False):
        return
    send, recv, close = cls.send, cls.recv, cls.close

    def tap_of(conn):
        return conn.__dict__.get("_untangle_ws") if hasattr(conn, "__dict__") else None

    if is_async:
        async def send_(self, message, *args, **kwargs):
            tap, t = tap_of(self), time.perf_counter()
            try:
                result = await send(self, message, *args, **kwargs)
            except BaseException:
                if tap:
                    tap.check()
                raise
            if tap:
                tap.message("out", message, t)
            return result

        async def recv_(self, *args, **kwargs):
            tap = tap_of(self)
            try:
                message = await recv(self, *args, **kwargs)
            except BaseException as e:
                if tap and isinstance(e, closed_error):
                    tap.check()
                raise
            if tap:
                tap.message("in", message)
            return message

        async def close_(self, *args, **kwargs):
            try:
                return await close(self, *args, **kwargs)
            finally:
                tap = tap_of(self)
                if tap:
                    tap.check()
    else:
        def send_(self, message, *args, **kwargs):
            tap, t = tap_of(self), time.perf_counter()
            try:
                result = send(self, message, *args, **kwargs)
            except BaseException:
                if tap:
                    tap.check()
                raise
            if tap:
                tap.message("out", message, t)
            return result

        def recv_(self, *args, **kwargs):
            tap = tap_of(self)
            try:
                message = recv(self, *args, **kwargs)
            except BaseException as e:
                if tap and isinstance(e, closed_error):
                    tap.check()
                raise
            if tap:
                tap.message("in", message)
            return message

        def close_(self, *args, **kwargs):
            try:
                return close(self, *args, **kwargs)
            finally:
                tap = tap_of(self)
                if tap:
                    tap.check()
    for name, fn, orig in (("send", send_, send), ("recv", recv_, recv), ("close", close_, close)):
        functools.update_wrapper(fn, orig)
        fn._untangle = True
        setattr(cls, name, fn)


def install_websocket_hooks(rec):
    """Outgoing WebSocket connections: websockets (its asyncio client, websockets.connect, the sync client and the
    legacy one) and websocket-client (WebSocket, create_connection, WebSocketApp). The handshake gets a traceparent
    header and starts a hop of kind "ws" (method "WS"), which stays open until the connection closes; see WsClient.
    aiohttp's ws_connect is in install_aiohttp_hooks."""
    def websockets_hooks():
        from websockets.exceptions import ConnectionClosed
        def where(u):
            return http_where("wss" if getattr(u, "secure", False) else "ws", getattr(u, "host", ""), getattr(u, "port", None),
                              getattr(u, "resource_name", None) or "/")

        def hook_new(cls, is_async):  # websockets.asyncio.client / websockets.sync.client: handshake(additional_headers, ...)
            if getattr(cls.handshake, "_untangle", False):
                return
            orig = cls.handshake

            def start(self, args, kwargs):
                added, pending = [], None
                try:
                    p = self.protocol
                    scheme, host, path = where(getattr(p, "uri", None) or p.wsuri)  # websockets 15 renamed it
                    pending = rec.start_hop("WS", host, path, lambda k, v: added.append((k, v)), kind="ws", scheme=scheme)
                    if pending is not None:
                        if args:
                            args = (_ws_extra_headers(args[0], added),) + tuple(args[1:])
                        else:
                            kwargs["additional_headers"] = _ws_extra_headers(kwargs.get("additional_headers"), added)
                except Exception:
                    pending = None
                return pending, args, kwargs

            def opened(self, pending):
                try:
                    ws_opened(pending, self, lambda c: _ws_close_state(c.protocol), self.response.status_code,
                              self.request.headers.raw_items(), self.response.headers.raw_items(), getattr(self, "subprotocol", None))
                except Exception:
                    pass
            if is_async:
                async def handshake(self, *args, **kwargs):
                    pending, args, kwargs = start(self, args, kwargs)
                    try:
                        await orig(self, *args, **kwargs)
                    except BaseException as e:
                        ws_failed(pending, e)
                        raise
                    opened(self, pending)
            else:
                def handshake(self, *args, **kwargs):
                    pending, args, kwargs = start(self, args, kwargs)
                    try:
                        orig(self, *args, **kwargs)
                    except BaseException as e:
                        ws_failed(pending, e)
                        raise
                    opened(self, pending)
            functools.update_wrapper(handshake, orig)
            handshake._untangle = True
            cls.handshake = handshake
            _ws_wrap_messages(rec, cls, is_async, ConnectionClosed)

        for mod, is_async in (("websockets.asyncio.client", True), ("websockets.sync.client", False)):
            try:
                hook_new(importlib.import_module(mod).ClientConnection, is_async)
            except Exception:
                pass
        try:  # websockets before 13, and websockets.legacy.client after (deprecated, but still used)
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                legacy = importlib.import_module("websockets.legacy.client")
            cls = legacy.WebSocketClientProtocol
            if not getattr(cls.handshake, "_untangle", False):
                orig_legacy = cls.handshake

                async def legacy_handshake(self, wsuri, *args, **kwargs):
                    added, pending = [], None
                    try:
                        scheme, host, path = where(wsuri)
                        pending = rec.start_hop("WS", host, path, lambda k, v: added.append((k, v)), kind="ws", scheme=scheme)
                        if pending is not None:  # websockets 14 reads self.extra_headers; older versions the argument
                            self.extra_headers = _ws_extra_headers(getattr(self, "extra_headers", None), added)
                            if len(args) >= 4:  # origin, available_extensions, available_subprotocols, extra_headers
                                args = tuple(args[:3]) + (_ws_extra_headers(args[3], added),) + tuple(args[4:])
                            elif "extra_headers" in kwargs:
                                kwargs["extra_headers"] = self.extra_headers
                    except Exception:
                        pending = None
                    try:
                        await orig_legacy(self, wsuri, *args, **kwargs)
                    except BaseException as e:
                        ws_failed(pending, e)
                        raise
                    try:
                        ws_opened(pending, self, _ws_close_state, 101, self.request_headers.raw_items(), self.response_headers.raw_items(),
                                  getattr(self, "subprotocol", None))
                    except Exception:
                        pass
                functools.update_wrapper(legacy_handshake, orig_legacy)
                legacy_handshake._untangle = True
                cls.handshake = legacy_handshake
                _ws_wrap_messages(rec, cls, True, ConnectionClosed)
        except Exception:
            pass

    when_imported("websockets", websockets_hooks)

    def websocket_client_hooks():
        import websocket as wsc
        WS, ABNF = wsc.WebSocket, wsc.ABNF
        if getattr(WS.connect, "_untangle", False):
            return
        orig_connect, orig_send, orig_frame, orig_data = WS.connect, WS.send, WS.recv_frame, WS.recv_data_frame

        def close_frame(data):
            data = bytes(data or b"")
            code = struct.unpack("!H", data[:2])[0] if len(data) >= 2 else 1005
            return code, data[2:].decode("utf-8", "replace") or None

        def probe(ws):
            return None if getattr(ws, "connected", False) else (1006, None, None)

        def connect(self, url, **options):
            added, pending = [], None
            try:
                u = urllib.parse.urlsplit(url)
                scheme, host, path = http_where(u.scheme, u.hostname, u.port, (u.path or "/") + ("?" + u.query if u.query else ""))
                pending = rec.start_hop("WS", host, path, lambda k, v: added.append((k, v)), kind="ws", scheme=scheme)
                if pending is not None:
                    header = options.get("header")
                    if isinstance(header, dict):
                        options["header"] = dict(header, **dict(added))
                    else:
                        options["header"] = list(header or []) + ["%s: %s" % kv for kv in added]
            except Exception:
                pending = None
            try:
                result = orig_connect(self, url, **options)
            except BaseException as e:
                ws_failed(pending, e)
                raise
            try:
                header = options.get("header") or []
                sent = header.items() if isinstance(header, dict) else [h.split(":", 1) for h in header if ":" in h]
                ws_opened(pending, self, probe, self.getstatus() or 101, [(k.strip(), v.strip()) for k, v in sent],
                          (self.getheaders() or {}).items(), self.getsubprotocol())
            except Exception:
                pass
            return result

        def send(self, payload, opcode=ABNF.OPCODE_TEXT):
            tap = self.__dict__.get("_untangle_ws")
            if tap is not None:
                if opcode == ABNF.OPCODE_CLOSE:  # close() and send_close(); an answer to the server's close is already noted
                    code, reason = close_frame(payload)
                    tap.closed(code, "client", reason)
                elif opcode in (ABNF.OPCODE_TEXT, ABNF.OPCODE_BINARY):
                    t = time.perf_counter()
                    result = orig_send(self, payload, opcode)
                    tap.message("out", payload, t)
                    return result
            return orig_send(self, payload, opcode)

        def recv_frame(self):
            try:
                frame = orig_frame(self)
            except BaseException as e:
                tap = self.__dict__.get("_untangle_ws")
                if tap is not None and type(e).__name__ == "WebSocketConnectionClosedException":
                    tap.closed(1006)
                raise
            tap = self.__dict__.get("_untangle_ws")
            if tap is not None and frame is not None and frame.opcode == ABNF.OPCODE_CLOSE:
                code, reason = close_frame(frame.data)
                tap.closed(code, "server", reason)  # unless this program closed first (then it's the server's answer)
            return frame

        def recv_data_frame(self, *args, **kwargs):  # recv(), recv_data() and WebSocketApp all read messages here
            opcode, frame = orig_data(self, *args, **kwargs)
            tap = self.__dict__.get("_untangle_ws")
            if tap is not None and opcode in (ABNF.OPCODE_TEXT, ABNF.OPCODE_BINARY):
                data = getattr(frame, "data", b"")
                tap.message("in", data.decode("utf-8", "replace") if opcode == ABNF.OPCODE_TEXT and isinstance(data, (bytes, bytearray)) else data)
            return opcode, frame
        for name, fn, orig in (("connect", connect, orig_connect), ("send", send, orig_send), ("recv_frame", recv_frame, orig_frame),
                               ("recv_data_frame", recv_data_frame, orig_data)):
            functools.update_wrapper(fn, orig)
            fn._untangle = True
            setattr(WS, name, fn)
    when_imported("websocket", websocket_client_hooks)


def key_text(key):
    """A message key as short text (keys are often bytes)."""
    if isinstance(key, (bytes, bytearray)):
        try:
            key = bytes(key).decode("utf-8")
        except UnicodeDecodeError:
            return "<%d bytes>" % len(key)
    text = str(key)
    return text if len(text) <= 40 else text[:37] + "..."


EVENT_ID_HEADERS = ("id", "event_id", "eventId", "eventid", "ce_id", "message_id", "messageId")


def header_value(headers, name="traceparent"):
    """A header from Kafka message headers: a list of (name, bytes) pairs, or a dict (confluent-kafka)."""
    if not headers:
        return None
    pairs = headers.items() if isinstance(headers, dict) else headers
    for pair in pairs:
        try:
            k, v = pair[0], pair[1]
        except Exception:
            continue
        if k == name:
            return v.decode("latin-1") if isinstance(v, (bytes, bytearray)) else (None if v is None else str(v))
    return None


def with_traceparent(headers, value):
    """headers (list of pairs, dict, or None) with traceparent set; always returns a new list of (str, bytes)."""
    pairs = list(headers.items()) if isinstance(headers, dict) else list(headers or [])
    pairs = [p for p in pairs if not (isinstance(p, (tuple, list)) and p and p[0] == "traceparent")]
    pairs.append(("traceparent", value.encode("latin-1")))
    return pairs


def record_info(msg):
    """topic, partition, offset, key and traceparent of a consumed message, from any of the three clients."""
    try:
        if callable(getattr(msg, "topic", None)):  # confluent-kafka Message: methods
            if msg.error():
                return None
            info = {"topic": msg.topic(), "partition": msg.partition(), "offset": msg.offset(), "key": msg.key(), "headers": msg.headers()}
        else:  # aiokafka and kafka-python ConsumerRecord: attributes
            info = {"topic": msg.topic, "partition": msg.partition, "offset": msg.offset, "key": msg.key, "headers": getattr(msg, "headers", None)}
    except Exception:
        return None
    headers = info.pop("headers")
    info["traceparent"] = header_value(headers)
    # The event's id, which Debezium's outbox router puts in an "id" header (others: event_id, ce_id for
    # CloudEvents...): a message that came through an outbox table is matched to the request that wrote it.
    info["eventId"] = next((v for v in (header_value(headers, n) for n in EVENT_ID_HEADERS) if v), None)
    if info["key"] is not None:
        info["key"] = key_text(info["key"])
    try:  # for the payload and headers of the message (see message_details), turned into text only if it's kept
        info["_value"] = msg.value() if callable(getattr(msg, "value", None)) else getattr(msg, "value", None)
    except Exception:
        info["_value"] = None
    info["_headers"] = headers
    return info


def payload_text(value):
    """A Kafka message's value as text: JSON with secrets hidden, other text, or "<1234 bytes>". A value not yet
    serialized (a value_serializer is set) is shown as it was given: a dict, a pydantic model, a dataclass..."""
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray, memoryview, str)):
        data = value.encode("utf-8", "replace") if isinstance(value, str) else bytes(value)
        return body_text(data[:MAX_BODY_BYTES], None, None, len(data) > MAX_BODY_BYTES)
    try:
        if hasattr(value, "model_dump"):
            value = value.model_dump(mode="json")
        elif hasattr(value, "__dataclass_fields__"):
            import dataclasses
            value = dataclasses.asdict(value)
    except Exception:
        pass
    if isinstance(value, (dict, list, int, float, bool)):
        text = json.dumps(hide_secrets(value), ensure_ascii=False, default=str)
        return text if len(text) <= MAX_BODY_TEXT else text[:MAX_BODY_TEXT] + " … (the rest not kept)"
    return short(value)


MAX_STREAM_MESSAGES = 5  # of a gRPC stream, the first ones are kept (and all are counted)


def trimmed(msg, left, hide=False):
    """A copy of a protobuf message with about left[0] characters of it (what's left is counted down in there; at 0 or
    below, some is missing): all of it would take long to make into text of which only the start is kept."""
    def clip(v):
        n = len(v) if isinstance(v, (str, bytes)) else 8
        left[0] -= n
        return v[:left[0]] if left[0] < 0 and n > 8 and -left[0] < n else v
    small = type(msg)()
    for field, v in msg.ListFields():
        if left[0] <= 0:
            break
        name, inner = field.name, lambda x: trimmed(x, left, hide)
        left[0] -= len(name)
        if hide and SECRET.search(name):
            if isinstance(v, str):
                setattr(small, name, noted(v))
        elif hasattr(v, "ListFields"):
            getattr(small, name).SetInParent()
            getattr(small, name).CopyFrom(inner(v))
        elif isinstance(v, (str, bytes, int, float)):
            setattr(small, name, clip(v))
        else:  # a map, or a repeated field
            to, pairs = getattr(small, name), hasattr(v, "items")
            for k in v:
                if left[0] <= 0:
                    break
                x = v[k] if pairs else k
                if hasattr(x, "ListFields"):
                    (to[k] if pairs else to.add()).CopyFrom(inner(x))
                elif pairs:
                    to[k] = clip(x)
                else:
                    to.append(clip(x))
    return small


def message_value(msg):
    """A gRPC message as plain data: protobuf through json_format (field names as in the .proto), a dict (JSON
    serializers) as it is, bytes as text when they read as text."""
    if hasattr(msg, "DESCRIPTOR") and hasattr(msg, "ListFields"):
        try:
            from google.protobuf import json_format
            try:
                return json_format.MessageToDict(trimmed(msg, [MAX_BODY_TEXT * 4]), preserving_proto_field_name=True)
            except Exception:  # an extension, or an Any cut in the middle
                return json_format.MessageToDict(msg, preserving_proto_field_name=True)
        except Exception:
            return short(msg)
    if isinstance(msg, (bytes, bytearray, memoryview)):
        return payload_text(msg)
    try:
        if hasattr(msg, "model_dump"):
            return msg.model_dump(mode="json")
        if hasattr(msg, "__dataclass_fields__"):
            import dataclasses
            return dataclasses.asdict(msg)
    except Exception:
        pass
    return msg if isinstance(msg, (dict, list, str, int, float, bool)) or msg is None else short(msg)


class MessageTap:
    """The messages of one side of a gRPC call: one, or the first MAX_STREAM_MESSAGES of a stream and a count."""
    __slots__ = ("items", "count", "stream")

    def __init__(self, stream=False):
        self.items, self.count, self.stream = [], 0, stream

    def add(self, msg):
        self.count += 1
        if len(self.items) < MAX_STREAM_MESSAGES:
            try:
                self.items.append(message_value(msg))
            except Exception:
                self.items.append("<message>")

    def text(self):
        if not self.count:
            return None
        value = hide_secrets(self.items if self.stream else self.items[0])
        text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str)
        if len(text) > MAX_BODY_TEXT:
            text = text[:MAX_BODY_TEXT] + " …"
        if self.stream:
            text += " (%d message%s%s)" % (self.count, "" if self.count == 1 else "s", ", the first %d shown" % len(self.items) if self.count > len(self.items) else "")
        return text


def tee_iter(items, tap):
    """A request or response stream, passed on unchanged, its messages going to tap as they go by."""
    for m in items:
        tap.add(m)
        yield m


async def tee_aiter(items, tap):
    async for m in items:
        tap.add(m)
        yield m


def message_details(target, value, headers):
    """Adds a message's payload and headers to a hop or a recording's messaging (UNTANGLE_BODIES and
    UNTANGLE_HEADERS turn them off)."""
    try:
        if BODIES:
            text = payload_text(value)
            if text:
                target["payload"] = text
        if HEADERS and headers:
            pairs = header_pairs(headers.items() if isinstance(headers, dict) else headers)
            if pairs:
                target["headers"] = pairs
    except Exception:
        pass


def install_kafka_hooks(rec):
    """Kafka, for the three common clients, if installed. Sending adds a traceparent header and records a "kafka"
    hop; receiving starts a recording per message (or per batch) that continues the producer's trace and ends
    when the consumer fetches again. aiokafka and kafka-python classes are patched; confluent-kafka's are C types
    that can't be changed, so the module gets subclasses before the program imports from it."""
    import functools
    import inspect

    def bind_send(orig):
        sig = inspect.signature(orig)

        def prepared(args, kwargs):
            bound = sig.bind(*args, **kwargs)
            topic = bound.arguments.get("topic")
            value = rec.start_publish(topic, bound.arguments.get("key"), bound.arguments.get("value"), bound.arguments.get("headers"))
            if value is not None:
                bound.arguments["headers"] = with_traceparent(bound.arguments.get("headers"), value)
            return bound.args, bound.kwargs
        return prepared

    def wrap_send(cls, name, is_async):
        orig = getattr(cls, name)
        prepared = bind_send(orig)
        if is_async:
            @functools.wraps(orig)
            async def send(*args, **kwargs):
                try:
                    args, kwargs = prepared(args, kwargs)
                except Exception:
                    pass
                return await orig(*args, **kwargs)
        else:
            @functools.wraps(orig)
            def send(*args, **kwargs):
                try:
                    args, kwargs = prepared(args, kwargs)
                except Exception:
                    pass
                return orig(*args, **kwargs)
        setattr(cls, name, send)

    def started(consumer, result, many=False):
        try:
            if many:  # a batch: {TopicPartition: [records]}, or a list of messages
                msgs = [m for batch in result.values() for m in batch] if isinstance(result, dict) else list(result or [])
            else:
                msgs = [result] if result is not None else []
            records = [r for r in (record_info(m) for m in msgs) if r]
            group = getattr(consumer, "_group_id", None) or (getattr(consumer, "config", {}) or {}).get("group_id")
            rec.message_start(consumer, records, group if isinstance(group, str) else None)
        except Exception:
            pass

    def wrap_receive(cls, name, is_async, many=False):
        # Receive methods call each other (aiokafka's __anext__ awaits getone): only the outermost one counts.
        orig = getattr(cls, name)
        if is_async:
            @functools.wraps(orig)
            async def receive(self, *args, **kwargs):
                if getattr(self, "_untangle_receiving", False):
                    return await orig(self, *args, **kwargs)
                rec.message_done(self)
                self._untangle_receiving = True
                try:
                    result = await orig(self, *args, **kwargs)
                finally:
                    self._untangle_receiving = False
                started(self, result, many)
                return result
        else:
            @functools.wraps(orig)
            def receive(self, *args, **kwargs):
                if getattr(self, "_untangle_receiving", False):
                    return orig(self, *args, **kwargs)
                rec.message_done(self)
                self._untangle_receiving = True
                try:
                    result = orig(self, *args, **kwargs)
                finally:
                    self._untangle_receiving = False
                started(self, result, many)
                return result
        setattr(cls, name, receive)

    def wrap_close(cls, name, is_async):
        orig = getattr(cls, name, None)
        if orig is None:
            return
        if is_async:
            @functools.wraps(orig)
            async def close(self, *args, **kwargs):
                rec.message_done(self)
                return await orig(self, *args, **kwargs)
        else:
            @functools.wraps(orig)
            def close(self, *args, **kwargs):
                rec.message_done(self)
                return orig(self, *args, **kwargs)
        setattr(cls, name, close)

    def aiokafka_hooks():
        import aiokafka
        wrap_send(aiokafka.AIOKafkaProducer, "send", True)
        for name in ("__anext__", "getone"):
            wrap_receive(aiokafka.AIOKafkaConsumer, name, True)
        wrap_receive(aiokafka.AIOKafkaConsumer, "getmany", True, many=True)
        wrap_close(aiokafka.AIOKafkaConsumer, "stop", True)
    when_imported("aiokafka", aiokafka_hooks)

    def kafka_hooks():
        import kafka
        wrap_send(kafka.KafkaProducer, "send", False)
        wrap_receive(kafka.KafkaConsumer, "__next__", False)
        wrap_receive(kafka.KafkaConsumer, "poll", False, many=True)
        wrap_close(kafka.KafkaConsumer, "close", False)
    when_imported("kafka", kafka_hooks)

    def confluent_kafka_hooks():
        import confluent_kafka
        base_producer, base_consumer = confluent_kafka.Producer, confluent_kafka.Consumer

        class Producer(base_producer):
            # produce(topic, [value], [key], [partition], [on_delivery], [timestamp], [headers])
            def produce(self, topic, *args, **kwargs):
                try:
                    key = kwargs.get("key", args[1] if len(args) > 1 else None)
                    payload = kwargs.get("value", args[0] if args else None)
                    value = rec.start_publish(topic, key, payload, args[5] if len(args) > 5 else kwargs.get("headers"))
                    if value is not None:
                        if len(args) > 5:
                            args = args[:5] + (with_traceparent(args[5], value),) + args[6:]
                        else:
                            kwargs["headers"] = with_traceparent(kwargs.get("headers"), value)
                except Exception:
                    pass
                return super().produce(topic, *args, **kwargs)

        class Consumer(base_consumer):
            def __init__(self, *args, **kwargs):  # Consumer(config_dict) or Consumer(**config)
                super().__init__(*args, **kwargs)
                config = args[0] if args and isinstance(args[0], dict) else kwargs
                self._untangle_group = config.get("group.id") if isinstance(config.get("group.id"), str) else None

            def poll(self, *args, **kwargs):
                rec.message_done(self)
                msg = super().poll(*args, **kwargs)
                if msg is not None:
                    records = [r for r in [record_info(msg)] if r]
                    rec.message_start(self, records, self._untangle_group)
                return msg

            def consume(self, *args, **kwargs):
                rec.message_done(self)
                msgs = super().consume(*args, **kwargs)
                rec.message_start(self, [r for r in (record_info(m) for m in msgs or []) if r], self._untangle_group)
                return msgs

            def close(self, *args, **kwargs):
                rec.message_done(self)
                return super().close(*args, **kwargs)

        Producer.__name__ = Producer.__qualname__ = "Producer"
        Consumer.__name__ = Consumer.__qualname__ = "Consumer"
        Producer.__module__ = Consumer.__module__ = getattr(base_producer, "__module__", "confluent_kafka")
        confluent_kafka.Producer, confluent_kafka.Consumer = Producer, Consumer
    when_imported("confluent_kafka", confluent_kafka_hooks)


MAX_SQL = 1000  # queries kept per request; more are counted (sqlSkipped)


def sql_text(statement):
    """A statement on one line, at most 4000 characters."""
    text = " ".join(str(statement).split())
    return text if len(text) <= 4000 else text[:3999] + "…"


def unwrap(value):
    """A JSON parameter's value: psycopg's Jsonb/Json (.obj), psycopg2's Json (.adapted). Their own repr would
    show the whole value, secrets included."""
    if type(value).__name__ in ("Jsonb", "Json"):
        for attr in ("obj", "adapted"):
            if hasattr(value, attr):
                return getattr(value, attr)
    return value


def unwrap_all(params):
    if isinstance(params, dict):
        return {k: unwrap(v) for k, v in params.items()}
    if isinstance(params, (list, tuple)):
        return type(params)(unwrap_all(p) if isinstance(p, (dict, list, tuple)) else unwrap(p) for p in params)
    return params


def sql_params(params, many=False):
    """Query parameters as text, with values under secret-looking names hidden (as for variables)."""
    params = unwrap_all(params)
    try:
        if many and isinstance(params, (list, tuple)):
            return "%d rows, first: %s" % (len(params), var_text(params[0])) if params else "[]"
        return var_text(params) if params not in (None, (), [], {}) else None
    except Exception:
        return "?"


OUTBOX_INSERT = re.compile(r'^\s*INSERT\s+INTO\s+(?:["`]?[\w$]+["`]?\.)?["`]?(\w*outbox\w*)["`]?', re.I)
OUTBOX_FIELDS = {  # which column is which, by common names (Debezium's outbox router uses id, aggregatetype, aggregateid, type, payload)
    "id": ("id", "event_id", "eventid", "message_id", "uuid"),
    "topic": ("topic", "aggregatetype", "aggregate_type", "stream", "channel", "destination", "queue"),
    "type": ("event_type", "eventtype", "type", "event_name", "name", "kind"),
    "key": ("aggregateid", "aggregate_id", "key", "partition_key", "entity_id", "subject"),
    "payload": ("payload", "data", "body", "event", "message", "content"),
}
_payload_repr = SafeRepr()
_payload_repr.maxstring, _payload_repr.maxother, _payload_repr.maxlist, _payload_repr.maxdict, _payload_repr.maxlevel = 200, 120, 20, 30, 5


def outbox_events(statement, params, many):
    """An INSERT into an outbox table (a table named *outbox*): its rows as events {id, topic, type, key, payload}."""
    m = OUTBOX_INSERT.match(str(statement))
    if not m:
        return None
    rows = list(params) if many and isinstance(params, (list, tuple)) else [params]
    events = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        multi = {}  # insert().values([...]): id_m0, id_m1...
        for k, v in row.items():
            mm = re.match(r"^(.+?)(?:_m|__)(\d+)$", str(k))
            if mm:
                multi.setdefault(int(mm.group(2)), {})[mm.group(1)] = v
        for r in ([multi[i] for i in sorted(multi)] if multi else [row]):
            low = {str(k).lower(): v for k, v in r.items()}
            ev = {"span": new_id(8)}
            for field, names in OUTBOX_FIELDS.items():
                name = next((n for n in names if low.get(n) is not None), None)
                if name is None:
                    continue
                v = unwrap(low[name])
                if field == "payload":
                    if isinstance(v, (bytes, bytearray)):
                        v = bytes(v).decode("utf-8", "replace")
                    if isinstance(v, str):
                        try:
                            v = json.loads(v)
                        except Exception:
                            pass
                    text = _payload_repr.repr(v)
                    ev[field] = text if len(text) <= 2000 else text[:1999] + "…"
                else:
                    ev[field] = str(v)[:200]
            events.append(ev)
    return {"table": m.group(1), "events": events[:100]} if events else None


def start_sql(rec, db, statement, params, many=False):
    """A query about to run: a "sql" hop {kind, db, statement, params} on the line of your code that ran it."""
    req = rec.current()
    if req is None or req.done:
        return None
    if req.sql_count >= MAX_SQL:
        req.sql_skipped += 1
        return None
    req.sql_count += 1
    hop = rec.new_hop(req, {"kind": "sql", "db": db, "statement": sql_text(statement)})
    try:
        box = outbox_events(statement, params, many)
        if box:
            hop["outbox"] = box
    except Exception:
        pass
    p = sql_params(params, many)
    if p is not None:
        hop["params"] = p
    return req, hop


def end_sql(pending, rows=None, error=None):
    if pending:
        req, hop = pending
        hop["end"] = req.since(time.perf_counter())
        if error is not None:
            hop["error"] = describe_error(type(error), error)
        elif isinstance(rows, int) and rows >= 0:
            hop["rows"] = rows


_AFTER_IMPORT = {}  # module name -> functions to run once the program has imported it (when_imported)


class _AfterImportFinder:
    """On sys.meta_path: finds a module some hook waits for with the other finders, and has its loader run the
    hooks once the module has run (_AfterImportLoader)."""

    def find_spec(self, name, path=None, target=None):
        if name not in _AFTER_IMPORT:
            return None
        for finder in sys.meta_path:
            find = getattr(finder, "find_spec", None) if finder is not self else None
            spec = find(name, path, target) if find is not None else None
            if spec is not None:
                if spec.loader is not None and hasattr(spec.loader, "exec_module"):
                    spec.loader = _AfterImportLoader(spec.loader, name)
                return spec
        return None


class _AfterImportLoader:
    def __init__(self, loader, name):
        self.loader, self.name = loader, name

    def __getattr__(self, attr):
        return getattr(self.loader, attr)

    def create_module(self, spec):
        return self.loader.create_module(spec)

    def exec_module(self, module):
        try:  # the module, and what reads its loader later (importlib.resources), sees the real one
            module.__spec__.loader = module.__loader__ = self.loader
        except Exception:
            pass
        self.loader.exec_module(module)
        for fn in _AFTER_IMPORT.pop(self.name, ()):
            fn()


def when_imported(name, fn):
    """Runs fn once the program has imported the module name (now, if it has): a library is hooked only when the
    program uses it, rather than imported by the recorder because it's installed. That keeps the recorder's start
    light and free of the libraries' side effects: Django's settings object, created without settings, makes gevent's
    monkey-patching (gunicorn -k gevent) fail when it looks through every object for locks. fn's errors are ignored."""
    def run():
        try:
            fn()
        except Exception:
            pass
    if name in sys.modules:
        return run()
    _AFTER_IMPORT.setdefault(name, []).append(run)
    if not any(isinstance(f, _AfterImportFinder) for f in sys.meta_path):
        sys.meta_path.insert(0, _AfterImportFinder())


def carry_request(rec, fn):
    """fn, made to run in the request it was handed over in (and under the call that handed it over) when another
    thread runs it: sets only the recorder's own context variables around it, so the program's are as they were.
    fn itself outside a request."""
    req = None if rec.stopped else rec.current()
    if req is None or getattr(req, "done", False):
        return fn
    running = RUNNING.get()

    def in_request(*a, **k):
        tokens = (CURRENT.set(req) if rec.requests else None, RUNNING.set(running))
        try:
            return fn(*a, **k)
        finally:
            RUNNING.reset(tokens[1])
            if tokens[0] is not None:
                CURRENT.reset(tokens[0])
    return in_request


def install_thread_pool_hooks(rec):
    """Work a request hands to a thread pool (ThreadPoolExecutor.submit, which loop.run_in_executor uses too, and
    multiprocessing's ThreadPool) runs in one of the pool's threads, where nothing says which request it belongs to:
    asyncio.to_thread and Starlette copy the context into the thread, run_in_executor and submit don't. The work is
    handed over through carry_request. Work still running when its request has ended isn't recorded.
    (multiprocessing's process Pool is install_process_pool_hooks'.)"""
    def hook():
        pool = sys.modules["concurrent.futures.thread"].ThreadPoolExecutor
        original = pool.submit
        if getattr(original, "_untangle", False):
            return

        @functools.wraps(original)
        def submit(self, fn, *args, **kwargs):
            return original(self, carry_request(rec, fn), *args, **kwargs)
        submit._untangle = True
        pool.submit = submit
    when_imported("concurrent.futures.thread", hook)


POOL_CALL = "(lambda run: run(f, tp, task) if run else f)(getattr(__import__('sys').modules.get('_untangle_pool'), 'run', None))"


class PoolCall:
    """Work handed to a process pool in a request, with the traceparent of the task hop that notes it. It's
    unpickled in the worker by eval'ing POOL_CALL: where the recorder runs (it registers _untangle_pool), into a
    function that records the work as a task run continuing the request's trace (pool_worker_call); anywhere else,
    into the work itself, so a worker without the recorder (a pool started before `untangled attach`) runs it as
    before. Only builtins and the work are referred to, so unpickling needs nothing a plain worker lacks."""

    def __init__(self, fn, tp, task):
        self.fn, self.tp, self.task = fn, tp, task

    def __call__(self, *args, **kwargs):
        return self.fn(*args, **kwargs)

    def __reduce__(self):
        return eval, (POOL_CALL, {"f": self.fn, "tp": self.tp, "task": self.task})


def callable_name(fn):
    """module.qualname of a function (through functools.partial); the script's own functions under its file's name."""
    while isinstance(fn, functools.partial):
        fn = fn.func
    qual = getattr(fn, "__qualname__", None) or getattr(fn, "__name__", None) or type(fn).__name__
    module = getattr(fn, "__module__", None) or ""
    if module in ("__main__", "__mp_main__"):
        code = getattr(fn, "__code__", None)
        module = os.path.splitext(os.path.basename(code.co_filename))[0] if code is not None else module
    return "%s.%s" % (module, qual) if module else str(qual)


def pool_worker_call(rec, fn, tp, task):
    """In a pool's worker: fn as a task run of its own, continuing the trace of the request that submitted it."""
    def run(*args, **kwargs):
        started = None
        try:
            started = rec.task_started("pool", task, None, "process pool", tp, pool_args(fn, args, kwargs))
        except Exception:
            pass
        try:
            result = fn(*args, **kwargs)
        except BaseException as e:
            rec.task_ended(started, e)
            raise
        rec.task_ended(started, result=result)
        return result
    return run


def pool_args(fn, args, kwargs):
    """The arguments to show for work given to a pool: none for a chunk of a map (ProcessPoolExecutor.map's
    partial(_process_chunk, fn), multiprocessing's mapstar), which would be the whole chunk."""
    if not BODIES or (isinstance(fn, functools.partial) and getattr(fn.func, "__name__", "") == "_process_chunk"):
        return None
    if getattr(fn, "__name__", "") in ("mapstar", "starmapstar") and getattr(fn, "__module__", "") == "multiprocessing.pool":
        return None
    return named_args(fn, args, kwargs)


def pool_task_name(fn):
    """The function a pool runs, seen through ProcessPoolExecutor.map's chunks."""
    if isinstance(fn, functools.partial) and getattr(fn.func, "__name__", "") == "_process_chunk" and fn.args:
        fn = fn.args[0]
    return callable_name(fn)


def install_process_pool_hooks(rec):
    """Work a request hands to a process pool (ProcessPoolExecutor.submit and map, loop.run_in_executor with one,
    multiprocessing's Pool.apply_async, map and starmap and their sync forms) is a "task" hop of system "pool", and
    the run in the worker process a task run continuing the request's trace, as an RQ job's would be: the work goes
    as a PoolCall. A map is one hop, and a run per chunk (ProcessPoolExecutor.map: a hop per chunk). imap isn't
    followed. multiprocessing's ThreadPool runs its work in threads: carry_request."""
    module = type(sys)("_untangle_pool")
    module.run = functools.partial(pool_worker_call, rec)
    sys.modules["_untangle_pool"] = module

    def sent(fn, shown_fn, args, kwargs):
        """(traceparent, task name) for work handed to a process pool in a request, after noting the hop; None
        outside one."""
        if not rec.requests or rec.stopped:
            return None
        req = rec.current()
        if req is None or getattr(req, "done", False):
            return None
        task = pool_task_name(fn)
        tp = rec.task_sent("pool", task, None, "process pool", pool_args(shown_fn, args, kwargs))
        return (tp, task) if tp else None

    def executor_hook():
        pool = sys.modules["concurrent.futures.process"].ProcessPoolExecutor
        original = pool.submit
        if getattr(original, "_untangle", False):
            return

        @functools.wraps(original)
        def submit(self, fn, *args, **kwargs):
            try:
                got = sent(fn, fn, args, kwargs)
            except Exception:
                got = None
            return original(self, PoolCall(fn, *got) if got else fn, *args, **kwargs)
        submit._untangle = True
        pool.submit = submit
    when_imported("concurrent.futures.process", executor_hook)

    def mp_pool_hook():
        mp_pool = sys.modules["multiprocessing.pool"]
        cls = mp_pool.Pool
        apply_async, map_async = cls.apply_async, cls._map_async
        if getattr(apply_async, "_untangle", False):
            return
        threads = lambda pool: isinstance(pool, mp_pool.ThreadPool)

        @functools.wraps(apply_async)
        def apply(self, func, args=(), kwds={}, *rest, **kw):
            if threads(self):
                func = carry_request(rec, func)
            else:
                try:
                    got = sent(func, func, args, kwds)
                except Exception:
                    got = None
                if got:
                    func = PoolCall(func, *got)
            return apply_async(self, func, args, kwds, *rest, **kw)

        @functools.wraps(map_async)
        def mapped(self, func, iterable, mapper, *rest, **kw):
            if threads(self):
                mapper = carry_request(rec, mapper)
            else:
                try:
                    got = sent(func, mapper, (), {})
                except Exception:
                    got = None
                if got:
                    mapper = PoolCall(mapper, *got)
            return map_async(self, func, iterable, mapper, *rest, **kw)
        apply._untangle = mapped._untangle = True
        cls.apply_async, cls._map_async = apply, mapped
    when_imported("multiprocessing.pool", mp_pool_hook)

    def forked():
        """A process forked in a request (multiprocessing's fork start method, a pool's workers) doesn't go on with
        that request: the copy it has would never be saved. Its work is recorded as it would be in a new process."""
        try:
            CURRENT.set(None)
            RUNNING.set(None)
            rec.frames.clear()
        except Exception:
            pass
    if rec.requests and hasattr(os, "register_at_fork"):
        os.register_at_fork(after_in_child=forked)


def install_sql_hooks(rec):
    """SQL queries, from SQLAlchemy (any database and driver, sync or asyncio, Core or ORM: its engine events, on
    every engine) and Django (CursorWrapper, which every query goes through)."""
    def sqlalchemy_hooks():
        from sqlalchemy import event
        from sqlalchemy.engine import Engine

        def db_name(conn):
            try:
                url = conn.engine.url
                name = url.database or url.host or "database"
                if conn.dialect.name == "sqlite":
                    name = os.path.basename(name) or "memory"  # a file path
                return "%s (%s)" % (name, conn.dialect.name)
            except Exception:
                return "database"

        def named(parameters, context):
            """Positional parameters (sqlite ?, asyncpg $1) with their names, so secret-looking ones are hidden."""
            names = getattr(getattr(context, "compiled", None), "positiontup", None)
            if names and isinstance(parameters, (tuple, list)) and len(names) == len(parameters) and not isinstance(parameters[0], (tuple, list, dict)):
                return dict(zip(names, parameters))
            return parameters

        def before(conn, cursor, statement, parameters, context, executemany):
            try:
                if executemany and isinstance(parameters, (list, tuple)):
                    parameters = [named(p, context) for p in parameters]
                else:
                    parameters = named(parameters, context)
                pending = start_sql(rec, db_name(conn), statement, parameters, executemany)
                if pending and context is not None:
                    context._untangle_sql = pending
            except Exception:
                pass

        def after(conn, cursor, statement, parameters, context, executemany):
            try:
                pending = getattr(context, "_untangle_sql", None)
                if pending:
                    context._untangle_sql = None
                    end_sql(pending, rows=getattr(cursor, "rowcount", None))
            except Exception:
                pass

        def failed(ctx):
            try:
                context = ctx.execution_context
                pending = getattr(context, "_untangle_sql", None)
                if pending:
                    context._untangle_sql = None
                    end_sql(pending, error=ctx.original_exception)
            except Exception:
                pass

        event.listen(Engine, "before_cursor_execute", before)
        event.listen(Engine, "after_cursor_execute", after)
        event.listen(Engine, "handle_error", failed)
    when_imported("sqlalchemy", sqlalchemy_hooks)

    def django_hooks():
        dj = sys.modules["django.db.backends.utils"]
        original = dj.CursorWrapper._execute_with_wrappers

        def execute(self, sql, params, many, executor):
            try:
                settings = self.db.settings_dict
                name = str(settings.get("NAME") or self.db.alias)
                if self.db.vendor == "sqlite":
                    name = sqlite_name(name)
                else:
                    name = "%s (%s)" % (name, self.db.vendor)
            except Exception:
                name = "database"
            pending = start_sql(rec, name, sql, params, many)
            try:
                result = original(self, sql, params, many, executor)
            except BaseException as e:
                end_sql(pending, error=e)
                raise
            end_sql(pending, rows=getattr(self.cursor, "rowcount", None))
            return result

        dj.CursorWrapper._execute_with_wrappers = execute
    when_imported("django.db.backends.utils", django_hooks)


ORM_FILES = re.compile(r"[\\/](sqlalchemy|django[\\/]db)[\\/]")  # they record their queries themselves (install_sql_hooks)
SQLITE_CALLERS = re.compile(r"[\\/](sqlalchemy|django[\\/]db|aiosqlite)[\\/]")  # aiosqlite's queries are recorded where they're awaited
ASYNCPG_CALLERS = re.compile(r"[\\/](sqlalchemy|django[\\/]db)[\\/]|[\\/]asyncpg[\\/]connection\.py$")  # a pooled connection's reset
PLACEHOLDER = re.compile(r"\?\d*|%s|\$\d+")
COMPARED = re.compile(r"([\w\"`\[\]]+)\s*(?:=|!=|<>|<=|>=|<|>|\bLIKE|\bILIKE)\s*$", re.I)
INSERT_COLUMNS = re.compile(r"^\s*(?:INSERT|REPLACE)\s+(?:OR\s+\w+\s+)?INTO\s+[\w.\"`\[\]]+\s*\(([^)]*)\)\s*VALUES\s*\(", re.I)


def under_orm(rec, callers=ORM_FILES):
    """Is a database driver being called by SQLAlchemy or Django, whose own hooks record the query? Looks up the
    stack as far as the nearest frame of your project."""
    f, n, here = sys._getframe(1), 0, under_orm.__code__.co_filename
    while f is not None and n < 40:
        name = f.f_code.co_filename
        if name != here:
            if callers.search(name):
                return True
            if rec.inside(name):
                return False
        f, n = f.f_back, n + 1
    return False


def positional_names(statement, count):
    """Names for a query's positional parameters (?, %s, $1), from the statement, so values under secret-looking
    names can be hidden: INSERT INTO users (email, password) VALUES (?, ?) gives email and password, and
    password = ? gives password. None when the placeholders can't be counted."""
    spots = list(PLACEHOLDER.finditer(statement))
    if not spots:
        return None
    numbered = spots[0].group().startswith("$")
    if not numbered and len(spots) != count:
        return None
    index = lambda k, s: int(s.group()[1:]) - 1 if numbered else k
    names = [None] * count
    m = INSERT_COLUMNS.match(statement)
    if m:
        columns = [c.strip().strip("\"`[]") for c in m.group(1).split(",")]
        depth, start, items = 0, m.end(), []  # the VALUES list's items, as (start, end)
        for pos in range(m.end(), len(statement)):
            ch = statement[pos]
            if ch == "(":
                depth += 1
            elif ch == ")" and depth:
                depth -= 1
            elif ch in ",)" and not depth:
                items.append((start, pos))
                start = pos + 1
                if ch == ")":
                    break
        for column, (a, b) in zip(columns, items):
            inside = [(k, s) for k, s in enumerate(spots) if a <= s.start() < b]
            if len(inside) == 1 and statement[a:b].strip() == inside[0][1].group():
                i = index(*inside[0])
                if 0 <= i < count:
                    names[i] = column
    for k, s in enumerate(spots):
        i = index(k, s)
        if 0 <= i < count and names[i] is None:
            c = COMPARED.search(statement[:s.start()])
            if c:
                names[i] = c.group(1).strip("\"`[]").split(".")[-1]
    return names


def named_params(statement, params):
    """Positional parameters paired with their names (positional_names), as SQLAlchemy's are; others as they are."""
    if isinstance(params, (list, tuple)) and params and not isinstance(params[0], (list, tuple, dict)):
        try:
            names = positional_names(str(statement), len(params))
        except Exception:
            names = None
        if names and any(names):
            out = {}
            for i, (n, v) in enumerate(zip(names, params)):
                out[n if n and n not in out else "$%d" % (i + 1)] = v
            return out
    return params


def query_text(query, context=None):
    """A query as text: psycopg's sql.Composed and sql.SQL are rendered for the connection."""
    if isinstance(query, (bytes, bytearray, memoryview)):
        return bytes(query).decode("utf-8", "replace")
    if hasattr(query, "as_string"):
        try:
            return query.as_string(context)
        except Exception:
            pass
    return str(query)


def driver_sql(rec, db, statement, params, many=False, callers=ORM_FILES):
    """A query a database driver is about to run for your code (not for SQLAlchemy or Django): a "sql" hop."""
    req = rec.current()
    if req is None or getattr(req, "done", False) or under_orm(rec, callers):
        return None
    if many and isinstance(params, (list, tuple)):
        params = [named_params(statement, p) for p in params]
    elif not many:
        params = named_params(statement, params)
    return start_sql(rec, db, statement, params, many)


def timed_sql(pending, call, rows=None):
    try:
        result = call()
    except BaseException as e:
        end_sql(pending, error=e)
        raise
    if pending:
        try:
            end_sql(pending, rows=rows(result) if rows else None)
        except Exception:
            end_sql(pending)
    return result


def first_arg(name):
    """Where a method's parameters are: its first argument after the query, or the keyword."""
    return lambda args, kwargs: args[0] if args else kwargs.get(name)


def wrap_async_sql(rec, cls, name, db_of, params_of, many=False, rows=None, callers=ORM_FILES):
    """A driver's `async def` query method (asyncpg, psycopg's AsyncCursor, aiosqlite) recorded around the await.
    aiosqlite's are wrapped in its contextmanager (await it or use it in `async with`): the coroutine inside is
    wrapped, and wrapped again the same way."""
    original = cls.__dict__.get(name)
    if original is None or getattr(original, "_untangle", False):
        return
    inner, rewrap = original, None
    if not inspect.iscoroutinefunction(original) and inspect.iscoroutinefunction(getattr(original, "__wrapped__", None)):
        inner = original.__wrapped__
        rewrap = getattr(sys.modules.get("aiosqlite.context"), "contextmanager", None)
        if rewrap is None:
            return
    elif not inspect.iscoroutinefunction(original):
        return

    @functools.wraps(inner)
    async def recorded(self, query, *args, **kwargs):
        pending = None
        try:
            pending = driver_sql(rec, db_of(self), query_text(query, getattr(self, "connection", None)), params_of(args, kwargs), many, callers)
        except Exception:
            pass
        try:
            result = await inner(self, query, *args, **kwargs)
        except BaseException as e:
            end_sql(pending, error=e)
            raise
        if pending:
            try:
                end_sql(pending, rows=rows(self, result) if rows else None)
            except Exception:
                end_sql(pending)
        return result
    wrapper = rewrap(recorded) if rewrap else recorded
    wrapper._untangle = True
    setattr(cls, name, wrapper)


def sqlite_name(database):
    try:
        name = os.fsdecode(database)
    except Exception:
        name = str(database)
    if name.startswith("file:"):
        name = name[5:].split("?", 1)[0]
    name = os.path.basename(name) if name not in ("", ":memory:") else "memory"
    return "%s (sqlite)" % (name or "memory")


def status_rows(status):
    """asyncpg's command status ("INSERT 0 1", "UPDATE 3", "SELECT 2"): the number of rows."""
    m = re.search(r"(\d+)\s*$", status) if isinstance(status, str) else None
    return int(m.group(1)) if m else None


MONGO_SKIP = {"hello", "ismaster", "isMaster", "saslStart", "saslContinue", "authenticate", "getnonce", "endSessions", "ping",
              "buildInfo", "buildinfo", "killCursors"}
MONGO_NOISE = {"lsid", "$db", "$clusterTime", "$readPreference", "txnNumber", "autocommit", "startTransaction", "apiVersion",
               "apiStrict", "apiDeprecationErrors", "signature", "$client"}


def bson_plain(value, depth=0):
    """A MongoDB command's values as JSON: ObjectId('…'), dates as ISO text, binary as its size."""
    if depth > 12:
        return "…"
    if isinstance(value, dict):
        return {str(k): bson_plain(v, depth + 1) for k, v in list(value.items())[:100]}
    if isinstance(value, (list, tuple)):
        items = [bson_plain(v, depth + 1) for v in value[:50]]
        return items + ["… %d more" % (len(value) - 50)] if len(value) > 50 else items
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    kind = type(value).__name__
    if kind == "ObjectId":
        return "ObjectId('%s')" % value
    if hasattr(value, "isoformat"):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return "<%d bytes>" % len(bytes(value))
    return str(value)


def mongo_statement(name, command):
    """`find users {"filter": {...}, "limit": 1}`: the command, its collection and the rest, secrets hidden."""
    collection = command.get("collection") if name == "getMore" else command.get(name)
    rest = {k: v for k, v in command.items() if k != name and k not in MONGO_NOISE and not (name == "getMore" and k == "collection")
            and not (k == "ordered" and v is True)}  # (the default)
    body = json.dumps(hide_secrets(bson_plain(rest)), default=str, ensure_ascii=False) if rest else ""
    return " ".join(t for t in (name, collection if isinstance(collection, str) else "", body) if t)


def mongo_write_error(reply):
    """An insert, update or delete the server answered with writeErrors (a duplicate key...): what pymongo raises
    for it, as an exception to note. None when it went through."""
    errors = reply.get("writeErrors") or ([reply["writeConcernError"]] if reply.get("writeConcernError") else [])
    if not errors:
        return None
    first = errors[0] if isinstance(errors[0], dict) else {}
    kind = "DuplicateKeyError" if first.get("code") in (11000, 11001, 12582) else "WriteConcernError" if not reply.get("writeErrors") else "WriteError"
    return type(kind, (Exception,), {})(first.get("errmsg") or "write failed")


def mongo_rows(name, reply):
    try:
        if name in ("find", "aggregate", "getMore"):
            cursor = reply.get("cursor") or {}
            batch = cursor.get("firstBatch", cursor.get("nextBatch"))
            return len(batch) if batch is not None else None
        if name in ("insert", "update", "delete", "count"):
            return int(reply.get("n"))
        if name == "findAndModify":
            return 1 if reply.get("value") is not None else 0
        if name == "distinct":
            return len(reply.get("values") or [])
    except Exception:
        pass
    return None


def install_db_driver_hooks(rec):
    """Queries made straight through a database driver, without SQLAlchemy or Django: sqlite3 and aiosqlite,
    psycopg2, psycopg 3 (sync and async), asyncpg, and MongoDB through pymongo (MongoClient, AsyncMongoClient, and
    Motor, which runs pymongo in a thread pool). Each is a "sql" hop like SQLAlchemy's; a driver called by
    SQLAlchemy or Django (under_orm) is left to their hooks."""
    def sqlite_hooks():
        sqlite3 = sys.modules["sqlite3"]
        original = sqlite3.connect
        if getattr(original, "_untangle", False):
            return
        cursors, connections = {}, {}

        def db_of(conn):
            return getattr(conn, "_untangle_db", None) or "sqlite"

        def cursor_class(base):
            cls = cursors.get(base)
            if cls is None:
                class cls(base):
                    def execute(self, sql, *args, **kwargs):
                        pending = driver_sql(rec, db_of(self.connection), sql, args[0] if args else kwargs.get("parameters"), False, SQLITE_CALLERS)
                        return timed_sql(pending, lambda: super(cls, self).execute(sql, *args, **kwargs), lambda r: self.rowcount)

                    def executemany(self, sql, *args, **kwargs):
                        seq = args[0] if args else None
                        if seq is not None and not isinstance(seq, (list, tuple)):
                            seq = list(seq)  # a generator: runs what was noted
                            args = (seq,) + tuple(args[1:])
                        pending = driver_sql(rec, db_of(self.connection), sql, seq, True, SQLITE_CALLERS)
                        return timed_sql(pending, lambda: super(cls, self).executemany(sql, *args, **kwargs), lambda r: self.rowcount)

                    def executescript(self, script, *args, **kwargs):
                        pending = driver_sql(rec, db_of(self.connection), script, None, False, SQLITE_CALLERS)
                        return timed_sql(pending, lambda: super(cls, self).executescript(script, *args, **kwargs))
                cls.__name__, cls.__qualname__, cls.__module__ = base.__name__, base.__qualname__, base.__module__
                cursors[base] = cls
            return cls

        def connection_class(base):
            cls = connections.get(base)
            if cls is None:
                own = {n: getattr(base, n) is getattr(sqlite3.Connection, n) for n in ("execute", "executemany", "executescript")}  # not overridden

                class cls(base):
                    def cursor(self, factory=None, *args, **kwargs):
                        return super(cls, self).cursor(cursor_class(factory or sqlite3.Cursor), *args, **kwargs)

                    # sqlite3's Connection.execute makes a plain Cursor (not through cursor()), so these go through ours
                    def execute(self, sql, *args, **kwargs):
                        return self.cursor().execute(sql, *args, **kwargs) if own["execute"] else super(cls, self).execute(sql, *args, **kwargs)

                    def executemany(self, sql, *args, **kwargs):
                        return self.cursor().executemany(sql, *args, **kwargs) if own["executemany"] else super(cls, self).executemany(sql, *args, **kwargs)

                    def executescript(self, script, *args, **kwargs):
                        return self.cursor().executescript(script, *args, **kwargs) if own["executescript"] else super(cls, self).executescript(script, *args, **kwargs)
                cls.__name__, cls.__qualname__, cls.__module__ = base.__name__, base.__qualname__, base.__module__
                connections[base] = cls
            return cls

        @functools.wraps(original)
        def connect(database, *args, **kwargs):
            try:
                if len(args) >= 5:
                    args = args[:4] + (connection_class(args[4] or sqlite3.Connection),) + args[5:]
                else:
                    kwargs["factory"] = connection_class(kwargs.get("factory") or sqlite3.Connection)
            except Exception:
                pass
            conn = original(database, *args, **kwargs)
            try:
                conn._untangle_db = sqlite_name(database)
            except Exception:
                pass
            return conn
        connect._untangle = True
        sqlite3.connect = connect
        dbapi2 = sys.modules.get("sqlite3.dbapi2")
        if dbapi2 is not None and dbapi2.connect is original:
            dbapi2.connect = connect
    when_imported("sqlite3", sqlite_hooks)

    def aiosqlite_hooks():
        core, cursor = sys.modules["aiosqlite.core"], sys.modules["aiosqlite.cursor"]
        conn_db = lambda conn: getattr(getattr(conn, "_conn", None), "_untangle_db", None) or "sqlite"
        for name in ("execute", "execute_insert", "execute_fetchall", "executemany", "executescript"):
            wrap_async_sql(rec, core.Connection, name, conn_db, (lambda a, k: None) if name == "executescript" else first_arg("parameters"),
                           many=name == "executemany", rows=None if name == "executescript" or name == "execute_fetchall" else
                           (lambda self, r: getattr(getattr(r, "_cursor", None), "rowcount", None)))
        for name in ("execute", "executemany", "executescript"):
            wrap_async_sql(rec, cursor.Cursor, name, lambda cur: conn_db(getattr(cur, "_conn", None)),
                           (lambda a, k: None) if name == "executescript" else first_arg("parameters"), many=name == "executemany",
                           rows=lambda self, r: getattr(getattr(self, "_cursor", None), "rowcount", None))
    when_imported("aiosqlite", aiosqlite_hooks)

    def pg_name(conn):
        try:
            return "%s (postgresql)" % conn.info.dbname
        except Exception:
            return "postgresql"

    def psycopg2_hooks():
        psycopg2 = sys.modules["psycopg2"]
        ext = sys.modules.get("psycopg2.extensions") or __import__("psycopg2.extensions").extensions
        original = psycopg2.connect
        if getattr(original, "_untangle", False):
            return
        cursors, connections = {}, {}

        def cursor_class(base):
            cls = cursors.get(base)
            if cls is None:
                class cls(base):
                    def execute(self, query, *args, **kwargs):
                        pending = driver_sql(rec, pg_name(self.connection), query_text(query, self), first_arg("vars")(args, kwargs))
                        return timed_sql(pending, lambda: super(cls, self).execute(query, *args, **kwargs), lambda r: self.rowcount)

                    def executemany(self, query, *args, **kwargs):
                        seq = first_arg("vars_list")(args, kwargs)
                        if seq is not None and not isinstance(seq, (list, tuple)):
                            seq = list(seq)
                            args, kwargs = ((seq,) + tuple(args[1:]), kwargs) if args else ((), dict(kwargs, vars_list=seq))
                        pending = driver_sql(rec, pg_name(self.connection), query_text(query, self), seq, True)
                        return timed_sql(pending, lambda: super(cls, self).executemany(query, *args, **kwargs), lambda r: self.rowcount)
                cls.__name__, cls.__qualname__, cls.__module__ = base.__name__, base.__qualname__, base.__module__
                cursors[base] = cls
            return cls

        def connection_class(base):
            cls = connections.get(base)
            if cls is None:
                class cls(base):
                    def cursor(self, *args, **kwargs):
                        try:
                            if len(args) >= 2:
                                args = (args[0], cursor_class(args[1] or self.cursor_factory or ext.cursor)) + tuple(args[2:])
                            else:
                                kwargs["cursor_factory"] = cursor_class(kwargs.get("cursor_factory") or self.cursor_factory or ext.cursor)
                        except Exception:
                            pass
                        return super(cls, self).cursor(*args, **kwargs)
                cls.__name__, cls.__qualname__, cls.__module__ = base.__name__, base.__qualname__, base.__module__
                connections[base] = cls
            return cls

        @functools.wraps(original)
        def connect(*args, **kwargs):
            try:
                if len(args) >= 2:
                    args = (args[0], connection_class(args[1] or ext.connection)) + tuple(args[2:])
                else:
                    kwargs["connection_factory"] = connection_class(kwargs.get("connection_factory") or ext.connection)
            except Exception:
                pass
            return original(*args, **kwargs)
        connect._untangle = True
        psycopg2.connect = connect
    when_imported("psycopg2", psycopg2_hooks)

    def psycopg_hooks():
        psycopg = sys.modules["psycopg"]
        cur_db = lambda cur: pg_name(cur.connection)
        cur_rows = lambda self, r: self.rowcount
        for cls_name in ("Cursor", "ServerCursor"):
            cls = getattr(psycopg, cls_name, None)
            for name, many in (("execute", False), ("executemany", True)):
                original = cls.__dict__.get(name) if cls is not None else None
                if original is None or getattr(original, "_untangle", False):
                    continue

                def make(original, many):
                    @functools.wraps(original)
                    def recorded(self, query, *args, **kwargs):
                        try:
                            pending = driver_sql(rec, cur_db(self), query_text(query, self.connection), first_arg("params_seq" if many else "params")(args, kwargs), many)
                        except Exception:
                            pending = None
                        return timed_sql(pending, lambda: original(self, query, *args, **kwargs), lambda r: self.rowcount)
                    recorded._untangle = True
                    return recorded
                setattr(cls, name, make(original, many))
        for cls_name in ("AsyncCursor", "AsyncServerCursor"):
            cls = getattr(psycopg, cls_name, None)
            if cls is not None:
                wrap_async_sql(rec, cls, "execute", cur_db, first_arg("params"), rows=cur_rows)
                wrap_async_sql(rec, cls, "executemany", cur_db, first_arg("params_seq"), many=True, rows=cur_rows)
    when_imported("psycopg", psycopg_hooks)

    def asyncpg_hooks():
        conn_cls = sys.modules["asyncpg.connection"].Connection

        def db_of(conn):
            name = getattr(getattr(conn, "_params", None), "database", None)
            return "%s (postgresql)" % name if name else "postgresql"
        positional = lambda args, kwargs: tuple(args) or None
        wrap_async_sql(rec, conn_cls, "execute", db_of, positional, rows=lambda self, r: status_rows(r), callers=ASYNCPG_CALLERS)
        wrap_async_sql(rec, conn_cls, "executemany", db_of, first_arg("args"), many=True, callers=ASYNCPG_CALLERS)
        wrap_async_sql(rec, conn_cls, "fetch", db_of, positional, rows=lambda self, r: len(r), callers=ASYNCPG_CALLERS)
        wrap_async_sql(rec, conn_cls, "fetchmany", db_of, first_arg("args"), many=True, rows=lambda self, r: len(r), callers=ASYNCPG_CALLERS)
        wrap_async_sql(rec, conn_cls, "fetchrow", db_of, positional, rows=lambda self, r: 0 if r is None else 1, callers=ASYNCPG_CALLERS)
        wrap_async_sql(rec, conn_cls, "fetchval", db_of, positional, callers=ASYNCPG_CALLERS)
    when_imported("asyncpg", asyncpg_hooks)

    def pymongo_hooks():
        monitoring = sys.modules.get("pymongo.monitoring") or __import__("pymongo.monitoring").monitoring
        running = {}  # (request id, connection) -> pending hop

        class Listener(monitoring.CommandListener):
            def started(self, event):
                try:
                    name = event.command_name
                    if name in MONGO_SKIP or rec.stopped:
                        return
                    req = rec.current()
                    if req is None or getattr(req, "done", False):
                        return
                    pending = start_sql(rec, "%s (mongodb)" % event.database_name, mongo_statement(name, event.command), None)
                    if pending:
                        pending[1]["mongo"] = True
                        running[(event.request_id, event.connection_id)] = pending
                except Exception:
                    pass

            def succeeded(self, event):
                pending = running.pop((event.request_id, event.connection_id), None)
                if pending:
                    reply = event.reply or {}
                    error = mongo_write_error(reply) if event.command_name in ("insert", "update", "delete") else None
                    end_sql(pending, rows=mongo_rows(event.command_name, reply), error=error)

            def failed(self, event):
                pending = running.pop((event.request_id, event.connection_id), None)
                if pending:
                    failure = event.failure or {}
                    kind = str(failure.get("errtype") or failure.get("codeName") or "OperationFailure")
                    end_sql(pending, error=type(kind if kind.isidentifier() else "OperationFailure", (Exception,), {})(failure.get("errmsg") or failure))
        monitoring.register(Listener())
    when_imported("pymongo", pymongo_hooks)


REDIS_HIDE_ALL = {"AUTH", "HELLO", "MIGRATE", "CONFIG", "ACL"}  # their arguments are passwords or settings


def _text(value, cap):
    t = bytes(value).decode("utf-8", "replace") if isinstance(value, (bytes, bytearray, memoryview)) else str(value)
    return t if len(t) <= cap else t[:cap - 1] + "…"


def redis_command(args):
    """(command, arguments as text, secret): the key in full, other values cut short; values hidden when the key
    looks like a secret (session:…, refresh_token:…), and everything for AUTH and the like."""
    if not args:
        return "?", "", False
    cmd = _text(args[0], 40).upper()
    rest = list(args[1:])
    if cmd in REDIS_HIDE_ALL:
        return cmd, "<hidden>" if rest else "", True
    secret = bool(rest) and bool(SECRET.search(re.sub(r"[:.{}/]+", "_", _text(rest[0], 200))))
    parts = [_text(a, 120) if i == 0 else ("<hidden>" if secret else _text(a, 60)) for i, a in enumerate(rest[:12])]
    if len(rest) > 12:
        parts.append("… %d more" % (len(rest) - 12))
    return cmd, " ".join(parts), secret


def redis_where(client):
    try:
        kw = client.connection_pool.connection_kwargs
        if kw.get("path"):
            return "redis (%s)" % os.path.basename(kw["path"])
        return "redis (%s:%s/%s)" % (kw.get("host", "localhost"), kw.get("port", 6379), kw.get("db", 0))
    except Exception:
        return "redis"


QUEUE_LIBRARY = re.compile(r"/(kombu|celery|rq|arq|dramatiq)/")


def from_queue_library():
    """Is redis being used by a task queue's own machinery (Celery's or kombu's, RQ's, arq's, Dramatiq's: sending a
    task, polling)? Those show as celery or task hops."""
    f, n = sys._getframe(3), 0
    while f is not None and n < 40:
        name = f.f_code.co_filename.replace("\\", "/")
        if QUEUE_LIBRARY.search(name):
            return True
        f, n = f.f_back, n + 1
    return False


STREAM_CALL = contextvars.ContextVar("untangle_stream_call", default=False)  # a Redis Streams command, recorded as a message


def start_redis(rec, client, commands):
    """A Redis command (or a pipeline of them) about to run: a "redis" hop {kind, db, command, args}."""
    req = rec.current()
    if req is None or req.done or STREAM_CALL.get() or from_queue_library():
        return None
    if len(commands) == 1:
        cmd, args, secret = redis_command(commands[0])
        fields = {"kind": "redis", "db": redis_where(client), "command": cmd, "args": args}
    else:
        parsed = [redis_command(c) for c in commands[:50]]
        secret = any(p[2] for p in parsed)
        fields = {"kind": "redis", "db": redis_where(client), "command": "PIPELINE",
                  "args": "; ".join(("%s %s" % (c, a)).strip() for c, a, _ in parsed) + ("; … %d more" % (len(commands) - 50) if len(commands) > 50 else ""),
                  "count": len(commands)}
    return req, rec.new_hop(req, fields), secret


def end_redis(pending, result=None, error=None):
    if pending:
        req, hop, secret = pending
        hop["end"] = req.since(time.perf_counter())
        if error is not None:
            hop["error"] = describe_error(type(error), error)
        else:
            try:
                hop["result"] = "<hidden>" if secret and result is not None else _text(var_text(unwrap_all(result) if not isinstance(result, (bytes, bytearray)) else result), 200)
            except Exception:
                pass


def install_server_hooks(rec):
    """Servers that aren't ASGI or WSGI, whose requests the tracer can't recognise by an app's arguments: aiohttp's
    (aiohttp.web), Tornado's and Sanic's. Each runs a request in one method (aiohttp's RequestHandler._handle_request,
    Tornado's RequestHandler._execute, Sanic.handle_request), wrapped here: the recording starts and ends with it,
    as the request current in its context (CURRENT), and continues the trace of a traceparent header. The response's
    status, headers and body are noted where the framework sends them (aiohttp's StreamResponse.prepare, write and
    write_eof; Tornado's RequestHandler.flush; Sanic's response send), before any compression; server-sent events
    are kept with when each went out, and a client that went away (its write failed, or Sanic cancelled the
    handler) is noted. The request's body is the one the framework read by the end (aiohttp's read(), Tornado's
    and Sanic's request.body). Tornado's own HTTP client (AsyncHTTPClient) adds traceparent and records hops too."""
    kinds = ("aiohttp", "tornado", "sanic")

    def first(pairs, name):
        return next((str(v) for k, v in pairs if str(k).lower() == name), None)

    def opened(kind, method, path, pairs, encoding=None):
        req = Request(kind)
        req.fill(method, path, first(pairs, "traceparent"))
        if HEADERS:
            req.headers = [header_pairs(pairs), None]
        if BODIES:
            req.bodies = [BodyTap(first(pairs, "content-type") or "", encoding), None]
        return req, CURRENT.set(req)

    def closed(req, token, body, error):
        if body and req.bodies is not None and isinstance(body, (bytes, bytearray)):
            req.bodies[0].add(bytes(body))
        if error is not None and req.status is None and not isinstance(error, AWAIT_MACHINERY):
            req.error = describe_error(type(error), error)
        rec.finish(req)
        try:
            CURRENT.reset(token)
        except Exception:
            CURRENT.set(None)

    def ours():
        req = CURRENT.get()
        return req if req is not None and req.kind in kinds and not req.done else None

    def responded(req, status, pairs):
        req.status = status
        if req.headers is not None:
            req.headers[1] = header_pairs(pairs)
        if req.bodies is not None:
            req.bodies[1] = response_tap(req, first(pairs, "content-type") or "", None)  # noted before compression

    def sent(req, data):
        if isinstance(data, str):
            data = data.encode()
        if not isinstance(data, (bytes, bytearray, memoryview)) or not data or req.done:
            return
        data = bytes(data)
        req.sent_part(data)
        if req.bodies is not None and req.bodies[1] is not None:
            req.bodies[1].add(data)

    def gone(req, error):
        if req is not None and (isinstance(error, (ConnectionError, OSError)) or type(error).__name__ in ("StreamClosedError", "ClientConnectionResetError")
                                or "connection lost" in str(error).lower()):
            req.disconnected = True

    def wrap_entry(owner, name, start):
        """owner.name runs one request; start(self, *args) gives (kind, method, path, header pairs, body getter, encoding)."""
        original = getattr(owner, name)
        if getattr(original, "_untangle", False):
            return

        @functools.wraps(original)
        async def entry(self, *args, **kwargs):
            if not rec.requests or rec.stopped:
                return await original(self, *args, **kwargs)
            try:
                kind, method, path, pairs, body, encoding = start(self, *args)
            except Exception:
                return await original(self, *args, **kwargs)
            req, token = opened(kind, method, path, pairs, encoding)
            error = None
            try:
                return await original(self, *args, **kwargs)
            except BaseException as e:
                error = e
                if type(e).__name__ == "CancelledError" and req.status is not None:
                    req.disconnected = True  # Sanic cancels the handler when the client goes away
                raise
            finally:
                try:
                    data = body()
                except Exception:
                    data = None
                closed(req, token, data, error)
        entry._untangle = True
        setattr(owner, name, entry)

    def aiohttp_protocol():
        wp = sys.modules["aiohttp.web_protocol"]

        def start(handler, request, *rest):
            path = request.path_qs
            return "aiohttp", request.method, path, list(request.headers.items()), lambda: getattr(request, "_read_bytes", None), None
        wrap_entry(wp.RequestHandler, "_handle_request", start)

    def aiohttp_response():
        sr = sys.modules["aiohttp.web_response"].StreamResponse
        prepare, write, write_eof = sr.prepare, sr.write, sr.write_eof
        if getattr(prepare, "_untangle", False):
            return

        @functools.wraps(prepare)
        async def prepare_(self, request):
            result = await prepare(self, request)
            req = ours()
            if req is not None and req.status is None:
                responded(req, self.status, list(self.headers.items()))
            return result

        @functools.wraps(write)
        async def write_(self, data):
            req = ours()
            try:
                result = await write(self, data)
            except BaseException as e:
                gone(req, e)
                raise
            if req is not None:
                sent(req, data)
            return result

        @functools.wraps(write_eof)
        async def write_eof_(self, data=b""):
            req = ours()
            if data and getattr(self, "_compressed_body", None) is not None and data is self._compressed_body:
                data = getattr(self, "_body", None)  # the body as the app gave it, not compressed
            try:
                result = await write_eof(self, data) if data else await write_eof(self)
            except BaseException as e:
                gone(req, e)
                raise
            if req is not None and data:
                sent(req, data)
            return result
        prepare_._untangle = True
        sr.prepare, sr.write, sr.write_eof = prepare_, write_, write_eof_

    def tornado_web():
        tw = sys.modules["tornado.web"]
        rh = tw.RequestHandler

        def start(handler, *rest):
            r = handler.request
            return ("tornado", r.method, r.uri, list(r.headers.get_all()), lambda: r.body,
                    r.headers.get("Content-Encoding"))
        wrap_entry(rh, "_execute", start)
        flush = rh.flush
        if getattr(flush, "_untangle", False):
            return

        @functools.wraps(flush)
        def flush_(self, *args, **kwargs):
            req, chunk, written = ours(), None, True
            if req is not None:
                try:
                    written, chunk = self._headers_written, b"".join(self._write_buffer)
                except Exception:
                    pass
            fut = flush(self, *args, **kwargs)
            if req is not None:
                try:
                    if not written:  # read once sent: flush adds the cookies set (Set-Cookie) as it writes them
                        responded(req, self._status_code, list(self._headers.get_all()))
                    if fut.done():  # the connection was closed already: the write failed at once
                        failed = None if fut.cancelled() else fut.exception()
                        if failed is not None:
                            gone(req, failed)
                            return fut
                    else:
                        fut.add_done_callback(lambda f: f.cancelled() or f.exception() is None or gone(req, f.exception()))
                except Exception:
                    pass
                sent(req, chunk)
            return fut
        flush_._untangle = True
        rh.flush = flush_

    def sanic_start(sanic, request, *rest):
        query = request.query_string
        return ("sanic", request.method, request.path + ("?" + query if query else ""), list(request.headers.items()),
                lambda: request.body, None)

    def sanic_app():
        wrap_entry(sys.modules["sanic.app"].Sanic, "handle_request", sanic_start)

    def sanic_touchup():
        """Sanic's TouchUp compiles handle_request again from its source when the app starts (dropping what it
        doesn't use), which replaces the wrapper: it is put back around the new one."""
        touchup = sys.modules["sanic.touchup.service"].TouchUp
        run = touchup.run.__func__
        if getattr(run, "_untangle", False):
            return

        @functools.wraps(run)
        def run_(cls, app):
            result = run(cls, app)
            app_mod = sys.modules.get("sanic.app")
            if app_mod is not None:
                wrap_entry(app_mod.Sanic, "handle_request", sanic_start)
            return result
        run_._untangle = True
        touchup.run = classmethod(run_)

    def sanic_response():
        base = sys.modules["sanic.response.types"].BaseHTTPResponse
        send = base.send
        if getattr(send, "_untangle", False):
            return

        @functools.wraps(send)
        async def send_(self, data=None, end_stream=None):
            req = ours()
            try:
                result = await send(self, data, end_stream)
            except BaseException as e:
                gone(req, e)
                raise
            if req is not None:
                if req.status is None:  # the headers went out with this first send, and the body if it was given beforehand
                    responded(req, self.status, list(self.headers.items()))
                    if not data:
                        data = getattr(self, "body", None)
                sent(req, data)
            return result
        send_._untangle = True
        base.send = send_

    def tornado_client():
        """Tornado's own HTTP client (AsyncHTTPClient.fetch): a traceparent header and a hop, ended when its future is."""
        hc = sys.modules["tornado.httpclient"]
        cls = hc.AsyncHTTPClient
        fetch = cls.fetch
        if getattr(fetch, "_untangle", False):
            return

        @functools.wraps(fetch)
        def fetch_(self, request, raise_error=True, **kwargs):
            pending = None
            try:
                if not isinstance(request, hc.HTTPRequest):
                    request, kwargs = hc.HTTPRequest(url=request, **kwargs), {}
                u = urllib.parse.urlsplit(request.url)
                scheme, host, path = http_where(u.scheme, u.hostname, u.port, (u.path or "/") + ("?" + u.query if u.query else ""))
                pending = rec.start_hop(str(request.method).upper(), host, path, request.headers.__setitem__, scheme=scheme)
                taps = body_taps(pending[1]) if pending else None
                if taps is not None and request.body:
                    taps[0].kind = request.headers.get("Content-Type", "")
                    taps[0].add(request.body)
            except Exception:
                taps = None
            fut = fetch(self, request, raise_error=raise_error, **kwargs)
            if not pending:
                return fut

            def done(f):
                try:
                    error = None if f.cancelled() else f.exception()
                    resp = f.result() if not f.cancelled() and error is None else getattr(error, "response", None)
                    if resp is None:
                        rec.end_hop(pending, error=error if error is not None else Exception("cancelled"))
                        return
                    rec.end_hop(pending, status=resp.code)
                    if HEADERS:
                        pending[1]["requestHeaders"] = header_pairs(resp.request.headers.get_all())
                        pending[1]["responseHeaders"] = header_pairs(resp.headers.get_all())
                    if taps is not None and resp.body:
                        taps[1] = BodyTap(resp.headers.get("Content-Type"))  # Tornado has already decompressed it
                        taps[1].add(resp.body)
                except Exception:
                    pass
            fut.add_done_callback(done)
            return fut
        fetch_._untangle = True
        cls.fetch = fetch_

    when_imported("tornado.httpclient", tornado_client)
    when_imported("aiohttp.web_protocol", aiohttp_protocol)
    when_imported("aiohttp.web_response", aiohttp_response)
    when_imported("tornado.web", tornado_web)
    when_imported("sanic.app", sanic_app)
    when_imported("sanic.touchup.service", sanic_touchup)
    when_imported("sanic.response.types", sanic_response)


def install_granian_hooks(rec):
    """granian's WSGI glue (granian/wsgi.py) hands a streamed body to Rust as a ResponseIterWrap, whose __next__ and
    close Rust calls, on a thread of its own, once the glue has returned. In its place: one that keeps the request
    going until the body is used up or closed, notes each chunk as it is sent, and runs the app's generator as part
    of the request (CURRENT), whichever thread pulls it."""
    def hook():
        gw = sys.modules["granian.wsgi"]
        original = gw.ResponseIterWrap
        if getattr(original, "_untangle", False):
            return

        class ResponseIterWrap:
            __slots__ = ("inner", "__next__", "close")
            _untangle = True

            def __init__(self, inner):
                wrapped = original(inner)
                self.inner = inner
                req = CURRENT.get()
                if req is None or req.done or req.kind != "wsgi" or not req.streaming:
                    self.__next__, self.close = wrapped.__next__, wrapped.close
                    return
                pull, state = wrapped.__next__, {"used_up": False, "ended": False}
                CURRENT.set(None)  # this thread may serve the next request while Rust sends this one's body

                def end():
                    if not state["ended"]:
                        state["ended"] = True
                        req.streaming = False
                        rec.finish(req)

                def next_chunk():
                    token = CURRENT.set(req)
                    try:
                        chunk = pull()
                    except StopIteration:
                        state["used_up"] = True
                        end()
                        raise
                    except BaseException:
                        end()
                        raise
                    finally:
                        CURRENT.reset(token)
                    if isinstance(chunk, (bytes, bytearray)) and chunk and not req.done:
                        req.sent_part(bytes(chunk))
                        if req.bodies is not None and req.bodies[1] is not None:
                            req.bodies[1].add(bytes(chunk))
                    return chunk

                def close():
                    token = CURRENT.set(req)
                    try:
                        if callable(getattr(inner, "close", None)):
                            inner.close()
                    finally:
                        CURRENT.reset(token)
                        if not state["used_up"] and not state["ended"]:
                            req.disconnected = True  # closed before the end: the client went away
                        end()
                self.__next__, self.close = next_chunk, close

        gw.ResponseIterWrap = ResponseIterWrap
    when_imported("granian.wsgi", hook)


def install_redis_hooks(rec):
    """redis-py, sync and asyncio: Redis.execute_command (every command, whichever method made it) and
    Pipeline.execute (the queued commands, as one hop). Calls made by Celery or kombu are left to the celery hops."""
    def redis_hooks():
        import redis.client as rc

        def wrap(cls, sync=True):
            original = cls.execute_command
            if getattr(original, "_untangle", False):
                return
            if sync:
                def execute_command(self, *args, **options):
                    pending = start_redis(rec, self, [args])
                    try:
                        result = original(self, *args, **options)
                    except BaseException as e:
                        end_redis(pending, error=e)
                        raise
                    end_redis(pending, result=result)
                    return result
            else:
                async def execute_command(self, *args, **options):
                    pending = start_redis(rec, self, [args])
                    try:
                        result = await original(self, *args, **options)
                    except BaseException as e:
                        end_redis(pending, error=e)
                        raise
                    end_redis(pending, result=result)
                    return result
            execute_command._untangle = True
            cls.execute_command = execute_command

        def wrap_pipeline(cls, sync=True):
            original = cls.execute
            if getattr(original, "_untangle", False):
                return
            stack = lambda self: [c[0] for c in getattr(self, "command_stack", []) if isinstance(c, (tuple, list)) and c]
            if sync:
                def execute(self, *a, **kw):
                    cmds = stack(self)
                    pending = start_redis(rec, self, cmds) if cmds else None
                    try:
                        result = original(self, *a, **kw)
                    except BaseException as e:
                        end_redis(pending, error=e)
                        raise
                    end_redis(pending, result=result)
                    return result
            else:
                async def execute(self, *a, **kw):
                    cmds = stack(self)
                    pending = start_redis(rec, self, cmds) if cmds else None
                    try:
                        result = await original(self, *a, **kw)
                    except BaseException as e:
                        end_redis(pending, error=e)
                        raise
                    end_redis(pending, result=result)
                    return result
            execute._untangle = True
            cls.execute = execute

        try:
            wrap(rc.Redis)
            wrap_pipeline(rc.Pipeline)
        except Exception:
            pass
        try:
            import redis.asyncio.client as ra
            wrap(ra.Redis, sync=False)
            wrap_pipeline(ra.Pipeline, sync=False)
        except Exception:
            pass
        try:
            import redis.cluster as rcl
            wrap(rcl.RedisCluster)
        except Exception:
            pass
    when_imported("redis", redis_hooks)


def install_celery_hooks(rec):
    """Celery, if installed, through its signals: before_task_publish (in the program sending the task) adds a
    traceparent header and records a "celery" hop {kind, task, id, queue}; task_prerun and task_postrun (in the
    worker, in whichever pool process or thread runs the task) record the task as its own request. A task run
    eagerly (task_always_eager, or apply()) inside a request is just part of that request."""
    def celery_hooks():
        from celery import signals
        running = {}  # task id -> (request, context token)

        def task_args(task, args, kwargs):
            return named_args(getattr(task, "run", None), args, kwargs)

        def published(sender=None, headers=None, body=None, routing_key=None, **kw):
            try:
                req = rec.current()
                if req is None or req.done or not isinstance(headers, dict):
                    return
                task = headers.get("task") or sender or (body.get("task") if isinstance(body, dict) else None)
                task_id = headers.get("id") or (body.get("id") if isinstance(body, dict) else None)
                span = new_id(8)
                hop = rec.new_hop(req, {"span": span, "kind": "celery", "task": str(task), "queue": str(routing_key or "celery")})
                hop["end"] = hop["at"]
                if task_id:
                    hop["id"] = str(task_id)
                headers["traceparent"] = "00-%s-%s-01" % (req.trace_id(), span)
                if BODIES:  # what it was sent with: the message body is (args, kwargs, embed), or a dict (protocol 1)
                    try:
                        if isinstance(body, (tuple, list)) and len(body) >= 2:
                            args, kwargs = body[0], body[1]
                        else:
                            args, kwargs = body.get("args"), body.get("kwargs")
                        from celery import current_app
                        hop["args"] = task_args(current_app.tasks.get(str(task)), args, kwargs)
                    except Exception:
                        pass
                for k in ("eta", "expires"):
                    if headers.get(k):
                        hop[k] = str(headers[k])
            except Exception:
                pass

        def started(sender=None, task_id=None, task=None, **kw):
            try:
                if not rec.requests or task is None or rec.stopped:
                    return
                current = CURRENT.get()
                if current is not None and current.kind != "celery" and not current.done:
                    return  # run eagerly inside a request: part of it
                r = task.request
                traceparent = getattr(r, "traceparent", None) or ((r.headers or {}).get("traceparent") if isinstance(getattr(r, "headers", None), dict) else None)
                req = Request("celery")
                req.fill("TASK", task.name, traceparent)
                info = getattr(r, "delivery_info", None) or {}
                req.messaging = {"system": "celery", "task": task.name, "id": str(task_id), "queue": info.get("routing_key"),
                                 "retries": getattr(r, "retries", 0) or 0}
                if BODIES:
                    try:
                        req.messaging["args"] = task_args(task, kw.get("args"), kw.get("kwargs"))
                    except Exception:
                        pass
                running[task_id] = (req, CURRENT.set(req))
            except Exception:
                pass

        def failed(sender=None, task_id=None, exception=None, **kw):
            hit = running.get(task_id)
            if hit and exception is not None:
                hit[0].error = describe_error(type(exception), exception)

        def finished(sender=None, task_id=None, state=None, **kw):
            hit = running.pop(task_id, None)
            if not hit:
                return
            req, token = hit
            req.status = state or "SUCCESS"
            if BODIES and req.status == "SUCCESS" and req.messaging is not None:
                try:
                    req.messaging["result"] = var_text(kw.get("retval"))
                except Exception:
                    pass
            rec.finish(req)
            try:
                CURRENT.reset(token)
            except Exception:
                CURRENT.set(None)

        signals.before_task_publish.connect(published, weak=False)
        signals.task_prerun.connect(started, weak=False)
        signals.task_failure.connect(failed, weak=False)
        signals.task_postrun.connect(finished, weak=False)
    when_imported("celery", celery_hooks)


def named_args(fn, args, kwargs, skip=0):
    """[[name, value], ...]: a task's arguments, named after fn's parameters (the first `skip` of them not shown,
    such as arq's ctx), secret-looking ones hidden. Without fn (or if they don't fit it): arg0, arg1..."""
    args, kwargs = list(args or ()), dict(kwargs or {})
    try:
        import inspect
        items = list(inspect.signature(fn).bind_partial(*([None] * skip + args), **kwargs).arguments.items())[skip:]
    except Exception:
        items = [("arg%d" % i, a) for i, a in enumerate(args)] + list(kwargs.items())
    return [[n, noted(v) if SECRET.search(str(n)) else var_text(v)] for n, v in items]


ARQ_SEND = contextvars.ContextVar("untangle_arq_send", default=None)  # traceparent of the arq job being queued
ARQ_TP = contextvars.ContextVar("untangle_arq_tp", default=None)      # traceparent of the arq job about to run


def install_queue_hooks(rec):
    """Task queues and message brokers besides Celery and Kafka, each if installed. Sending adds a traceparent to
    what is sent and records a hop: {kind: "task", system, task, id, queue, args} for a task queue (RQ, Dramatiq,
    arq), {kind: "message", system, topic, key, payload, headers} for a broker (RabbitMQ through pika or aio-pika,
    SQS through boto3, NATS). In the worker or consumer each task, or message, is a recording of its own that
    continues the sender's trace:
       - RQ: Job.create puts the traceparent in job.meta, saved with the job; Job.perform runs it (in the work horse).
       - Dramatiq: a middleware added to every broker, through message options.
       - arq: a key added to the job's serialized data; the worker's functions are wrapped.
       - pika: basic_publish puts it in the message's headers; basic_consume callbacks, BlockingChannel.consume().
       - aio-pika: Exchange.publish; Queue.consume callbacks, and `async for message in queue.iterator()`.
       - SQS: a message attribute, through botocore's (and aiobotocore's) _make_api_call.
       - NATS: a message header; subscribe callbacks, `async for msg in sub.messages` and next_msg().
    A message fetched by a loop (an iterator, ReceiveMessage, next_msg) is processed until the loop fetches again;
    one handed to a callback, until the callback returns. A task run inside a request (RQ's is_async=False) is
    part of that request."""
    import inspect

    def handled(req, fn, *args):
        """Runs a consumer's callback as the processing of the message recorded as req."""
        token = CURRENT.set(req) if req is not None else None
        try:
            result = fn(*args)
        except BaseException as e:
            rec.message_finished(req, e)
            raise
        else:
            rec.message_finished(req)
            return result
        finally:
            if token is not None:
                try:
                    CURRENT.reset(token)
                except Exception:
                    CURRENT.set(None)

    async def handled_async(req, fn, *args):
        token = CURRENT.set(req) if req is not None else None
        try:
            result = fn(*args)
            if inspect.isawaitable(result):
                result = await result
        except BaseException as e:
            rec.message_finished(req, e)
            raise
        else:
            rec.message_finished(req)
            return result
        finally:
            if token is not None:
                try:
                    CURRENT.reset(token)
                except Exception:
                    CURRENT.set(None)

    polled = {}  # (consumer object, task or thread) -> the message it fetched last, processed until it fetches again

    def poller(owner):
        task = None
        try:
            import asyncio
            task = asyncio.current_task()
        except Exception:
            pass
        return (id(owner), id(task) if task is not None else threading.get_ident())

    def poll_done(owner):
        rec.message_finished(polled.pop(poller(owner), None))

    def poll_start(owner, req):
        if req is not None:
            polled[poller(owner)] = req
            CURRENT.set(req)

    def ended(started, run):
        """Runs a task (run()) as the recording task_started began."""
        try:
            result = run()
        except BaseException as e:
            rec.task_ended(started, e)
            raise
        rec.task_ended(started, result=result)
        return result

    # ---- RQ ----
    def rq_hooks():
        from rq.job import Job

        def job_args(job):
            if not BODIES:
                return None
            try:
                fn = job.func
            except Exception:
                fn = None
            return named_args(fn, job.args, job.kwargs)

        create = Job.__dict__["create"].__func__

        @functools.wraps(create)
        def create_job(cls, *args, **kwargs):
            job = create(cls, *args, **kwargs)
            try:
                req = rec.current()
                if req is not None and not req.done:
                    tp = rec.task_sent("rq", job.func_name, job.id, job.origin, job_args(job))
                    if tp:
                        job.meta["traceparent"] = tp
            except Exception:
                pass
            return job
        Job.create = classmethod(create_job)

        perform = Job.perform

        @functools.wraps(perform)
        def perform_job(self):
            started = None
            try:
                started = rec.task_started("rq", self.func_name, self.id, self.origin, (self.meta or {}).get("traceparent"),
                                           job_args(self), self.number_of_retries or 0)
            except Exception:
                pass
            return ended(started, lambda: perform(self))
        Job.perform = perform_job
    when_imported("rq.job", rq_hooks)

    # ---- Dramatiq ----
    def dramatiq_hooks():
        from dramatiq.broker import Broker
        from dramatiq.common import q_name
        from dramatiq.middleware import Middleware
        running = {}  # message id -> (request, token)

        def actor_args(broker, message):
            if not BODIES:
                return None
            try:
                fn = broker.get_actor(message.actor_name).fn
            except Exception:
                fn = None
            return named_args(fn, message.args, message.kwargs)

        class UntangleMiddleware(Middleware):
            def before_enqueue(self, broker, message, delay):
                try:
                    tp = rec.task_sent("dramatiq", message.actor_name, message.message_id, q_name(message.queue_name),
                                       actor_args(broker, message), "in %gs" % (delay / 1000.0) if delay else None)
                    if tp:
                        message.options["traceparent"] = tp
                except Exception:
                    pass

            def before_process_message(self, broker, message):
                try:
                    started = rec.task_started("dramatiq", message.actor_name, message.message_id, q_name(message.queue_name),
                                               message.options.get("traceparent"), actor_args(broker, message), message.options.get("retries", 0))
                    if started:
                        running[message.message_id] = started
                except Exception:
                    pass

            def after_process_message(self, broker, message, *, result=None, exception=None):
                started = running.pop(message.message_id, None)
                if started:
                    rec.task_ended(started, exception, result)

            def after_skip_message(self, broker, message):
                started = running.pop(message.message_id, None)
                if started:
                    started[0].messaging["skipped"] = True
                    rec.task_ended(started)

        init = Broker.__init__

        @functools.wraps(init)
        def broker_init(self, *args, **kwargs):
            init(self, *args, **kwargs)
            try:
                if not any(isinstance(m, UntangleMiddleware) for m in self.middleware):
                    self.add_middleware(UntangleMiddleware())
            except Exception:
                pass
        Broker.__init__ = broker_init
    when_imported("dramatiq", dramatiq_hooks)  # the whole package: dramatiq.broker is imported before Middleware is

    # ---- arq ----
    def arq_connections_hooks():
        import pickle
        import uuid
        connections = sys.modules["arq.connections"]  # (arq, the package, may still be importing it)
        ArqRedis = connections.ArqRedis
        enqueue = ArqRedis.enqueue_job

        @functools.wraps(enqueue)
        async def enqueue_job(self, function, *args, **kwargs):
            tp = None
            try:
                req = rec.current()
                if req is not None and not req.done:
                    kwargs["_job_id"] = kwargs.get("_job_id") or uuid.uuid4().hex  # what arq would make
                    shown = {k: v for k, v in kwargs.items() if not k.startswith("_")}
                    when = kwargs.get("_defer_until") or kwargs.get("_defer_by")
                    tp = rec.task_sent("arq", function, kwargs["_job_id"], kwargs.get("_queue_name") or self.default_queue_name,
                                       named_args(None, args, shown) if BODIES else None, when)
            except Exception:
                pass
            token = ARQ_SEND.set(tp)
            try:
                return await enqueue(self, function, *args, **kwargs)
            finally:
                ARQ_SEND.reset(token)
        ArqRedis.enqueue_job = enqueue_job

        serialize = connections.serialize_job

        @functools.wraps(serialize)
        def serialize_job(function_name, args, kwargs, job_try, enqueue_time_ms, *, serializer=None):
            tp = ARQ_SEND.get()
            if tp:
                inner = serializer or pickle.dumps
                serializer = lambda data: inner(dict(data, untangle_tp=tp))
            return serialize(function_name, args, kwargs, job_try, enqueue_time_ms, serializer=serializer)
        connections.serialize_job = serialize_job
    when_imported("arq.connections", arq_connections_hooks)

    def arq_worker_hooks():
        import pickle
        worker_module = sys.modules["arq.worker"]
        deserialize = worker_module.deserialize_job_raw

        @functools.wraps(deserialize)
        def deserialize_job_raw(r, *, deserializer=None):
            inner = deserializer or pickle.loads

            def capture(raw):
                data = inner(raw)
                ARQ_TP.set(data.get("untangle_tp") if isinstance(data, dict) else None)  # in run_job's own task
                return data
            return deserialize(r, deserializer=capture)
        worker_module.deserialize_job_raw = deserialize_job_raw

        def task(name, coroutine, worker):
            async def run(ctx, *args, **kwargs):
                started = None
                try:
                    started = rec.task_started("arq", name, ctx.get("job_id"), worker.queue_name, ARQ_TP.get(),
                                               named_args(coroutine, args, kwargs, skip=1) if BODIES else None, max(0, (ctx.get("job_try") or 1) - 1))
                except Exception:
                    pass
                try:
                    result = await coroutine(ctx, *args, **kwargs)
                except BaseException as e:
                    rec.task_ended(started, e)
                    raise
                rec.task_ended(started, result=result)
                return result
            run._untangle = True
            run.__name__ = getattr(coroutine, "__name__", "run")
            return run

        init = worker_module.Worker.__init__

        @functools.wraps(init)
        def worker_init(self, *args, **kwargs):
            init(self, *args, **kwargs)
            try:
                for name, fn in self.functions.items():
                    if not getattr(fn.coroutine, "_untangle", False):
                        fn.coroutine = task(name, fn.coroutine, self)
            except Exception:
                pass
        worker_module.Worker.__init__ = worker_init
    when_imported("arq.worker", arq_worker_hooks)

    # ---- RabbitMQ: pika ----
    def rabbit_received(queue, exchange, routing_key, redelivered, body, headers):
        headers = headers if isinstance(headers, dict) else {}
        return rec.message_received("rabbitmq", queue or routing_key, header_value(headers), routing_key if exchange else None, body,
                                    headers, extra={"exchange": exchange or None, "redelivered": True if redelivered else None})

    def pika_hooks():
        import pika.channel
        import pika.spec
        from pika.adapters.blocking_connection import BlockingChannel
        try:  # pika 1.5's thread-safe Connection: its Channel publishes and consumes without pika.channel.Channel's methods
            from pika.adapters.thread_safe_connection import Channel as ThreadSafeChannel
        except Exception:
            ThreadSafeChannel = None

        def wrap_publish(cls):
            publish = cls.basic_publish

            @functools.wraps(publish)
            def basic_publish(self, exchange, routing_key, body, properties=None, *args, **kwargs):
                try:
                    headers = getattr(properties, "headers", None)
                    tp = rec.message_sent("rabbitmq", exchange or routing_key, routing_key if exchange else None, body, headers,
                                          "exchange" if exchange else "queue")
                    if tp:
                        if properties is None:
                            properties = pika.spec.BasicProperties()
                        properties.headers = dict(headers or {}, traceparent=tp)
                except Exception:
                    pass
                return publish(self, exchange, routing_key, body, properties, *args, **kwargs)
            cls.basic_publish = basic_publish

        def delivered(queue, callback):
            def on_message(channel, method, properties, body):
                req = None
                try:
                    req = rabbit_received(queue, method.exchange, method.routing_key, method.redelivered, body, getattr(properties, "headers", None))
                except Exception:
                    pass
                return handled(req, callback, channel, method, properties, body)
            on_message._untangle = True
            return on_message

        def wrap_consume(cls):
            consume = cls.basic_consume

            @functools.wraps(consume)
            def basic_consume(self, queue, on_message_callback, *args, **kwargs):
                cb = on_message_callback
                # BlockingChannel and the thread-safe Channel hand pika.channel.Channel dispatchers of their own: the
                # user's callback is wrapped where it was given
                if callable(cb) and not getattr(cb, "_untangle", False) and not str(getattr(cb, "__module__", "") or "").startswith("pika."):
                    cb = delivered(queue, cb)
                return consume(self, queue, cb, *args, **kwargs)
            cls.basic_consume = basic_consume

        def wrap_get(cls):
            get = cls.basic_get

            @functools.wraps(get)
            def basic_get(self, queue, *args, **kwargs):
                poll_done(self)
                item = get(self, queue, *args, **kwargs)
                try:
                    method, properties, body = item
                    if method is not None:
                        poll_start(self, rabbit_received(queue, method.exchange, method.routing_key, method.redelivered, body, getattr(properties, "headers", None)))
                except Exception:
                    pass
                return item
            cls.basic_get = basic_get

        wrap_publish(pika.channel.Channel)
        for cls in (pika.channel.Channel, BlockingChannel, ThreadSafeChannel):
            if cls is not None:
                wrap_consume(cls)
        for cls in (BlockingChannel, ThreadSafeChannel):
            if cls is not None:
                wrap_get(cls)
        if ThreadSafeChannel is not None:
            wrap_publish(ThreadSafeChannel)

        consume = BlockingChannel.consume

        @functools.wraps(consume)
        def consume_messages(self, queue, *args, **kwargs):
            req = None
            try:
                for item in consume(self, queue, *args, **kwargs):
                    rec.message_finished(req)
                    req = None
                    method, properties, body = item if item else (None, None, None)
                    if method is not None:
                        try:
                            req = rabbit_received(queue, method.exchange, method.routing_key, method.redelivered, body, getattr(properties, "headers", None))
                        except Exception:
                            req = None
                        if req is not None:
                            CURRENT.set(req)
                    yield item
            finally:
                rec.message_finished(req)
        BlockingChannel.consume = consume_messages
    when_imported("pika", pika_hooks)

    # ---- RabbitMQ: aio-pika ----
    def aio_pika_hooks():
        from aio_pika.exchange import Exchange
        from aio_pika.queue import Queue, QueueIterator

        def received(queue, message):
            try:
                return rabbit_received(queue, message.exchange, message.routing_key, message.redelivered, message.body, message.headers)
            except Exception:
                return None

        publish = Exchange.publish

        @functools.wraps(publish)
        async def exchange_publish(self, message, routing_key, *args, **kwargs):
            try:
                tp = rec.message_sent("rabbitmq", self.name or routing_key, routing_key if self.name else None, message.body,
                                      message.headers, "exchange" if self.name else "queue")
                if tp:
                    message.headers = dict(message.headers or {}, traceparent=tp)
            except Exception:
                pass
            return await publish(self, message, routing_key, *args, **kwargs)
        Exchange.publish = exchange_publish

        consume = Queue.consume

        @functools.wraps(consume)
        async def queue_consume(self, callback, *args, **kwargs):
            # (QueueIterator consumes with a callback of its own: its messages are recorded as the loop takes them)
            if callable(callback) and not getattr(callback, "_untangle", False) and not str(getattr(callback, "__module__", "") or "").startswith("aio_pika."):
                queue, user_callback = self.name, callback

                async def callback(message):
                    return await handled_async(received(queue, message), user_callback, message)
                callback._untangle = True
            return await consume(self, callback, *args, **kwargs)
        Queue.consume = queue_consume

        anext = QueueIterator.__anext__

        @functools.wraps(anext)
        async def iterator_next(self):
            poll_done(self)
            message = await anext(self)
            poll_start(self, received(getattr(getattr(self, "_amqp_queue", None), "name", None), message))
            return message
        QueueIterator.__anext__ = iterator_next

        close = QueueIterator.close

        @functools.wraps(close)
        async def iterator_close(self, *args, **kwargs):
            poll_done(self)  # the loop is over: so is the processing of the last message it took
            return await close(self, *args, **kwargs)
        QueueIterator.close = iterator_close

        get = Queue.get

        @functools.wraps(get)
        async def queue_get(self, *args, **kwargs):
            poll_done(self)
            message = await get(self, *args, **kwargs)
            if message is not None:
                poll_start(self, received(self.name, message))
            return message
        Queue.get = queue_get
    when_imported("aio_pika", aio_pika_hooks)

    # ---- NATS ----
    def nats_hooks():
        from nats.aio.client import Client
        from nats.aio.subscription import Subscription, _SubscriptionMessageIterator

        def received(msg, group=None, count=1):
            try:
                if str(msg.subject).startswith(("_INBOX.", "$")):
                    return None  # the reply to a request this program made (JetStream's API answers too), not a message
                headers = msg.headers or {}
                return rec.message_received("nats", msg.subject, headers.get("traceparent"), None, msg.data, headers, count,
                                            extra={"group": group or None, "reply": True if msg.reply and not str(msg.reply).startswith("$JS.") else None})
            except Exception:
                return None

        publish = Client.publish

        @functools.wraps(publish)
        async def nats_publish(self, subject, payload=b"", reply="", headers=None):
            try:
                # a reply to a request is part of the request, not a message of its own; $JS., $KV. and the like are
                # JetStream's API, acks and key-value store, not messages
                if not str(subject).startswith(("_INBOX.", "$")):
                    tp = rec.message_sent("nats", subject, None, payload, headers)
                    if tp:
                        headers = dict(headers or {}, traceparent=tp)
            except Exception:
                pass
            return await publish(self, subject, payload, reply, headers)
        Client.publish = nats_publish

        subscribe = Client.subscribe

        @functools.wraps(subscribe)
        async def nats_subscribe(self, subject, queue="", cb=None, *args, **kwargs):
            if cb is not None and not getattr(cb, "_untangle", False):
                user_cb, group = cb, queue

                async def cb(msg):
                    return await handled_async(received(msg, group), user_cb, msg)
                cb._untangle = True
            return await subscribe(self, subject, queue, cb, *args, **kwargs)
        Client.subscribe = nats_subscribe

        next_msg = Subscription.next_msg

        @functools.wraps(next_msg)
        async def subscription_next(self, *args, **kwargs):
            if getattr(self, "_untangle_pulled", False):  # how a JetStream fetch (below) gets its messages
                return await next_msg(self, *args, **kwargs)
            poll_done(self)
            msg = await next_msg(self, *args, **kwargs)
            poll_start(self, received(msg, getattr(self, "_queue", None)))
            return msg
        Subscription.next_msg = subscription_next

        anext = _SubscriptionMessageIterator.__anext__

        @functools.wraps(anext)
        async def iterator_next(self):
            poll_done(self)
            msg = await anext(self)
            poll_start(self, received(msg, getattr(getattr(self, "_sub", None), "_queue", None)))
            return msg
        _SubscriptionMessageIterator.__anext__ = iterator_next

        # JetStream: js.publish is a request through publish, above, and a push subscription's callback is
        # subscribe's; a pull subscription's fetch returns a batch, processed until the next fetch
        try:
            from nats.js.client import JetStreamContext
            pull = JetStreamContext.PullSubscription
            fetch = pull.fetch

            @functools.wraps(fetch)
            async def pull_fetch(self, *args, **kwargs):
                try:
                    self._sub._untangle_pulled = True
                except Exception:
                    pass
                poll_done(self)
                msgs = await fetch(self, *args, **kwargs)
                if msgs:
                    poll_start(self, received(msgs[0], getattr(self, "_consumer", None), len(msgs)))
                return msgs
            pull.fetch = pull_fetch
        except Exception:
            pass
    when_imported("nats.aio.client", nats_hooks)

    # ---- Google Pub/Sub (google-cloud-pubsub) ----
    def pubsub_hooks():
        """publish is a message to the topic, with a traceparent attribute; a streaming pull's callback (subscribe)
        processes one message, and a synchronous pull's messages are processed until the next pull. The consumer
        knows the subscription, not the topic: its recordings are named after the subscription."""
        from google.cloud.pubsub_v1.publisher.client import Client as Publisher
        from google.cloud.pubsub_v1.subscriber.client import Client as Subscriber
        short = lambda path: str(path or "").rstrip("/").rsplit("/", 1)[-1] or "topic"

        def received(message, subscription, count=1):
            try:
                inner = getattr(message, "_message", message)  # subscribe's Message wraps the PubsubMessage
                attrs = dict(getattr(message, "attributes", None) or {})
                return rec.message_received("pubsub", short(subscription), attrs.get("traceparent"), getattr(message, "ordering_key", None) or None,
                                            message.data, attrs, count, extra={"messageId": getattr(inner, "message_id", None) or None, "where": "subscription"})
            except Exception:
                return None

        publish = Publisher.publish
        if getattr(publish, "_untangle", False):
            return

        @functools.wraps(publish)
        def pubsub_publish(self, topic, data, ordering_key="", *args, **attrs):
            try:
                tp = rec.message_sent("pubsub", short(topic), ordering_key or None, data, dict(attrs) or None)
                if tp and "traceparent" not in attrs:
                    attrs["traceparent"] = tp
            except Exception:
                pass
            return publish(self, topic, data, ordering_key, *args, **attrs)
        pubsub_publish._untangle = True
        Publisher.publish = pubsub_publish

        subscribe = Subscriber.subscribe

        @functools.wraps(subscribe)
        def pubsub_subscribe(self, subscription, callback, *args, **kwargs):
            if callback is not None and not getattr(callback, "_untangle", False):
                user_cb = callback

                def callback(message):
                    return handled(received(message, subscription), user_cb, message)
                callback._untangle = True
            return subscribe(self, subscription, callback, *args, **kwargs)
        Subscriber.subscribe = pubsub_subscribe

        pull = Subscriber.pull

        @functools.wraps(pull)
        def pubsub_pull(self, request=None, *args, **kwargs):
            poll_done(self)
            response = pull(self, request, *args, **kwargs)
            try:
                got = list(getattr(response, "received_messages", None) or [])
                if got:
                    sub = kwargs.get("subscription") or (request.get("subscription") if isinstance(request, dict) else getattr(request, "subscription", None))
                    poll_start(self, received(got[0].message, sub, len(got)))
            except Exception:
                pass
            return response
        Subscriber.pull = pubsub_pull
    when_imported("google.cloud.pubsub_v1", pubsub_hooks)

    # ---- Azure Service Bus (azure-servicebus, sync and asyncio) ----
    def servicebus_hooks():
        """send_messages is a message to the queue or topic (a list or a batch: one hop for them all), with a
        traceparent application property on each; what receive_messages returns, or iterating the receiver gives,
        is processed until the receiver receives again or is closed."""
        import azure.servicebus as sb
        try:
            import azure.servicebus.aio as sb_aio
        except Exception:
            sb_aio = None

        def text(v):
            return bytes(v).decode("utf-8", "replace") if isinstance(v, (bytes, bytearray, memoryview)) else str(v)

        def props(message):
            raw = message.get("application_properties") if isinstance(message, dict) else getattr(message, "application_properties", None)
            return {text(k): text(v) for k, v in dict(raw or {}).items()}

        def body(message):
            try:
                return message.get("body") if isinstance(message, dict) else str(message)
            except Exception:
                return None

        def stamped(message, tp):
            """The message with a traceparent application property (a dict message: a copy)."""
            try:
                if isinstance(message, dict):
                    return dict(message, application_properties=dict(message.get("application_properties") or {}, traceparent=tp))
                current = message.application_properties
                if current is None:
                    message.application_properties = {"traceparent": tp}
                elif "traceparent" not in current and b"traceparent" not in current:
                    current["traceparent"] = tp
            except Exception:
                pass
            return message

        def place(handler):
            return getattr(handler, "_untangle_where", None) or "queue"

        def sending(handler, message):
            """The message(s) to send instead, after noting the hop."""
            if isinstance(message, sb.ServiceBusMessageBatch):
                return message  # stamped as they were added (below)
            many = isinstance(message, (list, tuple))
            items = list(message) if many else [message]
            if not items:
                return message
            try:
                tp = rec.message_sent("servicebus", getattr(handler, "_entity_name", "queue"), getattr(items[0], "session_id", None), body(items[0]),
                                      props(items[0]) or None, where=place(handler), count=len(items))
            except Exception:
                tp = None
            if not tp:
                return message
            items = [stamped(m, tp) for m in items]
            return items if many else items[0]

        def received(receiver, msgs):
            first = msgs[0]
            p = props(first)
            path = str(getattr(receiver, "_entity_path", "") or "")
            name = path.rsplit("/", 1)[-1] if "/Subscriptions/" in path else getattr(receiver, "_entity_name", None) or "queue"
            try:
                return rec.message_received("servicebus", name, p.get("traceparent"), getattr(first, "session_id", None), body(first), p, len(msgs),
                                            extra={"messageId": getattr(first, "message_id", None), "where": "subscription" if "/Subscriptions/" in path else "queue"})
            except Exception:
                return None

        def marking(cls, method, where):
            original = getattr(cls, method, None)
            if original is None or getattr(original, "_untangle", False):
                return

            @functools.wraps(original)
            def made(self, *args, **kwargs):
                handler = original(self, *args, **kwargs)
                try:
                    handler._untangle_where = where
                except Exception:
                    pass
                return handler
            made._untangle = True
            setattr(cls, method, made)

        def patch(mod, is_async):
            sender, receiver = mod.ServiceBusSender, mod.ServiceBusReceiver
            if getattr(sender.send_messages, "_untangle", False):
                return
            for method, where in (("get_queue_sender", "queue"), ("get_topic_sender", "topic"), ("get_subscription_receiver", "subscription")):
                marking(mod.ServiceBusClient, method, where)
            send, receive, close, batch = sender.send_messages, receiver.receive_messages, receiver.close, sender.create_message_batch
            step = "_inner_anext" if is_async else "_inner_next"  # under both next() and iterating the receiver
            nxt = getattr(receiver, step)
            if is_async:
                @functools.wraps(send)
                async def send_messages(self, message, *args, **kwargs):
                    return await send(self, sending(self, message), *args, **kwargs)

                @functools.wraps(receive)
                async def receive_messages(self, *args, **kwargs):
                    poll_done(self)
                    msgs = await receive(self, *args, **kwargs)
                    if msgs:
                        poll_start(self, received(self, msgs))
                    return msgs

                @functools.wraps(nxt)
                async def next_message(self, *args, **kwargs):
                    poll_done(self)
                    msg = await nxt(self, *args, **kwargs)
                    poll_start(self, received(self, [msg]))
                    return msg

                @functools.wraps(close)
                async def closed(self, *args, **kwargs):
                    poll_done(self)
                    return await close(self, *args, **kwargs)

                @functools.wraps(batch)
                async def create_message_batch(self, *args, **kwargs):
                    made = await batch(self, *args, **kwargs)
                    made._untangle_sender = self
                    return made
            else:
                @functools.wraps(send)
                def send_messages(self, message, *args, **kwargs):
                    return send(self, sending(self, message), *args, **kwargs)

                @functools.wraps(receive)
                def receive_messages(self, *args, **kwargs):
                    poll_done(self)
                    msgs = receive(self, *args, **kwargs)
                    if msgs:
                        poll_start(self, received(self, msgs))
                    return msgs

                @functools.wraps(nxt)
                def next_message(self, *args, **kwargs):
                    poll_done(self)
                    msg = nxt(self, *args, **kwargs)
                    poll_start(self, received(self, [msg]))
                    return msg

                @functools.wraps(close)
                def closed(self, *args, **kwargs):
                    poll_done(self)
                    return close(self, *args, **kwargs)

                @functools.wraps(batch)
                def create_message_batch(self, *args, **kwargs):
                    made = batch(self, *args, **kwargs)
                    made._untangle_sender = self
                    return made
            send_messages._untangle = True
            sender.send_messages, sender.create_message_batch = send_messages, create_message_batch
            receiver.receive_messages, receiver.close = receive_messages, closed
            setattr(receiver, step, next_message)

        add = sb.ServiceBusMessageBatch.add_message

        @functools.wraps(add)
        def add_message(self, message):
            """A batch encodes each message as it's added: the hop is noted at the first, and each is stamped."""
            try:
                handler = getattr(self, "_untangle_sender", None)
                if handler is not None:
                    hop = getattr(self, "_untangle_hop", None)
                    if hop is None:
                        got = []
                        tp = rec.message_sent("servicebus", getattr(handler, "_entity_name", "queue"), getattr(message, "session_id", None), body(message),
                                              props(message) or None, where=place(handler), hop_out=got)
                        if tp:
                            self._untangle_hop, self._untangle_tp = got[0], tp
                    else:
                        hop["count"] = hop.get("count", 1) + 1
                    if getattr(self, "_untangle_tp", None):
                        message = stamped(message, self._untangle_tp)
            except Exception:
                pass
            return add(self, message)
        sb.ServiceBusMessageBatch.add_message = add_message
        patch(sb, False)
        if sb_aio is not None:
            patch(sb_aio, True)
    when_imported("azure.servicebus", servicebus_hooks)

    # ---- Redis Streams (redis-py, sync and asyncio) ----
    def redis_stream_hooks():
        """XADD is a message published to the stream (instead of a Redis command), and the entries XREADGROUP or
        XREAD return are processed until the same client reads again. A stream entry has no headers, and a field
        added to it would change the program's data, so nothing is added: the entry's id links them (linkOutbox in
        trace.js)."""
        from redis.commands.core import StreamCommands

        def text(v):
            return bytes(v).decode("utf-8", "replace") if isinstance(v, (bytes, bytearray, memoryview)) else str(v)

        def payload(fields):
            try:
                return json.dumps({text(k): text(v) for k, v in dict(fields or {}).items()}, ensure_ascii=False)
            except Exception:
                return None

        def entries(reply):
            """[(stream, id, fields)] from XREAD's reply: a list of [stream, entries] (RESP2) or a dict (RESP3)."""
            pairs = list(reply.items()) if isinstance(reply, dict) else [s for s in reply or () if isinstance(s, (list, tuple)) and len(s) == 2]
            out = []
            for stream, items in pairs:
                if isinstance(items, (list, tuple)) and len(items) == 1 and isinstance(items[0], (list, tuple)) and items[0] and isinstance(items[0][0], (list, tuple)):
                    items = items[0]  # RESP3 with a list around the entries
                for e in items or ():
                    if isinstance(e, (list, tuple)) and len(e) == 2:
                        out.append((text(stream), text(e[0]), e[1]))
            return out

        def piped(client):
            return hasattr(client, "command_stack")  # a pipeline: queued now, sent at execute (a Redis command there)

        def run(call, after):
            """call() as one stream command: sync, or a coroutine (redis.asyncio) awaited with STREAM_CALL set."""
            token = STREAM_CALL.set(True)
            try:
                result = call()
            finally:
                STREAM_CALL.reset(token)
            if inspect.isawaitable(result):
                async def awaited():
                    token = STREAM_CALL.set(True)
                    try:
                        value = await result
                    except BaseException as e:
                        after(None, e)
                        raise
                    finally:
                        STREAM_CALL.reset(token)
                    after(value, None)
                    return value
                return awaited()
            after(result, None)
            return result

        xadd, xreadgroup, xread = StreamCommands.xadd, StreamCommands.xreadgroup, StreamCommands.xread
        if getattr(xadd, "_untangle", False):
            return

        @functools.wraps(xadd)
        def stream_add(self, name, fields, *args, **kwargs):
            if piped(self):
                return xadd(self, name, fields, *args, **kwargs)
            hop = []
            try:
                rec.message_sent("redis", text(name), None, payload(fields), None, hop_out=hop)
            except Exception:
                pass

            def after(result, error):
                if hop:
                    if error is not None:
                        hop[0]["error"] = describe_error(type(error), error)
                    elif result is not None:
                        hop[0]["messageId"] = text(result)
            try:
                return run(lambda: xadd(self, name, fields, *args, **kwargs), after)
            except BaseException as e:
                after(None, e)
                raise

        def reading(original, group_of):
            @functools.wraps(original)
            def stream_read(self, *args, **kwargs):
                if piped(self):
                    return original(self, *args, **kwargs)
                poll_done(self)

                def after(result, error):
                    try:
                        got = entries(result) if error is None else []
                        if got:
                            stream, entry_id, fields = got[0]
                            poll_start(self, rec.message_received("redis", stream, None, None, payload(fields), None, len(got),
                                                                  extra={"messageId": entry_id, "group": group_of(args, kwargs)}))
                    except Exception:
                        pass
                return run(lambda: original(self, *args, **kwargs), after)
            return stream_read
        StreamCommands.xadd = stream_add
        StreamCommands.xreadgroup = reading(xreadgroup, lambda a, k: text(a[0] if a else k.get("groupname")))
        StreamCommands.xread = reading(xread, lambda a, k: None)
        stream_add._untangle = True
    when_imported("redis.commands.core", redis_stream_hooks)

    # ---- SQS: boto3 / botocore, aiobotocore ----
    def sqs_queue(params):
        return str(params.get("QueueUrl") or "").rstrip("/").rsplit("/", 1)[-1] or "queue"

    def attr_headers(attrs):
        return {k: v.get("StringValue") for k, v in (attrs or {}).items() if isinstance(v, dict) and v.get("StringValue") is not None}

    def with_attr(attrs, tp):
        attrs = dict(attrs or {})
        if len(attrs) >= 10:  # SQS allows 10 attributes a message
            return None
        attrs["traceparent"] = {"DataType": "String", "StringValue": tp}
        return attrs

    def sqs_before(client, operation, params):
        """Returns the parameters to call with (a traceparent attribute added to what is sent; asking for it back
        with what is received)."""
        try:
            if operation == "SendMessage":
                tp = rec.message_sent("sqs", sqs_queue(params), params.get("MessageGroupId"), params.get("MessageBody"),
                                      attr_headers(params.get("MessageAttributes")))
                attrs = with_attr(params.get("MessageAttributes"), tp) if tp else None
                if attrs is not None:
                    params = dict(params, MessageAttributes=attrs)
            elif operation == "SendMessageBatch":
                entries = list(params.get("Entries") or [])
                if entries:
                    first = entries[0]
                    tp = rec.message_sent("sqs", sqs_queue(params), first.get("MessageGroupId"), first.get("MessageBody"),
                                          attr_headers(first.get("MessageAttributes")), count=len(entries))
                    if tp:
                        params = dict(params, Entries=[dict(e, MessageAttributes=a) if a is not None else e
                                                       for e, a in ((e, with_attr(e.get("MessageAttributes"), tp)) for e in entries)])
            elif operation == "ReceiveMessage" and rec.requests:
                poll_done(client)
                names = list(params.get("MessageAttributeNames") or [])
                if not any(n in ("All", ".*", "traceparent") for n in names):
                    params = dict(params, MessageAttributeNames=names + ["traceparent"])
        except Exception:
            pass
        return params

    def sqs_after(client, operation, params, result):
        if operation != "ReceiveMessage" or not rec.requests:
            return
        try:
            messages = result.get("Messages") or []
            if messages:
                first = messages[0]
                headers = attr_headers(first.get("MessageAttributes"))
                poll_start(client, rec.message_received("sqs", sqs_queue(params), headers.get("traceparent"), None, first.get("Body"),
                                                        headers, len(messages), extra={"messageId": first.get("MessageId")}))
        except Exception:
            pass

    def is_sqs(client):
        try:
            return client.meta.service_model.service_name == "sqs"
        except Exception:
            return False

    def botocore_hooks():
        from botocore.client import BaseClient
        call = BaseClient._make_api_call

        @functools.wraps(call)
        def make_api_call(self, operation_name, api_params):
            if not is_sqs(self):
                return call(self, operation_name, api_params)
            api_params = sqs_before(self, operation_name, api_params)
            token = UNDER_HOP.set(True)  # the HTTP request it makes is the broker's protocol, not a call to draw
            try:
                result = call(self, operation_name, api_params)
            finally:
                UNDER_HOP.reset(token)
            sqs_after(self, operation_name, api_params, result)
            return result
        BaseClient._make_api_call = make_api_call
    when_imported("botocore.client", botocore_hooks)

    def aiobotocore_hooks():
        from aiobotocore.client import AioBaseClient
        call = AioBaseClient._make_api_call

        @functools.wraps(call)
        async def make_api_call(self, operation_name, api_params):
            if not is_sqs(self):
                return await call(self, operation_name, api_params)
            api_params = sqs_before(self, operation_name, api_params)
            token = UNDER_HOP.set(True)
            try:
                result = await call(self, operation_name, api_params)
            finally:
                UNDER_HOP.reset(token)
            sqs_after(self, operation_name, api_params, result)
            return result
        AioBaseClient._make_api_call = make_api_call
    when_imported("aiobotocore.client", aiobotocore_hooks)


def install_job_hooks(rec):
    """Scheduled jobs (APScheduler 3): each run of a job is a recording of its own (kind "job", method "JOB", the
    job's name as path), with its id, trigger, the time it was due, and what it returned or raised. Executors
    import run_job (and run_coroutine_job) from apscheduler.executors.base, so the name is replaced in each
    executor's module too. APScheduler catches what a job raises, and reports it in the events run_job returns."""
    def start(job, run_times):
        if not rec.requests or rec.stopped:
            return None
        current = CURRENT.get()
        if current is not None and not current.done:
            return None
        req = Request("job")
        name = getattr(job, "name", None) or getattr(job, "id", None) or "job"
        req.fill("JOB", str(name), None)
        req.job = {"id": str(getattr(job, "id", "")), "trigger": str(getattr(job, "trigger", "")) or None,
                   "scheduled": str(run_times[0]) if run_times else None}
        if run_times and len(run_times) > 1:
            req.job["runs"] = len(run_times)  # missed runs coalesced into one
        return req, CURRENT.set(req)

    def end(started, events):
        if not started:
            return
        req, token = started
        for event in events or ():
            exc = getattr(event, "exception", None)
            if exc is not None:
                req.error = describe_error(type(exc), exc)
            elif BODIES and getattr(event, "retval", None) is not None:
                req.job["result"] = var_text(event.retval)
        req.status = "FAILURE" if req.error else "SUCCESS"
        rec.finish(req)
        try:
            CURRENT.reset(token)
        except Exception:
            CURRENT.set(None)

    def wrap(fn):
        if getattr(fn, "_untangle", False):
            return fn
        import inspect
        if inspect.iscoroutinefunction(fn):
            @functools.wraps(fn)
            async def run_coroutine_job(job, jobstore_alias, run_times, logger_name):
                started = start(job, run_times)
                events = None
                try:
                    events = await fn(job, jobstore_alias, run_times, logger_name)
                    return events
                finally:
                    end(started, events)
            run_coroutine_job._untangle = True
            return run_coroutine_job

        @functools.wraps(fn)
        def run_job(job, jobstore_alias, run_times, logger_name):
            started = start(job, run_times)
            events = None
            try:
                events = fn(job, jobstore_alias, run_times, logger_name)
                return events
            finally:
                end(started, events)
        run_job._untangle = True
        return run_job

    def hook(name):
        def apply():
            module = sys.modules[name]
            for attr in ("run_job", "run_coroutine_job"):
                fn = getattr(module, attr, None)
                if callable(fn):
                    setattr(module, attr, wrap(fn))
        return apply
    for name in ("base", "base_py3", "pool", "asyncio", "debug", "gevent", "tornado", "twisted"):
        when_imported("apscheduler.executors." + name, hook("apscheduler.executors." + name))


def install_grpc_hooks(rec):
    """gRPC (grpcio), if installed, through its own interceptor API, for sync and asyncio code alike:
       - channels (grpc.insecure_channel, grpc.secure_channel and the grpc.aio ones) get a client interceptor that
         adds a traceparent metadata entry and records a "grpc" hop: the method, the line of your code that made
         the call, the status code and the timing. Generated stubs use these channels, so they are covered.
       - servers (grpc.server, grpc.aio.server) get a server interceptor: with --requests, each call it handles
         is recorded on its own, continuing the caller's trace, with the status the handler ended with.
    All four call shapes (unary, server streaming, client streaming, bidirectional) are handled."""
    def grpc_hooks():
        import grpc
        import collections
        import functools
        import inspect
        STREAMING = {"unary_unary": None, "unary_stream": "server stream", "stream_unary": "client stream", "stream_stream": "bidi stream"}

        def text(value):
            return value.decode("utf-8", "replace") if isinstance(value, (bytes, bytearray)) else str(value or "")

        def code_name(code):
            return getattr(code, "name", None) or str(code)

        def with_entry(metadata, value):
            return [tuple(p) for p in (metadata or ()) if tuple(p)[0] != "traceparent"] + [("traceparent", value)]

        def begin(target, details, streaming):
            """Records the hop; returns (handle for done, metadata to send instead, or None). Google Pub/Sub's own
            calls (pull, acknowledge...) are its protocol, not calls to draw: its messages are (install_queue_hooks)."""
            try:
                if text(details.method).startswith("/google.pubsub.v1."):
                    return None, None
                sent = []
                pending = rec.start_hop("GRPC", target, text(details.method), lambda k, v: sent.append(v), kind="grpc")
                if not pending:
                    return None, None
                if streaming:
                    pending[1]["streaming"] = streaming
                metadata = with_entry(details.metadata, sent[0])
                if HEADERS:
                    pending[1]["requestHeaders"] = header_pairs(metadata)
                if BODIES:
                    pending[1]["_body"] = [MessageTap(streaming in ("client stream", "bidi stream")), MessageTap(streaming in ("server stream", "bidi stream"))]
                return pending, metadata
            except Exception:
                return None, None

        def taps_of(pending):
            return pending[1].get("_body") if pending else None

        def sent_messages(pending, request, is_async=False):
            """The request, or the request stream wrapped so its messages are kept as they are sent."""
            taps = taps_of(pending)
            if taps is None:
                return request
            if not taps[0].stream:
                taps[0].add(request)
                return request
            if hasattr(request, "__aiter__"):
                return tee_aiter(request, taps[0])
            return tee_iter(request, taps[0])

        def response_metadata(pending, initial, trailing):
            if pending and HEADERS:
                pairs = header_pairs(list(initial or ()) + list(trailing or ()))
                if pairs:
                    pending[1]["responseHeaders"] = pairs

        class TeeCall:
            """A sync response stream (also the call: code(), details(), metadata...) whose messages are kept."""
            def __init__(self, inner, tap):
                self._inner, self._tap = inner, tap

            def __iter__(self):
                return self

            def __next__(self):
                m = next(self._inner)
                self._tap.add(m)
                return m

            def __getattr__(self, name):
                return getattr(self._inner, name)

        def done(pending, code, details=None):
            if pending:
                rec.end_hop(pending, status=code_name(code) if code is not None else "OK")
                if details and code is not None and code_name(code) != "OK":
                    pending[1]["detail"] = short(text(details)).strip("'\"")

        # ---- client, sync ----
        class Details(collections.namedtuple("Details", ("method", "timeout", "metadata", "credentials", "wait_for_ready", "compression")),
                      grpc.ClientCallDetails):
            pass

        class ClientHook(grpc.UnaryUnaryClientInterceptor, grpc.UnaryStreamClientInterceptor,
                         grpc.StreamUnaryClientInterceptor, grpc.StreamStreamClientInterceptor):
            def __init__(self, target):
                self.target = target

            def call(self, continuation, details, request, streaming):
                pending, metadata = begin(self.target, details, streaming)
                if pending:
                    details = Details(details.method, details.timeout, metadata, details.credentials,
                                      getattr(details, "wait_for_ready", None), getattr(details, "compression", None))
                    request = sent_messages(pending, request)
                try:
                    call = continuation(details, request)
                except BaseException as e:
                    rec.end_hop(pending, error=e)
                    raise
                taps = taps_of(pending)

                def finished(c):
                    try:
                        code = c.code()
                        if taps is not None and not taps[1].stream and code_name(code) == "OK":
                            taps[1].add(c.result())
                        response_metadata(pending, c.initial_metadata(), c.trailing_metadata())
                    except Exception:
                        pass
                    done(pending, c.code(), c.details())
                if pending:
                    try:  # runs at once for a finished unary call, or when a streaming call ends
                        call.add_done_callback(finished)
                    except Exception:
                        done(pending, None)
                    if taps is not None and taps[1].stream:
                        return TeeCall(call, taps[1])
                return call

            def intercept_unary_unary(self, continuation, client_call_details, request):
                return self.call(continuation, client_call_details, request, None)

            def intercept_unary_stream(self, continuation, client_call_details, request):
                return self.call(continuation, client_call_details, request, STREAMING["unary_stream"])

            def intercept_stream_unary(self, continuation, client_call_details, request_iterator):
                return self.call(continuation, client_call_details, request_iterator, STREAMING["stream_unary"])

            def intercept_stream_stream(self, continuation, client_call_details, request_iterator):
                return self.call(continuation, client_call_details, request_iterator, STREAMING["stream_stream"])

        def wrap_channel(orig):
            @functools.wraps(orig)
            def channel(target, *args, **kwargs):
                ch = orig(target, *args, **kwargs)
                try:
                    return grpc.intercept_channel(ch, ClientHook(text(target)))
                except Exception:
                    return ch
            return channel

        def add_interceptor(orig, make, first=False):
            """orig(..., interceptors=None, ...) with ours added to the list (servers: first, so it sees every call)."""
            sig = inspect.signature(orig)

            @functools.wraps(orig)
            def wrapped(*args, **kwargs):
                try:
                    bound = sig.bind(*args, **kwargs)
                    mine = make(bound.arguments)
                    given = list(bound.arguments.get("interceptors") or [])
                    bound.arguments["interceptors"] = mine + given if first else given + mine
                    args, kwargs = bound.args, bound.kwargs
                except Exception:
                    pass
                return orig(*args, **kwargs)
            return wrapped

        # ---- server, sync and asyncio ----
        def start_request(method, traceparent, metadata=None, streams=(False, False)):
            req = Request("grpc")
            req.fill("GRPC", method, traceparent)
            if HEADERS:
                req.headers = [header_pairs(metadata or ()), None]
            if BODIES:
                req.bodies = [MessageTap(streams[0]), MessageTap(streams[1])]
            return req, CURRENT.set(req)

        class ContextTap:
            """The servicer context handed to the handler, noting the initial metadata it sends; everything else is the real context's."""
            __slots__ = ("_context", "_initial")

            def __init__(self, context):
                self._context, self._initial = context, None

            def send_initial_metadata(self, initial_metadata):
                self._initial = initial_metadata
                return self._context.send_initial_metadata(initial_metadata)

            def __getattr__(self, name):
                return getattr(self._context, name)

        try:
            from grpc.aio import ServicerContext as AioContext
        except Exception:
            AioContext = None
        for base in (grpc.ServicerContext, AioContext):
            try:
                base.register(ContextTap)  # isinstance(context, grpc.ServicerContext) still holds
            except Exception:
                pass

        def tap_context(req, context):
            return ContextTap(context) if req.headers is not None and context is not None else context

        def server_metadata(req, context):
            """The response metadata the handler sent: initial (send_initial_metadata) and trailing (set_trailing_metadata, abort)."""
            if req.headers is None:
                return
            try:
                trailing = context.trailing_metadata()
            except Exception:
                trailing = None
            initial = context._initial if isinstance(context, ContextTap) else None
            pairs = header_pairs(list(initial or ()) + list(trailing or ()))
            if pairs:
                req.headers[1] = pairs

        def got(req, request):
            """The request, or the request stream wrapped so its messages are kept as the handler reads them."""
            taps = req.bodies
            if taps is None:
                return request
            if not taps[0].stream:
                taps[0].add(request)
                return request
            return tee_aiter(request, taps[0]) if hasattr(request, "__aiter__") else tee_iter(request, taps[0])

        def sent(req, response):
            if req.bodies is not None and response is not None:
                req.bodies[1].add(response)
            return response

        def end_request(req, token, context, error):
            server_metadata(req, context)
            try:
                code = context.code()
            except Exception:
                code = None
            if code is not None:
                req.status = code_name(code)
            elif error is None:
                req.status = "OK"
            else:
                req.status = "CANCELLED" if isinstance(error, GeneratorExit) or type(error).__name__ == "CancelledError" else "UNKNOWN"
            if req.status != "OK":
                try:
                    detail = context.details()
                except Exception:
                    detail = None
                req.error = short(text(detail)).strip("'\"") if detail else (describe_error(type(error), error) if error is not None else None)
                if code is not None:  # context.abort() raises a bare Exception (an AbortError in grpc.aio): say what it was
                    aborted = "context.abort %s%s" % (req.status, ": " + req.error if req.error else "")
                    for c in req.calls:
                        if c.get("error") == "Exception" or str(c.get("error", "")).startswith("AbortError"):
                            c["error"] = aborted
            rec.finish(req)
            try:
                CURRENT.reset(token)
            except Exception:
                CURRENT.set(None)

        def wrap_behavior(fn, method, traceparent, response_streaming, metadata=None, request_streaming=False):
            streams = (bool(request_streaming), bool(response_streaming))
            if inspect.isasyncgenfunction(fn):
                @functools.wraps(fn)
                async def behavior(request, context):
                    req, token = start_request(method, traceparent, metadata, streams)
                    context = tap_context(req, context)
                    error = None
                    try:
                        async for item in fn(got(req, request), context):
                            yield sent(req, item)
                    except BaseException as e:
                        error = e
                        raise
                    finally:
                        end_request(req, token, context, error)
            elif inspect.iscoroutinefunction(fn):
                @functools.wraps(fn)
                async def behavior(request, context):
                    req, token = start_request(method, traceparent, metadata, streams)
                    context = tap_context(req, context)
                    error = None
                    try:
                        return sent(req, await fn(got(req, request), context))
                    except BaseException as e:
                        error = e
                        raise
                    finally:
                        end_request(req, token, context, error)
            elif response_streaming or inspect.isgeneratorfunction(fn):
                @functools.wraps(fn)
                def behavior(request, context):  # the server iterates it in the same thread, right after calling it
                    req, token = start_request(method, traceparent, metadata, streams)
                    context = tap_context(req, context)
                    error = None
                    try:
                        for item in fn(got(req, request), context) or ():
                            yield sent(req, item)
                    except BaseException as e:
                        error = e
                        raise
                    finally:
                        end_request(req, token, context, error)
            else:
                @functools.wraps(fn)
                def behavior(request, context):
                    req, token = start_request(method, traceparent, metadata, streams)
                    context = tap_context(req, context)
                    error = None
                    try:
                        return sent(req, fn(got(req, request), context))
                    except BaseException as e:
                        error = e
                        raise
                    finally:
                        end_request(req, token, context, error)
            return behavior

        def wrap_handler(handler, call_details):
            if handler is None or not rec.requests:
                return handler
            try:
                method = text(call_details.method)
                traceparent = header_value(call_details.invocation_metadata)
                for field in STREAMING:
                    fn = getattr(handler, field, None)
                    if fn is not None:
                        return handler._replace(**{field: wrap_behavior(fn, method, traceparent, handler.response_streaming,
                                                                        call_details.invocation_metadata, handler.request_streaming)})
            except Exception:
                pass
            return handler

        class ServerHook(grpc.ServerInterceptor):
            def intercept_service(self, continuation, handler_call_details):
                return wrap_handler(continuation(handler_call_details), handler_call_details)

        grpc.insecure_channel = wrap_channel(grpc.insecure_channel)
        grpc.secure_channel = wrap_channel(grpc.secure_channel)
        grpc.server = add_interceptor(grpc.server, lambda a: [ServerHook()], first=True)

        # ---- asyncio (grpc.aio) ----
        try:
            import asyncio
            import grpc.aio as aio
        except Exception:
            return

        def finished_now(awaitable):
            """What an awaitable of a finished call gives, without waiting (its value is already there), or None."""
            gen = awaitable.__await__() if hasattr(awaitable, "__await__") and not hasattr(awaitable, "send") else awaitable
            try:
                gen.send(None)
                gen.close()
            except StopIteration as stop:
                return stop.value
            except BaseException:
                pass
            return None

        def aio_done(pending, call):
            """call.code() is a coroutine; once the call has finished it completes without waiting."""
            try:
                code, details = finished_now(call.code()), finished_now(call.details())
                try:
                    response_metadata(pending, finished_now(call.initial_metadata()), finished_now(call.trailing_metadata()))
                except Exception:
                    pass
                done(pending, code, details)
            except Exception:
                done(pending, None)

        class AioClientHook:
            def __init__(self, target):
                self.target = target

            async def call(self, continuation, details, request, streaming):
                pending, metadata = begin(self.target, details, streaming)
                if pending:
                    details = details._replace(metadata=aio.Metadata(*metadata))
                    request = sent_messages(pending, request, True)
                try:
                    call = await continuation(details, request)
                except BaseException as e:
                    rec.end_hop(pending, error=e)
                    raise
                if pending:
                    try:
                        call.add_done_callback(lambda c: aio_done(pending, c))
                    except Exception:
                        done(pending, None)
                    taps = taps_of(pending)
                    if taps is not None and taps[1].stream:
                        return tee_aiter(call, taps[1])  # grpc.aio puts it back together with the call
                    if taps is not None:
                        async def keep_response(tap=taps[1]):  # awaiting a call again gives the same response
                            try:
                                tap.add(await call)
                            except BaseException:
                                pass
                        try:
                            asyncio.ensure_future(keep_response())
                        except Exception:
                            pass
                return call

        # grpc.aio files each interceptor under one call type only, so there is one class per type
        class AioUnaryUnary(AioClientHook, aio.UnaryUnaryClientInterceptor):
            async def intercept_unary_unary(self, continuation, client_call_details, request):
                return await self.call(continuation, client_call_details, request, None)

        class AioUnaryStream(AioClientHook, aio.UnaryStreamClientInterceptor):
            async def intercept_unary_stream(self, continuation, client_call_details, request):
                return await self.call(continuation, client_call_details, request, STREAMING["unary_stream"])

        class AioStreamUnary(AioClientHook, aio.StreamUnaryClientInterceptor):
            async def intercept_stream_unary(self, continuation, client_call_details, request_iterator):
                return await self.call(continuation, client_call_details, request_iterator, STREAMING["stream_unary"])

        class AioStreamStream(AioClientHook, aio.StreamStreamClientInterceptor):
            async def intercept_stream_stream(self, continuation, client_call_details, request_iterator):
                return await self.call(continuation, client_call_details, request_iterator, STREAMING["stream_stream"])

        def aio_hooks(target):
            return [cls(text(target)) for cls in (AioUnaryUnary, AioUnaryStream, AioStreamUnary, AioStreamStream)]

        class AioServerHook(aio.ServerInterceptor):
            async def intercept_service(self, continuation, handler_call_details):
                return wrap_handler(await continuation(handler_call_details), handler_call_details)

        for name in ("insecure_channel", "secure_channel"):
            setattr(aio, name, add_interceptor(getattr(aio, name), lambda a: aio_hooks(a.get("target"))))
        aio.server = add_interceptor(aio.server, lambda a: [AioServerHook()], first=True)
    when_imported("grpc", grpc_hooks)


def json_text(doc):
    if "_secrets" in doc:
        doc = dict(doc)  # it may be written again
        secrets = doc.pop("_secrets")
        if not secrets:
            return json_text(doc)
        sources = doc.pop("sources", None)  # your code stays as it's in the file
        text = json_text(doc)
        for value in sorted(secrets, key=len, reverse=True):
            shown = json.dumps(value, ensure_ascii=False)[1:-1]
            if shown in text:
                text = text.replace(shown, "<hidden>")
        return text if sources is None else '%s,"sources":%s}' % (text[:-1], json_text(sources))
    # json.dumps without indent runs in C; json.dump with indent=1 was the pure-Python encoder, which took longer
    # than the request it recorded (0.6 s for a thousand calls)
    return json.dumps(doc, ensure_ascii=False, separators=(",", ":"))


def write_text(path, text):
    tmp = "%s.%d.%d.tmp" % (path, os.getpid(), threading.get_ident())
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def write_json(path, doc):
    write_text(path, json_text(doc))


def green_threads():
    """Has gevent or eventlet replaced threading with green threads (gunicorn's gevent and eventlet workers)? Then a
    thread of our own is a greenlet, and a lock made before they did (at fork) a real one, which would block them all."""
    try:
        g = sys.modules.get("gevent.monkey")
        if g is not None and g.is_module_patched("threading"):
            return True
        e = sys.modules.get("eventlet.patcher")
        if e is not None and e.is_monkey_patched("thread"):
            return True
    except Exception:
        pass
    return False


class Collector:
    """Sends recordings to the Untangle server that started the program (untangled up): POST to UNTANGLE_COLLECTOR,
    gzipped JSON, with the token it was given (UNTANGLE_TOKEN), on one connection kept open. The server keeps them in
    the project's store, outside the project. A recording it can't send is written to the folder instead (--runs:
    the store's inbox, which the server empties); after a failure it tries again only 5 s later, so a server that
    has gone doesn't hold up every recording. Its own calls are never recorded (UNDER_HOP, and no request)."""

    def __init__(self, url, token):
        u = urllib.parse.urlsplit(url)
        self.url, self.host, self.port, self.path = url, u.hostname or "127.0.0.1", u.port or 80, u.path or "/"
        self.token = token or ""
        self.conn = None
        self.down_until = 0.0
        self.warned = False

    def close(self):
        try:
            if self.conn is not None:
                self.conn.close()
        except Exception:
            pass
        self.conn = None

    def send(self, text):
        if time.monotonic() < self.down_until:
            return False
        c = zlib.compressobj(5, zlib.DEFLATED, 31)  # gzip
        body = c.compress(text.encode("utf-8")) + c.flush()
        hop, cur = UNDER_HOP.set(True), CURRENT.set(None)
        try:
            for attempt in (0, 1):  # a kept connection the server has closed: once more, on a new one
                try:
                    if self.conn is None:
                        self.conn = http.client.HTTPConnection(self.host, self.port, timeout=10)
                    self.conn.request("POST", self.path, body, {"Content-Type": "application/x-untangle-recording+gzip", "X-Untangle-Token": self.token})
                    resp = self.conn.getresponse()
                    resp.read()
                    if resp.status == 200:
                        return True
                    self.close()
                    self.trouble("it answered %d" % resp.status)
                    return False
                except (OSError, http.client.HTTPException) as e:
                    self.close()
                    if attempt:
                        self.trouble(str(e) or type(e).__name__)
                        return False
        except Exception as e:  # never break the program over a recording
            self.trouble(str(e) or type(e).__name__)
            return False
        finally:
            CURRENT.reset(cur)
            UNDER_HOP.reset(hop)

    def trouble(self, why):
        self.down_until = time.monotonic() + 5
        if not self.warned:
            self.warned = True
            sys.stderr.write("untangled: couldn't send a recording to Untangle at %s (%s); until it answers they're written to the "
                             "recordings folder instead\n" % (self.url, why))


COLLECTOR = Collector(os.environ["UNTANGLE_COLLECTOR"], os.environ.get("UNTANGLE_TOKEN")) if os.environ.get("UNTANGLE_COLLECTOR") else None


def deliver(path, text):
    """One recording, to the Untangle server (COLLECTOR) or, without one or when it can't be reached, to its file."""
    if COLLECTOR is not None:
        if COLLECTOR.send(text):
            LEFT[:] = 0, 0, 0
            return
        # Untangle isn't there: files for it to find when it's back, but not without end
        if LEFT[0] >= 2000 or LEFT[1] > 100e6:
            if not LEFT[2]:
                LEFT[2] = 1
                sys.stderr.write("untangled: %d recordings are waiting for Untangle in %s: no more are kept until it answers (the program goes on as usual)\n" % (LEFT[0], os.path.dirname(path)))
            return
    try:
        write_text(path, text)
        LOST[0] = 0
        LEFT[0] += 1
        LEFT[1] += len(text)
    except OSError as e:  # a full disk: said once a minute, not for every request
        LOST[0] += 1
        if time.monotonic() - LOST[1] > 60:
            LOST[1] = time.monotonic()
            sys.stderr.write("untangled: %d recording%s lost, %s can't be written: %s (the program goes on as usual)\n" % (
                LOST[0], "" if LOST[0] == 1 else "s", os.path.dirname(path), e.strerror or e))


LEFT = [0, 0, 0]  # recordings left as files since Untangle last answered: how many, their size, whether it was said
LOST = [0, -1e9]  # recordings in a row that couldn't be kept, and when that was last said


class Writer:
    """Sends or writes each request's recording (deliver) in a thread of its own, so the request, and in an asyncio
    server every other request on its event loop, doesn't wait for it. The JSON is made before it's queued, so
    nothing changes under it. What's queued is delivered before the program exits (atexit); in a multiprocessing
    child, which ends with os._exit and runs no atexit, and under gevent or eventlet, at once."""

    def __init__(self):
        self._reset()
        if hasattr(os, "register_at_fork"):
            os.register_at_fork(after_in_child=self._reset)  # the parent's queue is the parent's to write
        atexit.register(self.flush)

    def _reset(self):
        self.lock = threading.Condition()
        self.queue = collections.deque()
        self.size = self.dropped = 0  # characters waiting; recordings left out
        self.thread = None
        self.writing = False

    def put(self, path, doc):
        t0 = time.perf_counter()
        text = json_text(doc)
        now = time.perf_counter()
        BRAKE.spent(None, now - t0, now)
        mp = sys.modules.get("multiprocessing")
        try:
            child = mp is not None and mp.parent_process() is not None
        except Exception:
            child = False
        if child or green_threads():
            return deliver(path, text)
        with self.lock:
            if self.thread is None or not self.thread.is_alive():
                self.thread = threading.Thread(target=self._run, name="untangled-writer", daemon=True)
                self.thread.start()
            if self.size > 64e6:  # made faster than they can be sent: they mustn't fill the program's memory
                self.dropped += 1
                if self.dropped == 1:
                    sys.stderr.write("untangled: recordings are made faster than they can be kept: some are left out (the program goes on as usual)\n")
                return
            self.size += len(text)
            self.queue.append((path, text))
            self.lock.notify_all()

    def _run(self):
        sys.settrace(None)  # its own frames aren't the program's
        CURRENT.set(None)  # nor is what it does part of a request (a thread may start with its starter's context)
        while True:
            with self.lock:
                while not self.queue:
                    self.lock.wait()
                path, text = self.queue.popleft()
                self.size -= len(text)
                self.writing = True
            try:
                deliver(path, text)
            except Exception:
                traceback.print_exc()
            finally:
                with self.lock:
                    self.writing = False
                    self.lock.notify_all()

    def flush(self, timeout=15):
        deadline = time.monotonic() + timeout
        with self.lock:
            while (self.queue or self.writing) and self.thread is not None and self.thread.is_alive():
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                self.lock.wait(left)


WRITER = Writer()


# ---- untangled attach: recording a program that is already running (Python 3.14+, sys.remote_exec) ----
ATTACHED = None  # the Recorder, in the program attached to


def _ack(path, text):
    if path:
        try:
            with open(path, "w") as f:
                f.write(text)
        except OSError:
            pass


def start_attached(o):
    """Runs inside the attached program (main thread, at a point where it is safe to run Python code)."""
    global ATTACHED
    if ATTACHED is not None:
        return _ack(o.get("ack"), "already")
    try:
        root = o.get("root") or os.getcwd()
        service = o.get("service") or os.path.basename(os.path.realpath(root)) or "service"
        runs = o["runs"]
        os.makedirs(runs, exist_ok=True)
        command = o.get("command") or list(sys.argv)

        def save(req):
            doc = rec.to_doc(req, command)
            WRITER.put(os.path.join(runs, "%s-%s-%s.json" % (doc["trace"], re.sub(r"[^\w.-]+", "-", service), req.span)), doc)
            if o.get("log"):
                sys.stderr.write("untangled: recorded %s %s (%d calls)\n" % (req.method or "?", req.path or "", len(req.calls)))

        rec = Recorder(root, o.get("max_calls") or 3000, None, service, True, save, bool(o.get("lines")), o.get("max_steps") or 20000)
        if o.get("vars_per_line") is not None:
            rec.vars_per_line = o["vars_per_line"]
        rec.host_root = o.get("host_root")
        rec.set_entries(o.get("entries"))
        install_http_hooks(rec)
        install_aiohttp_hooks(rec)
        install_websocket_hooks(rec)
        install_kafka_hooks(rec)
        install_grpc_hooks(rec)
        install_celery_hooks(rec)
        install_sql_hooks(rec)
        install_redis_hooks(rec)
        install_granian_hooks(rec)
        install_server_hooks(rec)
        install_queue_hooks(rec)
        install_job_hooks(rec)
        install_thread_pool_hooks(rec)
        install_process_pool_hooks(rec)
        install_db_driver_hooks(rec)
        follow_spawned({"runs": os.path.abspath(runs), "service": service, "root": os.path.abspath(root), "host_root": o.get("host_root"),
                        "lines": o.get("lines"), "max_steps": o.get("max_steps"), "max_calls": o.get("max_calls"), "log": o.get("log"), "command": command,
                        "vars_per_line": rec.vars_per_line,
                        "entries": o.get("entries")})
        threading.settrace(rec.tracer)              # threads started from now on
        if hasattr(threading, "settrace_all_threads"):
            threading.settrace_all_threads(rec.tracer)  # and every thread already running (calls they make from now on)
        else:  # before 3.12 (started inside uWSGI, in its main thread)
            sys.settrace(rec.tracer)
        uw = sys.modules.get("uwsgi")
        watch_c_threads(rec, uw.cores if uw is not None and getattr(uw, "cores", 1) > 1 else None)
        ATTACHED = rec
        _ack(o.get("ack"), "attached %s %s" % (os.getpid(), root))
    except BaseException as e:
        _ack(o.get("ack"), "error %s: %s" % (type(e).__name__, e))


def follow_spawned(o):
    """Processes started with multiprocessing's spawn are new interpreters, which the recorder isn't in: hypercorn's
    workers (even its default one), uvicorn's --workers and --reload, and on Windows and macOS any multiprocessing
    child (and the forkserver, below). Once the program imports multiprocessing.spawn, the command line it gives a child (python -c "from
    multiprocessing.spawn import spawn_main; spawn_main(...)") gets a few statements in front, on the same line (a
    Windows command line), that load this file and call start_attached with o (the parent's folder, service and
    options), before the child runs anything else. Children it starts are followed in turn. The path and o go in
    as hex: Windows' spawn puts each argument in double quotes, so the statements must hold none, and repr() of a
    path or option with a ' in it would."""
    hexed = lambda text: "bytes.fromhex('%s').decode()" % text.encode("utf-8").hex()
    boot = ("import importlib.util as _u, sys as _s, json as _j; _p = _u.spec_from_file_location('untangled_flowtrace', %s); "
            "_m = _u.module_from_spec(_p); _s.modules['untangled_flowtrace'] = _m; _p.loader.exec_module(_m); "
            "_m.start_attached(_j.loads(%s)); del _u, _s, _j, _p, _m; " % (hexed(THIS), hexed(json.dumps(o))))

    def hook():
        spawn = sys.modules["multiprocessing.spawn"]
        original = spawn.get_command_line
        if getattr(original, "_untangle", False):
            return

        def get_command_line(**kwds):
            cmd = original(**kwds)
            if "-c" in cmd[:-1]:  # not a frozen program, which runs itself
                i = cmd.index("-c") + 1
                cmd = cmd[:i] + [boot + cmd[i]] + cmd[i + 1:]
            return cmd
        get_command_line._untangle = True
        spawn.get_command_line = get_command_line
    when_imported("multiprocessing.spawn", hook)

    def forkserver_hook():
        # The forkserver (the default start method on Linux from Python 3.14: ProcessPoolExecutor, multiprocessing's
        # Pool) is started the same way, through util.spawnv_passfds, and forks each child from itself: with the
        # recorder started in it, every child it forks has it too, as gunicorn's forked workers do.
        util = sys.modules.get("multiprocessing.util")
        original = getattr(util, "spawnv_passfds", None)
        if original is None or getattr(original, "_untangle", False):
            return

        @functools.wraps(original)
        def spawnv_passfds(path, args, passfds):
            args = list(args)
            if "-c" in args[:-1]:
                i = args.index("-c") + 1
                if "multiprocessing.forkserver import main" in args[i]:  # not the resource tracker, also started here
                    args[i] = boot + args[i]
            return original(path, args, passfds)
        spawnv_passfds._untangle = True
        util.spawnv_passfds = spawnv_passfds
    when_imported("multiprocessing.forkserver", forkserver_hook)


def follow_reloaders(recorder_args):
    """Flask's reloader (werkzeug's) and Django's runserver watch the files in one process and run the server in a
    new one, started again after each edit, with the program's own command line (python app.py, python -m flask run,
    python manage.py runserver), which the recorder isn't in. The command line each builds for it gets this file and
    the recorder's options (recorder_args) put in front of the script or -m, after Python's own -W and -X options."""
    def with_recorder(args):
        args = list(args)
        if not args or args[0] != sys.executable:
            return args  # a program that runs itself (a .exe entry point on Windows)
        i = 1
        while i < len(args) and args[i][:2] in ("-W", "-X"):
            i += 1
        if i < len(args) and os.path.abspath(args[i]) == THIS:
            return args
        return args[:i] + [THIS] + list(recorder_args) + args[i:]

    def follow(module_name, name):
        def hook():
            module = sys.modules[module_name]
            original = getattr(module, name, None)
            if original is None or getattr(original, "_untangle", False):
                return

            @functools.wraps(original)
            def child_arguments(*args, **kwargs):
                return with_recorder(original(*args, **kwargs))
            child_arguments._untangle = True
            setattr(module, name, child_arguments)  # called by its global name, from the same module
        when_imported(module_name, hook)
    follow("werkzeug._reloader", "_get_args_for_reloading")
    follow("django.utils.autoreload", "get_child_arguments")


def fix_uvicorn_reload_on_windows():
    """uvicorn's reloader, on Windows, stops the server it restarts with a Ctrl+C event (os.kill(pid, CTRL_C_EVENT)),
    which Windows sends to every process in the console: npx, untangled run, untangled up (which then stops every
    service) and anything else started from the same terminal. Under the recorder it ends the server process instead,
    as uvicorn does on Linux and macOS (on Windows that skips the old server's lifespan shutdown)."""
    if sys.platform != "win32":
        return

    def hook():
        module = sys.modules["uvicorn.supervisors.basereload"]
        base = getattr(module, "BaseReload", None)
        if base is None or not hasattr(module, "get_subprocess") or getattr(base.restart, "_untangle", False):
            return

        def restart(self):
            self.process.terminate()
            self.process.join()
            self.process = module.get_subprocess(config=self.config, target=self.target, sockets=self.sockets)
            self.process.start()
        restart._untangle = True
        base.restart = restart
    when_imported("uvicorn.supervisors.basereload", hook)


def watch_c_threads(rec, threads=None):
    """Threads started in C or Rust, which threading.settrace never reaches: uWSGI's --threads (started in each
    worker after the fork), granian's threads that call a WSGI app, any server's that calls Python from native
    code. sys.monitoring (3.12+) sees the first Python call in each: the recorder's tracer is put on that thread
    then, from that call (the app the server calls) on. With a number of threads (uWSGI), it stops watching once
    every thread has it; without, it keeps watching, at no cost once each function has been seen (any function
    called from Python is left alone from then on)."""
    mon = getattr(sys, "monitoring", None)
    tool = next((t for t in (4, 3, 2) if mon is not None and mon.get_tool(t) is None), None)
    if tool is None:
        if threads is None:
            return
        sys.stderr.write("untangled: with uWSGI's --threads, only the requests each worker serves in its main thread are recorded%s\n"
                         % (" before Python 3.12" if mon is None else " (sys.monitoring has no free tool id)"))
        return
    lock, traced = threading.Lock(), [0, False]

    def done():
        with lock:
            if not traced[1]:
                traced[1] = True
                mon.set_events(tool, 0)
                mon.register_callback(tool, mon.events.PY_START, None)
                mon.free_tool_id(tool)

    def started(code, offset):
        frame = sys._getframe(1)
        if frame.f_back is not None:  # called from Python: not where a thread started in C comes in
            return mon.DISABLE
        if rec.stopped:
            done()
            return None
        if sys.gettrace() is not None:
            return None
        sys.settrace(rec.tracer)
        local = rec.tracer(frame, "call", None)
        if local is not None:
            frame.f_trace = local
        with lock:
            traced[0] += 1
            finished = threads is not None and traced[0] >= threads - 1  # the worker's main thread has it already
        if finished:
            done()
        return None

    mon.use_tool_id(tool, "untangled")
    mon.register_callback(tool, mon.events.PY_START, started)
    mon.set_events(tool, mon.events.PY_START)


def stop_attached(o):
    """Runs inside the attached program: stops recording; the program goes on as before."""
    global ATTACHED
    rec = ATTACHED
    if rec is None:
        return _ack(o.get("ack"), "not attached")
    rec.stopped = rec.detached = True
    threading.settrace(None)
    threading.settrace_all_threads(None)
    rec.frames.clear()
    ATTACHED = None
    WRITER.flush(10)  # the recordings it still had to write are on disk before `untangled attach` copies them out
    _ack(o.get("ack"), "detached")


def attach_command(argv):
    """python3 flowtrace.py attach|detach PID [--runs DIR] [--service NAME] [--root DIR] [--lines] [--wait SECONDS]
    Asks a running Python program (3.14 or newer) to load this file and start (or stop) recording its requests,
    as --requests would. Prints what happened; exit code 0 when the program confirmed it."""
    p = argparse.ArgumentParser(prog="flowtrace " + argv[0])
    p.add_argument("pid", type=int)
    p.add_argument("--runs", default="untangled-runs")
    p.add_argument("--service")
    p.add_argument("--root", help="only record code inside this folder (default: the program's current folder)")
    p.add_argument("--host-root", help="where the root is on the host (attaching inside a container)")
    p.add_argument("--children", action="store_true", help="also the program's child processes running Python (gunicorn, Celery workers)")
    p.add_argument("--lines", action="store_true")
    p.add_argument("--max-steps", type=int, default=_int_env("UNTANGLE_MAX_STEPS", 20000))
    p.add_argument("--vars-per-line", type=int)
    p.add_argument("--max-calls", type=int, default=_int_env("UNTANGLE_MAX_CALLS", 3000))
    p.add_argument("--wait", type=float, default=20, help="how long to wait for the program to confirm")
    opts = p.parse_args(argv[1:])
    if not hasattr(sys, "remote_exec"):
        sys.stderr.write("untangled: attaching needs Python 3.14 or newer (this is %s). The program you attach to must "
                         "be 3.14 or newer too; start it under the recorder otherwise (untangled up, or untangled run --requests).\n" % sys.version.split()[0])
        return 2
    if sys.platform == "win32":
        pid = windows_interpreter(opts.pid)
        if pid != opts.pid:
            print("untangled: process %d is a virtualenv's launcher; its Python is process %d" % (opts.pid, pid))
            opts.pid = pid
    pids = [opts.pid] + (python_children(opts.pid) if opts.children else [])
    codes = [attach_one(argv[0], pid, opts) for pid in pids]
    return 0 if any(c == 0 for c in codes) else max(codes)


def python_children(pid):
    """The process's descendants running the same program: gunicorn's and Celery's worker processes (Linux), uvicorn's
    and multiprocessing's (Windows)."""
    if sys.platform == "win32":
        return windows_python_children(pid)
    try:
        exe = os.readlink("/proc/%d/exe" % pid)
        parents = {}
        for d in os.listdir("/proc"):
            if d.isdigit():
                try:
                    with open("/proc/%s/stat" % d) as f:
                        parents[int(d)] = int(f.read().rsplit(")", 1)[1].split()[1])
                except (OSError, ValueError, IndexError):
                    pass
        found, todo = [], [pid]
        while todo:
            p = todo.pop()
            for child, parent in parents.items():
                if parent == p and child not in found:
                    found.append(child)
                    todo.append(child)
        return [c for c in found if os.path.exists("/proc/%d/exe" % c) and os.readlink("/proc/%d/exe" % c) == exe]
    except OSError:
        return []


def windows_processes():
    """{pid: (parent pid, executable path or None)} for every process, from a Toolhelp snapshot."""
    import ctypes
    from ctypes import wintypes
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)

    class Entry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD),
                    ("szExeFile", ctypes.c_wchar * 260)]
    k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k32.OpenProcess.restype = wintypes.HANDLE
    snap = k32.CreateToolhelp32Snapshot(0x2, 0)  # TH32CS_SNAPPROCESS
    if not snap or snap == wintypes.HANDLE(-1).value:
        return {}
    parents = {}
    try:
        entry = Entry()
        entry.dwSize = ctypes.sizeof(Entry)
        ok = k32.Process32FirstW(snap, ctypes.byref(entry))
        while ok:
            parents[entry.th32ProcessID] = entry.th32ParentProcessID
            ok = k32.Process32NextW(snap, ctypes.byref(entry))
    finally:
        k32.CloseHandle(snap)

    def exe(pid):
        handle = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return None
        try:
            buf, size = ctypes.create_unicode_buffer(32768), wintypes.DWORD(32768)
            return buf.value if k32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)) else None
        finally:
            k32.CloseHandle(handle)
    return {pid: (parent, exe(pid)) for pid, parent in parents.items()}


def venv_launcher(path):
    """A virtualenv's python.exe on Windows: a launcher (<venv>\\Scripts, with pyvenv.cfg above) that runs the base
    interpreter as its child, so the program is in that child."""
    return bool(path) and os.path.isfile(os.path.join(os.path.dirname(os.path.dirname(path)), "pyvenv.cfg"))


def windows_python_children(pid, procs=None):
    """The process's descendants that run Python (Windows): the same program, or another python.exe, but not a
    virtualenv's launcher (the worker is its child)."""
    try:
        procs = procs if procs is not None else windows_processes()
    except (OSError, AttributeError, ValueError):
        return []
    own = (procs.get(pid) or (None, None))[1]
    found, todo = [], [pid]
    while todo:
        p = todo.pop()
        for child, (parent, path) in procs.items():
            if parent == p and child not in found and child != pid:
                found.append(child)
                todo.append(child)

    def is_python(child):
        path = procs[child][1]
        same = own and path and os.path.normcase(path) == os.path.normcase(own)
        return bool(path) and (same or re.match(r"(?i)^pythonw?[\d.]*(_d)?\.exe$", os.path.basename(path))) and not venv_launcher(path)
    return [c for c in found if is_python(c)]


def windows_interpreter(pid):
    """The process to attach to for pid (Windows): pid itself, or, for a virtualenv's launcher, its interpreter."""
    try:
        procs = windows_processes()
    except (OSError, AttributeError, ValueError):
        return pid
    if not venv_launcher((procs.get(pid) or (None, None))[1]):
        return pid
    kids = [c for c, (parent, path) in procs.items() if parent == pid and path and not venv_launcher(path)]
    return kids[0] if len(kids) == 1 else pid


def is_uwsgi(target):
    return bool(target) and re.sub(r"\.exe$", "", os.path.basename(target).lower()) == "uwsgi"


def run_uwsgi(opts):
    """uWSGI is a server written in C that embeds Python, so it can't run under the recorder, and Python 3.14's
    sys.remote_exec can't attach to it either. It is started with the recorder loaded in it instead: a small module
    that loads this file and calls start_attached, which uWSGI imports (--import) before it loads the app and forks
    its workers, so every worker records. This process becomes uWSGI (exec), so Ctrl+C and signals reach it."""
    import shutil
    import sysconfig
    import tempfile
    exe = opts.target if os.path.dirname(opts.target) else next(
        (p for p in (os.path.join(d, opts.target) for d in (os.path.dirname(sys.executable), sysconfig.get_path("scripts")))
         if os.path.isfile(p) and os.access(p, os.X_OK)), None) or shutil.which(opts.target)
    if not exe:
        sys.stderr.write("untangled: couldn't find uwsgi next to %s or on the PATH. Install it in the Python your app uses "
                         "(pip install uwsgi), or give its path.\n" % sys.executable)
        return 1
    root = os.path.abspath(opts.root)
    o = {"runs": os.path.abspath(opts.runs), "service": opts.service, "root": root, "host_root": opts.host_root, "lines": opts.lines,
         "max_steps": opts.max_steps, "max_calls": opts.max_calls, "vars_per_line": VARS_PER_LINE, "log": True}
    tmp = tempfile.mkdtemp(prefix="untangled-uwsgi-")
    with open(os.path.join(tmp, "untangled_uwsgi.py"), "w") as f:
        f.write("import importlib.util, sys\n"
                "spec = importlib.util.spec_from_file_location('untangled_flowtrace', %r)\n"
                "m = importlib.util.module_from_spec(spec)\n"
                "sys.modules['untangled_flowtrace'] = m\n"
                "spec.loader.exec_module(m)\n"
                "m.start_attached(%r)\n" % (THIS, o))
    sys.stderr.write("untangled: recording uWSGI's requests into %s\n" % o["runs"])
    sys.stderr.flush()
    sys.stdout.flush()
    os.execv(exe, [exe] + opts.args + ["--pythonpath", tmp, "--import", "untangled_uwsgi"])


DENIED = 4  # attach's exit code when the system doesn't allow it


def attach_one(what, pid, opts):
    import tempfile
    tmp = tempfile.mkdtemp(prefix="untangled-attach-")
    os.chmod(tmp, 0o755)
    ack = os.path.join(tmp, "ack")
    o = {"ack": ack}
    if what == "attach":
        runs = os.path.abspath(opts.runs)
        os.makedirs(runs, exist_ok=True)
        try:
            os.chmod(runs, 0o777)  # the program may run as another user
        except OSError:
            pass
        o.update(runs=runs, service=opts.service, root=os.path.abspath(opts.root) if opts.root else None, host_root=opts.host_root,
                 lines=opts.lines, max_steps=opts.max_steps, max_calls=opts.max_calls,
                 vars_per_line=VARS_PER_LINE if opts.vars_per_line is None else max(0, opts.vars_per_line))
        call = "start_attached"
    else:
        call = "stop_attached"
    script = os.path.join(tmp, "untangled_attach.py")
    with open(script, "w", encoding="utf-8") as f:
        f.write("import importlib.util, sys\n"
                "m = sys.modules.get('untangled_flowtrace')\n"
                "if m is None or (%r == 'start_attached' and getattr(m, 'ATTACHED', None) is None):  # this version of the recorder\n"
                "    spec = importlib.util.spec_from_file_location('untangled_flowtrace', %r)\n"
                "    m = importlib.util.module_from_spec(spec)\n"
                "    sys.modules['untangled_flowtrace'] = m\n"
                "    spec.loader.exec_module(m)\n"
                "m.%s(%r)\n" % (call, THIS, call, o))
    os.chmod(script, 0o644)
    os.chmod(tmp, 0o777)  # the program writes its answer here
    try:
        sys.remote_exec(pid, script)
    except PermissionError:
        if os.environ.get("UNTANGLE_ATTACH_RETRY"):  # untangled attach --container tries again, as the container's root
            return DENIED
        sys.stderr.write("untangled: not allowed to attach to process %d. Run as the same user as the program, or with sudo. "
                         "On Linux, attaching to a process that isn't your own child needs ptrace permission "
                         "(kernel.yama.ptrace_scope); in a container, the SYS_PTRACE capability.\n" % pid)
        return DENIED
    except ProcessLookupError:
        sys.stderr.write("untangled: there's no process %d.\n" % pid)
        return 1
    except (RuntimeError, OSError) as e:
        sys.stderr.write("untangled: couldn't attach to process %d: %s\n" % (pid, e))
        return 1
    deadline = time.time() + opts.wait
    while time.time() < deadline and not os.path.exists(ack):
        time.sleep(0.1)
    if not os.path.exists(ack):
        sys.stderr.write("untangled: process %d hasn't answered yet. It runs the request the next time its main thread runs "
                         "Python code (a program blocked waiting, with nothing to do, answers when it next wakes up).\n" % pid)
        return 3  # the script stays in place, so it still works when the program gets to it
    time.sleep(0.05)
    with open(ack) as f:
        answer = f.read().strip()
    for name in ("ack", "untangled_attach.py"):
        try:
            os.remove(os.path.join(tmp, name))
        except OSError:
            pass
    try:
        os.rmdir(tmp)
    except OSError:
        pass
    if answer.startswith("attached"):
        _, _, root = answer.split(" ", 2)
        print("untangled: recording process %d (code in %s) into %s" % (pid, root, o["runs"]))
        return 0
    if answer == "already":
        print("untangled: process %d is already being recorded" % pid)
        return 5
    if answer in ("detached", "not attached"):
        print("untangled: process %d: %s" % (pid, "stopped recording; it goes on running" if answer == "detached" else "wasn't being recorded"))
        return 0
    sys.stderr.write("untangled: process %d couldn't start recording: %s\n" % (pid, answer))
    return 1


def main(argv):
    if argv and argv[0] in ("attach", "detach"):
        return attach_command(argv)
    p = argparse.ArgumentParser(prog="flowtrace", description="Record the calls a Python program makes.")
    p.add_argument("--out", help="where to write the recording of the whole run (JSON)")
    p.add_argument("--requests", action="store_true", help="record each incoming HTTP request separately (for servers)")
    p.add_argument("--runs", help="folder for recordings that `untangled runs` joins across services")
    p.add_argument("--service", help="this program's name in joined diagrams (default: the folder's name)")
    p.add_argument("--root", default=os.getcwd(), help="only record code inside this folder (default: current folder)")
    p.add_argument("--host-root", help="where --root is on the host, written into recordings (in a container: its bind mount)")
    p.add_argument("--max-calls", type=int, default=_int_env("UNTANGLE_MAX_CALLS", 3000), help="stop recording after this many calls (per request with --requests)")
    p.add_argument("--lines", action="store_true", help="also record every line your functions run, with their local variables (for the debugger)")
    p.add_argument("--max-steps", type=int, default=_int_env("UNTANGLE_MAX_STEPS", 20000), help="with --lines: stop recording lines after this many (per request with --requests)")
    p.add_argument("--vars-per-line", type=int, help="with --lines: take a line's variables at most this many times a request; "
                                                      "a loop's later turns are steps without them (default 50, or UNTANGLE_VARS_PER_LINE; 0: always)")
    p.add_argument("--entry", action="append", default=[], metavar="MODULE:FUNCTION",
                   help="with --requests: record each call of this function (outside a request) on its own, like a request: "
                        "a job a loop runs, a handler of your own. module:function, module:Class.method, or the name alone. Repeatable")
    p.add_argument("-m", dest="module", help="run a module, like python -m")
    p.add_argument("target", nargs="?", help="the script to run")
    p.add_argument("args", nargs=argparse.REMAINDER, help="arguments for the script")
    # Everything after "-m module" belongs to that module (celery -A tasks worker...), as with python -m.
    own, passthrough = list(argv), None
    for i, a in enumerate(argv):
        if i > 0 and argv[i - 1] in ("--out", "--runs", "--service", "--root", "--max-calls", "--host-root", "--max-steps", "--vars-per-line", "--entry"):
            continue
        if a == "-m" and i + 1 < len(argv):
            own, passthrough = argv[:i + 2], argv[i + 2:]
            break
        if not a.startswith("-"):
            break  # the script: what follows is its own arguments
    opts = p.parse_args(own)
    if passthrough is not None:
        opts.target, opts.args = None, passthrough
    if opts.vars_per_line is not None:
        global VARS_PER_LINE
        VARS_PER_LINE = max(0, opts.vars_per_line)
        os.environ["UNTANGLE_VARS_PER_LINE"] = str(VARS_PER_LINE)  # the processes it starts (workers, a reloader's server)
    if not opts.module and not opts.target:
        p.error("give a script to run, or -m module")
    if not opts.module and is_uwsgi(opts.target) and not opts.requests:
        p.error("uWSGI is a server: record its requests with --requests --runs DIR")
    if opts.requests and not opts.runs:
        p.error("--requests needs --runs DIR")
    if opts.entry and not opts.requests:
        p.error("--entry needs --requests (each call is recorded like a request)")
    if not opts.requests and not opts.out:
        p.error("give --out FILE")
    if not opts.module and is_uwsgi(opts.target):
        return run_uwsgi(opts)

    if opts.module:
        args = opts.args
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
    main_pid = os.getpid()

    def save_request(req):
        doc = rec.to_doc(req, command)
        path = os.path.join(opts.runs, "%s-%s-%s.json" % (doc["trace"], re.sub(r"[^\w.-]+", "-", service), req.span))
        WRITER.put(path, doc)
        count[0] += 1
        sys.stderr.write("untangled: recorded %s %s (%d calls)\n" % (req.method or "?", req.path or "", len(req.calls)))

    rec = Recorder(opts.root, opts.max_calls, main_file, service, opts.requests, save_request, opts.lines, opts.max_steps)
    rec.host_root = opts.host_root
    rec.set_entries(opts.entry)
    install_http_hooks(rec)
    install_aiohttp_hooks(rec)
    install_websocket_hooks(rec)
    install_kafka_hooks(rec)
    install_grpc_hooks(rec)
    install_celery_hooks(rec)
    install_sql_hooks(rec)
    install_redis_hooks(rec)
    install_granian_hooks(rec)
    install_server_hooks(rec)
    install_queue_hooks(rec)
    install_job_hooks(rec)
    install_thread_pool_hooks(rec)
    install_process_pool_hooks(rec)
    install_db_driver_hooks(rec)
    fix_uvicorn_reload_on_windows()
    if opts.requests:
        follow_spawned({"runs": os.path.abspath(opts.runs), "service": service, "root": os.path.abspath(opts.root), "host_root": opts.host_root,
                        "lines": opts.lines, "max_steps": opts.max_steps, "max_calls": opts.max_calls, "log": True, "command": command,
                        "entries": opts.entry})
        follow_reloaders(["--requests", "--runs", os.path.abspath(opts.runs), "--service", service, "--root", os.path.abspath(opts.root)]
                         + (["--host-root", opts.host_root] if opts.host_root else []) + (["--lines"] if opts.lines else [])
                         + ["--max-steps", str(opts.max_steps), "--max-calls", str(opts.max_calls)]
                         + [a for e in opts.entry for a in ("--entry", e)])
    if os.getpid() == 1:
        # The first process of a container ignores SIGTERM unless it handles it, so `docker compose stop` would wait
        # and then kill it. Exit cleanly instead (servers like uvicorn and celery put their own handler here, and
        # uvicorn re-raises SIGTERM once it has shut down, which must not turn into a failure exit code).
        import signal
        if signal.getsignal(signal.SIGTERM) == signal.SIG_DFL:
            signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    status, failure = 0, None
    threading.settrace(rec.tracer)
    sys.settrace(rec.tracer)
    if opts.requests:
        watch_c_threads(rec)  # threads a server starts in native code (granian's)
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
        rec.stopped = True
        sys.settrace(None)
        threading.settrace(None)
        if hasattr(threading, "settrace_all_threads"):  # Python 3.12+: also threads that are still running
            threading.settrace_all_threads(None)
        for req in list(rec.open_messages):  # the message being processed when the consumer stopped
            rec.finish(req)
        rec.frames.clear()  # let go of paused coroutines and generators, so their objects are freed before shutdown
        if rec.run is not None:
            rec.run.frames = []

    if opts.requests:
        if count[0] or os.getpid() == main_pid:  # a forked worker process (Celery's pool) says nothing at its exit
            where = "sent to Untangle" if COLLECTOR is not None and not COLLECTOR.warned else "recorded in %s" % opts.runs
            sys.stderr.write("untangled: %s %s\n" % ("%d request%s" % (count[0], "" if count[0] == 1 else "s") if count[0] else "recordings (from this program's worker processes, if any) are", where))
        return status
    doc = rec.to_doc(rec.run, command)
    doc.update(exitCode=status, failure=failure)
    write_json(opts.out, doc)
    if opts.runs and doc["hops"]:  # a script that called services: the start of a trace other services continue
        write_json(os.path.join(opts.runs, "%s-%s-%s.json" % (doc["trace"], re.sub(r"[^\w.-]+", "-", service), rec.run.span)), doc)
    return status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
