# Security Audits Smoke Test

Maintainer-only. Run it before a release that changes security audits. It deploys a copy of
`playground/spa` with one planted SQL injection route
(`fixtures/security-smoke/routes/api/users/search.ts`) to a test platform, waits for the
deploy scan, and passes only when the scan reports an open finding in that file.

```sh
vp run build
SECURITY_SMOKE_API_URL=https://api.staging.void.cloud \
SECURITY_SMOKE_CONFIRM=https://api.staging.void.cloud \
VOID_TOKEN=<admin login token> \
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

## What it changes, and how it undoes it

| Step                                              | Undo (always runs, each step on its own)         |
| ------------------------------------------------- | ------------------------------------------------ |
| Mints an operator session                         | Logs it out                                      |
| Creates the scratch project                       | Deletes it                                       |
| Sets the project rule to `always`, ceiling `$5`   | Gone with the project                            |
| Sets the policy mode Off to `public`, only if Off | Sets it back to Off, only if nobody changed it   |
| Deploys the fixture                               | Gone with the project; the local copy is removed |

If the mode is already `public` or `all`, the policy is not touched. If someone changed any
policy setting during the run, the script leaves the policy as is and says so. If the call that
turns scanning on fails, the script cannot tell whether the server applied it, so it leaves the
policy alone and prints the manual step. If the answer to the project create is lost, cleanup
looks the project up by its slug.

Ctrl-C (or SIGTERM) stops the deploy or the wait and still runs the undo steps. A second signal
quits at once and prints what may be left.

Known side effects:

- Turning the mode on from Off sets up the installation scanner. Turning it Off again does
  not remove it.
- While the mode is `public`, other projects on that platform that are not behind Zero Trust
  are scanned on deploy too, and those scans cost money.
- Turning the mode Off cancels every queued scan on the platform, not only the smoke's.
- `void connect` saves the platform in your local CLI config.

The public gate (`SECURITY_SMOKE_GATE`) is not covered yet. Check the gate by hand.

## Time and cost

The deploy takes a few minutes. Turning the mode on runs the entitlement probe, which can
take several minutes. The scan wait ends at `2 × timeoutMinutes + 15` minutes (135 minutes with
the default 60). One scan of the small fixture usually costs well under the `$5` project
ceiling.

## Manual cleanup

On any cleanup failure the script exits 1 and prints one `Manual cleanup needed` line. Run
what it names against the same platform:

```sh
void connect <origin>
void platform auth login
void project delete security-smoke-<time> --force
void platform security policy disabled
```

The operator session the script made ends on its own within an hour.
