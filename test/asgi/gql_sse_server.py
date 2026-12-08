"""Test fixture: GraphQL subscriptions over server-sent events (the graphql-sse protocol, distinct connections mode)
with Ariadne on FastAPI, served by uvicorn.    python3 gql_sse_server.py PORT"""
import asyncio
import sys

import uvicorn
from ariadne import QueryType, SubscriptionType, make_executable_schema
from ariadne.asgi import GraphQL
from ariadne.asgi.handlers import GraphQLHTTPHandler
from ariadne.contrib.sse import SSESubscriptionHandler
from fastapi import FastAPI

TOKEN = "tk-808"  # in every tick; the recordings must hide it

SDL = """
type Query { hello: String! }
type Tick { n: Int! token: String! }
type Subscription { ticks(count: Int!): Tick! broken: Int! forever: Int! }
"""
query, subscription = QueryType(), SubscriptionType()


@query.field("hello")
def hello(*_):
    return "hi"


def make_tick(i):
    return {"n": i, "token": TOKEN}


@subscription.source("ticks")
async def ticks(obj, info, count):
    for i in range(count):
        await asyncio.sleep(0.01)
        yield make_tick(i)


@subscription.source("broken")
async def broken(obj, info):
    yield 1
    raise ValueError("the feed went away")


@subscription.source("forever")
async def forever(obj, info):
    i = 0
    while True:
        await asyncio.sleep(0.01)
        yield i
        i += 1


for name in ("ticks", "broken", "forever"):
    subscription.set_field(name, lambda value, *_, **__: value)

schema = make_executable_schema(SDL, query, subscription)
app = FastAPI()
app.mount("/graphql", GraphQL(schema, http_handler=GraphQLHTTPHandler(subscription_handlers=[SSESubscriptionHandler()])))

if __name__ == "__main__":
    print("listening", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
