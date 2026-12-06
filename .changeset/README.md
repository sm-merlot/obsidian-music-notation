# Changesets

Each PR that changes the plugin adds a changeset describing it for the changelog:

```sh
npx changeset
```

Pick `patch` for fixes, `minor` for new features, `major` for anything that breaks existing
notes (syntax a sheet relies on stops rendering). Write the summary for someone using the plugin.

"Changes the plugin" means anything that ends up in the release: `src/`, `styles.css`,
`manifest.json`, the build config, and npm packages (esbuild bundles them all into `main.js`).
CI, tests, scripts and docs need none; the Changeset check says which.

Renovate PRs that touch shipping code add their own changeset (`scripts/renovate-changeset.js`).

On `main`, the Version workflow keeps a "chore: version packages" PR open that collects the
pending changesets. Merging it bumps `package.json`, `manifest.json` and `versions.json`,
writes `CHANGELOG.md`, tags the version (bare, like `0.2.81`: Obsidian needs the tag to match
`manifest.json`) and runs the Release workflow, which publishes the GitHub release.
