"""Test fixture: subscribes to gql_sse_server.py over server-sent events, the way a Python service does it without a
GraphQL client library: a POST with the operation, read with httpx-sse (sync and async) and requests + sseclient-py.
    python3 gql_sse_client.py PORT"""
import asyncio
import json
import sys

import httpx
import requests
import sseclient
from httpx_sse import aconnect_sse, connect_sse

URL = "http://127.0.0.1:%s/graphql/" % sys.argv[1]
KEY = "Bearer k-4242"  # sent as a header; the recording must hide it
HEADERS = {"Accept": "text/event-stream", "Authorization": KEY}
TICKS = "subscription OnTicks($count: Int!) { ticks(count: $count) { n token } }"


def handle(data):
    return json.loads(data).get("data")


def ticks():
    with httpx.Client() as client, connect_sse(client, "POST", URL, headers=HEADERS,
                                               json={"query": TICKS, "variables": {"count": 3}}) as source:
        for event in source.iter_sse():
            if event.event == "next":
                handle(event.data)


async def broken():
    async with httpx.AsyncClient() as client, aconnect_sse(client, "POST", URL, headers=HEADERS,
                                                           json={"query": "subscription Broken { broken }"}) as source:
        async for event in source.aiter_sse():
            if event.event == "next":
                handle(event.data)


def forever():
    r = requests.post(URL, headers=HEADERS, json={"query": "subscription { forever }"}, stream=True)
    for i, event in enumerate(sseclient.SSEClient(r).events()):
        handle(event.data)
        if i == 1:
            break
    r.close()


ticks()
asyncio.run(broken())
forever()
