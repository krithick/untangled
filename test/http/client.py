import asyncio
import json
import os
import subprocess
import sys
import urllib.request

import aiohttp
import httpx
import requests

api = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "api.py")], stdout=subprocess.PIPE, text=True)
BASE = "http://localhost:%s" % api.stdout.readline().strip()


class Weather:
    def today(self, city):
        with urllib.request.urlopen(BASE + "/v1/weather?q=%s&appid=x&api_key=s3cret" % city) as r:
            return json.load(r)


class Payments:
    def charge(self, amount):
        return requests.post(BASE + "/v1/charges", json={"amount": amount, "card": {"last4": "4242", "password": "pw"}}, params={"token": "tok_123"},
                             headers={"Authorization": "Bearer sk_live_42", "Idempotency-Key": "order-7", "Cookie": "sid=abc"}).status_code

    def refund_soon(self):
        return httpx.get(BASE + "/v1/limited").status_code


async def geocode(city):
    async with httpx.AsyncClient(base_url=BASE) as c:
        a = (await c.get("/v1/geocode", params={"city": city})).status_code
    async with aiohttp.ClientSession() as s:
        async with s.post(BASE + "/v1/places", params={"near": city, "key": "AIza"}, headers={"X-Client": "app"}, data={"q": "cafe", "client_secret": "cs"}) as r:
            body = await r.json()
        async with s.get(BASE + "/v1/logo") as r:
            await r.read()
    return a, body["traceparent"] is not None


def offline():
    try:
        requests.get("http://localhost:9/v1/down", timeout=10)  # (Windows takes about 2 s per address to give up on a closed port)
    except requests.ConnectionError:
        return "down"


def main():
    print(Weather().today("Pune")["ok"], Payments().charge(500), Payments().refund_soon(), asyncio.run(geocode("Pune")), offline())
    api.terminate()


main()
