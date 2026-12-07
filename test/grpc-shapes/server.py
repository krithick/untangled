"""Test fixture: a gRPC server with one method of each shape, sync (thread pool) or asyncio.
    python3 server.py sync|aio PORT"""
import asyncio
import json
import sys
from concurrent import futures

import grpc

to_bytes = lambda m: json.dumps(m).encode()  # noqa: E731
from_bytes = lambda b: json.loads(b)  # noqa: E731


def double(n):
    return n * 2


class Sync:
    def one(self, request, context):
        context.set_trailing_metadata((("x-cost", "3"), ("auth-token", "t0k")))
        return {"n": double(request["n"])}

    def many(self, request, context):
        assert isinstance(context, grpc.ServicerContext)
        context.send_initial_metadata((("x-shard", "s1"),))
        for i in range(request["n"]):
            yield {"n": double(i)}

    def total(self, requests, context):
        return {"n": sum(double(r["n"]) for r in requests)}

    def echo(self, requests, context):
        for r in requests:
            yield {"n": double(r["n"])}


class Async:
    async def one(self, request, context):
        context.set_trailing_metadata((("x-cost", "3"), ("auth-token", "t0k")))
        if request["n"] < 0:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, "negative")
        return {"n": double(request["n"])}

    async def many(self, request, context):
        assert isinstance(context, grpc.aio.ServicerContext)
        await context.send_initial_metadata((("x-shard", "s1"),))
        for i in range(request["n"]):
            yield {"n": double(i)}

    async def total(self, requests, context):
        t = 0
        async for r in requests:
            t += double(r["n"])
        return {"n": t}

    async def echo(self, requests, context):
        async for r in requests:
            yield {"n": double(r["n"])}


def handlers(impl):
    kw = {"request_deserializer": from_bytes, "response_serializer": to_bytes}
    return grpc.method_handlers_generic_handler("test.Shapes", {
        "One": grpc.unary_unary_rpc_method_handler(impl.one, **kw),
        "Many": grpc.unary_stream_rpc_method_handler(impl.many, **kw),
        "Total": grpc.stream_unary_rpc_method_handler(impl.total, **kw),
        "Echo": grpc.stream_stream_rpc_method_handler(impl.echo, **kw),
    })


async def serve_aio(port):
    server = grpc.aio.server(handlers=[handlers(Async())])
    server.add_insecure_port("127.0.0.1:%s" % port)
    await server.start()
    print("listening", flush=True)
    try:
        await server.wait_for_termination()
    finally:
        await server.stop(0)


def main():
    mode, port = sys.argv[1], sys.argv[2]
    if mode == "aio":
        asyncio.run(serve_aio(port))
        return
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=4), handlers=[handlers(Sync())])
    server.add_insecure_port("127.0.0.1:%s" % port)
    server.start()
    print("listening", flush=True)
    server.wait_for_termination()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
