import os, sys
from django.conf import settings

here = os.path.dirname(os.path.abspath(__file__))
settings.configure(ROOT_URLCONF=__name__, ALLOWED_HOSTS=["*"], SECRET_KEY="x", DEBUG=False, MIDDLEWARE=[__name__ + ".timing"],
                   INSTALLED_APPS=["django.contrib.contenttypes", "django.contrib.auth"], DATABASES={"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": sys.argv[2]}},
                   TEMPLATES=[{"BACKEND": "django.template.backends.django.DjangoTemplates", "DIRS": [os.path.join(here, "pages")]}])
import django
django.setup()
from django.contrib.auth.models import User
from django.contrib.auth.views import LogoutView
from django.core.management import call_command
from django.urls import path
from django.views.generic import ListView


def timing(get_response):
    def middleware(request):
        return get_response(request)
    return middleware


class Shelf(ListView):
    model = User
    template_name = "shelf.html"
    context_object_name = "people"


urlpatterns = [path("shelf/", Shelf.as_view()), path("out/", LogoutView.as_view(next_page="/shelf/"))]
if __name__ == "__main__":
    call_command("migrate", verbosity=0)
    for name in ("ann", "bob"):
        User.objects.create(username=name, first_name=name)
    from django.core.wsgi import get_wsgi_application
    from wsgiref.simple_server import make_server
    make_server("127.0.0.1", int(sys.argv[1]), get_wsgi_application()).serve_forever()
