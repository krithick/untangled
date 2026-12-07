"""Test fixture: calls each method of server.py once (and One with -1, which the asyncio server rejects).
    python3 client.py PORT sync|aio"""
import asyncio
import json
import sys

import grpc

to_bytes = lambda m: json.dumps(m).encode()  # noqa: E731
from_bytes = lambda b: json.loads(b)  # noqa: E731
KW = {"request_serializer": to_bytes, "response_deserializer": from_bytes}


def calls(ch):
    return (ch.unary_unary("/test.Shapes/One", **KW), ch.unary_stream("/test.Shapes/Many", **KW),
            ch.stream_unary("/test.Shapes/Total", **KW), ch.stream_stream("/test.Shapes/Echo", **KW))


def run_sync(addr):
    with grpc.insecure_channel(addr) as ch:
        one, many, total, echo = calls(ch)
        out = [one({"n": 1}), [m["n"] for m in many({"n": 3})], total(iter([{"n": 1}, {"n": 2}])), [m["n"] for m in echo(iter([{"n": 5}, {"n": 6}]))]]
        try:
            one({"n": -1})
        except grpc.RpcError as e:
            out.append(e.code().name)
    return out


async def run_aio(addr):
    async with grpc.aio.insecure_channel(addr) as ch:
        one, many, total, echo = calls(ch)
        out = [await one({"n": 1}), [m["n"] async for m in many({"n": 3})], await total(iter([{"n": 1}, {"n": 2}])),
               [m["n"] async for m in echo(iter([{"n": 5}, {"n": 6}]))]]
        try:
            await one({"n": -1})
        except grpc.aio.AioRpcError as e:
            out.append(e.code().name)
    return out


if __name__ == "__main__":
    addr = "127.0.0.1:%s" % sys.argv[1]
    print(json.dumps(asyncio.run(run_aio(addr)) if sys.argv[2] == "aio" else run_sync(addr)))
