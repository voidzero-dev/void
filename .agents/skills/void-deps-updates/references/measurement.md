# Comparing fresh production installs

The helper packs every public package from the built checkout, serves them through the repo’s temporary registry, runs `npm install --omit=dev` in a fresh consumer, and verifies that the installed platform runtime reports the expected version. Use the same Node/npm, OS, architecture and install options on both sides. Keep the generated tarballs, consumer lockfile and `footprint.json` from each run.

## Older releases

The checkout passed to `--repo` must supply compatible `.github/scripts/packed-registry.mjs` tooling and a packaged platform runtime that the helper can verify. Build the tag with its own locked dependencies and generated artifacts. If it predates those interfaces, use a fresh consumer install of the published release as a baseline and label its provenance. A fresh install resolves external ranges as of today. The historical consumer lockfile is needed to reproduce the exact dependencies someone installed at the time.

Use `--archives <dir>` to remeasure a saved set of Void tarballs. This fixes the Void package inputs. External package versions can still move between runs.

## Reading footprint.json

- **`uniqueMiB`** measures the regular-file contents of the consumer’s `node_modules`, counting each hardlinked inode once and skipping symlinks. One MiB is 1,048,576 bytes. Use this for the before/after delta.
- **`diskMiB`** measures filesystem allocation where available. A tarball’s compressed size, a workspace install and filesystem allocation each answer a different question.
- **`runtimes`** gives installed paths and versions for Miniflare, workerd and related tools. Use the consumer’s lockfile or `npm explain` in that directory to identify which parent pulled in a duplicate. An extra runtime in the workspace’s development graph alone does not increase the consumer install size.
- **`largeFiles`** identifies individual files over 10 MiB. Inspect it when the runtime graph looks aligned and size still grows.

For example, the update from `11d73a6a1` to `8b888f4d7` reduced the macOS arm64 consumer install from 563.63 to 368.84 MiB on Node 24.22.1. The consumer ended up with one Miniflare and one workerd. The workspace still recorded an older development runtime.
