#!/usr/bin/env node
// Renovate runs this after it updates a branch (postUpgradeTasks in
// renovate.json), in the repo with the updated files not yet committed:
//
//   node scripts/renovate-changeset.js <branch name>
//
// It writes .changeset/renovate-<branch>.md, a patch bump for each package
// whose shipping code the update touched, so the changeset check passes and
// the bump is in the next release's changelog. An update that touches
// nothing shipped (CI, tooling) gets no changeset. The paths match
// .github/workflows/changeset-check.yml.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// What ends up in the released plugin (main.js, manifest.json, styles.css).
// Every npm package is bundled into main.js by esbuild, so package.json and
// the lockfile count too.
const SHIPPING = {
  'obsidian-music-notation': [
    'src/', 'styles.css', 'manifest.json', 'esbuild.config.mjs', 'tsconfig.json',
    'package.json', 'package-lock.json',
  ],
};

/// Packages whose shipping code is among [files].
function packagesFor(files) {
  return Object.keys(SHIPPING).filter((pkg) =>
    files.some((f) => SHIPPING[pkg].some((p) => f === p || (p.endsWith('/') && f.startsWith(p)))));
}

/// "renovate/org.jetbrains.kotlin.android-2.x" -> "org.jetbrains.kotlin.android 2.x".
function describe(branch) {
  return branch.replace(/^renovate\//, '').replace(/-(v?\d+(\.\w+)*)$/, ' $1');
}

function changeset(branch, files) {
  const pkgs = packagesFor(files);
  if (pkgs.length === 0) return null;
  const header = pkgs.map((p) => `"${p}": patch`).join('\n');
  return `---\n${header}\n---\n\nDependency update: ${describe(branch)}.\n`;
}

/// Paths git reports as changed (modified, added, renamed) in [cwd].
function changedFiles(cwd) {
  const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd, encoding: 'utf8' });
  return out.split('\n').filter(Boolean).map((l) => l.slice(3).split(' -> ').pop());
}

function main() {
  const branch = process.argv[2];
  if (!branch) {
    console.error('usage: renovate-changeset.js <branch name>');
    process.exit(2);
  }
  const root = path.resolve(__dirname, '..');
  const file = path.join(root, '.changeset', `${branch.replace(/[^\w.-]+/g, '-')}.md`);
  const files = changedFiles(root).filter((f) => !f.startsWith('.changeset/'));
  const body = changeset(branch, files);
  if (!body) {
    console.log('No shipping code changed; no changeset.');
    return;
  }
  fs.writeFileSync(file, body);
  console.log(`Wrote ${path.relative(root, file)}`);
}

if (require.main === module) main();

module.exports = { packagesFor, describe, changeset };
