// node --test scripts/renovate-changeset.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { packagesFor, describe, changeset } = require('./renovate-changeset');

const PKG = 'obsidian-music-notation';

test('packagesFor picks the plugin when shipping code changed', () => {
  assert.deepStrictEqual(packagesFor(['package.json', 'package-lock.json']), [PKG]);
  assert.deepStrictEqual(packagesFor(['src/main.ts']), [PKG]);
  assert.deepStrictEqual(packagesFor(['esbuild.config.mjs']), [PKG]);
  assert.deepStrictEqual(packagesFor(['.github/workflows/ci.yml']), []);
  assert.deepStrictEqual(packagesFor(['scripts/smoke.mjs', 'README.md']), []);
  assert.deepStrictEqual(packagesFor(['srcfoo']), []);
});

test('describe turns the branch into a changelog line', () => {
  assert.strictEqual(describe('renovate/verovio-7.x'), 'verovio 7.x');
  assert.strictEqual(describe('renovate/npm-dependencies'), 'npm-dependencies');
});

test('changeset is a patch, or null when nothing ships', () => {
  assert.strictEqual(
    changeset('renovate/verovio-7.x', ['package.json', 'package-lock.json']),
    `---\n"${PKG}": patch\n---\n\nDependency update: verovio 7.x.\n`,
  );
  assert.strictEqual(changeset('renovate/github-actions', ['.github/workflows/release.yml']), null);
});

test('the script writes the changeset for the uncommitted changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'renovate-cs-'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.mkdirSync(path.join(dir, '.changeset'));
  fs.copyFileSync(path.join(__dirname, 'renovate-changeset.js'), path.join(dir, 'scripts', 'renovate-changeset.js'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"dependencies":{"verovio":"^7.0.0"}}\n');

  execFileSync('node', ['scripts/renovate-changeset.js', 'renovate/npm-dependencies'], { cwd: dir });
  assert.strictEqual(
    fs.readFileSync(path.join(dir, '.changeset', 'renovate-npm-dependencies.md'), 'utf8'),
    `---\n"${PKG}": patch\n---\n\nDependency update: npm-dependencies.\n`,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
