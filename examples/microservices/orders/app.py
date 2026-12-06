"""Orders service: a plain WSGI app (works the same under Flask, Django or gunicorn).
POST /checkout reserves stock and asks the payments service to charge the card.

Record it, and the payments service, then follow one checkout through both:
    see examples/microservices/README.md"""
import json
import os
import urllib.request
from wsgiref.simple_server import make_server, WSGIRequestHandler

PAYMENTS = os.environ.get("PAYMENTS_URL", "http://127.0.0.1:8802")
PRICES = {"tea": 120, "milk": 45}


class Inventory:
    def __init__(self):
        self.stock = {"tea": 5, "milk": 0}

    def reserve(self, item, qty):
        if self.stock.get(item, 0) < qty:
            return False
        self.stock[item] -= qty
        return True


class PaymentsClient:
    def charge(self, amount):
        req = urllib.request.Request(PAYMENTS + "/charge", data=json.dumps({"amount": amount}).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req) as resp:
            return json.loads(resp.read())


class OrderService:
    def __init__(self):
        self.inventory = Inventory()
        self.payments = PaymentsClient()

    def checkout(self, items):
        reserved = [name for name, qty in items if self.inventory.reserve(name, qty)]
        total = sum(PRICES[name] * qty for name, qty in items if name in reserved)
        payment = self.payments.charge(total)
        return {"reserved": reserved, "total": total, "payment": payment}


service = OrderService()


def app(environ, start_response):
    if environ["REQUEST_METHOD"] == "POST" and environ["PATH_INFO"] == "/checkout":
        order = service.checkout([("tea", 2), ("milk", 1)])
        body, status = json.dumps(order).encode(), "200 OK"
    else:
        body, status = b'{"error": "not found"}', "404 Not Found"
    start_response(status, [("Content-Type", "application/json")])
    return [body]


class QuietHandler(WSGIRequestHandler):
    def log_message(self, *args):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8801"))
    print("orders on port", port, flush=True)
    make_server("127.0.0.1", port, app, handler_class=QuietHandler).serve_forever()
