# Upload GitHub Release Assets

[![GitHub release](https://img.shields.io/github/v/release/chihqiang/upload-asset-action?style=flat-square)](https://github.com/chihqiang/upload-asset-action/releases)
[![License](https://img.shields.io/github/license/chihqiang/upload-asset-action?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-20+-339933?style=flat-square&logo=nodedotjs)](package.json)

A GitHub Action that uploads assets to a GitHub release, with support for cross-repo uploads, auto-generated release notes, and upload retry.

## Features

- **Upload one or multiple files** to the release associated with the current tag
- **Cross-repo uploads** — specify a different `repo` to upload assets to another repository
- **Auto-creates the tag** on the target repository if it doesn't exist
- **Auto-generates release notes** when no `release_body` is provided (via GitHub's [generate-notes API](https://docs.github.com/en/rest/releases/releases#generate-release-notes-content-for-a-release))
- **Glob pattern support** (e.g., `*.sha256`, `dist/**`)
- **Overwrite existing assets** — deletes assets with the same name before uploading, avoiding duplication errors
- **Retry on failure** — exponential backoff (3 attempts), with HTTP 422 treated as non-retriable
- **Immutable release handling** — creates releases as drafts, uploads assets, then publishes to comply with GitHub's [immutable release](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) restriction
- **Outputs** release ID, file list, and download URLs for downstream steps

## Usage

### Inputs

| Name | Description | Required |
| --- | --- | --- |
| `token` | GitHub token with `repo` scope (default: `${{ github.token }}`) | No |
| `files` | Space-separated list of files or glob patterns (default: `${{ env.GOBUILD_FILES }}`) | No |
| `tag` | Git tag name to upload assets to (default: `github.ref_name`) | No |
| `repo` | Target repository in format `owner/repo` (default: current repository) | No |
| `release_body` | Release description body (leave empty to auto-generate release notes) | No |

### Outputs

| Name | Description |
| --- | --- |
| `id` | Release ID |
| `files` | Uploaded file names, one per line |
| `download_urls` | Download URLs of uploaded assets, one per line |

### Required Permissions

When using the default `${{ github.token }}`, your workflow needs the following permission:

| Permission | Scope |
| --- | --- |
| `contents: write` | Create releases and upload assets |

If you use a PAT (Personal Access Token) with `repo` scope, permissions are not needed.

### Example workflow

> **Important**: GitHub enforces [immutable releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) — once a release is published, assets cannot be uploaded to it. This action automatically creates releases as drafts, uploads assets, then publishes them to comply with this restriction. Therefore, trigger your workflow on **tag pushes** (`push: tags`) so this action creates the release, rather than on `release: [published]`.

```yaml
name: Upload Release Assets

on:
  push:
    tags:
      - 'v*'

jobs:
  upload:
    runs-on: ubuntu-latest
    permissions:
      contents: write

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Build
        run: |
          tar czf dist/app.tar.gz ./dist
          sha256sum dist/app.tar.gz > dist/app.sha256

      - name: Upload release assets
        uses: chihqiang/upload-asset-action@main
        with:
          files: |
            dist/app.tar.gz
            dist/*.sha256
```

### Cross-repo upload

Upload assets to a different repository. Note that the default `${{ github.token }}` is scoped to the current repository only, so you **must** provide a PAT (Personal Access Token) with `repo` scope via the `token` input for cross-repo uploads.

```yaml
- name: Upload assets to another repo
  uses: chihqiang/upload-asset-action@main
  with:
    token: ${{ secrets.GH_TOKEN }}
    files: build/output.zip
    repo: other-org/other-repo
    tag: v1.0.0
```

### Auto-generated release notes

If you omit the `release_body` input, this action will automatically generate release notes using GitHub's [generate-release-notes API](https://docs.github.com/en/rest/releases/releases#generate-release-notes-content-for-a-release), which aggregates merged pull requests and commits since the last release.

```yaml
- name: Upload with auto-generated release notes
  uses: chihqiang/upload-asset-action@main
  with:
    files: dist/*.zip
    # release_body is omitted — notes will be auto-generated
```

## How it works

This action follows a **draft-first** strategy to work around GitHub's immutable release restriction:

1. **Validate event** — only `push` (tag pushes) and `release` events are accepted; branch pushes are silently skipped.
2. **Collect files** — reads the `files` input and `GOBUILD_FILES` environment variable, expands glob patterns using the `glob` library.
3. **Check immutable releases** — queries the repository's immutable releases setting. If enabled, the action deletes any existing published release and recreates it as a draft before uploading.
4. **Ensure release** — creates a new draft release (or reuses an existing draft). If the tag doesn't exist yet, it is created on the latest commit of the default branch.
5. **Upload assets** — for each file: deletes any existing asset with the same name, then uploads with exponential backoff retry (1s → 2s → 4s). File existence is checked before upload. Uploads run concurrently via `Promise.allSettled`.
6. **Publish release** — converts the draft release to published. If the tag was previously used by an immutable release, GitHub may refuse to publish — the action warns and leaves the draft for manual publishing.
7. **Set outputs** — exposes the release ID, uploaded file names, and download URLs for downstream workflow steps.

## Development

### Prerequisites

- Node.js 20+
- npm

### Setup

```bash
npm install
```

### Build

```bash
npm run build
```

This compiles TypeScript from `src/` to `dist/index.js` using Vite, with Node.js 20 as target.

### Test

```bash
npm test            # Run all tests once
npm run test:watch  # Run tests in watch mode
```

Tests are written with Vitest and live in the `tests/` directory:

| Test file | Coverage |
|-----------|----------|
| `tests/config.test.ts` | Input parsing, validation, event validation (10 tests) |
| `tests/collector.test.ts` | File collection, deduplication, env var merging (4 tests) |
| `tests/release.test.ts` | Release lifecycle, upload retry, immutable release handling (19 tests) |


## Release workflow

This repository uses an automated CI pipeline to keep the built `dist/index.js` in sync with the source code.

### CI pipeline

On every push to the `main` branch, the workflow in `.github/workflows/npm.yml` runs:

1. **Checkout** — fetches the full git history
2. **Setup Node.js** — installs Node.js 20 with npm cache
3. **Install dependencies** — `npm ci`
4. **Run tests** — `npm test`
5. **Run build** — `npm run build` (Vite → outputs `dist/index.js`)
6. **Check for dist changes** — uses `git diff` to detect if `dist/` changed after the build
7. **Auto-commit** — if `dist/` changed, it commits and pushes the update with message `chore: build and update dist`

This means contributors only need to modify `src/` files. The `dist/` bundle is automatically rebuilt and committed by the CI — no need to build manually before submitting a pull request.

> **Note**: If you receive a failing CI due to a stale `dist/`, simply run `npm run build` locally and commit the result, or push a new commit and let the CI fix it.

### Cutting a new release

To publish a new version of this action to the GitHub Marketplace:

1. Update `package.json` with the new version number
2. Commit the change
3. Create a git tag matching the version:

   ```bash
   git tag v1.0.1
   git push origin v1.0.1
   ```

4. The CI on `main` builds and updates `dist/` automatically
5. GitHub will prompt you to create a release from the tag — or use the [create-release](https://github.com/chihqiang/upload-asset-action/releases/new) page
6. Users reference the new version by tag: `uses: chihqiang/upload-asset-action@v1.0.1`

### Versioning strategy

This action follows [semantic versioning](https://semver.org/):

- **Patch** (`v1.0.1`) — bug fixes, non-breaking improvements
- **Minor** (`v1.1.0`) — new features, backward compatible
- **Major** (`v2.0.0`) — breaking changes to inputs or behavior

Users should pin to a specific major version (e.g., `@v1`) or a full version tag (e.g., `@v1.0.1`) for production workflows.

## Contributing

Contributions are welcome! Please open an issue or pull request on [GitHub](https://github.com/chihqiang/upload-asset-action).

Before submitting, make sure:

- All tests pass (`npm test`)
- The build completes (`npm run build`)

## License

Apache License 2.0 — see [LICENSE](LICENSE) for details.
