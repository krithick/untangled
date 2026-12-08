"""Test fixture: FastAPI streaming responses (async and sync generators, server-sent events, gzip, one that
never ends), served by uvicorn.    python3 stream.py PORT"""
import asyncio
import sys

import uvicorn
from fastapi import FastAPI
from fastapi.responses import StreamingResponse
from starlette.middleware.gzip import GZipMiddleware

app = FastAPI()
app.add_middleware(GZipMiddleware, minimum_size=10)


def line(i):
    return "line %d\n" % i


async def alines():
    for i in range(3):
        await asyncio.sleep(0.01)
        yield line(i)


def slines():
    for i in range(3):
        yield line(i)


@app.get("/async")
async def stream_async():
    return StreamingResponse(alines(), media_type="text/plain")


@app.get("/sync")
def stream_sync():
    return StreamingResponse(slines(), media_type="text/plain")


@app.get("/sse")
async def sse():
    async def events():
        for i in range(2):
            yield 'data: {"n": %d, "token": "t%d"}\n\n' % (i, i)
        yield "event: done\ndata: [DONE]\n\n"
    return StreamingResponse(events(), media_type="text/event-stream")


@app.get("/forever")
async def forever():
    async def tick():
        i = 0
        while True:
            yield line(i)
            i += 1
            await asyncio.sleep(0.02)
    return StreamingResponse(tick(), media_type="text/plain")


if __name__ == "__main__":
    print("listening", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
