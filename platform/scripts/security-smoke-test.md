# Security Audits Smoke Test

Before releasing a change to security audits, check that a staging deploy produces a finding.
The test deploys a fixture to a scratch project and waits for an open finding in
`fixtures/security-smoke/routes/api/users/search.ts`.

Export `VOID_TOKEN` with an installation admin’s login token, then run:

```sh
vp run build
SECURITY_SMOKE_API_URL=https://api.staging.void.cloud \
SECURITY_SMOKE_CONFIRM=https://api.staging.void.cloud \
node platform/scripts/security-smoke-test.ts
```

## Inputs

| Variable                                          | Required | Meaning                                                                      |
| ------------------------------------------------- | -------- | ---------------------------------------------------------------------------- |
| `SECURITY_SMOKE_API_URL`                          | yes      | The platform API origin, `https://` only, no path, query or credentials.     |
| `SECURITY_SMOKE_CONFIRM`                          | yes      | The same origin again, typed by hand, to confirm the target.                 |
| `VOID_TOKEN`                                      | yes      | A full login token of an installation admin (not a project or deploy token). |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | no       | An Access service token, when Access protects the API.                       |

The platform needs the `securityAudits` capability and the Cloudflare products listed in
design doc 0095 (Workers Paid, Containers, Workers AI credits). Without the capability the
script stops after reading the operator session and changes nothing.

## Safety rules

- No network call happens until all inputs pass the checks above.
- `https://api.void.cloud`, `void.cloud` and every other `*.void.cloud` host except
  `https://api.staging.void.cloud` are always refused, and so is a host name ending in a dot. After login, a platform that says it is
  hosted (`hostedWorkerOperations`) is refused unless it is staging, so a production alias is
  caught too.
- Tokens go to the CLI through env only. They are replaced with `***` in all CLI output and
  log lines. API errors print `METHOD path -> HTTP status` and a known error code, never a
  response body.
- The scratch project slug is `security-smoke-<time>`, never `preview-*`.

## Changes and cleanup

| Step                                                       | Undo (always runs, each step on its own)               |
| ---------------------------------------------------------- | ------------------------------------------------------ |
| Mints an operator session                                  | Logs it out                                            |
| Creates the scratch project                                | Deletes it                                             |
| Sets the project rule to `always`, ceiling `$5`            | Gone with the project                                  |
| Sets the policy mode Off to `selected`, only if Off        | Sets it back to Off, only if nobody changed it         |
| Scans other `always` projects while the mode is `selected` | Cancels them (see below), after turning the policy Off |
| Deploys the fixture                                        | Gone with the project; the local copy is removed       |

The script turns on `selected` (Selected projects only), not `public`, so only projects with
the rule `always`, its own included, are scanned at deploy. If the mode is already
`selected`, `public` or `all`, the policy is not touched. If someone changed any
policy setting during the run, the script leaves the policy as is and says so. If the call that
turns scanning on fails, the script cannot tell whether the server applied it, so it leaves the
policy alone and prints the manual step. If the script loses the response when it creates a project, it looks up the slug during cleanup.

Ctrl-C (or SIGTERM) stops the deploy or the wait and still runs the undo steps. A second signal
quits at once and prints what may be left.

Known side effects:

- Turning the mode on from Off sets up the installation scanner. Turning it Off again does
  not remove it.
- While the mode is `selected`, other projects on that platform with the rule `always` are
  scanned on deploy too. The run leaves the public gate off: a policy that was Off has the
  gate off, and the run changes only the mode. Only one scan runs at a time per `@cf` model,
  so such a scan can hold up the smoke's own scan for as long as it runs. The script cancels the deploy, sweep, exposure and recovery scans of other
  projects that start during its run, while its own scan waits and again after it turns the
  policy Off. Gate, rescan, local, backfill and fallback scans are left alone, and so is every
  scan once someone else changes the policy. It also prints any other running scan its scan may
  wait for.
- Turning the mode Off cancels every queued scan on the platform, not only the smoke's.
- `void connect` saves the platform in your local CLI config.

The public gate (`SECURITY_SMOKE_GATE`) is not covered yet. Check the gate by hand.

## Time and cost

The deploy takes a few minutes. Turning the mode on runs the entitlement probe, which can
take several minutes. The scan wait ends at `2 × timeoutMinutes + 15` minutes (135 minutes with
the default 60). One scan of the small fixture usually costs well under the `$5` project
ceiling.

The scan itself usually takes 8 to 15 minutes. Each `@cf` model call waits for the platform's
rate guard of 10 calls a minute per model, and a full first scan of the fixture makes about 90
to 150 calls. In CI the job first waits for any running staging deploy, so the platform is not
replaced during the scan.

## When it fails

Once the scan exists, any failure prints a `Diagnosis for scan <id>` block before cleanup
deletes the project (and with it the scan's raw output):

```
Diagnosis for scan ss_…:
  status, error class · engine, model, tier · files scanned and input files
  model calls, tokens, cost · coverage notes
  sessions: one line per runner session (phase, index, outcome, detail, turns, calls)
  findings: every open finding, leads too (id, file:line, severity, verdict, state, title)
  likely cause: plain-language lines from the signals above
```

The failure line repeats the first likely cause. The data comes from
`GET /operator/v1/security/scans/:id`, which reads the row and the scan's `status.json` and
`scope.json` in R2. An API without that route (an older Worker during a rollout), or a failed
read of it, gives the operator list row only, and the block says the sessions are unknown and
why. The findings are printed either way.

| Likely cause                    | Signal                                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| No Worker source maps           | coverage note `no-source-maps` (at least one module without a map), no `routes/api/users/search.ts` in a complete input list |
| Reported under a bundled name   | a finding in a file like `_worker/assets/search-<hash>.js`                                                                   |
| A session failed                | session outcome `bad_output`, `stopped`, `refused`, `infrastructure`…                                                        |
| The hunt marked its run partial | `incomplete:run_incomplete` while every session sent a report                                                                |
| A limit stopped the scan        | `turn_cap`, `call_cap`, `token_cap`, `spend_cap`, `wall_clock`, …                                                            |

When the running scan's whole input is known and holds no `routes/api/users/search.ts`, the
script cancels its scan at once and fails with the cause, instead of waiting for a scan that
cannot report the planted bug.

## Manual cleanup

If cleanup fails, the script exits with status 1 and prints `Manual cleanup needed`. Run only the steps it names, against the same platform:

```sh
void connect <origin>
void platform auth login
void project delete security-smoke-<time> --force
void platform security policy disabled
```

The operator session the script made ends on its own within an hour.
