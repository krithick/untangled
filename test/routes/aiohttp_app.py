from aiohttp import web
import sys
async def h(request): return web.Response(text="ok")
app = web.Application(); app.router.add_get("/a/{id}/b/{n:\\d+}", h); web.run_app(app, port=int(sys.argv[1]), print=None)
