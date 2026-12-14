---
title: Private checkpoint previews
status: implemented
---

# Private checkpoint previews

Connected applications can request `profile preview:deploy`. Administrators
enable the permission per client; users explicitly consent to it. Existing
grants remain profile-only. Publishing continues to require individual artifact
approval through `deploy:approve`.

Each (client, owner, external workspace) has a separate preview project, with
its own bindings and no production secrets. Builds use the existing prepared
artifact, verified uploads, revocable deployment receipt, queue, cutover fence,
and retained deployment cleanup. Preview authorization is checked again during
queued execution and cutover. It cannot target a production project.

Preview routing uses a `preview:` key prefix in the shared routing KV namespace.
Replay and rollback use the same prefix. Older dispatchers cannot resolve these
keys. The installer stages the first upgrade and refuses incompatible downgrades.

Each preview has its own origin. Public ingress forwards preview requests to
the authorization API or returns 404 if it cannot do so. The API exchanges a
one-use launch ticket for a host-only HttpOnly cookie. It checks the live user
grant on every request and strips platform credentials before calling the
dispatcher’s service-only preview entrypoint. Revocation, suspension, or an
expired session closes access. Preview cookies and launch tickets never reach
the app. Responses at the browser boundary are private and uncacheable.

Preview projects count toward resource/usage limits. Workspace creation is
bounded and serialized per owner. Updates are rate limited.
HTTP apps can use D1, KV, R2, AI, Browser Run, Durable Objects, and
project-scoped feature flags when enabled. Authentication, external databases,
email, schedules, queues, Workflows, and containers require production
publishing. Inactive preview projects expire and use the existing project
teardown pipeline, including resource cleanup.

The [authorization tests](../../packages/api/test/integration/oauth.test.ts)
exercise preview isolation and the [dispatcher](../../packages/dispatch/src/index.ts)
shares the routing contract. The connected app controls checkpoint build scheduling.
