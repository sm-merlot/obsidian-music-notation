// Loads the plugin class from src/main.ts without Obsidian: esbuild bundles it
// against stand-ins for the obsidian module, so tests can call its real methods.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import esbuild from "esbuild";

const root = join(import.meta.dirname, "..");
const OBSIDIAN = ["ItemView", "MarkdownRenderChild", "Modal", "Notice", "Plugin", "PluginSettingTab", "Setting", "TFile"]
	.map((c) => `export class ${c} { register() {} }`)
	.join("\n") + "\nexport const Platform = {};\nexport const setIcon = () => {};\n";

export async function loadPlugin(entry = join(root, "src/main.ts")) {
	// inside the repo, so the bundle finds node_modules
	const dir = mkdtempSync(join(root, ".test-plugin-"));
	try {
		const outfile = join(dir, "main.mjs");
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: "esm",
			external: ["verovio/*", "@codemirror/*"],
			outfile,
			plugins: [{
				name: "obsidian-stub",
				setup(b) {
					b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
					b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: OBSIDIAN }));
				},
			}],
		});
		return (await import(pathToFileURL(outfile))).default;
	} finally {
		rmSync(dir, { recursive: true });
	}
}
