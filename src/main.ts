import {
	App,
	Editor,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	MarkdownPostProcessorContext,
	MarkdownRenderChild,
} from "obsidian";
import createVerovioModule from "verovio/wasm";
import { VerovioToolkit } from "verovio/esm";
import { tabSrcToSections, stripNotationStaff } from "./dsl/pipeline.js";
import { parseChords, chordParts } from "./dsl/chords.js";
import { parseChordDefs, chordLayout } from "./dsl/chord-defs.js";
import { parseNotation } from "./dsl/parse-notation.js";
import { notationToMusicXML, stripTieContAccids, TIE_CONT_PREFIX } from "./dsl/notation-to-musicxml.js";
import { musicGridExtension } from "./editor/grid-edit";
import { ScreenWake } from "./screen-wake";
import { parseBarGroups, barsDirective, hasPickup, applyBarGroups, minBarsPerLine, chooseGroup } from "./dsl/bar-groups.js";
import { Edit, Pos } from "./editor/grid-ops";
import { GRID_COMMANDS, HELP_KEY, ShortcutsModal, gridCommandKeys, keyLabel } from "./editor/shortcuts";

interface MusicNotationSettings {
	/** Verovio render scale (percent). 40 is a sensible default for notes. */
	scale: number;
	/**
	 * Horizontal note-spacing factor (percent of Verovio defaults). Higher =
	 * more breathing room between notes/lyrics, fewer measures per line.
	 */
	spacing: number;
	/** Default bar grouping for blocks without a `bars:` line (e.g. "4/8", "auto"). */
	bars: string;
}

const DEFAULT_SETTINGS: MusicNotationSettings = {
	scale: 40,
	spacing: 110,
	bars: "4/8",
};

type InputFormat = "musicxml" | "abc";

/**
 * Decide which format Verovio should parse. MusicXML is XML (starts with "<",
 * after any prolog/comment); ABC tunes start with an "X:" reference-number
 * header line. Default to MusicXML.
 */
function detectFormat(source: string): InputFormat {
	const trimmed = source.trimStart();
	if (/^X:/m.test(trimmed) && !trimmed.startsWith("<")) return "abc";
	return "musicxml";
}

/** Human caption for a tab's tuning + capo, e.g. "Standard tuning · Capo 2". */
function tuningCaption(directives: {
	tuning?: string | null;
	capo?: string | number | null;
}): string {
	// tuning is written low→high
	const labels = (directives.tuning || "E A D G B e").trim().split(/\s+/);
	const eq = (a: string[]) =>
		a.length === labels.length && a.every((x, i) => x === labels[i]);
	let name: string;
	if (eq(["E", "A", "D", "G", "B", "e"])) name = "Standard tuning";
	else if (eq(["D", "A", "D", "G", "B", "e"])) name = "Drop D";
	else name = labels.join(" "); // already low → high
	// capo is free text, always prefixed "Capo " when set (e.g. "Capo 2",
	// "Capo none", "Capo 2, orig none"). Omitted only if the directive is absent.
	const raw = (directives.capo == null ? "" : String(directives.capo)).trim();
	return name + (raw ? ` · Capo ${raw}` : "");
}

// Per-sheet transpose. Value: instrument (Bb/Eb/F), signed semitones, or an
// interval (M2, P5, -m3). Returns semitones (0 = none).
function transposeSemis(raw?: string | null): number {
	const v = (raw || "").trim();
	if (!v) return 0;
	const inst: Record<string, number> = { bb: 2, eb: 9, f: 7 };
	if (inst[v.toLowerCase()] != null) return inst[v.toLowerCase()];
	if (/^[+-]?\d+$/.test(v)) return parseInt(v, 10);
	const iv: Record<string, number> = { m2: 1, M2: 2, m3: 3, M3: 4, P4: 5, P5: 7, m6: 8, M6: 9, m7: 10, M7: 11, P8: 12 };
	const m = v.match(/^(-?)([mMP]\d+)$/);
	if (m) return (m[1] ? -1 : 1) * (iv[m[2]] || 0);
	return 0;
}

const SHARP_PC = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const FLAT_PC = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
function rootPc(root: string): number | null {
	const m = root.match(/^([A-G])([#b]?)/);
	if (!m) return null;
	const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1] as "C"];
	return (base + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0) + 120) % 12;
}
/** Transpose a chord symbol's root (and slash bass) by `semis`. */
function transposeChord(name: string, semis: number): string {
	if (!semis) return name;
	const m = name.match(/^([A-G][#b]?)([^/]*)(?:\/([A-G][#b]?))?$/);
	if (!m) return name;
	const r = rootPc(m[1]);
	if (r == null) return name;
	// Spell up-shifts with sharps (Bb/Eb/F instruments land in sharp keys),
	// down-shifts with flats — keeps accidentals sensible for common cases.
	const spell = semis > 0 ? SHARP_PC : FLAT_PC;
	const pcv = (n: number) => spell[((n + semis) % 12 + 12) % 12];
	const nr = pcv(r);
	let bass = "";
	if (m[3]) {
		const b = rootPc(m[3]);
		if (b != null) bass = "/" + pcv(b);
	}
	return nr + (m[2] || "") + bass;
}

/** DSL mode from an explicit `mode:` directive, else inferred from the body. */
function dslMode(source: string): "tab" | "chords" | "notation" {
	const m = source.match(/^\s*mode\s*:\s*(tab|chords|notation)\s*$/im);
	if (m) return m[1].toLowerCase() as "tab" | "chords" | "notation";
	if (/^\s*[eEABDGL]\s*[|:]/m.test(source)) return "tab";
	if (/^\s*[XK]:/m.test(source)) return "notation";
	return "tab";
}

export default class MusicNotationPlugin extends Plugin {
	settings: MusicNotationSettings;
	/** Verovio toolkit is created once (WASM init is expensive) and reused. */
	private toolkit: Promise<VerovioToolkit> | null = null;
	private screenWake = new ScreenWake(this);

	async onload() {
		await this.loadSettings();
		// "Keep screen on" header button on notes and PDFs (music stand mode).
		this.screenWake.load();
		this.addSettingTab(new MusicNotationSettingTab(this.app, this));
		// `music` = the friendly DSL (tab / notation). `music-verovio` = raw
		// MusicXML/ABC straight to the engine (escape hatch / debugging).
		this.registerMarkdownCodeBlockProcessor("music", (source, el, ctx) =>
			this.renderBlock(source, el, ctx, true)
		);
		this.registerMarkdownCodeBlockProcessor(
			"music-verovio",
			(source, el, ctx) => this.renderBlock(source, el, ctx, false)
		);
		// Editing helpers for `music` blocks (overtype grids, plain Enter, etc.).
		this.registerEditorExtension(
			musicGridExtension(gridCommandKeys((msg) => new Notice(msg), () => new ShortcutsModal(this.app).open()))
		);

		// Commands that scaffold/tidy the ASCII grid. Each also has an in-block
		// shortcut (see editor/shortcuts.ts); "Show shortcuts" lists them all.
		const apply = (editor: Editor, fn: (lines: string[], pos: Pos) => Edit | null, fail: string) => {
			const lines = editor.getValue().split("\n");
			const cur = editor.getCursor();
			const e = fn(lines, { line: cur.line, ch: cur.ch });
			if (!e) {
				new Notice(fail);
				return;
			}
			editor.replaceRange(
				e.newInner.join("\n"),
				{ line: e.start, ch: 0 },
				{ line: e.end, ch: lines[e.end].length }
			);
			editor.setCursor(e.cursor);
		};
		for (const cmd of GRID_COMMANDS) {
			this.addCommand({
				id: cmd.id,
				name: `${cmd.name} (${keyLabel(cmd.key)} in block)`,
				editorCallback: (editor) => apply(editor, cmd.fn, cmd.fail),
			});
		}
		const showHelp = () => new ShortcutsModal(this.app).open();
		this.addCommand({
			id: "music-show-shortcuts",
			name: `Show shortcuts (${keyLabel(HELP_KEY)} in block)`,
			callback: showHelp,
		});
	}

	onunload() {
		this.screenWake.unload();
	}

	/**
	 * Turn block source into what Verovio should load. Raw blocks pass through;
	 * DSL blocks are compiled by mode (tab → 2-staff MusicXML that needs the
	 * notation staff stripped from the SVG; notation → ABC/MusicXML as-is).
	 */
	private prepare(source: string, dsl: boolean): {
		inputFrom: InputFormat;
		data: string;
		strip: boolean;
	} {
		if (!dsl) {
			return { inputFrom: detectFormat(source), data: source, strip: false };
		}
		const mode = dslMode(source);
		// tab is handled separately (per-section) in renderBlock.
		if (mode === "notation") {
			const body = source
				.replace(/^\s*(mode|title|meter|unit|tuning|capo|bars)\s*:.*$/gim, "")
				.trim();
			return { inputFrom: detectFormat(body), data: body, strip: false };
		}
		throw new Error(`'${mode}' mode is not implemented yet.`);
	}

	/**
	 * Lazily boot Verovio. The WASM module (with the Gootville SMuFL font) is
	 * bundled into main.js, so there is no file fetch — it works inside
	 * Obsidian's sandbox and offline. One toolkit serves every block.
	 */
	private getToolkit(): Promise<VerovioToolkit> {
		if (!this.toolkit) {
			this.toolkit = createVerovioModule().then(
				(module) => new VerovioToolkit(module)
			);
		}
		return this.toolkit;
	}

	private async renderBlock(
		source: string,
		el: HTMLElement,
		ctx: MarkdownPostProcessorContext,
		dsl: boolean
	) {
		const container = el.createDiv({ cls: "music-notation" });
		const target = container.createDiv({ cls: "music-notation-render" });

		const mode = dsl ? dslMode(source) : "";
		// Chord sheets are plain HTML: no engine to start (or to fail).
		let tk: VerovioToolkit | null = null;
		if (mode !== "chords") {
			try {
				tk = await this.getToolkit();
			} catch (e) {
				this.renderError(target, String(e));
				return;
			}
		}

		// Ephemeral transpose: a dropdown above chords/notation sheets. Starts at
		// the block's `transpose:` directive; changing it re-renders the view only
		// (never edits the note). `null` = follow the directive.
		let transposeOverride: number | null = null;
		if (dsl && (mode === "chords" || mode === "notation")) {
			const directiveSemis = transposeSemis(
				(mode === "chords" ? parseChords(source) : parseNotation(source))
					.directives.transpose
			);
			this.buildTransposeControl(container, target, directiveSemis, (v) => {
				transposeOverride = v;
				render();
			});
		}

		const render = () => {
			try {
				const px = this.fitWidth(container, el);
				const groups = parseBarGroups(barsDirective(source) ?? this.settings.bars);
				target.empty();
				if (dsl) this.drawChordChart(source, target);
				if (!tk) {
					this.renderChords(source, target, transposeOverride);
				} else if (mode === "tab") {
					// Render each section as its own SVG so it starts on a new
					// line and wraps independently. Labels are themed headings.
					const { directives, sections } = tabSrcToSections(source);
					target.createDiv({
						cls: "music-notation-tuning",
						text: tuningCaption(directives),
					});
					for (const sec of sections) {
						if (sec.label) {
							target.createDiv({
								cls: "music-notation-section",
								text: sec.label,
							});
						}
						target.appendChild(
							this.renderSvg(tk, sec.xml, "musicxml", px, true, sec.connections, 0, groups)
						);
					}
				} else if (mode === "notation") {
					const model = parseNotation(source);
					const xml = notationToMusicXML(model);
					const semis = transposeOverride ?? transposeSemis(model.directives.transpose);
					target.appendChild(this.renderSvg(tk, xml, "musicxml", px, false, undefined, semis, groups));
				} else {
					const { inputFrom, data, strip } = this.prepare(source, dsl);
					target.appendChild(this.renderSvg(tk, data, inputFrom, px, strip));
				}
			} catch (e) {
				this.renderError(target, String(e));
			}
		};

		render();

		// Re-render when the block's width changes so bars reflow to fill the
		// available space (stave size stays fixed; more/fewer bars per row —
		// like wrapping text). Debounced; ignores height-only changes.
		let lastW = container.clientWidth;
		let timer = 0;
		const ro = new ResizeObserver(() => {
			const w = container.clientWidth;
			if (!w || Math.abs(w - lastW) < 4) return;
			lastW = w;
			window.clearTimeout(timer);
			timer = window.setTimeout(render, 120);
		});
		ro.observe(container);
		const child = new MarkdownRenderChild(container);
		child.register(() => {
			ro.disconnect();
			window.clearTimeout(timer);
		});
		ctx.addChild(child);
	}

	/**
	 * A small "Transpose" dropdown rendered above a chords/notation sheet. Purely
	 * a view control — it re-renders the sheet at the chosen key but never edits
	 * the note. Initial value follows the block's `transpose:` directive.
	 */
	private buildTransposeControl(
		container: HTMLElement,
		before: HTMLElement,
		initial: number,
		onChange: (semis: number | null) => void
	) {
		const bar = createDiv({ cls: "music-notation-toolbar" });
		bar.createSpan({ cls: "music-notation-toolbar-label", text: "Transpose" });
		const sel = bar.createEl("select", { cls: "music-notation-transpose dropdown" });
		const opts: [string, number][] = [
			["Concert", 0],
			["B♭ (+2)", 2],
			["E♭ (+9)", 9],
			["F (+7)", 7],
		];
		for (const s of [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, -5, -6]) {
			if (opts.some(([, v]) => v === s)) continue;
			opts.push([`${s > 0 ? "+" : ""}${s}`, s]);
		}
		for (const [label, v] of opts) {
			const o = sel.createEl("option", { text: label });
			o.value = String(v);
		}
		sel.value = String(initial);
		sel.addEventListener("change", () => onChange(parseInt(sel.value, 10) || 0));
		container.insertBefore(bar, before);
	}

	/** Render one MusicXML/ABC string to a themed SVG element (stripped for tab). */
	private renderSvg(
		tk: VerovioToolkit,
		data: string,
		inputFrom: InputFormat,
		px: number,
		strip: boolean,
		connections?: unknown,
		transpose = 0,
		groups: number[] = []
	): SVGElement {
		const f = this.settings.spacing / 100;
		tk.setOptions({
			inputFrom,
			transpose: transpose ? String(transpose) : "",
			scale: this.settings.scale,
			adjustPageHeight: true,
			pageWidth: Math.round((px * 100) / this.settings.scale),
			// Spread notes/lyrics horizontally. Verovio defaults: linear 0.25,
			// non-linear 0.6 (both capped at 1). Scale by the factor.
			spacingLinear: Math.min(1, 0.25 * f),
			spacingNonLinear: Math.min(1, 0.6 * f),
			// Tab carries lyrics on a hidden staff that gets stripped; pull the
			// staves tight so the leftover band is small.
			spacingStaff: strip ? 2 : 12,
			// Very tall page so Verovio wraps into systems but never paginates —
			// we only render page 1, so it must all fit.
			pageHeight: 60000,
			// Side padding so systems (and their end barlines) don't sit flush
			// against the edges and get clipped.
			pageMarginLeft: 50,
			pageMarginRight: 50,
			pageMarginTop: 0,
			pageMarginBottom: 0,
			header: "none",
			footer: "none",
			breaks: "auto",
			svgViewBox: true,
		});
		if (!tk.loadData(data) || tk.getPageCount() < 1) {
			throw new Error(tk.getLog() || "Verovio could not parse this input.");
		}
		// Bar grouping: see how many bars auto-wrap fits per line at this width,
		// then force breaks every N bars (largest N that fits; else stay auto).
		// `svg` is the drawing of what's loaded now, reused below if nothing changes.
		let svg: string | null = null;
		if (inputFrom === "musicxml" && groups.length) {
			const pickup = hasPickup(data);
			svg = tk.renderToSVG(1);
			const size = chooseGroup(groups, minBarsPerLine(svg, pickup));
			const grouped = size ? applyBarGroups(data, size, pickup) : data;
			// no break added = everything is on one line already
			if (grouped !== data) {
				data = grouped;
				svg = null;
				tk.setOptions({ breaks: "encoded" });
				if (!tk.loadData(data) || tk.getPageCount() < 1) {
					throw new Error(tk.getLog() || "Verovio could not parse this input.");
				}
			}
		}
		// Notation ties from a note with a typed accidental: the continuation had to
		// repeat the accidental for Verovio to close the tie. Round-trip through MEI
		// to drop that glyph (transpose is already baked into the MEI).
		if (inputFrom === "musicxml" && data.includes(`id="${TIE_CONT_PREFIX}`)) {
			const mei = stripTieContAccids(tk.getMEI());
			svg = null;
			tk.setOptions({ inputFrom: "mei", transpose: "" }); // keeps breaks mode
			if (!tk.loadData(mei) || tk.getPageCount() < 1) {
				throw new Error(tk.getLog() || "Verovio could not parse this input.");
			}
		}
		const svgEl = new DOMParser().parseFromString(
			svg ?? tk.renderToSVG(1),
			"image/svg+xml"
		).documentElement as unknown as SVGElement;
		if (svgEl.nodeName.toLowerCase() !== "svg") {
			throw new Error("Verovio returned no SVG.");
		}
		if (strip) stripNotationStaff(svgEl, connections);
		return svgEl;
	}

	/** A chord name rendered with ♯/♭ glyphs and a superscript extension. */
	private chordNameEl(parent: HTMLElement, name: string) {
		const { root, ext } = chordParts(name);
		const cs = parent.createSpan({ cls: "cl-chord-name" });
		cs.createSpan({ cls: "cl-root", text: root });
		if (ext) cs.createEl("sup", { cls: "cl-ext", text: ext });
	}

	/**
	 * Render a strip of chord-diagram boxes from `chord NAME …` definitions.
	 * Shared by tab and chords modes; drawn as small self-contained SVGs.
	 */
	private drawChordChart(source: string, target: HTMLElement) {
		const defs = parseChordDefs(source);
		if (!defs.length) return;
		const NS = "http://www.w3.org/2000/svg";
		const strip = target.createDiv({ cls: "music-notation-chordbox" });
		for (const d of defs) {
			const cell = strip.createDiv({ cls: "cb-cell" });
			this.chordNameEl(cell.createDiv({ cls: "cb-name" }), d.name);
			const { base, dots, markers } = chordLayout(d.strings);
			const xs = (s: number) => 18 + s * 18; // 6 strings, low E (s=0) left
			const nutY = 24;
			const dy = 24;
			const fretY = (f: number) => nutY + f * dy; // 4 fret rows
			const svg = document.createElementNS(NS, "svg");
			// widen when a base-fret label ("5fr") needs room on the right
			svg.setAttribute("viewBox", `0 0 ${base > 1 ? 138 : 120} 132`);
			svg.setAttribute("class", "cb-svg");
			const el = (tag: string, attrs: Record<string, string | number>) => {
				const e = document.createElementNS(NS, tag);
				for (const k in attrs) e.setAttribute(k, String(attrs[k]));
				svg.appendChild(e);
				return e;
			};
			// 6 strings (vertical)
			for (let s = 0; s < 6; s++)
				el("line", { x1: xs(s), y1: nutY, x2: xs(s), y2: fretY(4), stroke: "currentColor", "stroke-width": 2 });
			// 5 fret lines (horizontal); nut thick when at the top of the neck
			for (let f = 0; f <= 4; f++)
				el("line", { x1: xs(0), y1: fretY(f), x2: xs(5), y2: fretY(f), stroke: "currentColor", "stroke-width": f === 0 && base === 1 ? 6 : 2 });
			if (base > 1)
				el("text", { x: xs(5) + 10, y: nutY + dy / 2, "font-size": 20, "dominant-baseline": "central", fill: "currentColor" }).textContent = `${base}`;
			// fingered dots
			for (const dot of dots)
				el("circle", { cx: xs(dot.string), cy: nutY + (dot.fret - 0.5) * dy, r: 7, fill: "currentColor" });
			// open / muted markers above the nut
			for (const mk of markers) {
				if (mk.type === "o")
					el("circle", { cx: xs(mk.string), cy: 12, r: 5, fill: "none", stroke: "currentColor", "stroke-width": 2 });
				else
					el("text", { x: xs(mk.string), y: 17, "font-size": 16, "text-anchor": "middle", fill: "currentColor" }).textContent = "×";
			}
			cell.appendChild(svg);
		}
	}

	/**
	 * Chord-over-lyric mode: render as HTML that wraps word-by-word, each chord
	 * glued above its word (so it stays aligned on any width). No engraving.
	 */
	private renderChords(source: string, target: HTMLElement, override?: number | null) {
		const parsed = parseChords(source) as {
			directives: { capo?: string; transpose?: string };
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			blocks: any[];
		};
		const { directives, blocks } = parsed;
		const semis = override ?? transposeSemis(directives.transpose);
		if (directives.capo) {
			target.createDiv({
				cls: "music-notation-tuning",
				text: `Capo ${directives.capo}`,
			});
		}
		const chordName = (parent: HTMLElement, name: string) =>
			this.chordNameEl(parent, transposeChord(name, semis));
		// chord stack above a word (one or more chords)
		const chordsAbove = (word: HTMLElement, names: string[]) => {
			const c = word.createSpan({ cls: "cl-chord" });
			names.forEach((n, i) => {
				if (i) c.appendText(" ");
				chordName(c, n);
			});
		};
		for (const b of blocks) {
			if (b.type === "section") {
				target.createDiv({ cls: "music-notation-section", text: b.label });
			} else if (b.type === "blank") {
				target.createDiv({ cls: "cl-gap" });
			} else if (b.type === "chordline") {
				const line = target.createDiv({ cls: "cl-line cl-chordline" });
				for (const name of b.chords) {
					const w = line.createSpan({ cls: "cl-word cl-lead" });
					chordsAbove(w, [name]);
				}
			} else if (b.type === "line") {
				const line = target.createDiv({ cls: "cl-line" });
				if (b.lead && b.lead.length) {
					const w = line.createSpan({ cls: "cl-word cl-lead" });
					chordsAbove(w, b.lead);
				}
				for (const wd of b.words) {
					const w = line.createSpan({ cls: "cl-word" });
					chordsAbove(w, wd.chords); // always reserve the chord lane
					w.createSpan({ cls: "cl-text", text: wd.text });
				}
			}
		}
	}

	/**
	 * Width the score should fill: the block's natural content width. We do NOT
	 * break out of Obsidian's "Readable line length" — past attempts clipped
	 * against ancestor overflow. To use the full window width, turn that setting
	 * off (Settings → Editor) and the block fills the pane automatically.
	 */
	private fitWidth(container: HTMLElement, el: HTMLElement): number {
		return container.clientWidth || el.clientWidth || 800;
	}

	private renderError(target: HTMLElement, message: string) {
		target.empty();
		target.createEl("pre", {
			cls: "music-notation-error",
			text: `Music notation error:\n${message}`,
		});
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

class MusicNotationSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: MusicNotationPlugin) {
		super(app, plugin);
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Version")
			.setDesc(`Music Notation v${this.plugin.manifest.version}`);

		new Setting(containerEl)
			.setName("Stave size")
			.setDesc(
				"Comfortable reading size for the music. Stays fixed — bars wrap onto new lines to fill the available width (reopen notes to apply)."
			)
			.addSlider((s) =>
				s
					.setLimits(20, 100, 5)
					.setValue(this.plugin.settings.scale)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.scale = v;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Bar grouping")
			.setDesc(
				"Bars per line in rendered music. \"4/8\" = 8 per line when they fit, else 4; \"4\" = always 4; \"auto\" = fill the width. A block's own `bars:` line overrides this. A pick-up bar isn't counted."
			)
			.addText((t) =>
				t
					.setPlaceholder("4/8")
					.setValue(this.plugin.settings.bars)
					.onChange(async (v) => {
						this.plugin.settings.bars = v.trim() || "auto";
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Note spacing (advanced)")
			.setDesc(
				"Escape hatch for horizontal spacing. Spacing is handled automatically; raise this only if notes/lyrics feel cramped."
			)
			.addSlider((s) =>
				s
					.setLimits(80, 250, 10)
					.setValue(this.plugin.settings.spacing)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.spacing = v;
						await this.plugin.saveSettings();
					})
			);
	}
}
