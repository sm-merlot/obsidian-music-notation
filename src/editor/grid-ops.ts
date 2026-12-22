// Pure, line-array operations behind the music editing COMMANDS (add bar, add
// system/stave, format/align). Kept free of CodeMirror/Obsidian so they can be
// unit-tested headlessly; main.ts adapts them to the Obsidian Editor.

const DIRECTIVE = /^\s*(mode|meter|unit|tuning|capo|title|transpose|clef|key)\s*:/i;
const GRID = /^[\s\-|()0-9xX#bn_^hps]*$/;
const GRID_TOKEN = /[-|0-9xX#bn]/;

/** The block's `mode:` value if this line sets it, else null. */
export function modeOf(text: string): string | null {
	const m = text.match(/^\s*mode\s*:\s*(.+?)\s*$/i);
	return m ? m[1].toLowerCase() : null;
}

/** Label of a row holding text rather than notes ("" = not one): `H:`/`L:` in any
 *  mode, and the `A:`/`D:`/`T:` marking rows in notation only. In tab, `A:` and
 *  `D:` are strings. */
export function textLabel(text: string, notation: boolean): string {
	const m = text.match(notation ? /^\s*[HhLlAaDdTt]\s*:\s?/ : /^\s*[HhLl]\s*:\s?/);
	return m ? m[0] : "";
}

/** Column where grid content starts (after an optional `e:`/`F#:` label), or -1. */
export function gridStart(text: string, notation: boolean): number {
	if (DIRECTIVE.test(text)) return -1;
	if (textLabel(text, notation)) return -1;
	if (/^\s*\[.*\]\s*$/.test(text)) return -1;
	const lab = text.match(/^(\s*[A-Ga-g][#b]?\s*:\s*)(.*)$/);
	const start = lab ? lab[1].length : 0;
	const content = text.slice(start);
	if (content === "" || !GRID.test(content) || !GRID_TOKEN.test(content)) return -1;
	return start;
}

/** Fill char for a grid row: `-` for dash rows (strings/staff), space for note rows. */
export function fillChar(text: string, notation: boolean): string {
	const s = gridStart(text, notation);
	const c = s >= 0 ? text.slice(s) : text;
	const dash = (c.match(/-/g) || []).length;
	const space = (c.match(/ /g) || []).length;
	return dash >= space ? "-" : " ";
}

export interface Block {
	fenceOpen: number;
	start: number; // first inner line (0-based)
	end: number; // last inner line
	fenceClose: number; // -1 if unterminated
}

/** Inner ranges of every ```music fenced block (0-based line indices). */
export function findBlocks(lines: string[]): Block[] {
	const out: Block[] = [];
	let open = -1;
	let ch = "";
	let len = 0;
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^\s*([`~]{3,})(.*)$/);
		if (!m) continue;
		if (open < 0) {
			if (m[2].trim() === "music") {
				open = i;
				ch = m[1][0];
				len = m[1].length;
			}
		} else if (m[1][0] === ch && m[1].length >= len && m[2].trim() === "") {
			out.push({ fenceOpen: open, start: open + 1, end: i - 1, fenceClose: i });
			open = -1;
		}
	}
	if (open >= 0) out.push({ fenceOpen: open, start: open + 1, end: lines.length - 1, fenceClose: -1 });
	return out;
}

export function blockAt(lines: string[], line: number): Block | null {
	return findBlocks(lines).find((b) => line >= b.start && line <= (b.fenceClose < 0 ? b.end : b.fenceClose)) || null;
}

interface Dir {
	notation: boolean;
	tab: boolean;
	beats: number;
	beatType: number;
	unitNum: number;
	unitDenom: number;
	tuning: string[];
	clefs: string[];
}

function directives(lines: string[], b: Block): Dir {
	const d: Dir = { notation: false, tab: false, beats: 4, beatType: 4, unitNum: 1, unitDenom: 16, tuning: ["E", "A", "D", "G", "B", "e"], clefs: ["treble"] };
	let mode: string | null = null;
	for (let i = b.start; i <= b.end; i++) {
		mode ??= modeOf(lines[i]);
		const m = lines[i].match(/^\s*(meter|unit|tuning|clef)\s*:\s*(.+?)\s*$/i);
		if (!m) continue;
		const v = m[2].trim();
		switch (m[1].toLowerCase()) {
			case "clef":
				d.clefs = v.split(/[\s,]+/).filter(Boolean);
				break;
			case "meter": {
				const [a, c] = v.split("/").map(Number);
				if (a && c) {
					d.beats = a;
					d.beatType = c;
				}
				break;
			}
			case "unit": {
				const [a, c] = v.split("/").map(Number);
				if (a && c) {
					d.unitNum = a;
					d.unitDenom = c;
				}
				break;
			}
			case "tuning":
				d.tuning = v.split(/\s+/);
				break;
		}
	}
	d.notation = mode === "notation";
	d.tab = mode === "tab";
	return d;
}

/** Columns of one bar = number of `unit`s that fill a measure. */
export function unitsPerBar(d: Dir): number {
	return Math.max(1, Math.round((d.beats / d.beatType) * (d.unitDenom / d.unitNum)));
}

/** Full line span [top, bot] of the system containing `line` (staff + H:/L: rows
 *  + interior single blanks), or null. Crosses a SINGLE blank (interior pitch
 *  step) but stops at 2+ blanks (a stave separator), a section, or the fence. */
function systemSpan(lines: string[], b: Block, line: number, notation: boolean): [number, number] | null {
	const inSystem = (t: string) => gridStart(t, notation) >= 0 || textLabel(t, notation) !== "";
	if (!inSystem(lines[line])) {
		let j = line;
		while (j >= b.start && !(gridStart(lines[j], notation) >= 0)) j--;
		if (j < b.start) return null;
		line = j;
	}
	// In notation a single blank line is an interior pitch step (cross it); in tab
	// any blank line separates staves (stop at it).
	const isBlank = (i: number) => (lines[i] || "").trim() === "";
	let top = line;
	let bot = line;
	while (top - 1 >= b.start) {
		if (inSystem(lines[top - 1])) { top--; continue; }
		if (notation && isBlank(top - 1) && top - 2 >= b.start && inSystem(lines[top - 2])) { top -= 2; continue; }
		break;
	}
	while (bot + 1 <= b.end) {
		if (inSystem(lines[bot + 1])) { bot++; continue; }
		if (notation && isBlank(bot + 1) && bot + 2 <= b.end && inSystem(lines[bot + 2])) { bot += 2; continue; }
		break;
	}
	return [top, bot];
}

/** Grid-row (staff/note) line indices of the system containing `line`. */
function systemGridRows(lines: string[], b: Block, line: number, notation: boolean): number[] {
	const span = systemSpan(lines, b, line, notation);
	if (!span) return [];
	const rows: number[] = [];
	for (let i = span[0]; i <= span[1]; i++) if (gridStart(lines[i], notation) >= 0) rows.push(i);
	return rows;
}

export interface Pos {
	line: number;
	ch: number;
}

export interface Edit {
	start: number; // inner block range to replace (0-based, inclusive)
	end: number;
	newInner: string[];
	cursor: { line: number; ch: number };
}

const isSep = (t: string) =>
	/^\s*=+\s*$/.test(t) || /^\s*\[.*\]\s*$/.test(t) || /^\s*(mode|clef|key|meter|unit|tuning|capo|title|transpose)\s*:/i.test(t);

/** Full line span [top, bot] of the "set of staves" around `line` — bounded by a
 *  `===` continuation line, a section, a directive, or the fence (NOT by blank
 *  lines, so it spans every stave of a multi-staff system). */
function chunkSpan(lines: string[], b: Block, line: number): [number, number] {
	let top = line;
	let bot = line;
	while (top - 1 >= b.start && !isSep(lines[top - 1])) top--;
	while (bot + 1 <= b.end && !isSep(lines[bot + 1])) bot++;
	return [top, bot];
}

/** The rows a whole-stave command works on: in notation the whole multi-staff chunk
 *  (up to ===/section/directive/fence), in tab the single system. */
function editSpan(lines: string[], b: Block, line: number, notation: boolean): [number, number] | null {
	return notation ? chunkSpan(lines, b, line) : systemSpan(lines, b, line, notation);
}

/** Append a fresh empty bar to every grid row of the current system. In notation
 *  this spans the whole multi-staff set (all staves get a bar at once); in tab it's
 *  the single system. Works on a sheet with no bars yet (adds the first barline). */
export function addBar(lines: string[], pos: Pos): Edit | null {
	const cur = pos.line;
	const b = blockAt(lines, cur);
	if (!b) return null;
	const d = directives(lines, b);
	const rows: number[] = [];
	const hlRows: number[] = [];
	const spaceRows: number[] = []; // all-space ledger rows (length>0) — kept full-width
	const span = editSpan(lines, b, cur, d.notation);
	if (!span) return null;
	const [top, bot] = span;
	for (let i = top; i <= bot; i++) {
		if (gridStart(lines[i], d.notation) >= 0) rows.push(i);
		else if (textLabel(lines[i], d.notation)) hlRows.push(i);
		else if (lines[i].length > 0 && lines[i].trim() === "") spaceRows.push(i); // ledger row (vs an empty "" stave separator)
	}
	if (!rows.length) return null;
	const inner = lines.slice(b.start, b.end + 1);
	const R = Math.max(...rows.map((r) => lines[r].length)); // current right edge
	// bar width = an existing bar's width (so it matches), else from meter/unit
	let w = 0;
	for (const r of rows) if (lines[r].includes("|")) w = Math.max(w, lastBarWidth(lines[r], d.notation));
	if (!w) w = unitsPerBar(d);
	const cursorLine = rows.includes(cur) ? cur : rows[0];
	const systemHasBars = rows.some((r) => lines[r].includes("|"));
	let cursorCh = R;
	for (const r of rows) {
		const i = r - b.start;
		const f = fillChar(lines[r], d.notation);
		const padded = lines[r] + f.repeat(Math.max(0, R - lines[r].length));
		if (padded.endsWith("|")) inner[i] = padded + f.repeat(w) + "|"; // closing-bar style: ...| -> ...|----|
		else if (padded.includes("|") || !systemHasBars) inner[i] = padded + "|" + f.repeat(w); // open style: ...- -> ...-|----
		else inner[i] = padded + f.repeat(w + 1); // ledger/accidental row in a barred system: keep aligned, no stray |
		if (r === cursorLine) cursorCh = padded.endsWith("|") ? R : R + 1;
	}
	// auto-fill H:/L: rows with spaces to the new width, so chords/lyrics can be
	// overtyped anywhere across the bar without the row being too short
	const newMax = Math.max(...rows.map((r) => inner[r - b.start].length));
	for (const r of [...hlRows, ...spaceRows]) {
		const i = r - b.start;
		if (inner[i].length < newMax) inner[i] = inner[i] + " ".repeat(newMax - inner[i].length);
	}
	return { start: b.start, end: b.end, newInner: inner, cursor: { line: cursorLine, ch: cursorCh } };
}

/** Continue the current set of staves on a new line: insert a `===` then a blank
 *  copy of the whole set (all staves, ready for the next bars). */
export function addContinuation(lines: string[], pos: Pos): Edit | null {
	const b = blockAt(lines, pos.line);
	if (!b) return null;
	const [top, bot] = chunkSpan(lines, b, pos.line);
	let rows = lines.slice(top, bot + 1);
	let s = 0;
	let e = rows.length - 1;
	while (s <= e && rows[s].trim() === "") s++;
	while (e >= s && rows[e].trim() === "") e--;
	rows = rows.slice(s, e + 1);
	if (!rows.length) return null;
	// each bar comes back at the standard meter/unit width: copying the previous
	// line's widths would turn its padding columns (zero-time spaces) into fill
	// that DOES take time, and a short pickup bar would be repeated.
	const d = directives(lines, b);
	const w = unitsPerBar(d);
	let clone = rows.map((t) => blankRow(t, d.notation, w));
	// rows with no barline (H:/L:, ledger rows) can't be rebuilt per bar: make them
	// blank space as wide as the new staff
	const R = Math.max(0, ...clone.filter((t, k) => rows[k].includes("|")).map((t) => t.length));
	clone = clone.map((t, k) => {
		if (rows[k].includes("|") || t === "") return t;
		const keep = textLabel(rows[k], d.notation);
		return keep + " ".repeat(Math.max(0, (R || rows[k].length) - keep.length));
	});
	const block = ["===", ...clone];
	const inner = lines.slice(b.start, b.end + 1);
	const at = bot - b.start + 1;
	inner.splice(at, 0, ...block);
	let fg = clone.findIndex((t) => gridStart(t, d.notation) >= 0);
	if (fg < 0) fg = 0;
	const topDoc = b.start + at + 1 + fg; // skip the === line
	const sc = gridStart(clone[fg], d.notation);
	return { start: b.start, end: b.end, newInner: inner, cursor: { line: topDoc, ch: sc >= 0 ? sc : 0 } };
}

/** Width of the last (rightmost non-empty) bar on a barred grid row. */
function lastBarWidth(text: string, notation: boolean): number {
	const s = gridStart(text, notation);
	if (s < 0) return 0;
	const bars = text.slice(s).split("|");
	for (let k = bars.length - 1; k >= 0; k--) if (bars[k].length > 0) return bars[k].length;
	return 0;
}

/** Scaffold the first staff(s) in an empty block (just directives, no grid drawn
 *  yet): a tab stave from `tuning`, or notation staves per the `clef:` list (grand
 *  = treble + gap + bass), each with one empty bar. */
function createStaves(lines: string[], b: Block, pos: Pos): Edit {
	const d = directives(lines, b);
	const w = unitsPerBar(d);
	// Left buffer so an H:/L: label (2 chars) can be prepended later with its `|`
	// aligning to the staff's opening `|` — no need to shuffle the bar over.
	const pad = "  ";
	const staff5 = () => {
		const line = pad + "|" + "-".repeat(w) + "|";
		const sp = pad + "|" + " ".repeat(w) + "|";
		return [line, sp, line, sp, line, sp, line, sp, line]; // 5 lines + 4 spaces, top→bottom
	};
	let rows: string[];
	if (d.tab) {
		const labels = [...d.tuning].reverse(); // tuning is low→high; tab rows are high→low
		rows = labels.map((l) => `${l}:  ` + "-".repeat(w));
	} else {
		rows = [];
		d.clefs.forEach((c, i) => {
			if (i) rows.push("", ""); // double-blank separates staves
			rows.push(...(c.toLowerCase() === "grand" ? [...staff5(), "", "", ...staff5()] : staff5()));
		});
	}
	const inner = lines.slice(b.start, b.end + 1);
	const at = Math.max(0, Math.min(inner.length, pos.line - b.start));
	if (at > 0 && (inner[at - 1] || "").trim() !== "") rows = ["", ...rows]; // blank after the header
	inner.splice(at, 0, ...rows);
	let fg = rows.findIndex((t) => gridStart(t, d.notation) >= 0);
	if (fg < 0) fg = 0;
	const s = gridStart(rows[fg], d.notation);
	const ch = s >= 0 ? s + (rows[fg][s] === "|" ? 1 : 0) : 0;
	return { start: b.start, end: b.end, newInner: inner, cursor: { line: b.start + at + fg, ch } };
}

/** Insert a padding column (a space) across every row of the set at the cursor's
 *  column, so rows shift together and stay aligned. The space is free padding — it
 *  doesn't advance the beat in tab OR notation (an all-space column = zero time). */
export function insertColumn(lines: string[], pos: Pos): Edit | null {
	const b = blockAt(lines, pos.line);
	if (!b) return null;
	const { notation } = directives(lines, b);
	const span = editSpan(lines, b, pos.line, notation);
	if (!span) return null;
	const [top, bot] = span;
	const c = pos.ch;
	const inner = lines.slice(b.start, b.end + 1);
	let any = false;
	for (let r = top; r <= bot; r++) {
		if (gridStart(lines[r], notation) < 0 && !textLabel(lines[r], notation)) continue; // skip blanks / other
		any = true;
		const i = r - b.start;
		const row = inner[i].length < c ? inner[i] + " ".repeat(c - inner[i].length) : inner[i];
		inner[i] = row.slice(0, c) + " " + row.slice(c);
	}
	if (!any) return null;
	return { start: b.start, end: b.end, newInner: inner, cursor: { line: pos.line, ch: c + 1 } };
}

/** Remove a padding column (at or just-left of the cursor) across every row of the
 *  set. Only removes if that column is all-space in the set (won't eat notes/bars). */
export function removeColumn(lines: string[], pos: Pos): Edit | null {
	const b = blockAt(lines, pos.line);
	if (!b) return null;
	const { notation } = directives(lines, b);
	const span = editSpan(lines, b, pos.line, notation);
	if (!span) return null;
	const [top, bot] = span;
	const rowsIdx: number[] = [];
	for (let r = top; r <= bot; r++) if (gridStart(lines[r], notation) >= 0 || textLabel(lines[r], notation)) rowsIdx.push(r);
	if (!rowsIdx.length) return null;
	const isPad = (c: number) => c >= 0 && rowsIdx.every((r) => lines[r][c] === undefined || lines[r][c] === " ");
	const rc = isPad(pos.ch) ? pos.ch : isPad(pos.ch - 1) ? pos.ch - 1 : -1;
	if (rc < 0) return null; // not a padding column
	const inner = lines.slice(b.start, b.end + 1);
	for (const r of rowsIdx) {
		const i = r - b.start;
		if (rc < inner[i].length) inner[i] = inner[i].slice(0, rc) + inner[i].slice(rc + 1);
	}
	return { start: b.start, end: b.end, newInner: inner, cursor: { line: pos.line, ch: rc } };
}

/** One-command entry: empty block -> scaffold staff; blank line -> new stave;
 *  on a grid row -> add a bar. */
export function addBarOrSystem(lines: string[], pos: Pos): Edit | null {
	const b = blockAt(lines, pos.line);
	if (!b) return null;
	const { notation } = directives(lines, b);
	let hasStaff = false;
	for (let i = b.start; i <= b.end; i++) if (gridStart(lines[i], notation) >= 0) { hasStaff = true; break; }
	if (!hasStaff) return createStaves(lines, b, pos);
	if ((lines[pos.line] || "").trim() === "") return addSystem(lines, pos);
	return addBar(lines, pos);
}

/** Add a new blank system (stave) below the current one. Tab only (derives the
 *  string rows from `tuning`, drawn high→low). */
export function addSystem(lines: string[], pos: Pos): Edit | null {
	const cur = pos.line;
	const b = blockAt(lines, cur);
	if (!b) return null;
	const { notation } = directives(lines, b);
	const span = systemSpan(lines, b, cur, notation);
	if (!span) return null;
	// clone the WHOLE system emptied — staff lines, interior blanks, and the
	// H:/L: rows (keeping their labels) — so the new stave has the same scaffolding.
	const [top, bot] = span;
	const clone: string[] = [];
	for (let i = top; i <= bot; i++) clone.push(blankRow(lines[i], notation));
	// 2 empty lines separate staves (ledger notes reach at most 1 empty line out,
	// so a 2-line gap keeps the staves distinct). Pad both sides.
	const block = ["", "", ...clone, "", ""];
	const inner = lines.slice(b.start, b.end + 1);
	const at = bot - b.start + 1;
	inner.splice(at, 0, ...block);
	// cursor on the first staff/note row of the new stave (skip leading H:/L:)
	let firstGrid = clone.findIndex((t) => gridStart(t, notation) >= 0);
	if (firstGrid < 0) firstGrid = 0;
	const topDoc = b.start + at + 2 + firstGrid;
	const s = gridStart(clone[firstGrid], notation);
	return { start: b.start, end: b.end, newInner: inner, cursor: { line: topDoc, ch: s >= 0 ? s : 0 } };
}

/** Empty a row: keep its label/gutter and barlines, replace content with fill.
 *  Handles staff/note rows, H:/L: rows, and blank interior rows. */
function blankRow(text: string, notation: boolean, barWidth = 0): string {
	if (text.trim() === "") return "";
	// barWidth > 0: every non-empty bar segment is rebuilt at that width
	const fill = (body: string, f: string) =>
		barWidth > 0 ? body.split("|").map((seg) => (seg.length ? f.repeat(barWidth) : "")).join("|") : body.replace(/[^|]/g, f);
	const label = textLabel(text, notation); // H:/L: -> keep label, blank chords/lyrics (space)
	if (label) return label + fill(text.slice(label.length), " ");
	const s = gridStart(text, notation);
	const f = fillChar(text, notation);
	// labelled row (tab `e:`) -> keep the label; otherwise keep the leading gutter
	// (the spaces before an opening `|`) so it isn't turned into dashes.
	const keep = s > 0 ? s : text.match(/^\s*/)![0].length;
	return text.slice(0, keep) + fill(text.slice(keep), f);
}

/** Align every system in the block: pad each row's bars to the per-column max so
 *  barlines `|` line up across all rows. */
export function formatBlock(lines: string[], pos: Pos): Edit | null {
	const b = blockAt(lines, pos.line);
	if (!b) return null;
	const inner = lines.slice(b.start, b.end + 1);
	const { notation } = directives(lines, b);
	// group consecutive grid rows into systems
	let i = 0;
	while (i < inner.length) {
		if (gridStart(inner[i], notation) < 0) {
			i++;
			continue;
		}
		let j = i;
		while (j + 1 < inner.length && gridStart(inner[j + 1], notation) >= 0) j++;
		alignRows(inner, range(i, j), notation);
		i = j + 1;
	}
	return { start: b.start, end: b.end, newInner: inner, cursor: { line: pos.line, ch: 0 } };
}

/** Remove the bar the cursor sits in from every grid row of the system. */
export function removeBar(lines: string[], pos: Pos): Edit | null {
	const b = blockAt(lines, pos.line);
	if (!b) return null;
	const { notation } = directives(lines, b);
	const rows = systemGridRows(lines, b, pos.line, notation);
	if (!rows.length) return null;
	const inner = lines.slice(b.start, b.end + 1);
	const idxs = rows.map((r) => r - b.start);
	alignRows(inner, idxs, notation); // equalise bar counts first
	// which bar is the cursor in? count `|` before the cursor on its row
	const curIdx = pos.line - b.start;
	const onRow = idxs.includes(curIdx) ? curIdx : idxs[0];
	const s = gridStart(inner[onRow], notation);
	const ch = pos.line - b.start === onRow ? Math.max(pos.ch, s) : s;
	const before = inner[onRow].slice(s, ch);
	const barIndex = (before.match(/\|/g) || []).length;
	let newCh = s;
	for (const i of idxs) {
		const s2 = gridStart(inner[i], notation);
		const bars = inner[i].slice(s2).split("|");
		if (bars.length <= 1) continue;
		bars.splice(Math.min(barIndex, bars.length - 1), 1);
		inner[i] = inner[i].slice(0, s2) + bars.join("|");
		if (i === onRow) {
			// cursor at the start of the bar that shifted into this slot
			const keep = bars.slice(0, Math.min(barIndex, bars.length)).join("|");
			newCh = s2 + keep.length + (barIndex > 0 && barIndex <= bars.length ? 1 : 0);
		}
	}
	return { start: b.start, end: b.end, newInner: inner, cursor: { line: pos.line, ch: newCh } };
}

function range(a: number, b: number): number[] {
	const out = [];
	for (let i = a; i <= b; i++) out.push(i);
	return out;
}

/** Pad each row's bars to the per-column max so barlines line up across rows. */
function alignRows(inner: string[], idxs: number[], notation: boolean) {
	const rows = idxs.map((i) => {
		const s = gridStart(inner[i], notation);
		return { i, label: inner[i].slice(0, s), bars: inner[i].slice(s).split("|"), fill: fillChar(inner[i], notation) };
	});
	const nb = Math.max(...rows.map((r) => r.bars.length));
	const widths: number[] = [];
	for (let k = 0; k < nb; k++) widths[k] = Math.max(0, ...rows.map((r) => (r.bars[k] !== undefined ? r.bars[k].length : 0)));
	for (const r of rows) {
		const out: string[] = [];
		for (let k = 0; k < nb; k++) {
			const seg = r.bars[k] !== undefined ? r.bars[k] : "";
			out.push(seg + r.fill.repeat(widths[k] - seg.length));
		}
		inner[r.i] = r.label + out.join("|");
	}
}
