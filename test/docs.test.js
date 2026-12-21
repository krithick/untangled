/* docs/CODE-TOUR.md points at functions by name. These tests keep it true as the code changes. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const docs = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs");
const tour = fs.readFileSync(path.join(docs, "CODE-TOUR.md"), "utf8").replace(/\r\n/g, "\n"); // Git on Windows checks it out with CRLF

test("every function the code tour points at is still defined in the file it names", () => {
  const links = [...tour.matchAll(/\[`([\w$]+)`\]\(([^)#]+)\)/g)].map((m) => [m[1], m[2]]);
  assert.ok(links.length > 30, "the links are found");
  const gone = links.filter(([name, file]) => {
    const src = fs.readFileSync(path.join(docs, file), "utf8"), n = name.replace(/\$/g, "\\$");
    return !new RegExp(`\\b(?:def|class|function\\*?|const|let|var)\\s+${n}\\b`).test(src);
  });
  assert.deepEqual(gone, [], "renamed or removed: point the tour at what does that job now");
});

test("the files and guides the code tour links to exist", () => {
  for (const [, file] of tour.matchAll(/\]\(([^)#:]+)\)/g)) assert.ok(fs.existsSync(path.join(docs, file)), file);
});

test("the code tour's small tracer runs and prints what the tour says", (t) => {
  const code = /```python\n([\s\S]*?)```/.exec(tour)[1];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "untangle-tour-")), "tiny.py");
  fs.writeFileSync(file, code);
  const python = [process.env.UNTANGLE_TEST_PYTHON, "python3", "python"].find((p) => p && spawnSync(p, ["--version"]).status === 0);
  if (!python) return t.skip("no Python here");
  const out = spawnSync(python, [file], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^call price \{'item': 'tea', 'qty': 2\}\r?$/m);
  assert.match(out.stdout, /^ {2}line \d+ \{'item': 'tea', 'qty': 2, 'total': 900\}\r?$/m);
  assert.match(out.stdout, /^return price -> 900\r?$/m);
});
