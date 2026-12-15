"""Shop service (FastAPI). POST /checkout?amount=N checks stock and prices in parallel, then asks the
payments service to charge the card over HTTP with httpx. See examples/fastapi/README.md."""
import asyncio
import os

import httpx
from fastapi import Depends, FastAPI

PAYMENTS = os.environ.get("PAYMENTS_URL", "http://127.0.0.1:8902")
app = FastAPI()


class Inventory:
    async def check(self, items):
        await asyncio.sleep(0.01)  # a database call, say
        return {name: True for name in items}


class Pricing:
    async def quote(self, items, amount):
        await asyncio.sleep(0.005)
        return amount * len(items)


class PaymentsClient:
    async def charge(self, total):
        async with httpx.AsyncClient() as client:
            resp = await client.post(PAYMENTS + "/charge", json={"amount": total})
            return resp.json()


async def get_cart():
    return ["tea", "milk"]


@app.post("/checkout")
async def checkout(amount: int = 100, cart: list = Depends(get_cart)):
    stock, total = await asyncio.gather(Inventory().check(cart), Pricing().quote(cart, amount))
    payment = await PaymentsClient().charge(total)
    return {"stock": stock, "total": total, "payment": payment}


@app.get("/menu")
def menu():  # a sync endpoint: FastAPI runs it in a thread pool
    return {"items": ["tea", "milk"]}


@app.get("/health")
def health():  # health checks aren't recorded (UNTANGLE_RECORD_HEALTH=1 records them)
    return {"ok": True}
