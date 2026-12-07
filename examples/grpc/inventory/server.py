"""Inventory service: an asyncio gRPC server (grpc.aio) that asks the catalog service about each item.

    python3 inventory/server.py          (listens on 127.0.0.1:50062, or $INVENTORY_PORT;
                                          finds the catalog at $CATALOG_ADDR, default 127.0.0.1:50061)
"""
import asyncio
import json
import os

import grpc


# Messages are JSON here so the example needs no protoc. Like generated protobuf code, (de)serialising isn't
# your own logic, so these are lambdas: the recording leaves them out.
to_bytes = lambda message: json.dumps(message).encode()  # noqa: E731
from_bytes = lambda data: json.loads(data)  # noqa: E731


class CatalogClient:
    def __init__(self, address):
        self.channel = grpc.aio.insecure_channel(address)
        self.get_item_rpc = self.channel.unary_unary("/shop.Catalog/GetItem", request_serializer=to_bytes, response_deserializer=from_bytes)

    async def get_item(self, sku):
        return await self.get_item_rpc({"sku": sku})


class Inventory:
    def __init__(self, catalog):
        self.catalog = catalog
        self.stock = {"sku-1": 3, "sku-2": 0}

    async def reserve(self, request, context):
        try:
            item = await self.catalog.get_item(request["sku"])
        except grpc.aio.AioRpcError as e:  # the catalog's NOT_FOUND is this call's NOT_FOUND too
            await context.abort(e.code(), e.details())
        if not self.take(item["sku"], request.get("quantity", 1)):
            await context.abort(grpc.StatusCode.FAILED_PRECONDITION, "%s is out of stock" % item["name"])
        return {"sku": item["sku"], "reserved": request.get("quantity", 1), "left": self.stock[item["sku"]]}

    def take(self, sku, quantity):
        if self.stock.get(sku, 0) < quantity:
            return False
        self.stock[sku] -= quantity
        return True

    async def watch_stock(self, request, context):
        for sku in request["skus"]:
            yield {"sku": sku, "left": self.stock.get(sku, 0)}
            await asyncio.sleep(0)


async def serve(port, catalog_addr):
    inventory = Inventory(CatalogClient(catalog_addr))
    handlers = grpc.method_handlers_generic_handler("shop.Inventory", {
        "Reserve": grpc.unary_unary_rpc_method_handler(inventory.reserve, request_deserializer=from_bytes, response_serializer=to_bytes),
        "WatchStock": grpc.unary_stream_rpc_method_handler(inventory.watch_stock, request_deserializer=from_bytes, response_serializer=to_bytes),
    })
    server = grpc.aio.server(handlers=[handlers])
    server.add_insecure_port("127.0.0.1:%s" % port)
    await server.start()
    print("inventory listening on %s" % port, flush=True)
    try:
        await server.wait_for_termination()
    finally:  # Ctrl+C cancels this task: stop the server while the event loop still runs
        await server.stop(0)


if __name__ == "__main__":
    try:
        asyncio.run(serve(os.environ.get("INVENTORY_PORT", "50062"), os.environ.get("CATALOG_ADDR", "127.0.0.1:50061")))
    except KeyboardInterrupt:
        pass
