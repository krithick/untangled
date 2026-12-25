const express = require("express"); const app = express(), r = express.Router({ mergeParams: true });
app.get("/", (q, s) => s.send("1")); app.get("/u/:id", (q, s) => s.send("2")); app.get("/n/:n(\\d+)/x", (q, s) => s.send("n")); r.get("/orders/:order", (q, s) => s.send("3")); app.use("/u/:id", r); 
// a router that fails: by the time the answer is sent, Express has forgotten where it was mounted
const shop = express.Router(); shop.get("/item/:id", function item(q, s, next) { next(new Error("no such item")); }); app.use("/shop", shop); app.use((e, q, s, next) => s.status(500).send(e.message));
app.listen(+process.argv[2]);
