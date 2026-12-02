#!/usr/bin/env node
/* The `untangled` command (local mode). It only parses arguments, picks the folder and a free port,
   and starts server/local.js. See "Use it on a Git repository" in the README. */
/* Untangle local mode: edit the Mermaid files of a folder in your browser.
     untangled                 open the diagrams of the current folder
     untangled docs/erd.mmd    open (or create) one file
     untangled README.md       read a Markdown file, its diagrams live and editable
     untangled path/to/repo    open the diagrams of another folder            */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const major = Number(process.versions.node.split(".")[0]);
if (major < 20) { console.error(`Untangle needs Node.js 20 or newer. You have ${process.versions.node}.`); process.exit(1); }

const args = process.argv.slice(2);
/* Subcommands that don't start the editor. They load nothing from node_modules, so CI can run them without npm install. */
if (args[0] === "trace") {
  // untangled trace <trace.json> [-o out.mmd] [--trace <id>]: a recorded trace → a sequence diagram file
  const rest = args.slice(1), take = (n) => { const i = rest.indexOf(n); if (i < 0) return null; const v = rest[i + 1]; rest.splice(i, 2); return v; };
  const out = take("-o") || take("--out"), traceId = take("--trace");
  const input = rest[0];
  if (!input || input === "--help" || input === "-h") {
    console.log(`untangled trace <trace.json> [-o diagram.mmd] [--trace <id>]

Turns a recorded trace (OpenTelemetry JSON, Jaeger JSON or Zipkin JSON) into a Mermaid sequence diagram:
services and the databases, queues and APIs they call, every call in order with its reply and timing.
Then open it with: untangled diagram.mmd`);
    process.exit(input ? 0 : 1);
  }
  const fs2 = await import("node:fs"), path2 = await import("node:path");
  const { traceToMermaid } = await import("../public/js/trace.js");
  try {
    const { source, stats } = traceToMermaid(fs2.readFileSync(input, "utf8"), { traceId, file: path2.basename(input) });
    const dest = out || input.replace(/\.json$/i, "") + ".mmd";
    fs2.writeFileSync(dest, source);
    console.log(`Wrote ${dest}: ${stats.calls} calls between ${stats.participants} participants${stats.errors ? `, ${stats.errors} failed` : ""}${stats.traces > 1 ? ` (trace ${stats.traceId}, the largest of ${stats.traces})` : ""}.`);
    console.log(`Open it with: untangled ${dest}`);
    process.exit(0);
  } catch (e) { console.error(e.code === "ENOENT" ? `${input} doesn't exist.` : e.message); process.exit(1); }
}
if (args[0] === "check") {
  const { runCheck } = await import("../server/check.js");
  process.exit(runCheck(args.slice(1)));
}
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
const option = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
if (flag("--help") || flag("-h")) {
  console.log(`Untangle: edit Mermaid diagrams by dragging, and save them back to your files.

Usage:
  untangled [file.mmd | file.md | folder] [--port 4747] [--no-open]
  untangled check [folder]      find diagrams that are broken or out of date (see: untangled check --help)
  untangled trace <trace.json>  turn a recorded trace into a sequence diagram (see: untangled trace --help)

Examples:
  untangled                   every .mmd file, and every Markdown file with a
                              \`\`\`mermaid block, in this folder and below
  untangled docs/erd.mmd      open one diagram (it is created if it doesn't exist)
  untangled README.md         read a Markdown file with its diagrams live, and edit them

Changes are written straight to the files. In a Markdown file only the
diagram's own block is rewritten; the rest of the file is left as it is. Layout is kept in %% comments that
Mermaid ignores, so the files still render on GitHub, GitLab and elsewhere.
Commit them with Git as usual.`);
  process.exit(0);
}
const noOpen = flag("--no-open");
const wantPort = Number(option("--port")) || 4747;
const target = path.resolve(args[0] || ".");
const isDiagram = /\.(mmd|mermaid)$/i.test(target);
const isMarkdown = /\.(md|markdown)$/i.test(target);

let root, openPath = "/";
if (fs.existsSync(target) && fs.statSync(target).isDirectory()) root = target;
else if (isDiagram) {
  const cwd = process.cwd();
  root = target.startsWith(cwd + path.sep) ? cwd : path.dirname(target);
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "flowchart TD\n    a([Start]) --> b[First step]\n");
    console.log(`Created ${path.relative(cwd, target) || target}`);
  }
  openPath = "/f/" + path.relative(root, target).split(path.sep).map(encodeURIComponent).join("/");
} else if (isMarkdown) {
  if (!fs.existsSync(target)) { console.error(`${args[0]} doesn't exist.`); process.exit(1); }
  const { findMermaidBlocks } = await import("../server/markdown.js");
  const blocks = findMermaidBlocks(fs.readFileSync(target, "utf8"));
  if (!blocks.length) { console.error(`${args[0]} has no \`\`\`mermaid blocks to edit.`); process.exit(1); }
  const cwd = process.cwd();
  root = target.startsWith(cwd + path.sep) ? cwd : path.dirname(target);
  const rel = path.relative(root, target).split(path.sep).join("/");
  // Opens the document in the Markdown viewer, with each diagram live in place.
  openPath = "/m/" + rel.split("/").map(encodeURIComponent).join("/");
} else { console.error(`${args[0]} is not a folder, a .mmd file or a Markdown file.`); process.exit(1); }

const { createLocalApp } = await import("../server/local.js");
const app = createLocalApp({ root });

function listen(port, triesLeft) {
  const server = app.listen(port, "127.0.0.1");
  server.once("listening", () => {
    const url = `http://localhost:${port}${openPath}`;
    console.log(`Untangle is editing ${root}\n  ${url}\nPress Ctrl+C to stop.`);
    if (!noOpen) {
      const cmd = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
      try { spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch { /* the address is printed above */ }
    }
  });
  server.once("error", (e) => {
    if (e.code === "EADDRINUSE" && triesLeft > 0) listen(port + 1, triesLeft - 1);
    else { console.error(`Couldn't start on port ${port}: ${e.message}`); process.exit(1); }
  });
}
listen(wantPort, 20);
