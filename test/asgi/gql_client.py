"""Test fixture: subscribes to gql_server.py with the gql client, over both WebSocket protocols.
    python3 gql_client.py PORT"""
import asyncio
import sys

from gql import Client, gql
from gql.transport.exceptions import TransportQueryError
from gql.transport.websockets import WebsocketsTransport

URL = "ws://127.0.0.1:%s/graphql" % sys.argv[1]
KEY = "Bearer k-31337"  # sent in connection_init; the recording must hide it
TICKS = gql("subscription OnTicks($count: Int!) { ticks(count: $count) { n token } }")


def handle(result):
    return result["ticks"]["n"]


async def subscribe(protocol):
    transport = WebsocketsTransport(url=URL, init_payload={"authorization": KEY}, subprotocols=[protocol])
    async with Client(transport=transport) as session:
        async for result in session.subscribe(TICKS, variable_values={"count": 3}):
            handle(result)
        try:
            async for result in session.subscribe(gql("subscription Broken { broken }")):
                pass
        except TransportQueryError:
            pass


async def main():
    await subscribe(WebsocketsTransport.GRAPHQLWS_SUBPROTOCOL)  # graphql-transport-ws
    await subscribe(WebsocketsTransport.APOLLO_SUBPROTOCOL)     # graphql-ws (subscriptions-transport-ws)


asyncio.run(main())
