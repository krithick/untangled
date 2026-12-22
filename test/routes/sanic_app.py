from sanic import Sanic, text
import sys
app = Sanic("s")
@app.get("/a/<n:int>/b/<name>")
async def h(request, n, name): return text("ok")
if __name__ == "__main__": app.run(port=int(sys.argv[1]), single_process=True)
