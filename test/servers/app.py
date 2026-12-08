"""Test fixture: the same small API as test/wsgi/serve.py, on servers that are neither ASGI nor WSGI.
    python3 app.py aiohttp|tornado PORT
    sanic app:sanic_app --factory --host 127.0.0.1 --port PORT
/relay?n=N asks another service (UPSTREAM) for /quote?n=N and answers with what it said."""
import asyncio
import json
import os
import sys

TOKEN = "tk-909"  # in every event; the recordings must hide it


def sign_in(user, password):
    return {"user": user, "token": "tok_%s" % user, "ok": password == "pw"}


def chunk(i):
    return ("line %d\n" % i).encode()


def tick(i):
    return {"n": i, "token": TOKEN}


async def quote(n):
    """A call to another service, which takes a while: requests served at once wait on theirs together."""
    import httpx
    async with httpx.AsyncClient() as client:
        return (await client.get("%s/quote?n=%s" % (os.environ["UPSTREAM"], n))).json()


def aiohttp_main(port):
    from aiohttp import web

    async def login(request):
        body = await request.json()
        resp = web.json_response(sign_in(body["user"], body["password"]), status=201, headers={"X-Kind": "aiohttp"})
        resp.set_cookie("sid", "abc")
        return resp

    async def stream(request):
        resp = web.StreamResponse(headers={"Content-Type": "text/plain", "X-Kind": "stream"})
        await resp.prepare(request)
        for i in range(3):
            await resp.write(chunk(i))
        await resp.write_eof()
        return resp

    async def events(request, count):
        resp = web.StreamResponse(headers={"Content-Type": "text/event-stream", "Cache-Control": "no-cache"})
        await resp.prepare(request)
        i = 0
        while count is None or i < count:
            await asyncio.sleep(0.03)
            await resp.write(("data: %s\n\n" % json.dumps(tick(i))).encode())
            i += 1
        await resp.write_eof()
        return resp

    async def relay(request):
        return web.json_response(await quote(request.query["n"]))

    app = web.Application()
    app.router.add_post("/login", login)
    app.router.add_get("/stream", stream)
    app.router.add_get("/events", lambda r: events(r, 3))
    app.router.add_get("/events/forever", lambda r: events(r, None))
    app.router.add_get("/relay", relay)
    web.run_app(app, host="127.0.0.1", port=port, print=lambda *a: print("listening", flush=True))


def tornado_main(port):
    import tornado.web

    class Login(tornado.web.RequestHandler):
        def post(self):
            body = json.loads(self.request.body)
            self.set_status(201)
            self.set_header("Content-Type", "application/json")
            self.set_header("X-Kind", "tornado")
            self.set_cookie("sid", "abc")
            self.write(json.dumps(sign_in(body["user"], body["password"])))

    class Stream(tornado.web.RequestHandler):
        async def get(self):
            self.set_header("Content-Type", "text/plain")
            self.set_header("X-Kind", "stream")
            for i in range(3):
                self.write(chunk(i))
                await self.flush()

    class Events(tornado.web.RequestHandler):
        def initialize(self, count):
            self.count = count

        async def get(self):
            self.set_header("Content-Type", "text/event-stream")
            self.set_header("Cache-Control", "no-cache")
            i = 0
            while self.count is None or i < self.count:
                await asyncio.sleep(0.03)
                self.write("data: %s\n\n" % json.dumps(tick(i)))
                await self.flush()
                i += 1

    class Relay(tornado.web.RequestHandler):
        async def get(self):
            self.set_header("Content-Type", "application/json")
            self.write(json.dumps(await self.quote(self.get_argument("n"))))

        async def quote(self, n):
            """The same call, through Tornado's own HTTP client."""
            from tornado.httpclient import AsyncHTTPClient
            return json.loads((await AsyncHTTPClient().fetch("%s/quote?n=%s" % (os.environ["UPSTREAM"], n))).body)

    async def main():
        tornado.web.Application([("/login", Login), ("/stream", Stream), ("/events", Events, {"count": 3}),
                                 ("/events/forever", Events, {"count": None}), ("/relay", Relay)]).listen(port, "127.0.0.1")
        print("listening", flush=True)
        await asyncio.Event().wait()
    asyncio.run(main())


def sanic_app():
    from sanic import Sanic, response
    app = Sanic("untangled_test")

    @app.post("/login")
    async def login(request):
        body = request.json
        resp = response.json(sign_in(body["user"], body["password"]), status=201, headers={"X-Kind": "sanic"})
        resp.add_cookie("sid", "abc", secure=False)
        return resp

    @app.get("/stream")
    async def stream(request):
        resp = await request.respond(content_type="text/plain", headers={"X-Kind": "stream"})
        for i in range(3):
            await resp.send(chunk(i))
        await resp.eof()

    async def events(request, count):
        resp = await request.respond(content_type="text/event-stream", headers={"Cache-Control": "no-cache"})
        i = 0
        while count is None or i < count:
            await asyncio.sleep(0.03)
            await resp.send("data: %s\n\n" % json.dumps(tick(i)))
            i += 1
        await resp.eof()

    @app.get("/events")
    async def some_events(request):
        await events(request, 3)

    @app.get("/events/forever")
    async def endless(request):
        await events(request, None)

    @app.get("/relay")
    async def relay(request):
        return response.json(await quote(request.args.get("n")))
    return app


if __name__ == "__main__":
    {"aiohttp": aiohttp_main, "tornado": tornado_main}[sys.argv[1]](int(sys.argv[2]))
