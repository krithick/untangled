"""Test fixture: the same small API as a plain WSGI app, a Flask app or a Django app, served by wsgiref.
    python3 serve.py plain|flask|django PORT
Or by uWSGI or gunicorn, which import it as the app (`application`), the kind from WSGI_KIND:
    WSGI_KIND=flask uwsgi --http 127.0.0.1:PORT --wsgi-file serve.py
    WSGI_KIND=flask gunicorn -k gevent -b 127.0.0.1:PORT serve:application
/relay?n=N asks another service (UPSTREAM) for /quote?n=N and answers with what it said."""
import itertools
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from wsgiref.simple_server import WSGIRequestHandler, make_server

MAIN = __name__ == "__main__"
KIND = sys.argv[1] if MAIN else os.environ.get("WSGI_KIND", "plain")


def sign_in(user, password):
    return {"user": user, "token": "tok_%s" % user, "ok": password == "pw"}


def chunk(i):
    return ("line %d\n" % i).encode()


def quote(n):
    """A call to another service, which takes a while: requests served at once (gevent) wait on theirs together."""
    with urllib.request.urlopen("%s/quote?n=%s" % (os.environ["UPSTREAM"], n)) as r:
        return json.loads(r.read())


TOKEN = "tk-909"  # in every event; the recordings must hide it


def tick(i):
    return {"n": i, "token": TOKEN}


def events(count):
    """Server-sent events: count of them (None: until the client goes away), 10 ms apart."""
    for i in itertools.count() if count is None else range(count):
        time.sleep(0.01)
        yield ("data: %s\n\n" % json.dumps(tick(i))).encode()


SSE = "text/event-stream"


def stream_lines(start_response):  # a generator: start_response runs once the server starts reading it
    start_response("200 OK", [("Content-Type", "text/plain"), ("X-Kind", "stream")])
    for i in range(3):
        yield chunk(i)


def plain_app(environ, start_response):
    if environ["PATH_INFO"] == "/stream":
        return stream_lines(start_response)
    if environ["PATH_INFO"].startswith("/events"):
        start_response("200 OK", [("Content-Type", SSE), ("Cache-Control", "no-cache")])
        return events(None if environ["PATH_INFO"] == "/events/forever" else 3)
    if environ["PATH_INFO"] == "/relay":
        start_response("200 OK", [("Content-Type", "application/json")])
        return [json.dumps(quote(urllib.parse.parse_qs(environ["QUERY_STRING"])["n"][0])).encode()]
    size = int(environ.get("CONTENT_LENGTH") or 0)
    body = json.loads(environ["wsgi.input"].read(size) or b"{}")
    out = json.dumps(sign_in(body.get("user"), body.get("password"))).encode()
    start_response("201 Created", [("Content-Type", "application/json"), ("Set-Cookie", "sid=abc"), ("X-Kind", "plain")])
    return [out]


def flask_app():
    from flask import Flask, Response, jsonify, request, stream_with_context
    app = Flask(__name__)

    @app.get("/stream")
    def stream():
        def lines():
            for i in range(3):
                yield chunk(i)
        return Response(stream_with_context(lines()), mimetype="text/plain", headers={"X-Kind": "stream"})

    @app.get("/events")
    def sse():
        return Response(stream_with_context(events(3)), mimetype=SSE)

    @app.get("/events/forever")
    def sse_forever():
        return Response(events(None), mimetype=SSE)

    @app.get("/relay")
    def relay():
        return jsonify(quote(request.args["n"]))

    @app.post("/login")
    def login():
        body = request.get_json()
        resp = jsonify(sign_in(body["user"], body["password"]))
        resp.status_code = 201
        resp.headers["X-Kind"] = "flask"
        resp.set_cookie("sid", "abc")
        return resp
    return app


def django_app():
    from django.conf import settings
    from django.urls import path
    settings.configure(ROOT_URLCONF=__name__, ALLOWED_HOSTS=["*"], DEBUG=False, SECRET_KEY="test-only")
    from django.core.wsgi import get_wsgi_application
    from django.http import JsonResponse, StreamingHttpResponse

    def stream(request):
        resp = StreamingHttpResponse((chunk(i) for i in range(3)), content_type="text/plain")
        resp["X-Kind"] = "stream"
        return resp

    def sse(request):
        return StreamingHttpResponse(events(3), content_type=SSE)

    def sse_forever(request):
        return StreamingHttpResponse(events(None), content_type=SSE)

    def relay(request):
        return JsonResponse(quote(request.GET["n"]))

    def login(request):
        body = json.loads(request.body)
        resp = JsonResponse(sign_in(body["user"], body["password"]), status=201)
        resp["X-Kind"] = "django"
        resp.set_cookie("sid", "abc")
        return resp
    globals()["urlpatterns"] = [path("login", login), path("stream", stream), path("events", sse), path("events/forever", sse_forever), path("relay", relay)]
    return get_wsgi_application()


class Quiet(WSGIRequestHandler):
    def log_message(self, *args):
        pass


application = {"plain": lambda: plain_app, "flask": flask_app, "django": django_app}[KIND]()
if MAIN:
    server = make_server("127.0.0.1", int(sys.argv[2]), application, handler_class=Quiet)
    print("listening", flush=True)
    server.serve_forever()
