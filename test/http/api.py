"""A stand-in for an outside API (run in its own process by client.py): prints its port, then answers."""
import gzip
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Api(BaseHTTPRequestHandler):
    def answer(self):
        sent = self.rfile.read(int(self.headers["Content-Length"])) if self.headers.get("Content-Length") else b""
        status = 429 if self.path.startswith("/v1/limited") else 200 if self.path.startswith("/v1/") else 404
        kind = "application/json"
        if self.path.startswith("/v1/logo"):
            body, kind = b"\x89PNG\r\n\x1a\n" + bytes(200), "image/png"
        else:
            body = json.dumps({"ok": status == 200, "traceparent": self.headers.get("traceparent"),
                               "access_token": "at_999", "got": len(sent)}).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        if self.path.startswith("/v1/charges"):
            self.send_header("Set-Cookie", "session=s_777; HttpOnly")
            self.send_header("Request-Id", "req_1")
        if "gzip" in self.headers.get("Accept-Encoding", "") and kind == "application/json":
            body = gzip.compress(body)  # requests and httpx ask for it
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = answer

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), Api)
print(server.server_address[1], flush=True)
server.serve_forever()
