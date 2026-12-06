"""Payments service (FastAPI). POST /charge runs an async fraud check, then a (pretend) card authorization."""
import asyncio

from fastapi import FastAPI
from pydantic import BaseModel

app = FastAPI()


class Charge(BaseModel):
    amount: int


class FraudCheck:
    async def score(self, amount):
        await asyncio.sleep(0.02)  # a call to a scoring model; other requests run meanwhile
        return 0.9 if amount > 10000 else 0.1


class CardNetwork:
    def authorize(self, amount):
        return {"approved": True, "code": "A%05d" % amount}


@app.post("/charge")
async def charge(body: Charge):
    risk = await FraudCheck().score(body.amount)
    if risk > 0.5:
        return {"status": "declined", "amount": body.amount}
    auth = CardNetwork().authorize(body.amount)
    return {"status": "paid", "amount": body.amount, "auth": auth["code"]}
