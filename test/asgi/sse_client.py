"""Test fixture: reads server-sent events from sse.py with each HTTP client the recorder knows, to the end of the
stream (/sse) or stopping after a few events (/sse/ticks, which never ends).    python3 sse_client.py PORT"""
import asyncio
import json
import sys

import aiohttp
import httpx
import requests
import sseclient
from httpx_sse import aconnect_sse, connect_sse

BASE = "http://127.0.0.1:%s" % sys.argv[1]


def handle(data):
    return json.loads(data) if data.startswith("{") else data


def with_httpx():
    with httpx.Client() as client, client.stream("GET", BASE + "/sse") as r:
        for line in r.iter_lines():
            if line.startswith("data: "):
                handle(line[6:])


def with_httpx_sse():
    with httpx.Client() as client, connect_sse(client, "GET", BASE + "/sse/ticks") as source:
        for i, event in enumerate(source.iter_sse()):
            handle(event.data)
            if i == 2:
                break


async def with_httpx_sse_async():
    async with httpx.AsyncClient() as client, aconnect_sse(client, "GET", BASE + "/sse") as source:
        async for event in source.aiter_sse():
            handle(event.data)


def with_requests():
    r = requests.get(BASE + "/sse", stream=True)
    for line in r.iter_lines(decode_unicode=True):
        if line.startswith("data: "):
            handle(line[6:])


def with_sseclient():
    r = requests.get(BASE + "/sse/ticks", stream=True, headers={"Accept": "text/event-stream"})
    for i, event in enumerate(sseclient.SSEClient(r).events()):
        handle(event.data)
        if i == 1:
            break
    r.close()


async def with_aiohttp():
    async with aiohttp.ClientSession() as session:
        async with session.get(BASE + "/sse") as r:
            async for line in r.content:
                if line.startswith(b"data: "):
                    handle(line[6:].decode().strip())
        async with session.get(BASE + "/sse/ticks") as r:
            async for line in r.content:
                if line.startswith(b"data: "):
                    handle(line[6:].decode().strip())
                    break


async def main():
    with_httpx()
    with_httpx_sse()
    await with_httpx_sse_async()
    with_requests()
    with_sseclient()
    await with_aiohttp()


asyncio.run(main())
