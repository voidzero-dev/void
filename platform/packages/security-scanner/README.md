# @voidcloud/security-scanner

The scanner runner for security audits on deploy (design doc
[0095](../../meta/design-docs/0095-security-audits.md)). It runs inside the
scanner container, which has no internet. `vp pack` builds one Node file,
`dist/runner.mjs`, with no runtime dependencies.

## Contract with the controller

```
controller ──stdin tar──► node runner.mjs --stdin-tar [--root /scan]
                           │ unpack: task.json, input/**, memory/** (regular files only)
                           │ hunt session ─► ≤ 10 verify sessions (fresh each)
                           │   model calls: POST http://model.void.internal/v1/chat/completions
                           ▼
                          /scan/out/findings.json   then   /scan/out/status.json (renamed in whole)
```

- Probe: `node runner.mjs --self-test` prints one JSON line (uid, model route
  answer, egress targets, credential-like env names) for probe checks 2 and 3.
- Start: a short argv, input on stdin. Exit 0 means `status.json` was written,
  whatever the scan status. SIGTERM ends the session (or the tar read) and writes `timed_out`.
- `task.json` (version 1): `scan_id`, `attempt`, `engine`
  (`void_loop` | `agent_sdk` | `codex_sdk`), `model`, `tier`
  (`source_diff` | `built_diff` | `full`), `changed_files` (relative to
  `/scan/input`), optional `limits.max_turns` (≤ 1000, a runaway guard, not a budget) and
  `limits.max_verify` (≤ 10). A verify session gets at most 30 turns, or `max_turns` if
  lower. A hunt's length is set by budget shares (below), not turns. Unknown fields are ignored.
- The tar may hold only `task.json`, `input/…` and `memory/…`. Symlinks, links,
  devices, `..`, absolute paths and duplicates refuse the whole input
  (`failed`, `error_class: input_invalid`).
- `findings.json`: `{schema_version: 1, run_status, findings, notes}`, records as in
  `src/runner/report.ts`, checked by `validate-findings.ts` (≤ 5 MiB, ≤ 1,000 records,
  no unknown fields). The API repeats the check before ingest.
- `status.json`: `status` (`succeeded` | `incomplete` | `failed` | `refused` |
  `timed_out`), `reason`, `error_class`, `refusal_category`, model calls and tokens
  (a cross-check; the proxy meters spend), and `sessions`: one entry per session with
  `phase`, `index`, `outcome`, `detail` (the bad-output kind, stop reason, error class or
  refusal category, else `null`), `turns` and `model_calls`.

## Model proxy stops

The proxy refuses a call with a non-2xx status and `x-void-scan-stop:` one of
`session_calls`, `scan_calls`, `tokens`, `budget`, `credits`. A bare 402 is
`credits`. Stops end the session as `incomplete` (or `failed (credits)`); any
other failure (another non-2xx status, a network error, an unreadable body) is
retried once, then `failed (infrastructure)`.

A chat answer (Engine B) carries `x-void-scan-budget-left:`, the lowest share any per-scan
cap (spend, calls, input tokens, output tokens, wall clock) has left, from `0` to `1` with
at most three decimals. A deploy-diff hunt gets the last-turn note once it is at or below
0.4, to leave room for verify. The note only asks: one large call can still use that room.
A `standard` sweep's focus hunt `i` of `n`
gets it at `0.4 + 0.6 × (n − 1 − i) / n` (0.8, 0.6, 0.4); one that starts at or below its
share gets the note on its first turn.

It also carries `x-void-scan-wrap-up:` one of `spend`, `calls`, `tokens`, `time` when the
scan's next call or two could meet that cap. The session (hunt or verify) then gets the
last-turn note once. After a hunt wrap-up no further focus hunt starts, but verify still
runs, since a verify session starts small; the first verify session that gets a wrap-up or
is refused ends the scan. A scan with work left ends `incomplete` with the confirmed
findings it has. A proxy that sends no budget share leaves only this signal and the
`max_turns` guard. Engines A and C get neither header.

## Engines

`run.ts` picks the engine (`engines/types.ts`) from `task.json`:

- Engine B (`void-loop.ts`, `@cf/*`): our own tool loop. It ships in the managed image.
- Engine A (`claude.ts`, `anthropic/*`): the Claude Agent SDK, three read tools, no shell.
- Engine C (`codex.ts`, `openai/*`): the Codex SDK with only the `void-scan` MCP server
  (`mcp/`, built to `dist/void-scan-mcp.mjs`). `image/codex-wrapper.sh` adds the lockdown flags.

After a session that sent no report, engines A and C ask the model proxy why
(`GET /v1/void/last-failure`). The SDKs are not workspace dependencies:
`image/Dockerfile.{claude,codex}` install exact pins (`image/*/package.json` and its lockfile,
kept in step by `test/unit/image-pins.test.ts`) next to `runner.mjs` in `/opt/void-scanner`.
Build the bundle first (`vp run --filter ./platform/packages/security-scanner build`), then
`docker build --platform linux/amd64 -f platform/packages/security-scanner/image/Dockerfile.<claude|codex> .`.

```
publish-security-scanner-images.ts --push        (manual workflow)
  └─► ghcr.io/voidzero-dev/void-security-scanner-engine-{a,c}@sha256  (public)
        └─► digests pinned in platform/packages/api/src/security/scanner-images.json
              └─► probe copies each into registry.cloudflare.com/<account>/…
                    └─► one container app + controller class per engine
```

The controller only prepares `/scan` as root before it starts the image's own runner as
`scanner`. `digest: null` means that release has no image for the engine, so its models
cannot be picked.

## Tests

`vp test run platform/packages/security-scanner`. `test/fake-model/server.ts` serves scripted
chat-completions JSON and SSE. `test/e2e/recorded-run.e2e.test.ts` builds both images and runs
a whole scan in each with `--network none` against `test/e2e/fake-sdk-model.mjs`; it runs
only with `VOID_SCANNER_E2E=1` and Docker present (CI sets it in the scanner image job).
