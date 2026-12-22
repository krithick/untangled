/* Browser smoke test of the main flows. Run with: npm run test:e2e
   Needs Playwright with Chromium: npm install --no-save playwright && npx playwright install chromium */
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
let chromium;
try { ({ chromium } = require("playwright")); }
catch { console.error("Playwright is not installed. Run: npm install --no-save playwright && npx playwright install chromium"); process.exit(2); }

const steps = [];
const step = (name, fn) => steps.push([name, fn]);
const FLOW = "flowchart TD\n    a[Start] --> b{Choice}\n    b -->|Yes| c[Done]\n    b -->|No| a";
const ISLANDS = "erDiagram\n" + ["A", "B", "C", "D", "E", "F"].map((p) => `  ${p}1 ||--o{ ${p}2 : has\n  ${p}2 ||--o{ ${p}3 : has`).join("\n");

(async () => {
  const root = path.join(__dirname, "..", "..");
  const { openDb } = await import(pathToFileURL(path.join(root, "server/db.js")));
  const { createApp } = await import(pathToFileURL(path.join(root, "server/app.js")));
  const sent = [];
  const app = createApp({ db: openDb(":memory:"), mailer: { configured: true, send: async (m) => { sent.push(m); } } });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const B = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 860 }, acceptDownloads: true });
  const errors = [], foreign = [];
  const watch = (p) => {
    p.on("pageerror", (e) => errors.push(`${p.url()}: ${e.message}`));
    p.on("console", (m) => { if (m.type() === "error" && !/status of (401|404|409)/.test(m.text())) errors.push(`${p.url()}: ${m.text()}`); });
    p.on("request", (r) => { if (!r.url().startsWith(B) && !r.url().startsWith(L) && !/^(data|blob):/.test(r.url())) foreign.push(r.url()); });
  };
  const page = await ctx.newPage(); watch(page);
  const api = (method, url, body) => page.evaluate(async ([m, u, b]) => {
    const r = await fetch(u, { method: m, headers: { "Content-Type": "application/json", "X-Requested-With": "untangle" }, body: b ? JSON.stringify(b) : undefined });
    return r.json();
  }, [method, url, body]);
  const saved = (p = page) => p.waitForFunction(() => document.getElementById("save-status").textContent === "All changes saved", null, { timeout: 15000 });
  const email = `e2e${Date.now()}@example.com`;

  /* local mode: a folder of .mmd files, as the `untangled` command serves it */
  process.env.UNTANGLE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-e2e-home-")); // the recordings store, not ~/.untangled
  const { createLocalApp } = await import(pathToFileURL(path.join(root, "server/local.js")));
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "untangle-e2e-")));
  fs.mkdirSync(path.join(repo, "docs"));
  const HAND = "%% Team data model. Owner: platform team.\nerDiagram\n  %% identity\n  USERS ||--o{ ORDERS : places\n  ORDERS ||--|{ ORDER_ITEMS : contains\n";
  const erd = path.join(repo, "docs/erd.mmd");
  fs.writeFileSync(erd, HAND);
  const localServer = await new Promise((r) => { const s = createLocalApp({ root: repo }).listen(0, "127.0.0.1", () => r(s)); });
  const L = `http://localhost:${localServer.address().port}`;
  let flowId, shareLink;

  step("landing page loads and links to sign-up", async () => {
    await page.goto(B + "/");
    assert.match(await page.textContent("h1"), /untangled/);
    await page.click('a.btn.primary.big[href="/signup"]');
    await page.waitForURL("**/signup");
  });
  step("sign up lands on an empty dashboard", async () => {
    await page.fill("#name", "E2E"); await page.fill("#email", email); await page.fill("#password", "first password");
    await page.click("button[type=submit]"); await page.waitForURL("**/app");
    await page.waitForSelector("#empty:not([hidden])");
  });
  step("every template opens, draws, and its code is valid Mermaid", async () => {
    await page.goto(B + "/demo"); await page.waitForSelector("#kind-tag");
    const templates = await page.evaluate(() => window.UNTANGLE_TEMPLATES.map((t) => ({ id: t.id, title: t.title, source: t.source })));
    assert.ok(templates.length >= 13);
    for (const t of templates) {
      const { diagram } = await api("POST", "/api/diagrams", { title: t.title, source: t.source });
      await page.goto(`${B}/d/${diagram.id}`);
      await page.waitForFunction(() => document.querySelector("#world .node, #mview svg"), null, { timeout: 20000 }).catch(() => { throw new Error(`${t.id}: nothing was drawn`); });
      if (!(await page.isDisabled("#m-edit"))) { // editable type: check Mermaid accepts the code we write
        await page.click("#m-mmd");
        await page.waitForFunction(() => document.querySelector("#mview svg") || /couldn't draw/.test(document.getElementById("pane-inspect").textContent), null, { timeout: 20000 });
        assert.equal(await page.locator("#mview svg").count(), 1, `${t.id}: Mermaid rejected the exported code`);
      } else {
        assert.equal(await page.isVisible("#v-err"), false, `${t.id}: Mermaid reported an error`);
      }
    }
  });
  step("the less common Mermaid types draw too (catches breakage when Mermaid is upgraded)", async () => {
    const OTHER = {
      gitGraph: "gitGraph\n    commit\n    branch feature\n    checkout feature\n    commit\n    checkout main\n    merge feature",
      xychart: "xychart-beta\n    title \"Orders per day\"\n    x-axis [Mon, Tue, Wed]\n    y-axis \"Orders\" 0 --> 100\n    bar [20, 35, 50]",
      quadrant: "quadrantChart\n    title Features\n    x-axis Low effort --> High effort\n    y-axis Low value --> High value\n    Walkthrough: [0.3, 0.8]",
      sankey: "sankey-beta\n\nVisitors,Signups,40\nVisitors,Left,60",
      kanban: "kanban\n  Todo\n    [Write docs]\n  Doing\n    [Build editor]",
      c4: "C4Context\n    title Delivery system\n    Person(customer, \"Customer\")\n    System(app, \"Delivery app\")\n    Rel(customer, app, \"Orders food\")",
      block: "block-beta\n    columns 3\n    a[\"App\"] b[\"API\"] c[\"DB\"]",
      requirement: "requirementDiagram\n    requirement fast {\n    id: 1\n    text: Load in 2 seconds\n    risk: low\n    verifymethod: test\n    }",
    };
    for (const [name, source] of Object.entries(OTHER)) {
      const { diagram } = await api("POST", "/api/diagrams", { title: name, source });
      await page.goto(`${B}/d/${diagram.id}`);
      await page.waitForFunction(() => document.querySelector("#mview svg") || (document.getElementById("v-err") && !document.getElementById("v-err").hidden), null, { timeout: 20000 });
      assert.equal(await page.locator("#mview svg").count(), 1, `${name}: ${await page.textContent("#v-err").catch(() => "not drawn")}`);
      assert.ok(await page.locator(".orow").count() > 0, `${name}: the outline editor is empty`);
    }
  });
  step("dragging a box saves, and the layout survives a reload", async () => {
    flowId = (await api("POST", "/api/diagrams", { title: "Smoke flow", source: FLOW })).diagram.id;
    await page.goto(`${B}/d/${flowId}`); await page.waitForSelector(".node");
    const box = await page.locator('[data-hit^="node:"]').first().boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 150, box.y + box.height / 2 + 30, { steps: 5 }); await page.mouse.up();
    await saved();
    const before = (await api("GET", `/api/diagrams/${flowId}`)).diagram;
    assert.match(before.source, /%% layout: a /);
    await page.reload(); await page.waitForSelector(".node");
    await page.click("#tab-code");
    assert.equal((await page.inputValue("#code")).trim(), before.source.trim());
    assert.equal((await api("GET", `/api/diagrams/${flowId}`)).diagram.updatedAt, before.updatedAt, "opening a diagram doesn't mark it as edited");
  });
  step("a second tab is warned instead of overwriting", async () => {
    const tab2 = await ctx.newPage(); watch(tab2);
    await tab2.goto(`${B}/d/${flowId}`); await tab2.waitForSelector(".node");
    await page.fill("#doc-title", "Renamed in tab one"); await page.press("#doc-title", "Enter"); await saved();
    await tab2.fill("#doc-title", "Renamed in tab two"); await tab2.press("#doc-title", "Enter");
    await tab2.waitForSelector("#save-alert:not([hidden])");
    assert.equal((await api("GET", `/api/diagrams/${flowId}`)).diagram.title, "Renamed in tab one");
    await tab2.click("#cf-mine"); await saved(tab2);
    assert.equal((await api("GET", `/api/diagrams/${flowId}`)).diagram.title, "Renamed in tab two");
    await tab2.close();
  });
  step("Tidy keeps separate parts of a diagram together", async () => {
    const { diagram } = await api("POST", "/api/diagrams", { title: "Islands", source: ISLANDS });
    await page.goto(`${B}/d/${diagram.id}`); await page.waitForSelector(".node");
    await page.click("#t-tidy"); await page.waitForTimeout(400);
    const size = await page.evaluate(() => { const g = [...document.querySelectorAll(".node")].map((n) => n.getAttribute("transform").match(/translate\(([-\d.]+),([-\d.]+)\)/).slice(1).map(Number)); const xs = g.map((a) => a[0]), ys = g.map((a) => a[1]); return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys), n: g.length }; });
    assert.equal(size.n, 18);
    assert.ok(size.w < 2200 && size.h < 1200, `diagram spread too far: ${size.w} × ${size.h}`);
  });
  step("lines go around boxes instead of through them, and labels stay off boxes", async () => {
    const SKIP = "flowchart LR\n    a[Start] -->|next| b[Middle] -->|then| c[End]\n    a -->|skip the middle| c\n    b -->|back| a";
    const { diagram } = await api("POST", "/api/diagrams", { title: "Skip", source: SKIP });
    await page.goto(`${B}/d/${diagram.id}`); await page.waitForSelector(".node");
    await page.click("#t-tidy"); await page.waitForTimeout(400);
    const r = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll("#world .node:not(.grp)")].map((e) => e.getBoundingClientRect());
      const inBox = (x, y) => boxes.some((b) => x > b.left + 3 && x < b.right - 3 && y > b.top + 3 && y < b.bottom - 3);
      let through = 0;
      document.querySelectorAll("#world .edge-line").forEach((pa) => { const L = pa.getTotalLength(), m = pa.getScreenCTM();
        for (let d = 6; d < L - 6; d += 4) { const q = pa.getPointAtLength(d); if (inBox(m.a * q.x + m.e, m.d * q.y + m.f)) { through++; break; } } });
      const onBox = [...document.querySelectorAll("#world .lbl rect")].map((e) => e.getBoundingClientRect())
        .filter((l) => boxes.some((b) => l.left < b.right - 1 && b.left < l.right - 1 && l.top < b.bottom - 1 && b.top < l.bottom - 1)).length;
      return { through, onBox, lines: document.querySelectorAll("#world .edge-line").length };
    });
    assert.equal(r.lines, 4);
    assert.equal(r.through, 0, "a line passes through a box");
    assert.equal(r.onBox, 0, "a label covers a box");
  });
  step("keyboard and screen reader: move between boxes, hear them described, read the text version", async () => {
    const { diagram } = await api("POST", "/api/diagrams", { title: "Checkout", source: FLOW });
    await page.goto(`${B}/d/${diagram.id}`); await page.waitForSelector(".node");
    assert.equal(await page.getAttribute("#svg", "aria-hidden"), "true", "the raw SVG is hidden from screen readers");
    const say = async (key) => { if (key) await page.keyboard.press(key); await page.waitForTimeout(120); return page.textContent("#a11y-live"); };
    await page.focus("#stage");
    assert.match(await say(), /^Flowchart "Checkout" with 3 steps and 3 connections\. It starts at Start\./);
    assert.match(await say("ArrowDown"), /^Start, step\./);
    assert.match(await say("ArrowDown"), /^Choice, decision\./);
    assert.match(await say("Enter"), /Leads to Done \(Yes\); leads to Start \(No\)/);
    assert.match(await say("c"), /^3 connections\. 1: /);
    await page.keyboard.press("t");
    assert.equal(await page.getAttribute("#tab-text", "aria-selected"), "true");
    assert.match(await page.textContent("#pane-text"), /Steps, in flow order/);
    await page.click("#x-acc"); await saved();
    const src = (await api("GET", `/api/diagrams/${diagram.id}`)).diagram.source;
    assert.match(src, /\n    accTitle: Checkout\n    accDescr: Flowchart "Checkout" with 3 steps/, "the description is written into the Mermaid");
    await page.click("#m-mmd"); await page.waitForSelector("#mview svg");
    assert.match(await page.$eval("#mview svg", (s) => (s.querySelector("desc") || {}).textContent || ""), /Flowchart "Checkout"/, "Mermaid itself puts it on the SVG it draws");
    await page.click("#m-edit");
  });
  step("a recorded trace uploaded on the dashboard becomes a sequence diagram you can walk through", async () => {
    await page.goto(`${B}/app`); await page.waitForSelector("#upload-btn");
    await Promise.all([page.waitForURL(/\/d\//), page.setInputFiles("#file", path.join(root, "examples/checkout-trace.json"))]);
    await page.waitForSelector(".node");
    assert.equal(await page.textContent("#kind-tag"), "Sequence diagram");
    assert.equal(await page.locator("#world .node").count(), 7, "Client, 3 services, a database, a queue and payments");
    await page.click("#t-walk");
    assert.match(await page.textContent("aside.side"), /step 1 of 13/i);
    await page.click("#t-walk");
  });
  step("the demo imports a trace file and turns it into a sequence diagram", async () => {
    const demo = await ctx.newPage(); watch(demo);
    await demo.goto(`${B}/demo`); await demo.waitForSelector(".node");
    const [chooser] = await Promise.all([demo.waitForEvent("filechooser"), demo.click("#b-trace")]);
    await chooser.setFiles(path.join(root, "examples/checkout-trace.json"));
    await demo.waitForFunction(() => document.getElementById("kind-tag").textContent === "Sequence diagram");
    assert.equal(await demo.locator("#world .node").count(), 7);
    await demo.close();
  });
  step("the demo shows a recorded GraphQL subscription's messages: the operation, its data, its errors", async () => {
    const demo = await ctx.newPage(); watch(demo);
    await demo.goto(`${B}/demo`); await demo.waitForSelector(".node");
    const [chooser] = await Promise.all([demo.waitForEvent("filechooser"), demo.click("#b-trace")]);
    await chooser.setFiles(path.join(__dirname, "gql-run.json"));
    await demo.waitForFunction(() => document.getElementById("kind-tag").textContent === "Sequence diagram");
    const open = async (label) => { await demo.locator("svg text", { hasText: label }).first().click({ force: true }); await demo.waitForSelector("#pane-inspect .sqlbox"); return demo.textContent("#pane-inspect .sqlbox"); };
    assert.match(await open("subscribe OnTicks(count: 3)"), /GraphQL message sent.*subscription OnTicks\(\$count: Int!\)[\s\S]*Variables[\s\S]*"count": 3/s);
    assert.match(await open('next OnTicks {"ticks":{"n":0'), /Data[\s\S]*"token": "<hidden>"/);
    assert.match(await open("connection_ack"), /GraphQL message received/, "every message of the connection opens its box");
    const [again] = await Promise.all([demo.waitForEvent("filechooser"), demo.click("#b-trace")]); // and over server-sent events
    await again.setFiles(path.join(__dirname, "gql-sse-run.json"));
    await demo.waitForSelector("svg text >> text=GraphQL over SSE /graphql/: subscribe OnTicks(count: 3)");
    assert.match(await open('next OnTicks {"ticks":{"n":1'), /GraphQL event received.*next OnTicks[\s\S]*Data[\s\S]*"n": 1/s);
    await demo.click("#t-fit"); await demo.waitForTimeout(300); // the whole diagram in view
    assert.match(await open("errors in Broken"), /GraphQL event received[\s\S]*the feed went away/);
    const [third] = await Promise.all([demo.waitForEvent("filechooser"), demo.click("#b-trace")]); // and over multipart HTTP
    await third.setFiles(path.join(__dirname, "gql-multipart-run.json"));
    await demo.waitForSelector("svg text >> text=GraphQL over multipart /graphql: subscribe OnTicks(count: 3)");
    assert.match(await open('next OnTicks {"ticks":{"n":0'), /GraphQL part received.*next OnTicks[\s\S]*Data[\s\S]*"n": 0/s);
    await demo.close();
  });
  step("exporting a PNG downloads a file", async () => {
    await page.click("#t-export"); await page.click('[data-x="image"]');
    await page.waitForFunction(() => !document.getElementById("x-save").disabled, null, { timeout: 15000 });
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#x-save")]);
    assert.match(download.suggestedFilename(), /\.png$/);
    await page.click("#x-close");
  });
  step("a share link is read-only for visitors", async () => {
    await page.goto(`${B}/d/${flowId}`); await page.waitForSelector(".node");
    await page.click("#b-share"); await page.check("#s-on");
    await page.waitForFunction(() => document.getElementById("s-link").value.includes("/s/"));
    shareLink = await page.inputValue("#s-link");
    const visitor = await browser.newContext(); const v = await visitor.newPage(); watch(v);
    await v.goto(shareLink); await v.waitForSelector(".node");
    assert.equal(await v.isHidden("#t-add"), true);
    assert.equal(await v.getAttribute("#doc-title", "readonly"), "");
    assert.match(await v.textContent("#owner"), /Shared by E2E/);
    await visitor.close();
  });
  step("forgotten password: the emailed link sets a new password and logs in", async () => {
    await api("POST", "/api/auth/logout", {});
    await page.goto(B + "/login"); await page.click('a[href="/forgot"]'); await page.waitForURL("**/forgot");
    await page.fill("#email", email); await page.click("button[type=submit]");
    await page.waitForSelector("#msg.ok");
    assert.equal(sent.length, 1);
    const link = sent[0].text.match(/http\S+\/reset\?token=[\w-]+/)[0];
    await page.goto(link); await page.fill("#password", "second password"); await page.click("button[type=submit]");
    await page.waitForURL("**/app");
    await page.waitForSelector(".card");
  });
  step("phone width: no sideways scrolling", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const url of ["/", "/app", `/d/${flowId}`, "/account", "/privacy"]) {
      await page.goto(B + url); await page.waitForTimeout(300);
      const w = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(w <= 390, `${url} is ${w}px wide on a 390px screen`);
    }
  });
  step("local mode: the folder's files are listed, and opening one doesn't change it", async () => {
    await page.setViewportSize({ width: 1366, height: 860 });
    await page.goto(L + "/"); await page.waitForSelector(".files a");
    assert.match(await page.textContent(".files"), /docs\/erd\.mmd/);
    const before = fs.statSync(erd).mtimeMs;
    await page.click(".files a"); await page.waitForSelector(".node");
    assert.equal(await page.locator(".node").count(), 3);
    assert.match(await page.textContent("#info-alert"), /1 comment line inside the diagram/);
    assert.equal(await page.getAttribute("#doc-title", "readonly"), "");
    assert.equal(await page.isHidden("#b-share"), true);
    await page.waitForTimeout(1500); await page.reload(); await page.waitForSelector(".node");
    assert.equal(fs.readFileSync(erd, "utf8"), HAND);
    assert.equal(fs.statSync(erd).mtimeMs, before, "the file was not rewritten");
  });
  step("local mode: an edit is written to the file, keeping the comment at the top", async () => {
    const box = await page.locator('[data-hit^="title:"]').first().boundingBox();
    await page.mouse.move(box.x + 20, box.y + 10); await page.mouse.down();
    await page.mouse.move(box.x + 160, box.y + 60, { steps: 5 }); await page.mouse.up();
    await page.waitForFunction(() => document.getElementById("save-status").textContent === "Saved to file", null, { timeout: 10000 });
    const text = fs.readFileSync(erd, "utf8");
    assert.ok(text.startsWith("%% Team data model. Owner: platform team.\nerDiagram\n"), "top comment kept");
    assert.match(text, /USERS \|\|--o\{ ORDERS : places/);
    assert.match(text, /%% layout: USERS /);
    assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"));
  });
  step("local mode: a change made on disk is not overwritten", async () => {
    await page.waitForTimeout(30);
    fs.writeFileSync(erd, "erDiagram\n  USERS ||--o{ INVOICES : pulled_from_git\n");
    await page.click("#t-add"); await page.keyboard.type("PAYMENTS"); await page.keyboard.press("Enter");
    await page.waitForSelector("#save-alert:not([hidden])");
    assert.match(await page.textContent("#save-alert"), /changed on disk/);
    assert.match(fs.readFileSync(erd, "utf8"), /pulled_from_git/);
    await Promise.all([page.waitForEvent("load"), page.click("#cf-latest")]);
    await page.waitForSelector(".node");
    assert.match(await page.textContent("#world"), /INVOICES/);
  });
  step("local mode: a new diagram creates a file", async () => {
    await page.goto(L + "/"); await page.click("#new-btn");
    await page.fill("#new-name", "design/login-flow"); await page.click('[data-tpl="blank-flow"]');
    await page.waitForURL("**/f/design/login-flow.mmd"); await page.waitForSelector(".node");
    assert.match(fs.readFileSync(path.join(repo, "design/login-flow.mmd"), "utf8"), /^flowchart TD/);
  });
  step("local mode: services get coloured bands, blocks their colours, a band's name focuses it, and the code is coloured", async () => {
    const file = path.join(repo, "flows/checkout.mmd");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, ["sequenceDiagram", "    actor Client", "    box rgba(22,163,74,0.08) orders", "        participant orders", "    end",
      "    box rgba(8,145,178,0.08) payments", "        participant payments", "    end", "    Client->>orders: POST /checkout", "    loop 2 times",
      "        orders->>payments: POST /charge", "        payments-->>orders: reply 200", "    end", "    rect rgba(220,38,38,0.08)",
      "        orders--xClient: failed", "    end", ""].join("\n"));
    await page.goto(L + "/f/flows/checkout.mmd"); await page.waitForSelector(".seq-box");
    assert.equal(await page.locator(".seq-box").count(), 2, "one band per box");
    assert.match(await page.getAttribute(".seq-box", "style"), /--svc:rgb\(22,163,74\)/);
    assert.equal(await page.locator(".seq-rect").count(), 1, "rect is a coloured background, not a frame");
    assert.match(await page.locator(".seq-frame").first().evaluate((e) => e.closest("g").getAttribute("style")), /--blk:rgb\(59,111,224\)/, "a loop is blue");
    await page.click('[data-hit="box:1"]');
    assert.equal(await page.locator(".edge.dim .edge-line").count(), 2, "focused on payments: the messages it isn't in are dimmed");
    await page.click('[data-hit="box:1"]');
    assert.equal(await page.locator(".edge.dim .edge-line").count(), 0);
    await page.click("#tab-code");
    assert.equal(await page.locator("#code-hl .hl-kw", { hasText: "box" }).count(), 2);
    assert.deepEqual((await page.locator("#code-hl .hl-arrow").allTextContents()).filter((t) => t !== ":"), ["->>", "->>", "-->>", "--x"]);
    assert.equal(await page.evaluate(() => document.getElementById("code-hl").textContent === document.getElementById("code").value + "\n"), true, "the colours line up with the text");
    assert.equal(fs.readFileSync(file, "utf8").split("\n")[2], "    box rgba(22,163,74,0.08) orders", "opening it doesn't change the file");
    await page.click("#tab-inspect");
  });
  step("local mode: a diagram inside a Markdown file is edited in place, and <br> labels survive", async () => {
    const md = path.join(repo, "docs/guide.md");
    const GUIDE = "# Guide\n\nIntro paragraph.\n\n## Login\n\n```mermaid\nflowchart TD\n    a[Open app] --> b[Sign in]\n```\n\n## Data model\n\n```mermaid\nflowchart LR\n    u[Two<br/>lines] -->|first<br>second| v[End]\n```\n\nOutro.\n";
    fs.writeFileSync(md, GUIDE);
    await page.goto(L + "/"); await page.waitForSelector(".files a");
    assert.match(await page.textContent(".files"), /guide\.mdData model/, "the heading is shown next to the file name");
    await page.click('.files a[href$="guide.md%232"]'); await page.waitForSelector(".node");
    assert.equal(await page.inputValue("#doc-title"), "docs/guide.md · Data model");
    const texts = await page.$$eval("#world text", (t) => t.map((x) => x.textContent));
    assert.ok(texts.includes("Two") && texts.includes("lines") && texts.includes("first") && texts.includes("second"), `<br> should split lines: ${texts}`);
    assert.ok(!texts.some((t) => /<br/i.test(t)), "no literal <br> on the canvas");
    const box = await page.locator('[data-hit^="node:"]').first().boundingBox();
    await page.mouse.move(box.x + 20, box.y + 10); await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + 90, { steps: 5 }); await page.mouse.up();
    await page.waitForFunction(() => document.getElementById("save-status").textContent === "Saved to file", null, { timeout: 10000 });
    const text = fs.readFileSync(md, "utf8"), [head, rest] = GUIDE.split("```mermaid\nflowchart LR");
    assert.ok(text.startsWith(head + "```mermaid\nflowchart LR\n"), "everything above the block is unchanged");
    assert.ok(text.endsWith("```\n\nOutro.\n"), "everything below the block is unchanged");
    assert.match(text, /u\["Two<br\/>lines"\]/, "the <br/> is written back as it was");
    assert.match(text, /\|first<br>second\|/);
    assert.match(text, /%% layout: u /, "the layout is saved inside the block");
    assert.equal(rest.length > 0, true);
  });
  step("local mode: the Markdown viewer shows the document with live diagrams, and scripts in it don't run", async () => {
    const md = path.join(repo, "docs/viewer.md");
    fs.writeFileSync(md, "# Viewer test\n\nSee [the guide](guide.md) and [the flow](flow.mmd).\n\n<script>window.HACKED = 1</script><img src=x onerror=\"window.HACKED = 2\">\n\n## Flow\n\n```mermaid\nflowchart TD\n    a[One] --> b[Two]\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |\n");
    await page.goto(L + "/"); await page.waitForSelector(".doc-row");
    await Promise.all([page.waitForURL("**/m/docs/viewer.md"), page.click('.doc-row a[href="/m/docs/viewer.md"]')]);
    await page.waitForSelector(".md-diagram iframe");
    assert.equal(await page.textContent("#doc h1"), "Viewer test");
    assert.equal(await page.locator("#doc table").count(), 1);
    assert.equal(await page.getAttribute('#doc a[href^="/m/"]', "href"), "/m/docs/guide.md", "links to other Markdown files open in the viewer");
    assert.equal(await page.getAttribute('#doc p a[href*=".mmd"]', "href"), "/f/docs/flow.mmd", "and those to diagrams in the editor");
    const frame = page.frameLocator(".md-diagram iframe");
    await frame.locator("#world .node").first().waitFor();
    assert.equal(await frame.locator("#world .node").count(), 2);
    assert.equal(await frame.locator("#t-add").isHidden(), true, "the embedded diagram is read-only");
    assert.equal(await page.evaluate(() => window.HACKED), undefined, "script in the Markdown was not run");
    await Promise.all([page.waitForURL("**/f/docs/viewer.md%231"), page.click(".md-dbar a")]);
    await page.waitForSelector(".node");
    assert.equal(await page.isVisible("#t-add"), true, "Edit opens the full editor");
  });
  step("Tidy options rearrange at once, can be undone, and are remembered", async () => {
    await page.click("#t-tidy-opt"); await page.waitForSelector("#tidy-menu:not([hidden])");
    await page.click('#tidy-menu [data-opt="style"] [data-v="grid"]'); await page.waitForTimeout(300);
    assert.equal(await page.getAttribute('#tidy-menu [data-v="grid"]', "aria-pressed"), "true");
    assert.equal(await page.isEnabled("#t-undo"), true);
    await page.click('#tidy-menu [data-opt="style"] [data-v="organic"]'); await page.waitForTimeout(300);
    assert.equal(await page.isDisabled('#tidy-menu [data-opt="dir"] [data-v="LR"]'), true, "organic has no direction");
    await page.keyboard.press("Escape"); assert.equal(await page.isHidden("#tidy-menu"), true);
    await page.reload(); await page.waitForSelector(".node");
    assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("untangle-tidy"))).style, "organic");
    await page.evaluate(() => localStorage.removeItem("untangle-tidy"));
  });
  step("local mode: a recorded Python run steps through like a debugger, showing the code from the file", async () => {
    fs.mkdirSync(path.join(repo, "examples/codeflow"), { recursive: true });
    fs.copyFileSync(path.join(root, "examples/codeflow/shop.py"), path.join(repo, "examples/codeflow/shop.py"));
    const flow = path.join(repo, "docs/shop-flow.mmd");
    fs.copyFileSync(path.join(root, "examples/codeflow/shop-flow.mmd"), flow);
    await page.goto(L + "/f/docs/shop-flow.mmd"); await page.waitForSelector(".node");
    assert.equal(await page.isHidden("#info-alert"), true, "Untangle's own code lines don't trigger the 'comments will be dropped' warning");
    await page.click("#t-walk");
    for (let i = 0; i < 17; i++) await page.keyboard.press("ArrowRight");
    assert.equal(await page.textContent(".walk-now"), "reserve(name='biscuits', qty=1)");
    await page.waitForFunction(() => document.querySelectorAll(".codebox .cl").length > 1, null, { timeout: 5000 });
    assert.equal(await page.textContent(".codebox .cl.cur"), "64                self.inventory.reserve(name, qty)", "the current line, with the lines around it from the file");
    assert.equal(await page.locator(".codebox .cl").count(), 9);
    await page.click("#pane-inspect .code-open"); // the whole file, at that line
    await page.waitForSelector("#fv-code .cl.cur");
    assert.equal(await page.textContent("#fv-code .cl.cur"), "64                self.inventory.reserve(name, qty)");
    assert.match(await page.getAttribute("#fv-ext", "href"), /^vscode:\/\/file\/.+shop\.py:64$/);
    await page.keyboard.press("Escape");
    assert.equal(await page.isHidden("#file-view"), true);
    await page.click("#t-walk");
    await page.click("#t-add"); // any edit saves; the code lines must survive it
    await page.waitForFunction(() => document.getElementById("save-status").textContent === "Saved to file", null, { timeout: 10000 });
    assert.equal((fs.readFileSync(flow, "utf8").match(/^%% code:/gm) || []).length, 35);
  });
  step("local mode: the Recorded page lists requests and methods, and opens one call's flow in the editor", async () => {
    const runs = path.join(repo, "untangled-runs"), now = Date.now();
    fs.mkdirSync(runs, { recursive: true });
    for (const svc of ["orders", "payments"]) { fs.mkdirSync(path.join(repo, svc), { recursive: true }); fs.writeFileSync(path.join(repo, svc, "app.py"), Array.from({ length: 40 }, (_, i) => `# line ${i + 1}`).join("\n")); }
    const rec = (service, span, parentSpan, request, calls, hops, startedAt) => ({ format: "untangle-code-trace", version: 2, language: "python", service, root: path.join(repo, service),
      command: ["app.py"], trace: "c".repeat(32), span, parentSpan, request, startedAt, duration: 30, hops, calls });
    const call = (id, parent, name, cls, o = {}) => ({ id, parent, module: "app", cls, name, qualname: cls ? `${cls}.${name}` : name, file: "app.py", line: id * 10, args: [], start: id, end: id + 2, ...o });
    fs.writeFileSync(path.join(runs, "c-orders.json"), JSON.stringify(rec("orders", "o1", null, { method: "POST", path: "/checkout" },
      [call(1, null, "checkout", null), call(2, 1, "charge", "PaymentsClient", { args: [["amount", "240"]], returns: "'paid'" })],
      [{ span: "h1", method: "POST", host: "payments:80", path: "/charge", caller: 2, at: 3, end: 9, status: 200 },
        { kind: "sql", db: "orders (postgresql)", statement: "INSERT INTO orders (total) VALUES (%(total)s)", params: "{'total': 240}", rows: 1, caller: 1, at: 1.5, end: 2, callFile: "app.py", callLine: 11 }], now - 5000)));
    fs.writeFileSync(path.join(runs, "c-payments.json"), JSON.stringify(rec("payments", "p1", "h1", { method: "POST", path: "/charge" }, [call(1, null, "charge", "Charges", { returns: "'paid'" })], [], now - 4990)));
    await page.goto(L + "/"); await page.waitForSelector("#runs-link:not([hidden])");
    await Promise.all([page.waitForURL("**/runs"), page.click("#runs-link")]);
    await page.waitForSelector("#list button.row");
    assert.match(await page.textContent("#list"), /POST \/checkout\s*orders → payments/);
    await page.fill("#search", "nothing like this"); assert.match(await page.textContent("#list"), /Nothing matches/);
    await page.fill("#search", "");
    await page.click("#tab-methods"); await page.waitForSelector("[data-key]");
    assert.equal(await page.locator("[data-key]").count(), 3);
    await page.click("text=PaymentsClient.charge"); await page.waitForSelector("li.sub");
    assert.match(await page.textContent("li.sub"), /charge\(amount=240\)\s*returned 'paid' · in POST \/checkout/);
    await Promise.all([page.waitForURL(/\/f\/untangled-diagrams\//), page.click("li.sub button")]);
    await page.waitForSelector(".node");
    const text = await page.textContent("#world");
    assert.match(text, /orders: PaymentsClient/); assert.match(text, /payments: Charges/);
    await page.goto(L + "/"); await page.waitForSelector("#files li");
    assert.doesNotMatch(await page.textContent("#files"), /untangled-runs|untangled-diagrams/, "recordings and drawn requests don't clutter the file list");
  });
  step("local mode: Debug opens a recorded request in the debugger and steps through it across services", async () => {
    await page.goto(L + "/runs"); await page.waitForSelector("#list a.dbg-link");
    await Promise.all([page.waitForURL(/\/debug\?trace=c{32}/), page.click("#list a.dbg-link")]);
    await page.waitForSelector("#bar:not([hidden])");
    assert.match(await page.textContent("#msg"), /calls only/);
    assert.equal(await page.textContent("#pos"), "step 1 of 4");
    assert.match(await page.textContent("#now"), /^checkout\(\)/);
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.textContent("#pos"), "step 2 of 4");
    assert.match(await page.textContent("#now"), /PaymentsClient\.charge\(amount=240\)/);
    assert.match(await page.textContent("#vars"), /amount\s*240/);
    assert.match(await page.textContent("#stack"), /PaymentsClient\.charge[\s\S]*checkout/);
    assert.match(await page.textContent("#sql"), /SQL INSERT INTO orders \(total\)[\s\S]*1 row · 0\.5 ms · app\.py:11/);
    assert.match(await page.textContent("#sql"), /POST payments[^\s]*\/charge → 200/, "HTTP calls are listed too");
    await page.click("#sql button:has-text('SQL')"); // to the line that ran it
    assert.equal(await page.textContent("#pos"), "step 1 of 4");
    assert.match(await page.textContent("#hops"), /orders \(postgresql\) · 1 row[\s\S]*INSERT INTO orders \(total\)\s+VALUES[\s\S]*Parameters: \{'total': 240\}/);
    await page.keyboard.press("ArrowRight");
    await page.waitForSelector("#hops-panel:not([hidden])");
    await page.click("#hops button:has-text('payments')");
    await page.waitForFunction(() => /payments/.test(document.getElementById("crumbs").textContent));
    assert.match(await page.textContent("#now"), /Charges\.charge/);
    await page.keyboard.press("ArrowUp"); // step out of payments: back in orders, past the line that called it
    await page.waitForSelector("#crumbs[hidden]", { state: "attached" });
    assert.match(await page.textContent("#recs .chip.on"), /^orders/);
    assert.match(await page.textContent("#now"), /^checkout\(\)/);
    await page.keyboard.press("End");
    assert.equal(await page.textContent("#pos"), "step 4 of 4");
  });
  step("local mode: the debugger's Trace view lists every call with what it returned, and opens one in the Panel", async () => {
    await page.goto(L + `/debug?trace=${"c".repeat(32)}&view=trace`); await page.waitForSelector("#tree .tr-row");
    assert.equal(await page.isHidden("#bar"), true, "the stepping toolbar belongs to the Panel view");
    assert.equal(await page.getAttribute("#v-trace", "aria-pressed"), "true");
    const rows = await page.$$eval("#tree .tr-row", (els) => els.map((e) => [e.getAttribute("aria-level"), e.querySelector(".tr-label").textContent, e.querySelector(".tr-ret").textContent]));
    assert.deepEqual(rows, [
      ["1", "orders · POST /checkout", ""],
      ["2", "checkout()", ""],
      ["3", "SQL INSERT INTO orders (total) VALUES (%(total)s)", "1 row"],
      ["3", "PaymentsClient.charge(amount=240)", "→ 'paid'"],
      ["4", "POST payments:80/charge → 200", ""],
      ["5", "payments · POST /charge", ""],
      ["6", "Charges.charge()", "→ 'paid'"],
    ], "nested as they ran, across both services, each call with what it returned");
    await page.fill("#tr-find", "Charges"); // the rows that match, and the rows above them
    assert.equal(await page.locator("#tree .tr-row").count(), 6);
    await page.fill("#tr-find", "");
    await page.click("#tree .tr-row:has-text('PaymentsClient') .tr-caret"); // folds the HTTP call and payments under it
    assert.equal(await page.locator("#tree .tr-row").count(), 4);
    await page.click("#tree .tr-row:has-text('PaymentsClient') .tr-label"); // its details
    assert.match(await page.textContent(".tr-detail"), /Called with\s*amount = 240[\s\S]*Returned\s*'paid'/);
    await page.click(".tr-detail button:has-text('Step through from here')");
    await page.waitForSelector("#bar:not([hidden])");
    assert.doesNotMatch(page.url(), /view=trace/);
    assert.equal(await page.textContent("#pos"), "step 2 of 4");
    assert.match(await page.textContent("#now"), /^PaymentsClient\.charge\(amount=240\)/);
    await page.keyboard.press("t"); // T switches views
    await page.waitForSelector("#trace:not([hidden])");
    assert.equal(await page.getAttribute("#tree .tr-row.here", "data-k"), "0:c2", "the Panel's place is marked in the trace");
    await page.keyboard.press("t");
    await page.waitForSelector("#trace[hidden]", { state: "attached" });
  });
  step("local mode: the debugger focuses on the running function and says what the calls on the line before returned", async () => {
    fs.mkdirSync(path.join(repo, "shop"), { recursive: true });
    fs.writeFileSync(path.join(repo, "shop/app.py"), ["class Cart:", "    def __init__(self, items):", "        self.items = items", "", "    def total(self):", "        t = 0",
      "        for price in self.items:", "            t += price", "        return t", "", "", "def checkout(items):", "    cart = Cart(items)", "    total = cart.total()", "    return {\"total\": total}", ""].join("\n"));
    const c = (id, parent, name, cls, line, o) => ({ id, parent, module: "app", cls, name, qualname: cls ? `${cls}.${name}` : name, file: "app.py", line, args: [], start: id, end: id + 1, ...o });
    fs.writeFileSync(path.join(repo, "shop/run.json"), JSON.stringify({ format: "untangle-code-trace", version: 2, language: "python", service: "shop", root: path.join(repo, "shop"),
      command: ["app.py"], trace: "d".repeat(32), span: "s1", parentSpan: null, request: null, startedAt: Date.now(), duration: 5, hops: [], stepsTruncated: false, sources: {},
      calls: [c(1, null, "checkout", null, 12, { args: [["items", "[2, 3]"]], returns: "{'total': 5}" }), c(2, 1, "__init__", "Cart", 2, { args: [["items", "[2, 3]"]], returns: "None", callFile: "app.py", callLine: 13 }),
        c(3, 1, "total", "Cart", 5, { returns: "5", callFile: "app.py", callLine: 14 })],
      steps: [{ c: 1, l: 13, v: { items: "[2, 3]" } }, { c: 2, l: 3, v: { self: "<Cart>", items: "[2, 3]" } }, { c: 2, l: 3, v: { "self.items": "[2, 3]" }, r: "None" }, { c: 1, l: 14, v: { cart: "<Cart>" } },
        { c: 3, l: 6, v: { self: "<Cart>" } }, { c: 3, l: 7, v: { t: "0" } }, { c: 3, l: 8, v: { price: "2" } }, { c: 3, l: 7, v: { t: "2" } }, { c: 3, l: 8, v: { price: "3" } }, { c: 3, l: 7, v: { t: "5" } },
        { c: 3, l: 9, r: "5" }, { c: 1, l: 15, v: { total: "5" } }, { c: 1, l: 15, r: "{'total': 5}" }] }));
    await page.goto(L + "/debug?file=shop/run.json&view=panel"); await page.waitForSelector("#src .ln.now");
    const shown = () => page.$$eval("#src .ln:not(.out)", (els) => els.map((e) => +e.dataset.l));
    assert.equal(await page.isChecked("#focus"), true);
    assert.deepEqual(await shown(), [12, 13, 14, 15], "only the function that's running");
    assert.equal(await page.textContent("#src .fold.top"), "⋯ 11 lines above · show the whole file");
    await page.keyboard.press("ArrowDown"); // step over line 13
    assert.match(await page.textContent("#now .returned"), /Line 13 called\s*Cart\.__init__\(items=\[2, 3\]\) → None/);
    await page.keyboard.press("ArrowDown");
    assert.match(await page.textContent("#now .returned"), /Line 14 called\s*Cart\.total\(\) → 5/);
    await page.keyboard.press("Home"); await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowRight"); // into Cart.total
    await page.waitForFunction(() => document.querySelector("#src .ln.now")?.dataset.l === "6");
    assert.deepEqual(await shown(), [5, 6, 7, 8, 9]);
    assert.match(await page.textContent("#src .fold.top"), /4 lines above · in class Cart/);
    await page.click("#src .fold.bot"); // the whole file
    assert.equal(await page.isChecked("#focus"), false);
    assert.equal((await shown()).length, 16);
    await page.keyboard.press("f"); // F focuses again
    assert.deepEqual(await shown(), [5, 6, 7, 8, 9]);
  });
  step("local mode: code recorded in a container is found in the folder, else the recording's own copy is shown, folded the same", async () => {
    const app = fs.readFileSync(path.join(repo, "shop/app.py"), "utf8"), lines = app.split("\n");
    for (const [dir, text] of [["deploy/rules/src/rules_service", app], ["other/src/rules_service", app.replace("t += price", "t -= price")]]) {
      fs.mkdirSync(path.join(repo, dir), { recursive: true }); fs.writeFileSync(path.join(repo, dir, "api.py"), text);
    }
    fs.mkdirSync(path.join(repo, "recs"), { recursive: true });
    const keep = (...ns) => Object.fromEntries(ns.map((n) => [n, lines[n - 1]]));
    const rec = (name, root, file, sources) => fs.writeFileSync(path.join(repo, "recs", name), JSON.stringify({ format: "untangle-code-trace", version: 2, language: "python",
      service: "rules", root, command: ["app.py"], trace: "e".repeat(32), span: "s9", parentSpan: null, request: null, startedAt: Date.now(), duration: 2, hops: [], stepsTruncated: false,
      sources: { [file]: sources }, calls: [{ id: 1, parent: null, module: "api", name: "checkout", qualname: "checkout", file, line: 12, args: [], start: 0, end: 1 }],
      steps: [{ c: 1, l: 13, v: { items: "[2]" } }, { c: 1, l: 14 }] }));
    const shown = () => page.$$eval("#src .ln:not(.out)", (els) => els.map((e) => +e.dataset.l));
    const skips = () => page.$$eval("#src .skip:not(.out)", (els) => els.map((e) => e.textContent));
    // /app in a container, not mounted: the same file further down the folder (not the copy that differs)
    rec("found.json", "/app", "src/rules_service/api.py", { ...keep(7, 8, 12, 13, 14) });
    await page.goto(L + "/debug?file=recs/found.json&view=panel"); await page.waitForSelector("#src .ln.now");
    assert.equal(await page.textContent("#file"), "src/rules_service/api.py");
    assert.deepEqual(await shown(), [12, 13, 14, 15]);
    assert.equal(await page.textContent("#src .fold.top"), "⋯ 11 lines above · show the whole file");
    // not in the folder: each function as recorded, focused the same, the lines it doesn't have one row each
    rec("gone.json", "/srv/x", "src/gone/api.py", keep(2, 3, 5, 6, 7, 8, 9, 12, 13, 14, 15));
    await page.goto(L + "/debug?file=recs/gone.json&view=panel"); await page.waitForSelector("#src .ln.now");
    assert.equal(await page.textContent("#file"), "src/gone/api.py (as recorded: the file isn't in this folder)");
    assert.deepEqual(await shown(), [12, 13, 14, 15]);
    assert.deepEqual(await skips(), []);
    assert.equal(await page.textContent("#src .fold.top"), "⋯ 7 lines above · show all that was recorded");
    assert.equal(await page.isHidden("#src .fold.bot"), true);
    await page.keyboard.press("f");
    assert.deepEqual(await shown(), [2, 3, 5, 6, 7, 8, 9, 12, 13, 14, 15]);
    assert.deepEqual(await skips(), ["⋯ line 1 not in the recording", "⋯ line 4 not in the recording", "⋯ lines 10–11 not in the recording"]);
    await page.keyboard.press("f");
    // the file here has changed since: the recording's copy, not lines out of place
    rec("changed.json", path.join(repo, "shop"), "app.py", { ...keep(12, 13, 14, 15), 13: "    cart = Cart(items, coupon)" });
    await page.goto(L + "/debug?file=recs/changed.json&view=panel"); await page.waitForSelector("#src .ln.now");
    assert.equal(await page.textContent("#file"), "app.py (as recorded: the file here has changed since)");
    assert.equal(await page.textContent('#src .ln[data-l="13"] code'), "    cart = Cart(items, coupon)");
    assert.deepEqual(await page.$$eval("#src .skip", (els) => els.map((e) => e.textContent)), ["⋯ lines 1–11 not in the recording"]);
  });
  step("no script errors and no requests to other sites", async () => {
    assert.deepEqual(errors, [], `script errors: ${JSON.stringify(errors)}`);
    assert.deepEqual([...new Set(foreign)], [], `requests to other sites: ${JSON.stringify([...new Set(foreign)])}`);
  });

  let failed = 0;
  for (const [name, fn] of steps) {
    const t0 = Date.now();
    try { await fn(); console.log(`ok   ${name} (${Date.now() - t0} ms)`); }
    catch (e) { failed++; console.log(`FAIL ${name}\n     ${(process.env.E2E_VERBOSE ? String(e.stack) : String(e.message).split("\n")[0])}`); }
  }
  await browser.close(); server.close(); localServer.close(); fs.rmSync(repo, { recursive: true, force: true });
  console.log(failed ? `\n${failed} of ${steps.length} steps failed` : `\nAll ${steps.length} steps passed`);
  process.exit(failed ? 1 : 0);
})();
