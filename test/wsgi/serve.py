"""Test fixture: the same small API as a plain WSGI app, a Flask app or a Django app, served by wsgiref.
    python3 serve.py plain|flask|django PORT"""
import json
import sys
from wsgiref.simple_server import WSGIRequestHandler, make_server

KIND, PORT = sys.argv[1], int(sys.argv[2])


def sign_in(user, password):
    return {"user": user, "token": "tok_%s" % user, "ok": password == "pw"}


def chunk(i):
    return ("line %d\n" % i).encode()


def stream_lines(start_response):  # a generator: start_response runs once the server starts reading it
    start_response("200 OK", [("Content-Type", "text/plain"), ("X-Kind", "stream")])
    for i in range(3):
        yield chunk(i)


def plain_app(environ, start_response):
    if environ["PATH_INFO"] == "/stream":
        return stream_lines(start_response)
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

    def login(request):
        body = json.loads(request.body)
        resp = JsonResponse(sign_in(body["user"], body["password"]), status=201)
        resp["X-Kind"] = "django"
        resp.set_cookie("sid", "abc")
        return resp
    globals()["urlpatterns"] = [path("login", login), path("stream", stream)]
    return get_wsgi_application()


class Quiet(WSGIRequestHandler):
    def log_message(self, *args):
        pass


app = {"plain": lambda: plain_app, "flask": flask_app, "django": django_app}[KIND]()
server = make_server("127.0.0.1", PORT, app, handler_class=Quiet)
print("listening", flush=True)
server.serve_forever()
