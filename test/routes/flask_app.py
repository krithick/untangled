from flask import Flask, Blueprint
import sys
app = Flask(__name__); b = Blueprint("b", __name__, url_prefix="/v1")
@app.get("/hi/<name>")
def hi(name): return name
@b.get("/n/<int:n>/<path:rest>")
def n(n, rest): return rest
app.register_blueprint(b)
app.run(port=int(sys.argv[1]))
