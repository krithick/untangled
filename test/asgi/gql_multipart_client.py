"""Test fixture: subscribes to gql_server.py over multipart HTTP (Apollo's protocol: a POST answered with
multipart/mixed, one JSON part per result), reading the parts with httpx, aiohttp and requests.
    python3 gql_multipart_client.py PORT"""
import asyncio
import json
import sys

import aiohttp
import httpx
import requests

URL = "http://127.0.0.1:%s/graphql" % sys.argv[1]
KEY = "Bearer k-6060"  # sent as a header; the recording must hide it
HEADERS = {"Accept": 'multipart/mixed;subscriptionSpec="1.0",application/json', "Authorization": KEY}
TICKS = "subscription OnTicks($count: Int!) { ticks(count: $count) { n token } }"


def handle(part):
    return json.loads(part).get("payload")


def results(buffer, chunk):
    """The parts complete so far (their JSON bodies), and what is left over."""
    buffer += chunk
    *done, rest = buffer.split(b"--graphql")
    return [p.split(b"\r\n\r\n", 1)[-1].strip() for p in done if b"{" in p], rest


def ticks():
    with httpx.Client() as client, client.stream("POST", URL, headers=HEADERS, json={"query": TICKS, "variables": {"count": 3}}) as r:
        rest = b""
        for chunk in r.iter_bytes():
            got, rest = results(rest, chunk)
            for part in got:
                handle(part)


async def broken():
    async with aiohttp.ClientSession() as session:
        async with session.post(URL, headers=HEADERS, json={"query": "subscription Broken { broken }"}) as r:
            rest = b""
            async for chunk in r.content.iter_any():
                got, rest = results(rest, chunk)
                for part in got:
                    handle(part)


def forever():
    r = requests.post(URL, headers=HEADERS, json={"query": "subscription Forever { forever }"}, stream=True)
    rest, seen = b"", 0
    for chunk in r.iter_content(chunk_size=None):
        got, rest = results(rest, chunk)
        for part in got:
            if handle(part):
                seen += 1
        if seen >= 2:
            break
    r.close()


ticks()
asyncio.run(broken())
forever()
