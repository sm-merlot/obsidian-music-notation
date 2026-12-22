// renderBlock (main.ts): chord sheets are plain HTML, so they must not start
// Verovio or fail when it can't start. Tab, notation and raw blocks need it.
import { loadPlugin } from "./plugin-harness.mjs";

let fail = 0;
const check = (name, ok, extra = "") => {
	if (!ok) fail++;
	console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? "  " + extra : ""}`);
};

// just enough of Obsidian's element helpers to collect the text that is drawn
const element = (out) => {
	const el = { clientWidth: 800 };
	const child = (o) => { if (o?.text) out.push(o.text); return element(out); };
	el.createDiv = el.createSpan = child;
	el.createEl = (_tag, o) => child(o);
	el.appendText = (t) => out.push(t);
	el.empty = () => (out.length = 0);
	el.insertBefore = el.appendChild = el.addEventListener = () => {};
	return el;
};
globalThis.window = globalThis;
globalThis.createDiv = () => element([]);
globalThis.ResizeObserver = class { observe() {} disconnect() {} };

const Plugin = await loadPlugin();
async function render(source, dsl = true) {
	const plugin = new Plugin();
	plugin.settings = { scale: 40, spacing: 110, bars: "4/8" };
	let starts = 0;
	plugin.getToolkit = () => { starts++; return Promise.reject(new Error("engine down")); };
	const out = [];
	await plugin.renderBlock(source, element(out), { addChild() {} }, dsl);
	return { starts, text: out.join("|") };
}
const chords = await render("mode: chords\n\nH: C      G7\nL: Hello  there\n");
check("chords: engine not started", chords.starts === 0, `starts=${chords.starts}`);
check("chords: sheet drawn", ["Hello", "there", "C", "G", "7"].every((t) => chords.text.split("|").includes(t)), chords.text);
for (const [name, src, dsl] of [
	["tab", "mode: tab\n\ne: 0-------\n", true],
	["notation", "mode: notation\n\n|--------|\n", true],
	["raw", "X:1\nK:C\nC", false],
]) {
	const r = await render(src, dsl);
	check(`${name}: engine started, failure shown`, r.starts === 1 && r.text.includes("engine down"), r.text.replace(/\n/g, " "));
}

console.log(fail ? `${fail} failed` : "all passed");
process.exit(fail ? 1 : 0);
