from fastapi import FastAPI, APIRouter
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route, Mount
import uvicorn, sys
app = FastAPI(); r = APIRouter(prefix="/api")
@app.get("/")
def home(): return 1
@r.get("/users/{user_id}")
def user(user_id: int): return user_id
@r.get("/users/{user_id}/orders/{order_id}")
async def order(user_id: int, order_id: int): return order_id
@r.get("/files/{rest:path}")
def files(rest: str): return rest
app.include_router(r)
sub = FastAPI()
@sub.get("/items/{slug}")
def item(slug: str): return slug
app.mount("/shop", sub)
def star(request): return PlainTextResponse("s")
app.mount("/st", Starlette(routes=[Route("/a/{n:int}", star), Route("/plain", star), Mount("/t/{tenant}", routes=[Route("/x/{y}", star)])]))
if __name__ == "__main__": uvicorn.run(app, port=int(sys.argv[1]), log_level="warning")
