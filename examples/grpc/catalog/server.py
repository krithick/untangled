"""Catalog service: a plain (thread pool) gRPC server. Messages are JSON so the example needs no protoc;
generated stubs go through the same channels and servers, so they are recorded the same way.

    python3 catalog/server.py            (listens on 127.0.0.1:50061, or $CATALOG_PORT)
"""
import json
import os
from concurrent import futures

import grpc

ITEMS = {
    "sku-1": {"sku": "sku-1", "name": "Desk lamp", "price": 2400},
    "sku-2": {"sku": "sku-2", "name": "Notebook", "price": 450},
}


class Catalog:
    def get_item(self, request, context):
        item = self.find(request["sku"])
        if item is None:
            context.abort(grpc.StatusCode.NOT_FOUND, "no item %s" % request["sku"])
        return item

    def find(self, sku):
        return ITEMS.get(sku)


# Messages are JSON here so the example needs no protoc. Like generated protobuf code, (de)serialising isn't
# your own logic, so these are lambdas: the recording leaves them out.
to_bytes = lambda message: json.dumps(message).encode()  # noqa: E731
from_bytes = lambda data: json.loads(data)  # noqa: E731


def serve(port):
    catalog = Catalog()
    handlers = grpc.method_handlers_generic_handler("shop.Catalog", {
        "GetItem": grpc.unary_unary_rpc_method_handler(catalog.get_item, request_deserializer=from_bytes, response_serializer=to_bytes),
    })
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=4), handlers=[handlers])
    server.add_insecure_port("127.0.0.1:%s" % port)
    server.start()
    print("catalog listening on %s" % port, flush=True)
    server.wait_for_termination()


if __name__ == "__main__":
    try:
        serve(os.environ.get("CATALOG_PORT", "50061"))
    except KeyboardInterrupt:
        pass
