"""Calls the inventory service: one reservation that works, one for an item the catalog doesn't have, and a
stream of stock levels. Run it with `untangled run --runs runs client.py` to record it as the start of a trace.

    python3 client.py                    (finds the inventory service at $INVENTORY_ADDR, default 127.0.0.1:50062)
"""
import json
import os

import grpc


# Messages are JSON here so the example needs no protoc. Like generated protobuf code, (de)serialising isn't
# your own logic, so these are lambdas: the recording leaves them out.
to_bytes = lambda message: json.dumps(message).encode()  # noqa: E731
from_bytes = lambda data: json.loads(data)  # noqa: E731


def reserve(channel, sku):
    rpc = channel.unary_unary("/shop.Inventory/Reserve", request_serializer=to_bytes, response_deserializer=from_bytes)
    try:
        return rpc({"sku": sku, "quantity": 1}, timeout=10)
    except grpc.RpcError as e:
        return {"error": e.code().name, "detail": e.details()}


def watch(channel, skus):
    rpc = channel.unary_stream("/shop.Inventory/WatchStock", request_serializer=to_bytes, response_deserializer=from_bytes)
    return [update for update in rpc({"skus": skus}, timeout=10)]


def main():
    with grpc.insecure_channel(os.environ.get("INVENTORY_ADDR", "127.0.0.1:50062")) as channel:
        print(reserve(channel, "sku-1"))
        print(reserve(channel, "sku-404"))
        print(watch(channel, ["sku-1", "sku-2"]))


if __name__ == "__main__":
    main()
