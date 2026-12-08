"""Test fixture: a FastAPI WebSocket endpoint (echoes JSON, closes on "bye") and one that refuses every
connection, served by uvicorn.    python3 ws.py PORT"""
import sys

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect

app = FastAPI()
TOKEN = "tok-123"  # a secret in every reply; the recording must hide it


def reply_to(msg):
    return {"echo": msg, "token": TOKEN}


@app.websocket("/ws/{room}")
async def chat(websocket: WebSocket, room: str):
    await websocket.accept()
    try:
        while True:
            msg = await websocket.receive_json()
            if msg.get("op") == "bye":
                await websocket.close(code=4000, reason="bye now")
                return
            await websocket.send_json(reply_to(msg))
    except WebSocketDisconnect:
        pass


@app.websocket("/closed")
async def closed(websocket: WebSocket):
    await websocket.close(code=1008)


if __name__ == "__main__":
    print("listening", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
