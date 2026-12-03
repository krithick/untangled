/* Builds the editor as one self-contained HTML page (the no-account demo), for publishing as a Claude artifact
   or hosting anywhere static. Run with: npm run build:artifact   → dist/untangle-artifact.html

   It takes public/editor.html, inlines the starter templates and editor.js, and changes only what a single
   page with no server needs:
     - the editor always runs in demo mode (work is kept in the viewer's browser)
     - Mermaid loads from a CDN, pinned to the version in package-lock.json, and fonts from Google Fonts
     - exports are saved through the artifact's "downloads" permission when there is one (plain download otherwise)
     - sign-up links and the demo banner are hidden, and the logo doesn't link anywhere
     - one extra sample: a sequence diagram made from examples/checkout-trace.json by the trace importer
   Each patch checks that the text it replaces still exists, so a change to editor.js can't silently break it. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { traceToMermaid } from "../public/js/trace.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const mermaidVersion = JSON.parse(read("package-lock.json")).packages["node_modules/mermaid"].version;

/** Replaces exactly one occurrence, or stops the build with a clear message. */
function patch(text, find, replace, what) {
  const n = typeof find === "string" ? text.split(find).length - 1 : (text.match(new RegExp(find.source, find.flags.includes("g") ? find.flags : find.flags + "g")) || []).length;
  if (n !== 1) throw new Error(`build-artifact: can't apply "${what}" (found ${n} matches). Update scripts/build-artifact.mjs to match editor.js.`);
  return text.replace(find, replace);
}

const html = read("public/editor.html");
const style = html.match(/<style>([\s\S]*?)<\/style>/)[1];
let body = html.match(/<body[^>]*>([\s\S]*?)<\/body>/)[1].replace(/<script src="[^"]*"><\/script>\s*/g, "");

let editor = read("public/js/editor.js");
editor = patch(editor, /^const MODE=.*$/m, 'const MODE="demo"; // single-page build: always the no-account demo', "demo mode");
editor = patch(editor, 'const MERMAID_URL="/vendor/mermaid.min.js";', `const MERMAID_URL="https://cdn.jsdelivr.net/npm/mermaid@${mermaidVersion}/dist/mermaid.min.js";`, "Mermaid from the CDN");
editor = patch(editor, "function downloadFile(name,data,type){",
  'let dlCap=null;(async()=>{try{if(window.claude&&window.claude.use)dlCap=await window.claude.use("downloads")}catch(e){}})();\n' +
  'function downloadFile(name,data,type){if(dlCap){dlCap.save({filename:name,data}).then(r=>{if(r.status==="saved")toast(`Saved ${name}`)}).catch(e=>{if(!(e&&e.code==="declined"))toast("Saving isn\'t available here. Right-click the preview image to save it.")});return}',
  "downloads permission");
editor = patch(editor, '$("logo").href=MODE==="edit"?"/app":"/";', '$("logo").removeAttribute("href");', "logo without a link");

const trace = traceToMermaid(read("examples/checkout-trace.json"), { file: "checkout-trace.json", title: "Checkout, from a recorded trace" });
const templates = read("public/js/templates.js").replace(/\];\s*$/, `,
  ${JSON.stringify({ id: "trace", title: "Checkout trace", kind: "Sequence diagram", desc: "Made automatically from a recorded OpenTelemetry trace: every call, reply, failure and timing.", source: trace.source })}
];
`);
if (!templates.includes('"id":"trace"')) throw new Error("build-artifact: couldn't add the trace sample to templates.js");

const fonts = "https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,700;12..96,800&family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500;600&display=swap";
const out = `<title>Untangle Diagram Editor</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="${fonts}" rel="stylesheet">
<style>${style}
/* single-page build: nothing to sign up for, nowhere to go back to */
#b-signup,#demo-banner{display:none!important}
#logo{cursor:default}
</style>
${body.trim()}
<script>
${templates}
</script>
<script>
${editor}
</script>
`;
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist/untangle-artifact.html"), out);
console.log(`Wrote dist/untangle-artifact.html (${Math.round(out.length / 1024)} KB, Mermaid ${mermaidVersion}).`);
