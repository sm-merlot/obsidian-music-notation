#!/usr/bin/env node
// Run after `changeset version` (npm run version): copies package.json's new
// version into manifest.json, which Obsidian reads, and records it in
// versions.json against the manifest's minAppVersion, as Obsidian's plugin
// updater expects.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const write = (f, data) => fs.writeFileSync(path.join(root, f), JSON.stringify(data, null, '\t') + '\n');

const { version } = read('package.json');
const manifest = read('manifest.json');
manifest.version = version;
write('manifest.json', manifest);

const versionsFile = path.join(root, 'versions.json');
const versions = fs.existsSync(versionsFile) ? read('versions.json') : {};
versions[version] = manifest.minAppVersion;
write('versions.json', versions);
console.log(`manifest.json and versions.json at ${version}`);
