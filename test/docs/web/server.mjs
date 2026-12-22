// A web server in front of api/app.py; see there. Values that start with ZQ must not be in what untangled docs writes.
import http from "node:http";

const API = process.env.API_URL;

class Session { constructor(who) { this.who = who; } greet() { return `hi ${this.who}`; } }

async function signUp(body) {
  const res = await fetch(`${API}/users`, { method: "POST", headers: { "content-type": "application/json", "x-token": body.token }, body: JSON.stringify(body) });
  return { ...(await res.json()), greeting: new Session(body.name).greet() };
}
function check(body) {
  if (!body.name) throw new TypeError(`ZQbad body: ${JSON.stringify(body)}`);
  return body;
}
async function profile(slug, id) {
  const r = await (await fetch(`${API}/users/${id}?view=ZQview`)).json();
  return { slug, r };
}

http.createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  const [where] = req.url.split("?"), parts = where.split("/");
  try {
    const out = req.method === "POST" ? await signUp(check(JSON.parse(text))) : await profile(decodeURIComponent(parts[2]), parts[3]);
    res.end(JSON.stringify(out));
  } catch (e) { res.statusCode = 400; res.end(String(e)); }
}).listen(process.env.PORT, "127.0.0.1", () => console.log("web ready"));
