#!/usr/bin/env node
// Creates and pushes the tag for package.json's version: bare (0.2.81, no
// "v"), because Obsidian's release must match manifest.json's version.
// Idempotent: exits cleanly if the tag already exists. Writes tag=<version>
// to $GITHUB_OUTPUT when it creates one, so the Version workflow knows to run
// the release.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const { version: tag } = require(path.join(__dirname, '..', 'package.json'));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });

if (git('tag', '--list', tag).trim() === tag) {
  console.log(`Tag ${tag} already exists, nothing to do.`);
  process.exit(0);
}

git('tag', tag);
git('push', 'origin', tag);
console.log(`Created and pushed tag ${tag}`);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `tag=${tag}\n`);
