"""Records how a Python program runs: which of your functions call which, with their arguments, return
values, exceptions and the lines of code involved. Started by `untangled run` (bin/untangle.js), which turns
the recording into a sequence diagram you can step through like a debugger (public/js/trace.js).

    python3 flowtrace.py --out run.json [--root DIR] [--max-calls N] script.py [args...]
    python3 flowtrace.py --out run.json -m package.module [args...]

How it works: sys.settrace is the hook debuggers use. Python calls our tracer for every function call; we only
record functions whose file is inside --root (your project), so the standard library and installed packages
are left out. Line-by-line events are switched off for speed, so the program runs at near normal speed.

What is skipped, on purpose:
  - code that runs while a module is imported, and class bodies (definitions, not behaviour)
  - comprehensions, lambdas and generator expressions: calls inside them are shown as made by the enclosing function
  - other threads (sys.settrace only follows the thread it was set in)
Only the standard library is used, so it works on any Python 3.8 or newer. The output format is
{"format": "untangle-code-trace", "calls": [...]} as described in docs/ARCHITECTURE.md. """
import argparse
import json
import linecache
import os
import reprlib
import runpy
import sys
import time
import traceback

THIS = os.path.realpath(__file__)
CO_OPTIMIZED = 0x0001  # set on functions, comprehensions and lambdas; not on module or class bodies
_repr = reprlib.Repr()
_repr.maxstring, _repr.maxother, _repr.maxlist, _repr.maxdict, _repr.maxlevel = 40, 40, 4, 4, 2


def short(value):
    """A short, safe repr: objects with a broken __repr__ don't stop the recording, and the default
    "<module.Thing object at 0x7f...>" becomes just "<Thing>"."""
    try:
        text = _repr.repr(value)
    except Exception:
        text = "<%s>" % type(value).__name__
    if " object at 0x" in text or (text.startswith("<") and " at 0x" in text):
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


class Recorder:
    def __init__(self, root, max_calls, main_file):
        self.root = os.path.realpath(root)
        self.max_calls = max_calls
        self.main_file = os.path.realpath(main_file) if main_file else None
        self.calls = []
        self.stack = []          # records of the frames being run, innermost last (None = a skipped frame)
        self.truncated = False
        self._inside = {}        # file name -> is it part of the project?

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

    def parent(self):
        """The nearest recorded frame that is still running: who made this call."""
        for rec in reversed(self.stack):
            if rec is not None and rec is not SKIP:
                return rec
            if rec is SKIP:
                return SKIP
        return None

    def tracer(self, frame, event, arg):
        """Global trace function: Python calls it for every new frame (event "call")."""
        if event != "call":
            return None
        code = frame.f_code
        if not self.inside(code.co_filename):
            return None
        name = code.co_name
        is_main = name == "<module>" and os.path.realpath(code.co_filename) == self.main_file
        parent = self.parent()
        # Skipped: imports running a module's top level, class bodies, and anything they call.
        # A class body, like a module, is code that isn't an optimized function (no CO_OPTIMIZED flag).
        if parent is SKIP or (name == "<module>" and not is_main) or (name != "<module>" and not code.co_flags & CO_OPTIMIZED):
            self.stack.append(SKIP)
            return self.local
        # Comprehensions, lambdas, generator expressions: transparent.
        if name.startswith("<") and not is_main:
            self.stack.append(None)
            return self.local
        if len(self.calls) >= self.max_calls:
            self.truncated = True
            sys.settrace(None)
            return None
        rec = self.record(frame, parent, is_main)
        self.stack.append(rec)
        frame.f_trace_lines = False
        return self.local

    def record(self, frame, parent, is_main):
        code = frame.f_code
        caller = frame.f_back
        arg_names = code.co_varnames[:code.co_argcount + code.co_kwonlyargcount]
        args = [] if is_main else [(n, short(frame.f_locals[n])) for n in arg_names
                                   if n not in ("self", "cls") and n in frame.f_locals]
        owner = frame.f_locals.get("self", frame.f_locals.get("cls"))
        cls = (owner if isinstance(owner, type) else type(owner)).__name__ if owner is not None else None
        qualname = getattr(code, "co_qualname", None) or (cls + "." + code.co_name if cls else code.co_name)
        rec = {
            "id": len(self.calls) + 1,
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
        self.calls.append(rec)
        return rec

    def local(self, frame, event, arg):
        """Local trace function of a frame we follow: exceptions and the return."""
        top = self.stack[-1] if self.stack else None
        if event == "exception":
            if isinstance(top, dict):
                # Remember where it was raised; if the frame ends at this same instruction, it didn't catch it.
                top["_raised"] = (frame.f_lasti, describe_error(arg[0], arg[1]))
        elif event == "return":
            if not self.stack:
                return None
            rec = self.stack.pop()
            if isinstance(rec, dict):
                rec["end"] = time.perf_counter()
                rec["returnLine"] = frame.f_lineno
                rec["returnCode"] = self.code_line(frame.f_code.co_filename, frame.f_lineno)
                raised = rec.pop("_raised", None)
                if raised and raised[0] == frame.f_lasti and arg is None:
                    rec["error"] = raised[1]
                elif rec["name"] != "<script>":
                    rec["returns"] = short(arg)
        return self.local


SKIP = object()  # marks a frame whose calls are not recorded


def main(argv):
    p = argparse.ArgumentParser(prog="flowtrace", description="Record the calls a Python program makes.")
    p.add_argument("--out", required=True, help="where to write the recording (JSON)")
    p.add_argument("--root", default=os.getcwd(), help="only record code inside this folder (default: current folder)")
    p.add_argument("--max-calls", type=int, default=3000, help="stop recording after this many calls")
    p.add_argument("-m", dest="module", help="run a module, like python -m")
    p.add_argument("target", nargs="?", help="the script to run")
    p.add_argument("args", nargs=argparse.REMAINDER, help="arguments for the script")
    opts = p.parse_args(argv)
    if not opts.module and not opts.target:
        p.error("give a script to run, or -m module")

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

    rec = Recorder(opts.root, opts.max_calls, main_file)
    status, failure = 0, None
    sys.settrace(rec.tracer)
    try:
        run()
    except SystemExit as e:
        status = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    except BaseException as e:
        status, failure = 1, "%s: %s" % (type(e).__name__, e)
        traceback.print_exc()
    finally:
        sys.settrace(None)

    now = time.perf_counter()
    t0 = rec.calls[0]["start"] if rec.calls else now
    for c in rec.calls:  # milliseconds from the first call; anything still open ended when the program did
        c.pop("_raised", None)
        c["start"] = round((c["start"] - t0) * 1000, 3)
        c["end"] = round((c.get("end", now) - t0) * 1000, 3)
    out = {"format": "untangle-code-trace", "version": 1, "language": "python", "python": sys.version.split()[0],
           "root": rec.root, "command": command, "exitCode": status, "failure": failure,
           "truncated": rec.truncated, "calls": rec.calls}
    with open(opts.out, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=1)
    return status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
