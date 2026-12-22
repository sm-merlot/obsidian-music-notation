// CodeMirror 6 editing helpers for `music` code blocks. ASCII grids are a fixed
// coordinate system, so the editor should stop fighting alignment:
//   - OVERTYPE on grid rows: typing a char replaces the one under the cursor
//     (so a fret overwrites the `-` instead of shoving the row right). At the end
//     of a line it appends as normal, so you can still extend a row.
//   - revert "." -> " " inside the grid (kills the macOS double-space->". ").
//   - plain Enter (no auto-indent / list continuation) inside the block.
//   - Shift+Space: open a gap -- insert the row's fill at the cursor, pushing the
//     rest of THIS row right (the inverse of Shift+Delete / Shift+Backspace).
//   - Insert (macOS reports a PC Insert key as "Help"): toggle insert mode, where
//     typing/Backspace/Delete behave like a normal editor. An INS panel shows.
// All scoped to ```music blocks only; `music-verovio` (raw XML/ABC) is left alone.
import { EditorState, Prec, Text, Extension, StateField, StateEffect } from "@codemirror/state";
import { keymap, showPanel, EditorView, Panel, KeyBinding } from "@codemirror/view";
import { gridStart, fillChar, modeOf, textLabel } from "./grid-ops";

/** Inner line ranges (1-based, inclusive) of every ```music fenced block. */
function musicBlocks(doc: Text): Array<{ start: number; end: number }> {
	const out: Array<{ start: number; end: number }> = [];
	let openLine = 0;
	let ch = "";
	let len = 0;
	for (let i = 1; i <= doc.lines; i++) {
		const text = doc.line(i).text;
		const fm = text.match(/^\s*([`~]{3,})(.*)$/);
		if (!fm) continue;
		const marker = fm[1];
		const info = fm[2].trim();
		if (!openLine) {
			if (info === "music") {
				openLine = i;
				ch = marker[0];
				len = marker.length;
			}
		} else if (marker[0] === ch && marker.length >= len && info === "") {
			out.push({ start: openLine + 1, end: i - 1 });
			openLine = 0;
		}
	}
	if (openLine) out.push({ start: openLine + 1, end: doc.lines }); // still being typed
	return out;
}

export function inMusicBlock(state: EditorState, pos: number): boolean {
	return musicAt(state, pos) !== null;
}

/** The music block around `pos` (null = not in one). `notation`: whether `A:`/`D:`
 *  rows are markings; in tab they're strings. */
function musicAt(state: EditorState, pos: number): { notation: boolean } | null {
	const n = state.doc.lineAt(pos).number;
	const b = musicBlocks(state.doc).find((b) => n >= b.start && n <= b.end);
	if (!b) return null;
	for (let i = b.start; i <= b.end; i++) {
		const mode = modeOf(state.doc.line(i).text);
		if (mode !== null) return { notation: mode === "notation" };
	}
	return { notation: false };
}

// Column where overtype content begins: after an `H:`/`L:` label, else the grid
// content start (-1 = not an overtype row).
function contentStart(text: string, notation: boolean): number {
	return textLabel(text, notation).length || gridStart(text, notation);
}
// Fill char for overtype/backspace restore: space on H:/L: (and note) rows, `-` on
// dash/string rows.
function fillFor(text: string, notation: boolean): string {
	return textLabel(text, notation) ? " " : fillChar(text, notation);
}

// Insert mode: per-editor toggle. While on, the overtype filter and the fill-style
// Backspace/Delete stand aside so the row shifts like ordinary text.
const toggleInsert = StateEffect.define<null>();
function insertPanel(): Panel {
	const dom = document.createElement("div");
	dom.className = "music-insert-mode";
	dom.textContent = "INS \u2014 music insert mode (Insert to leave)";
	return { dom };
}
const insertMode = StateField.define<boolean>({
	create: () => false,
	update: (on, tr) => {
		for (const e of tr.effects) if (e.is(toggleInsert)) on = !on;
		return on;
	},
	provide: (f) => showPanel.from(f, (on) => (on ? insertPanel : null)),
});
function runToggleInsert(view: EditorView): boolean {
	if (!inMusicBlock(view.state, view.state.selection.main.head)) return false;
	view.dispatch({ effects: toggleInsert.of(null) });
	return true;
}
function plainDelete(view: EditorView, from: number, to: number, anchor: number, ev: string): true {
	view.dispatch(view.state.update({ changes: { from, to }, selection: { anchor }, scrollIntoView: true, userEvent: ev }));
	return true;
}

// Overtype single-cursor typing on a grid OR H:/L: row: replace the char under the
// cursor (keeps columns aligned); at end-of-line it appends as normal.
const gridInput = EditorState.transactionFilter.of((tr) => {
	if (!tr.docChanged || !tr.isUserEvent("input")) return tr;
	if (tr.startState.selection.ranges.length !== 1) return tr;
	if (tr.startState.field(insertMode, false)) return tr; // insert mode: plain typing

	const doc = tr.startState.doc;
	let handled = true;
	let changed = false;
	let newChange: { from: number; to: number; insert: string } | null = null;

	tr.changes.iterChanges((fromA, toA, _fromB, _toB, ins) => {
		const insText = ins.toString();
		// only a pure single-char-ish insertion (no replacement, no newline)
		if (fromA !== toA || insText === "" || insText.includes("\n")) {
			handled = false;
			return;
		}
		const music = musicAt(tr.startState, fromA);
		if (!music) {
			handled = false;
			return;
		}
		const line = doc.lineAt(fromA);
		const os = contentStart(line.text, music.notation); // grid OR H:/L: content
		// overtype: replace the char under the cursor, in grid/H:/L: content only and
		// never past the end of the line (so appending still works)
		if (os < 0 || fromA - line.from < os || fromA >= line.to) {
			handled = false;
			return;
		}
		newChange = { from: fromA, to: Math.min(line.to, fromA + insText.length), insert: insText };
		changed = true;
	});

	if (!handled || !changed || !newChange) return tr;
	const c = newChange as { from: number; to: number; insert: string };
	return {
		changes: c,
		selection: { anchor: c.from + c.insert.length },
		scrollIntoView: true,
		userEvent: "input.type",
	};
});

const gridKeys = (extra: KeyBinding[]) => Prec.highest(
	keymap.of([
		...extra,
		{ key: "Insert", run: runToggleInsert },
		{ key: "Help", run: runToggleInsert }, // macOS name for a PC keyboard's Insert
		// Shift+Space: open a one-char gap in grid/H:/L: content -- insert the row's
		// fill (`-` or space) at the cursor, push the rest of this row right, cursor
		// stays on the new fill so the next keystroke overtypes it.
		{
			key: "Shift-Space",
			run: (view) => {
				const { state } = view;
				const sel = state.selection.main;
				if (state.selection.ranges.length !== 1 || !sel.empty) return false;
				const pos = sel.head;
				const music = musicAt(state, pos);
				if (!music) return false;
				const line = state.doc.lineAt(pos);
				const os = contentStart(line.text, music.notation);
				if (os < 0 || pos - line.from < os) return false;
				view.dispatch(state.update({ changes: { from: pos, insert: fillFor(line.text, music.notation) }, selection: { anchor: pos }, scrollIntoView: true, userEvent: "music.gap" }));
				return true;
			},
		},
		// Enter inside a music block:
		//   - on a staff / ledger-with-notes row -> drop a fresh ledger row below,
		//     all spaces and the same width, cursor in the same column (so you can
		//     overtype a note above/below the staff without shoving anything);
		//   - on an already all-space ledger row -> drop a truly empty row below
		//     (escape hatch to start a new staff);
		//   - anywhere else (directives, sections, H:/L:) -> a bare newline (no
		//     auto-indent / list continue).
		{
			key: "Enter",
			run: (view) => {
				const { state } = view;
				const sel = state.selection.main;
				if (state.selection.ranges.length !== 1 || !sel.empty) return false;
				const music = musicAt(state, sel.head);
				if (!music) return false;
				const line = state.doc.lineAt(sel.head);
				const allSpace = line.text.length > 0 && line.text.trim() === "";
				if (allSpace) {
					// already on a blank ledger row -> empty row below, cursor at its start
					view.dispatch(state.update({ changes: { from: line.to, insert: "\n" }, selection: { anchor: line.to + 1 }, scrollIntoView: true, userEvent: "input" }));
					return true;
				}
				if (gridStart(line.text, music.notation) >= 0) {
					// staff / ledger row -> all-space ledger row below, same column
					const ch = sel.head - line.from;
					const spaces = " ".repeat(line.text.length);
					view.dispatch(state.update({ changes: { from: line.to, insert: "\n" + spaces }, selection: { anchor: line.to + 1 + ch }, scrollIntoView: true, userEvent: "input" }));
					return true;
				}
				view.dispatch(state.update(state.replaceSelection("\n"), { scrollIntoView: true, userEvent: "input" }));
				return true;
			},
		},
		// Backspace mirrors overtype: inside a grid row, turn the char to the left
		// into `-` and step left (so columns stay aligned). At the very end of the
		// row, or in the label, fall back to a normal delete.
		{
			key: "Backspace",
			run: (view) => {
				const { state } = view;
				const sel = state.selection.main;
				if (state.selection.ranges.length !== 1 || !sel.empty) return false;
				const pos = sel.head;
				const music = musicAt(state, pos);
				if (!music) return false;
				const line = state.doc.lineAt(pos);
				if (pos === line.from) return false; // line start -> default (join lines)
				if (state.field(insertMode, false)) return plainDelete(view, pos - 1, pos, pos - 1, "delete.backward");
				const os = contentStart(line.text, music.notation);
				const col = pos - line.from;
				if (os >= 0 && col > os && pos < line.to) {
					// grid/H:/L: content: restore the row's own fill (`-` on dash rows,
					// space on note + H:/L: rows), stepping over an existing fill / barline
					const fill = fillFor(line.text, music.notation);
					const prev = state.doc.sliceString(pos - 1, pos);
					if (prev === fill || prev === "|") {
						view.dispatch(state.update({ selection: { anchor: pos - 1 }, scrollIntoView: true }));
					} else {
						view.dispatch(state.update({ changes: { from: pos - 1, to: pos, insert: fill }, selection: { anchor: pos - 1 }, scrollIntoView: true, userEvent: "delete.backward" }));
					}
					return true;
				}
				// anywhere else in the block (gutter, EOL, H:/L:, directives): delete a
				// single character, never a soft-tab's worth of spaces
				view.dispatch(state.update({ changes: { from: pos - 1, to: pos }, selection: { anchor: pos - 1 }, scrollIntoView: true, userEvent: "delete.backward" }));
				return true;
			},
		},
		// Delete mirrors Backspace forward: inside a grid row, turn the char UNDER the
		// cursor into the row's fill and leave the cursor put (so the row keeps its
		// columns instead of shuffling left). Steps right over an existing fill /
		// barline. In the label, or at end-of-line, falls back to a normal delete.
		{
			key: "Delete",
			run: (view) => {
				const { state } = view;
				const sel = state.selection.main;
				if (state.selection.ranges.length !== 1 || !sel.empty) return false;
				const pos = sel.head;
				const music = musicAt(state, pos);
				if (!music) return false;
				const line = state.doc.lineAt(pos);
				if (pos === line.to) return false; // line end -> default (join next line)
				if (state.field(insertMode, false)) return plainDelete(view, pos, pos + 1, pos, "delete.forward");
				const os = contentStart(line.text, music.notation);
				const col = pos - line.from;
				if (os >= 0 && col >= os) {
					const fill = fillFor(line.text, music.notation);
					const cur = state.doc.sliceString(pos, pos + 1);
					if (cur === fill || cur === "|") {
						view.dispatch(state.update({ selection: { anchor: pos + 1 }, scrollIntoView: true }));
					} else {
						view.dispatch(state.update({ changes: { from: pos, to: pos + 1, insert: fill }, selection: { anchor: pos }, scrollIntoView: true, userEvent: "delete.forward" }));
					}
					return true;
				}
				// elsewhere in the block (gutter, label, directives): delete a single char
				view.dispatch(state.update({ changes: { from: pos, to: pos + 1 }, selection: { anchor: pos }, scrollIntoView: true, userEvent: "delete.forward" }));
				return true;
			},
		},
	])
);

export function musicGridExtension(extraKeys: KeyBinding[] = []): Extension {
	return [insertMode, gridInput, gridKeys(extraKeys)];
}
