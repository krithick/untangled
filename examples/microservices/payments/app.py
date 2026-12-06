"""Payments service: Python's built-in threaded HTTP server.
POST /charge runs a fraud check and charges the card through a (pretend) card network."""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class FraudCheck:
    def score(self, amount):
        return 0.9 if amount > 1000 else 0.1


class CardNetwork:
    def authorize(self, amount):
        return {"approved": True, "code": "A%04d" % amount}


class ChargeService:
    def __init__(self):
        self.fraud = FraudCheck()
        self.network = CardNetwork()

    def charge(self, amount):
        if self.fraud.score(amount) > 0.5:
            return {"status": "declined", "reason": "fraud check"}
        auth = self.network.authorize(amount)
        return {"status": "paid", "auth": auth["code"]}


charges = ChargeService()


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        result = charges.charge(body.get("amount", 0))
        data = json.dumps(result).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8802"))
    print("payments on port", port, flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
