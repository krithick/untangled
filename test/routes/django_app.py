import sys
from django.conf import settings
settings.configure(ROOT_URLCONF=__name__, ALLOWED_HOSTS=["*"], SECRET_KEY="x", DEBUG=False)
from django.http import HttpResponse
from django.urls import path, re_path, include
def view(request, **kw): return HttpResponse("ok")
urlpatterns = [path("p/<int:pk>/", view), re_path(r"^r/(?P<year>[0-9]{4})/$", view), path("in/", include([path("deep/<slug:s>", view)]))]
from django.core.wsgi import get_wsgi_application
from wsgiref.simple_server import make_server
application = get_wsgi_application()
make_server("127.0.0.1", int(sys.argv[1]), application).serve_forever()
