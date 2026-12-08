"""Test fixture: talks to ws.py with each WebSocket client library the recorder knows. Each conversation sends a
message with a password, reads the echo, and ends one way or another.    python3 ws_client.py PORT"""
import asyncio
import json
import sys
import warnings

import aiohttp
import websocket  # websocket-client
import websockets
from websockets.sync.client import connect as sync_connect

BASE = "ws://127.0.0.1:%s" % sys.argv[1]
JOIN = {"op": "join", "password": "pw"}
API_KEY = "k-999"  # sent as a handshake header; the recording must hide it


def handle(reply):
    return reply["echo"]["op"]


async def with_websockets():
    """websockets' asyncio client: the server says bye (closes with 4000)."""
    async with websockets.connect(BASE + "/ws/asyncio") as ws:
        await ws.send(json.dumps(JOIN))
        handle(json.loads(await ws.recv()))
        await ws.send(json.dumps({"op": "bye"}))
        try:
            await ws.recv()
        except websockets.ConnectionClosed:
            pass


def with_websockets_sync():
    """websockets' sync client: this program closes it (1000) when the with block ends."""
    with sync_connect(BASE + "/ws/sync") as ws:
        ws.send(json.dumps(JOIN))
        handle(json.loads(ws.recv()))


async def with_websockets_legacy():
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        from websockets.legacy.client import connect
    ws = await connect(BASE + "/ws/legacy")
    await ws.send(json.dumps(JOIN))
    handle(json.loads(await ws.recv()))
    await ws.close(code=1001, reason="going away")


async def with_aiohttp():
    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(BASE + "/ws/aiohttp") as ws:
            await ws.send_json(JOIN)
            handle(await ws.receive_json())
            await ws.send_str(json.dumps({"op": "bye"}))
            await ws.receive()  # the server's close


def with_websocket_client():
    ws = websocket.create_connection(BASE + "/ws/wsclient", header={"X-Api-Key": API_KEY})
    ws.send(json.dumps(JOIN))
    handle(json.loads(ws.recv()))
    ws.close()


async def refused():
    try:
        async with websockets.connect(BASE + "/closed"):
            pass
    except websockets.InvalidStatus:
        pass


async def main():
    await with_websockets()
    with_websockets_sync()
    await with_websockets_legacy()
    await with_aiohttp()
    with_websocket_client()
    await refused()


asyncio.run(main())
