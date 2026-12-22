const express = require("express"); const app = express(), r = express.Router({ mergeParams: true });
app.get("/", (q, s) => s.send("1")); app.get("/u/:id", (q, s) => s.send("2")); app.get("/n/:n(\\d+)/x", (q, s) => s.send("n")); r.get("/orders/:order", (q, s) => s.send("3")); app.use("/u/:id", r); app.listen(+process.argv[2]);
