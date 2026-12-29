# Adds the note-taking to the installed @vitest/expect. Stops when the text is not found.
# HOLLOW: passed although the value is another one. LOOSE: the value is right, but any other would have passed as well.
import glob,sys
found=glob.glob('node_modules/.pnpm/@vitest+expect@*/node_modules/@vitest/expect/dist/index.js')
assert found,'no @vitest/expect'
for f in found:
    t=open(f,encoding='utf8').read()
    a='''		return Object.keys(subset).every((key) => {
			if (subset[key] != null && typeof subset[key] === "object") {'''
    assert t.count(a)==1,(f,t.count(a))
    t=t.replace(a,'''		if (Object.keys(subset).length === 0) noteHollow(object, subset, filteredCustomTesters);
'''+a)
    t+='''
import { appendFileSync as noteHollowLine } from "node:fs";
function noteHollow(object, subset, testers) {
	try {
		const word = object === subset || equals(object, subset, testers) ? "LOOSE" : "HOLLOW";
		const kind = (value) => { const tag = Object.prototype.toString.call(value).slice(8, -1); return tag === "Object" ? `${value.constructor?.name ?? "Object"} with ${Object.keys(value).length} fields` : tag === "RegExp" || tag === "String" ? `${tag} ${String(value).slice(0, 80)}` : tag; };
		const state = getState(globalThis[GLOBAL_EXPECT]) ?? {};
		const line = [word, String(state.testPath ?? "").replace(/^.*?\\/(packages|devnet|scripts)\\//, "$1/"), String(state.currentTestName ?? "").slice(-160), kind(subset), kind(object)].join(" | ").replace(/\\n/g, " ");
		noteHollowLine("/tmp/hollow.txt", line + "\\n");
	} catch (error) { noteHollowLine("/tmp/hollow.txt", "HOLLOW note failed: " + error + "\\n"); }
}
'''
    open(f,'w',encoding='utf8').write(t); print('patched',f)
