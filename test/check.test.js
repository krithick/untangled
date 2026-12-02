/* Tests of `untangled check` (server/check.js), including a real temporary Git repository. Run with: npm test */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { globToRegExp, applySql, applyPrisma, erTables, compareSchema, check, runCheck } from "../server/check.js";

const cols = (t) => [...t.cols.values()].sort();

test("globs match the way people expect", () => {
  assert.ok(globToRegExp("src/**").test("src/a/b.js"));
  assert.ok(globToRegExp("src/**/*.js").test("src/x.js"), "**/ can match no folder");
  assert.ok(globToRegExp("db/*.sql").test("db/001.sql"));
  assert.ok(!globToRegExp("db/*.sql").test("db/old/001.sql"), "* stays inside one folder");
  assert.ok(globToRegExp("./api/openapi.yaml").test("api/openapi.yaml"));
});

test("SQL: create, alter and drop are applied in order; constraints aren't columns", () => {
  const t = applySql(`
    CREATE TABLE IF NOT EXISTS public."customers" (id uuid PRIMARY KEY, email text NOT NULL, created_at timestamptz DEFAULT now(),
      CONSTRAINT email_unique UNIQUE (email));
    CREATE TABLE orders (id uuid, customer_id uuid REFERENCES customers(id), total numeric(10, 2), PRIMARY KEY (id));
    -- CREATE TABLE commented_out (x int);
    ALTER TABLE orders ADD COLUMN status text, ADD CONSTRAINT x CHECK (total > 0);
    ALTER TABLE orders RENAME COLUMN total TO amount;
    ALTER TABLE customers DROP COLUMN created_at;
    CREATE TABLE tmp (x int); DROP TABLE IF EXISTS tmp;
    ALTER TABLE orders RENAME TO purchases;`);
  assert.deepEqual([...t.values()].map((x) => x.name).sort(), ["customers", "purchases"]);
  assert.deepEqual(cols(t.get("customer")), ["email", "id"]);
  assert.deepEqual(cols(t.get("purchase")), ["amount", "customer_id", "id", "status"]);
});

test("Prisma: relation fields aren't columns, and @map / @@map rename", () => {
  const t = applyPrisma(`
model User {
  id     String  @id
  email  String  @unique // login
  posts  Post[]
  @@map("users")
}
model Post {
  id       Int    @id
  authorId String @map("author_id")
  author   User   @relation(fields: [authorId], references: [id])
}`);
  assert.deepEqual(cols(t.get("user")), ["email", "id"]);
  assert.equal(t.get("user").name, "users");
  assert.deepEqual(cols(t.get("post")), ["author_id", "id"]);
});

test("ER diagram vs schema: every difference is named, plural and case don't matter", () => {
  const er = erTables(`erDiagram
    CUSTOMER ||--o{ ORDER : places
    CUSTOMER {
        uuid id PK
        text email
        text phone
    }
    ORDER_ARCHIVE {
        uuid id PK
    }`);
  const schema = applySql("CREATE TABLE customers (id uuid, email text, created_at timestamptz); CREATE TABLE orders (id uuid); CREATE TABLE refunds (id uuid); CREATE TABLE schema_migrations (v int);");
  const msgs = compareSchema(er, schema, { source: "db.sql" }).map((i) => i.message).sort();
  assert.deepEqual(msgs, [
    "CUSTOMER.phone is in this diagram but not in db.sql.",
    "Column customers.created_at is in db.sql but missing from CUSTOMER.",
    "ORDER_ARCHIVE is in this diagram but there's no such table in db.sql.",
    "Table refunds is in db.sql but not in this diagram.",
  ], "ORDER (no columns shown) matches orders and isn't compared column by column; schema_migrations is ignored");
});

/* A small repository: main has a schema, an ER diagram and a watched flowchart; a feature branch changes things. */
function repo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "untangle-check-")));
  const g = (...a) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...a], { cwd: root, stdio: "ignore" });
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); };
  w("db/001_init.sql", "CREATE TABLE customers (id uuid, email text);\nCREATE TABLE orders (id uuid, customer_id uuid);\n");
  w("docs/erd.mmd", "%% schema: db/*.sql\nerDiagram\n  CUSTOMER ||--o{ ORDER : places\n  CUSTOMER {\n    uuid id\n    text email\n  }\n");
  w("src/pay/charge.js", "export const charge = () => 1;\n");
  w("README.md", "# Project\n\n```mermaid\n%% watches: src/pay/**\nflowchart TD\n  a --> b\n```\n\nSome text.\n");
  g("init", "-q", "-b", "main"); g("add", "-A"); g("commit", "-q", "-m", "init"); g("checkout", "-q", "-b", "feature");
  return { root, g, w };
}

test("check: an up-to-date repository passes", () => {
  const { root } = repo();
  const r = check(root);
  assert.equal(r.diagrams, 2);
  assert.deepEqual(r.problems, []);
});

test("check: a schema change the ER diagram doesn't show is reported on the right line", () => {
  const { root, w } = repo();
  w("db/002_refunds.sql", "CREATE TABLE refunds (id uuid);\nALTER TABLE customers ADD COLUMN phone text;\n");
  const r = check(root);
  assert.deepEqual(r.problems.map((p) => [p.file, p.line, p.message]), [
    ["docs/erd.mmd", 1, "Table refunds is in db/*.sql but not in this diagram."],
    ["docs/erd.mmd", 4, "Column customers.phone is in db/*.sql but missing from CUSTOMER."],
  ]);
});

test("check: watched files changed but the diagram didn't; other text in the same Markdown file doesn't count", () => {
  const { root, w } = repo();
  w("src/pay/charge.js", "export const charge = () => 2;\n");
  w("README.md", fs.readFileSync(path.join(root, "README.md"), "utf8").replace("Some text.", "Some edited text."));
  let r = check(root);
  assert.equal(r.problems.length, 1);
  assert.equal(r.problems[0].file, "README.md");
  assert.equal(r.problems[0].line, 4, "points at the %% watches line inside the block");
  assert.match(r.problems[0].message, /src\/pay\/charge\.js changed, but this diagram didn't/);
  w("README.md", fs.readFileSync(path.join(root, "README.md"), "utf8").replace("a --> b", "a --> b --> c"));
  r = check(root);
  assert.deepEqual(r.problems, [], "updating the diagram clears it");
});

test("check: broken diagrams, and the command's exit code and GitHub annotations", () => {
  const { root, w } = repo();
  w("docs/typo.mmd", "flowhcart TD\n  a --> b\n");
  w("docs/empty.md", "```mermaid\n```\n");
  const out = [];
  const code = runCheck([root, "--format", "github"], { log: (s) => out.push(s) });
  assert.equal(code, 1);
  assert.ok(out.includes('::error file=docs/typo.mmd,line=1,title=Broken diagram::"flowhcart" isn\'t a Mermaid diagram type, so this won\'t render.'), out.join("\n"));
  assert.ok(out.some((l) => l.startsWith("::error file=docs/empty.md,line=2,") && l.endsWith("This diagram is empty.")));
  assert.equal(runCheck([root, "--warn-only"], { log: () => {} }), 0);
});
