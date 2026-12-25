/* Loads the Node recorder (untangle-node.mjs) into a program as it starts: node --require .../untangle-node.cjs, which
   untangled up puts into NODE_OPTIONS. Not --import: with that, Node loads the program's own first file in another way,
   and what hooks require() (ts-node/register, for one) no longer sees it. */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { isMainThread, parentPort } = require("node:worker_threads");
const recorder = path.join(__dirname, "untangle-node.mjs");

// Node's own thread for load hooks runs this too (a thread, with no parent to talk to): nothing of the program's runs there
if (!globalThis.__untangle && (isMainThread || parentPort)) {
  if (process.features.require_module) {
    const warn = process.emitWarning; // Node 20 and 22 call it experimental, in the program's own output
    process.emitWarning = () => {};
    try { require("./untangle-node.mjs"); } finally { process.emitWarning = warn; }
  } else { // Node before 20.19 can't require an ES module: the same code, as a CommonJS one
    const Module = require("node:module"), m = new Module(recorder, module);
    m.filename = recorder;
    m.paths = Module._nodeModulePaths(__dirname);
    m._compile(asCommonJs(fs.readFileSync(recorder, "utf8")), recorder);
  }
}

/** The recorder's source with its imports as requires, and without its exports. */
function asCommonJs(source) {
  return source
    .replace(/^import \* as (\w+) from "([^"]+)";/gm, 'const $1 = require("$2");')
    .replace(/^import (\w+), (\{[^}]+\}) from "([^"]+)";/gm, 'const $1 = require("$3"), $2 = $1;')
    .replace(/^import (\w+|\{[^}]+\}) from "([^"]+)";/gm, 'const $1 = require("$2");')
    .replace(/^export (?=(async )?function|const)/gm, "")
    .replace(/\bimport\.meta\.url\b/g, JSON.stringify(pathToFileURL(recorder).href));
}
