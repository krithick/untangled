"""The API: POST /orders places an order and hands the slow parts to Celery."""
import itertools

from fastapi import FastAPI

from tasks import reserve_stock, send_receipt

app = FastAPI()
PRICES = {"tea": 450, "mug": 1200, "kite": 2500}
ids = itertools.count(1001)


class OrderService:
    def place(self, item, qty, email):
        order_id = next(ids)
        total = self.price(item, qty)
        reserve_stock.delay(order_id, item, qty)
        send_receipt.delay(order_id, email)
        return {"order": order_id, "item": item, "qty": qty, "total": total}

    def price(self, item, qty):
        return PRICES[item] * qty


@app.post("/orders")
def create_order(item: str, qty: int = 1, email: str = "sam@example.com"):
    return OrderService().place(item, qty, email)


@app.get("/health")
def health():
    return {"ok": True}
