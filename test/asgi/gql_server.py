"""Test fixture: GraphQL subscriptions with Strawberry on FastAPI (both WebSocket protocols: graphql-transport-ws
and the older graphql-ws; and multipart HTTP, Apollo's protocol), served by uvicorn.    python3 gql_server.py PORT"""
import asyncio
import sys
from typing import AsyncGenerator

import strawberry
import uvicorn
from fastapi import FastAPI
from strawberry.fastapi import GraphQLRouter
from strawberry.subscriptions import GRAPHQL_TRANSPORT_WS_PROTOCOL, GRAPHQL_WS_PROTOCOL, MULTIPART_SUBSCRIPTION_PROTOCOL

TOKEN = "tk-555"  # in every tick; the recordings must hide it


@strawberry.type
class Tick:
    n: int
    token: str


def make_tick(i):
    return Tick(n=i, token=TOKEN)


@strawberry.type
class Query:
    @strawberry.field
    def hello(self) -> str:
        return "hi"


@strawberry.type
class Subscription:
    @strawberry.subscription
    async def ticks(self, count: int) -> AsyncGenerator[Tick, None]:
        for i in range(count):
            await asyncio.sleep(0.01)
            yield make_tick(i)

    @strawberry.subscription
    async def forever(self) -> AsyncGenerator[int, None]:
        i = 0
        while True:
            await asyncio.sleep(0.01)
            yield i
            i += 1

    @strawberry.subscription
    async def broken(self) -> AsyncGenerator[int, None]:
        yield 1
        raise ValueError("the feed went away")


app = FastAPI()
protocols = (GRAPHQL_TRANSPORT_WS_PROTOCOL, GRAPHQL_WS_PROTOCOL, MULTIPART_SUBSCRIPTION_PROTOCOL)
app.include_router(GraphQLRouter(strawberry.Schema(query=Query, subscription=Subscription), subscription_protocols=protocols), prefix="/graphql")

if __name__ == "__main__":
    print("listening", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
