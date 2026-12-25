#!/usr/bin/env bash
#
# node-ui smoke: the Node UI as a node itself serves it at /ui/. A browser
# needs the page and every script and style that the page names, so each of
# them has to arrive with its own content type and its own content.
#
# The status alone says nothing: the node answers 200 with a page for a UI that
# was never built ("Node UI not built") and also for a name it doesn't have
# (the page again, for the UI's own routes). The suite asks for such a name
# first and expects HTML, so that the content type is known to tell a missing
# script from a real one.
#
# Env: API_PORT_BASE (default 9201), UI_NODE_ID (default 1).
# The page carries the node's access token, so it is never printed or stored.
set -u

UI_NODE_ID="${UI_NODE_ID:-1}"
ORIGIN="http://127.0.0.1:$((${API_PORT_BASE:-9201} + UI_NODE_ID - 1))"

echo "=== node-ui smoke (node $UI_NODE_ID, $ORIGIN/ui/) ==="
ORIGIN="$ORIGIN" exec node --input-type=module -e '
let passed = 0, failed = 0;
const ok = text => { passed++; console.log(`  PASS: ${text}`); };
const fail = text => { failed++; console.log(`  FAIL: ${text}`); };
async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  return { status: response.status, type: response.headers.get("content-type") ?? "", text: await response.text() };
}
const isPage = text => /^\s*<(!doctype|html|h1)/i.test(text);
const attribute = (tag, name) => new RegExp(`\\s${name}\\s*=\\s*["\x27]([^"\x27]+)["\x27]`, "i").exec(tag)?.[1] ?? "";

try {
  const base = `${process.env.ORIGIN}/ui/`;
  const page = await get(base);
  if (page.status !== 200 || !page.type.startsWith("text/html")) fail(`the page answered HTTP ${page.status} ${page.type}`);
  else if (/Node UI not built/i.test(page.text)) fail("the node says that its UI is not built");
  else if (!/<div\s[^>]*id=["\x27]?root/i.test(page.text)) fail(`the page (${page.text.length} characters) has no element for the app to start in`);
  else ok(`the page is served (${page.text.length} characters)`);

  const missing = await get(new URL("assets/no-such-file.js", base));
  if (missing.status === 200 && !missing.type.startsWith("text/html")) fail(`a script that does not exist answered HTTP 200 ${missing.type}, so the checks below prove nothing`);

  const files = new Map();
  for (const [tag] of page.text.matchAll(/<script\s[^>]*>/gi)) if (attribute(tag, "src")) files.set(attribute(tag, "src"), "javascript");
  for (const [tag] of page.text.matchAll(/<link\s[^>]*>/gi)) {
    const rel = attribute(tag, "rel").toLowerCase();
    if (rel === "stylesheet") files.set(attribute(tag, "href"), "css");
    if (rel === "modulepreload") files.set(attribute(tag, "href"), "javascript");
  }
  for (const kind of ["javascript", "css"]) if (![...files.values()].includes(kind)) fail(`the page names no ${kind} file`);
  for (const [name, kind] of files) {
    const url = new URL(name, base);
    if (url.origin !== process.env.ORIGIN) { fail(`the page takes ${name} from another server`); continue; }
    const file = await get(url);
    const seen = `HTTP ${file.status}, ${file.type || "no content type"}, ${file.text.length} characters`;
    if (file.status === 200 && file.type.includes(kind) && file.text.trim() && !isPage(file.text)) ok(`${url.pathname}: ${seen}`);
    else fail(`${url.pathname} is not a ${kind} file: ${seen}`);
  }
} catch (error) { fail(`${error.message}${error.cause ? ` (${error.cause.message})` : ""}`); }
console.log(`=== Summary: PASS=${passed} FAIL=${failed} ===`);
process.exitCode = failed ? 1 : 0;
'
