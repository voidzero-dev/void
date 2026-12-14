---
title: Project teams and ownership transfer
status: implemented
created: 2026-09-17
---

# Project teams and ownership transfer

## Why access and ownership are separate

A member's capability answers who can act. The owner's account determines which plan,
limits and usage counters apply. Keeping these separate lets a teammate deploy without
lending the project their quota. Account deletion, quota enforcement and billing
enumerate owned projects. The [collaboration guide](../../../docs/guide/project-collaboration.md)
lists the roles and their capabilities.

Owners are implicit in the project row. Members who can deploy can already execute code
with the project's bindings, so they can manage secrets and run migrations too. Only the
owner can mint durable project CI credentials, which could otherwise outlive membership.
Permission errors keep the HTTP status and machine-readable error stable. The separate
user message names the required capability without exposing another member's details.
See [project access](../../packages/api/src/project-access.ts).

## Revocation and in-flight work

Membership changes and final publication take the same project lock. A deploy that
started while its actor had permission must recheck before publishing. Removing or
downgrading a deploy-capable member also starts rotation of the Workers' proxy
credentials. A GitHub connection records the member who authorized it. Losing that
member's settings capability invalidates the connection and its active builds unless
another administrator has reauthorized it.

Invitations are bound to a registered account ID. Email delivers a link to the pending
invitation, so the same acceptance flow works with email disabled or after an address
change. Acceptance checks the authenticated account under the project lock. Retrying an
accepted invitation cannot recreate a membership after removal.
See the [team routes](../../packages/api/src/routes/project-team.ts).

## The ownership cutover

An installation administrator previews the transfer. An active deployment, rollback,
build, or managed Sandbox awaiting cleanup could start under one plan and finish under
another, so it blocks the transfer. One database transaction locks the project and both
users in stable order, changes the owner, closes and opens the ownership periods, revokes
project CI credentials and makes the former owner a project administrator. The operator
can retry the subsequent counter and routing updates independently if they fail.
See [transferring project ownership](../../../docs/guide/platform/administration/projects.md#transferring-project-ownership).

The transaction timestamp is the billing boundary. A queued event that arrives after
transfer still belongs to the former owner if its event time precedes that boundary.
Usage ingestion resolves the ownership period in PostgreSQL. Attaching or detaching a
project updates the owner's current project set without moving billed totals. Counter
writes that affect routing or AI limits recheck ownership under the project lock, so
a delayed update from the former owner's counter cannot suspend the new owner's project.

Detaching durably saves the closed interval, its last AI usage sample and a retry alarm
together. Project deletion can then clear its SQL history while the counter reconciles
late Analytics data, including for unlimited plans. Failed or incomplete reads preserve
the last sample. See the [usage counter](../../packages/api/src/usage-counter.ts) and
[team lifecycle tests](../../packages/api/test/integration/project-team-lifecycle.test.ts).
