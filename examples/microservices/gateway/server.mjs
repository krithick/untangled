// Gateway: a Node service in front of the Python orders and payments services (plain Node, no packages).
// POST /checkout checks the cart, asks orders (Python) to check out, and answers with what orders said.
// Record it with the others: untangled up (see ../README.md). Node 18.19 or newer.
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Cart } = require("./cart.cjs"); // CommonJS, as older code often is

const PORT = Number(process.env.PORT || 8800);
const ORDERS = process.env.ORDERS_URL || "http://127.0.0.1:8801";
const PAYMENTS = process.env.PAYMENTS_URL || "http://127.0.0.1:8802";

async function checkout(items) {
  const cart = new Cart();
  for (const [name, qty] of items) cart.add(name, qty);
  if (!cart.valid()) return { status: 400, body: { error: "empty cart" } };
  const res = await fetch(`${ORDERS}/checkout`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items: cart.items }) });
  return { status: res.status, body: await res.json() };
}

function paymentsUp() {
  return new Promise((resolve) => {
    http.get(PAYMENTS + "/", (res) => { res.resume(); resolve(true); }).on("error", () => resolve(false)); // any answer: it's up
  });
}

const server = http.createServer(async (req, res) => {
  let out;
  if (req.method === "POST" && req.url === "/checkout") out = await checkout([["tea", 2], ["milk", 1]]);
  else if (req.method === "GET" && req.url === "/status") out = { status: 200, body: { payments: await paymentsUp() } };
  else out = { status: 404, body: { error: "not found" } };
  res.writeHead(out.status, { "content-type": "application/json" });
  res.end(JSON.stringify(out.body));
});
server.listen(PORT, "127.0.0.1", () => console.log(`gateway on port ${PORT}`));
