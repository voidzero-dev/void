---
title: AI Gateway logging policy
status: implemented
created: 2026-11-13
---

# AI Gateway logging policy

## Why publish the policy to KV?

Every platform AI request that runs a model needs the project's effective logging mode.
In 1.8.0 the proxy called the API on each such request. The API required an uncached
auth database connection, which made hosted inference unavailable. Logging settings
change rarely. PostgreSQL remains authoritative and the proxy reads the published mode
from ROUTING KV. A missing key follows the gateway's own setting, so an installation
with no overrides or plan defaults needs no backfill. An unreadable or unrecognized
value fails closed.

A project override wins over its owner's plan default. If an account names a plan
outside the catalog, the catalog's default plan supplies the logging policy. Plan
defaults live outside the plan catalog row so an older API can edit a plan without
silently erasing them. The proxy strips caller-supplied logging options before applying
the effective policy to binding and provider calls. See the
[shared policy](../../../packages/platform/src/ai-logging.ts),
[proxy mapping](../../packages/proxy/src/ai-logging.ts) and
[operator guide](../../../docs/reference/cli/platform-users.md#ai-gateway-logging).

## Ordering writes across PostgreSQL and KV

A publisher first locks the project row, then reads the inputs in a separate uncached
statement and writes KV under that lock. A single joined statement can take its
snapshot before waiting for a concurrent publisher and write stale settings after it.
A KV read can also be stale, so a matching read cannot justify skipping a publish.

For a project override that tightens logging, KV is written before the database
transaction commits. A failed write rolls back that change. A change that loosens
logging commits first, then republishes under a fresh lock. Transitions to or from
`inherit` also take this path because the platform does not know the gateway's
setting. An interrupted second step leaves a saved change that a retry or the
hourly sweep can finish. See the [publisher](../../packages/api/src/ai-logging.ts).

Plan changes can affect more projects than one Worker invocation can update. The
publisher persists its cursor and revision. A superseded run cannot advance a newer
run's cursor, even when an account changes back to its original plan. Project creation
shares the plan lock so a concurrently created project cannot miss the change.
The [sweep](../../packages/api/src/ai-logging-sweep.ts) resumes pending work and
repairs mismatches. It gives apparent orphan keys a grace period because a create
can publish its key before its database row becomes visible.

## Readback and upgrades

Readback compares fresh database inputs with KV under the project lock. Clearing the
published key first writes a short-lived marker so readback can report propagation
after the key is gone. The two-minute propagation target is an estimate. A saved
setting can still be pending or have drifted from the projection.

The [installer](../../../packages/void/src/cli/platform-ai-logging-projection.ts)
publishes before uploading Workers because the new proxy may become live first.
It publishes again afterwards to pick up database writes from the old API during
the upload. Keep the internal read route while a supported upgrade or rollback can
run a 1.8.x proxy. A hosted API rollback to 1.8.x would restore the database
requirement that broke inference. See the [operations guide](../operations.md).

## Live checks A and B

The [release acceptance checks](../release-acceptance.md#ai-gateway-logging) cover two provider behaviors that local tests cannot establish. Check A verifies body suppression on Workers AI binding calls in `metadata` mode. Check B verifies that binding calls in `off` mode remain visible to usage metering. Interpret those results as follows.

| A    | B    | Binding `metadata`                                | Follow-up                                                                       |
| ---- | ---- | ------------------------------------------------- | ------------------------------------------------------------------------------- |
| pass | pass | keep the current mapping                          | none                                                                            |
| pass | fail | keep                                              | `off` escapes `aiNeuronsPerMonth`; decide whether to refuse it on metered plans |
| fail | pass | change to `{ collectLog: false, payload: false }` | docs: Workers AI and Markdown calls in `metadata` are not logged                |
| fail | fail | change as above                                   | `off` and `metadata` escape metering on Workers AI; decide as above             |
