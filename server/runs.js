/* `untangled runs`: joins the per-request recordings in a folder (written by `untangled run --requests`, from one
   service or several) into one sequence diagram per API hit. The joining itself is stitchRecordings in
   public/js/trace.js; this file only reads and writes the folder. No dependencies beyond Node itself. */
import fs from "node:fs";
import path from "node:path";
import { stitchRecordings } from "../public/js/trace.js";

const GENERATED = /^%% Recorded by Untangle across /; // first line of a diagram this command wrote

/** Reads every recording in dir, writes one .mmd per trace into out (default: dir), and returns lines to print.
    Diagrams it wrote earlier are replaced, so the folder always matches the recordings in it. */
export function writeStitched(dir, out) {
  out = out || dir;
  if (!fs.existsSync(dir)) throw new Error(`${dir} doesn't exist yet. Record a service first: untangled run --requests app.py`);
  const docs = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try { const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); if (d && d.format === "untangle-code-trace" && d.trace) docs.push(d); }
    catch { /* half-written or not a recording: skip */ }
  }
  if (!docs.length) return [`No recordings in ${dir} yet.`];
  const all = stitchRecordings(docs);
  const results = all.filter((r) => r.stats.calls > 0); // API hits that ran none of your code (a health check, /docs)
  if (!results.length) return [`${all.length} API hit${all.length === 1 ? "" : "s"} recorded, but none ran your own code.`];
  fs.mkdirSync(out, { recursive: true });
  for (const f of fs.readdirSync(out)) {
    if (!f.endsWith(".mmd")) continue;
    const full = path.join(out, f);
    try { if (GENERATED.test(fs.readFileSync(full, "utf8").split("\n", 1)[0])) fs.unlinkSync(full); } catch { /* keep it */ }
  }
  const lines = [];
  for (const r of results) {
    const file = path.join(out, `${r.name}.mmd`);
    fs.writeFileSync(file, r.source);
    lines.push(`${file}: ${r.stats.calls} calls in ${r.stats.services} service${r.stats.services === 1 ? "" : "s"}${r.stats.errors ? `, ${r.stats.errors} failed` : ""}`);
  }
  if (all.length > results.length) lines.push(`Skipped ${all.length - results.length} that ran none of your code.`);
  lines.push(`${results.length} API hit${results.length === 1 ? "" : "s"}. Step through one with: untangled ${path.join(out, `${results[0].name}.mmd`)}`);
  return lines;
}
