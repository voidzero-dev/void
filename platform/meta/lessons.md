# Platform lessons

- Keep the current branch, including `main`, unless the user requests another
  branch or worktree. Create requested worktrees with `git worktree add` under
  `.worktrees/`; do not copy their changes back without authorization.
- Keep design work separate from implementation until implementation is requested.
  Preserve existing features when fixing defects. Raise an unresolved product decision
  if the proposed fix depends on it.

## Deployments

- Exercise both a fresh installation and an upgrade when changing bootstrap or provisioning.
  An existing staging secret can hide a first-install failure. Verify against the selected
  installation. Hosted staging needs its explicit API origin and Access credentials.
- Old Workers may serve against the new schema during rollout. Keep migrations additive
  and verify the installed runtime against the new schema before recording rollback compatibility.
  [Schema and CI](./development/schema-ci.md)
- Keep the live app's routing, cron schedule and persistent resources intact until deployment
  cuts over. On a partial failure, inspect the active version and ownership before retrying
  or cleaning up. [Deployment flow](../packages/api/README.md#deploy-flow)
- User-triggered Cloudflare reads share a token with deployment. Route them through the
  [shared read budget](../packages/api/src/cloudflare-read-budget.ts) so deploys and recovery
  retain capacity. For changes to log draining or cancellation, use the
  [build-log protocol](./design-docs/0076-build-logs.md).

## Admin dashboard

- Use the existing Astryx components and shared dashboard views. Put admin data in the
  private Fate endpoint and keep the CLI API stable. On return navigation, show the cached
  result while refreshing. Reserve space for deferred content so it cannot shift the page.
  [Admin UI](../packages/api/README.md#admin-ui)
- Check direct loads and client navigation, including disabled features, inside the dashboard
  shell. Typeaheads search the backend across pages and show each identity once. Selecting
  a result in list search opens the resource. In a form, selection fills the field.
