// renderSvg (main.ts) loads and draws a score again only when bar grouping or the
// tie clean-up changed it; otherwise the drawing used to count bars is the result.
import createVerovioModule from "verovio/wasm";
import { VerovioToolkit } from "verovio/esm";
import { loadPlugin } from "./plugin-harness.mjs";
import { parseNotation } from "../src/dsl/parse-notation.js";
import { notationToMusicXML } from "../src/dsl/notation-to-musicxml.js";

let fail = 0;
const check = (name, got, want) => {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	if (!ok) fail++;
	console.log(`${ok ? "OK  " : "FAIL"} ${name}  got ${JSON.stringify(got)}${ok ? "" : ` want ${JSON.stringify(want)}`}`);
};

const Plugin = await loadPlugin();
const plugin = new Plugin();
plugin.settings = { scale: 40, spacing: 110, bars: "4/8" };
const tk = new VerovioToolkit(await createVerovioModule());
const n = { loads: 0, draws: 0 };
const counting = new Proxy(tk, {
	get: (t, k) => (...a) => {
		if (k === "loadData") n.loads++;
		if (k === "renderToSVG") n.draws++;
		return t[k](...a);
	},
});
// keep the SVG text instead of parsing it
globalThis.DOMParser = class {
	parseFromString(text) { return { documentElement: { nodeName: "svg", text } }; }
};
const systems = (svg) => svg.split(/<g\b[^>]*class="system"/).length - 1;

// n bars of 4/4, one A4 per bar; `held` ties a typed sharp over the first barline
const score = (bars, held = false) => {
	const row = (cell) => "|" + Array.from({ length: bars }, (_, i) => cell(i)).join("|") + "|";
	const dash = row(() => "----");
	const gap = row(() => "    ");
	const notes = row((i) => (held && i === 0 ? "#___" : held && i === 1 ? "____" : "x___"));
	return notationToMusicXML(parseNotation(`mode: notation\nunit: 1/4\n\n${[dash, gap, dash, gap, dash, notes, dash, gap, dash].join("\n")}\n`));
};
const draw = (xml, px, groups) => {
	n.loads = n.draws = 0;
	const svg = plugin.renderSvg(counting, xml, "musicxml", px, false, undefined, 0, groups).text;
	return { ...n, systems: systems(svg) };
};

check("fits on one line: one load, one drawing", draw(score(3), 1500, [8, 4]), { loads: 1, draws: 1, systems: 1 });
const narrow = draw(score(12), 200, [8]);
check("no group fits: one load, one drawing", [narrow.loads, narrow.draws, narrow.systems > 1], [1, 1, true]);
check("grouping off: one load, one drawing", draw(score(3), 1500, []), { loads: 1, draws: 1, systems: 1 });
check("forced breaks: loaded and drawn again", draw(score(12), 1500, [4]), { loads: 2, draws: 2, systems: 3 });
check("tied accidental: cleaned-up score is what's drawn", draw(score(3, true), 1500, [8, 4]), { loads: 2, draws: 2, systems: 1 });

console.log(fail ? `${fail} failed` : "all passed");
process.exit(fail ? 1 : 0);
