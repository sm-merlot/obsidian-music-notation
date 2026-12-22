// Editing commands (grid-ops.ts) and the in-block keys (grid-edit.ts), without
// Obsidian: esbuild bundles both, and the keys run against a real CodeMirror
// state with a stand-in view. Guards against `A:`/`D:` being taken for marking
// rows in tab, where they are strings (0.2.80).
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import esbuild from "esbuild";

const root = join(import.meta.dirname, "..");
// inside the repo, so the bundles find node_modules
const dir = mkdtempSync(join(root, ".test-grid-"));
let ops, edit;
const require = createRequire(import.meta.url);
try {
	await esbuild.build({
		entryPoints: [join(root, "src/editor/grid-ops.ts"), join(root, "src/editor/grid-edit.ts")],
		bundle: true,
		external: ["@codemirror/*"],
		format: "cjs",
		outdir: dir,
		outExtension: { ".js": ".cjs" },
	});
	ops = require(join(dir, "grid-ops.cjs"));
	edit = require(join(dir, "grid-edit.cjs"));
} finally {
	rmSync(dir, { recursive: true });
}
const { EditorState } = require("@codemirror/state");
const { keymap } = require("@codemirror/view");

let fail = 0;
const check = (name, got, want) => {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	if (!ok) fail++;
	console.log(`${ok ? "OK  " : "FAIL"} ${name}${ok ? "" : `\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`}`);
};

const STRINGS = ["e", "B", "G", "D", "A", "E"];
const HEAD = ["```music", "mode: tab", "unit: 1/8", ""];
const tab = (row) => STRINGS.map((l, i) => `${l}: ${row(i)}`);
const at = (rows, line, ch) => [[...HEAD, ...rows, "```"], { line: HEAD.length + line, ch }];
// the block's rows after the header
const run = (fn, rows, line = 0, ch = 3) => fn(...at(rows, line, ch))?.newInner.slice(HEAD.length - 1);

const two = tab((i) => `${i}-------|--------`);
for (const cur of [0, 3, 4]) {
	const on = `cursor on ${STRINGS[cur]}`;
	check(`tab add bar, ${on}`, run(ops.addBarOrSystem, tab((i) => `${i}-------`), cur), two);
	check(`tab remove bar, ${on}`, run(ops.removeBar, tab((i) => `0-------|${i}-------|--------`), cur, 13), tab(() => "0-------|--------"));
	check(`tab insert column, ${on}`, run(ops.insertColumn, two, cur, 4), tab((i) => `${i} -------|--------`));
	check(`tab remove column, ${on}`, run(ops.removeColumn, tab((i) => `${i} -------|--------`), cur, 4), two);
}
check("tab format pads short A and D bars", run(ops.formatBlock, tab((i) => (i === 3 || i === 4 ? "0---|----" : "0-------|----"))), tab(() => "0-------|----"));
const blank = tab(() => "--------|--------");
check("tab new stave", run(ops.addSystem, two), [...two, "", "", ...blank, "", ""]);
check("tab continue staves", run(ops.addContinuation, two), [...two, "===", ...blank]);
check("tab lyric row stays text", run(ops.addBar, ["L: Hey     ", ...tab(() => "0-------")])[0], "L: Hey" + " ".repeat(14));
check("no mode line means tab", ops.addBar(["```music", "unit: 1/8", ...tab(() => "0-------"), "```"], { line: 2, ch: 3 }).newInner.slice(1), tab(() => "0-------|--------"));

// notation: A:/D:/T: are markings, so they get spaces and no barline
const staff = ["  |----|", "  |x   |", "  |----|", "  |    |", "  |----|", "  |    |", "  |----|", "  |    |", "  |----|"];
const marks = ["A: |>", "D: |mf", "T: |hi"];
const nHead = ["```music", "mode: notation", "unit: 1/4", ""];
const nLines = [...nHead, ...staff, ...marks, "```"];
const nRows = (e) => e.newInner.slice(nHead.length - 1);
const added = nRows(ops.addBar(nLines, { line: 4, ch: 4 }));
check("notation add bar: staff", added.slice(0, 9), staff.map((r, i) => r + (i % 2 ? "    " : "----") + "|"));
check("notation add bar: markings only padded", added.slice(9), marks.map((r) => r.padEnd(13)));
const cont = nRows(ops.addContinuation(nLines, { line: 4, ch: 4 })).slice(22);
check("notation continue: markings blanked, labels kept", cont.map((r) => r.trim()), ["A: |", "D: |", "T: |"]);

// keys
const key = (lines, line, ch, name) => {
	let state = EditorState.create({ doc: lines.join("\n"), extensions: edit.musicGridExtension() });
	state = state.update({ selection: { anchor: state.doc.line(line + 1).from + ch } }).state;
	const view = { get state() { return state; }, dispatch: (...s) => (state = s[0].state ? s[0].state : state.update(...s).state) };
	const binding = state.facet(keymap).flat().find((b) => b.key === name);
	binding.run(view);
	return state.doc.line(line + 1).text;
};
const type = (lines, line, ch, text) => {
	const state = EditorState.create({ doc: lines.join("\n"), extensions: edit.musicGridExtension() });
	const pos = state.doc.line(line + 1).from + ch;
	const s = state.update({ selection: { anchor: pos } }).state;
	return s.update({ changes: { from: pos, insert: text }, userEvent: "input.type" }).state.doc.line(line + 1).text;
};
const [doc] = at(tab(() => "--7-----"), 0, 0);
for (const i of [1, 3, 4]) {
	const l = STRINGS[i];
	const n = HEAD.length + i;
	check(`Backspace on ${l} leaves a dash`, key(doc, n, 6, "Backspace"), `${l}: --------`);
	check(`Delete on ${l} leaves a dash`, key(doc, n, 5, "Delete"), `${l}: --------`);
	check(`Shift-Space on ${l} adds a dash`, key(doc, n, 5, "Shift-Space"), `${l}: ---7-----`);
	check(`typing on ${l} overwrites`, type(doc, n, 3, "5"), `${l}: 5-7-----`);
}
check("Backspace on a notation A: row leaves a space", key([...nHead, ...staff, "A: |> .", "```"], 13, 5, "Backspace"), "A: |  .");

console.log(fail ? `${fail} failed` : "all passed");
process.exit(fail ? 1 : 0);
