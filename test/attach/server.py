"""A server that is already running when Untangle attaches (test/debug.test.js): python server.py PORT [WORKERS].
With WORKERS, the parent forks that many worker processes (as gunicorn does), each serving on PORT+1, PORT+2...; on
Windows, where there's no fork, it starts them with multiprocessing (spawned, as uvicorn's are)."""
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer


class Prices:
    def quote(self, item, qty):
        unit = {"tea": 120, "mug": 900}.get(item, 0)
        total = unit * qty
        if total > 1000:
            total = round(total * 0.9)
        return total


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        item, _, qty = self.path.strip("/").partition("/")
        total = Prices().quote(item, int(qty or 1))
        body = json.dumps({"pid": os.getpid(), "total": total}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def serve(port):
    server = HTTPServer(("127.0.0.1", port), Handler)
    server.timeout = 0.2
    while True:
        server.handle_request()


if __name__ == "__main__":
    port, workers = int(sys.argv[1]), int(sys.argv[2]) if len(sys.argv) > 2 else 0
    if workers:
        if hasattr(os, "fork"):
            for n in range(workers):
                if os.fork() == 0:
                    serve(port + 1 + n)
        else:
            import multiprocessing
            for n in range(workers):
                multiprocessing.Process(target=serve, args=(port + 1 + n,), daemon=True).start()
        print("listening", flush=True)
        while True:
            time.sleep(0.2)
    else:
        print("listening", flush=True)
        serve(port)
