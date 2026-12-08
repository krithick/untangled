"""Test fixture: server-sent events from FastAPI, served by uvicorn (no gzip: it would hold an endless stream back).
    python3 sse.py PORT"""
import asyncio
import sys

import uvicorn
from fastapi import FastAPI
from fastapi.responses import StreamingResponse

app = FastAPI()
TOKEN = "t-777"  # in every event; the recordings must hide it


@app.get("/sse")
async def sse():
    """Three events and the end of the stream."""
    async def events():
        for i in range(2):
            await asyncio.sleep(0.03)
            yield 'data: {"n": %d, "token": "%s"}\n\n' % (i, TOKEN)
        yield "event: done\ndata: [DONE]\n\n"
    return StreamingResponse(events(), media_type="text/event-stream")


@app.get("/sse/ticks")
async def ticks():
    """An event every 20 ms, until the client stops reading."""
    async def tick():
        i = 0
        while True:
            yield 'id: %d\nevent: tick\ndata: {"n": %d}\n\n' % (i, i)
            i += 1
            await asyncio.sleep(0.02)
    return StreamingResponse(tick(), media_type="text/event-stream")


if __name__ == "__main__":
    print("listening", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
