# Platform lessons

## Deployments

- Test a fresh installation and an upgrade when changing bootstrap or provisioning. Staging's
  existing secrets can hide a first-install failure. Hosted staging needs its explicit API origin
  and Access credentials.
- Old Workers can serve against the new schema during rollout. Keep migrations additive, and
  test the installed runtime against the new schema before recording rollback compatibility.
  [Schema and CI](./development/schema-ci.md)
- Keep the live app's routing, cron schedule and persistent resources until the deployment cuts
  over. After a partial failure, check the active version and ownership before retrying or
  cleaning up. [Deployment flow](../packages/api/README.md#deploy-flow)
- User-triggered Cloudflare reads share a token with deployment. Route them through the
  [shared read budget](../packages/api/src/cloudflare-read-budget.ts). Log draining and
  cancellation follow the [build-log protocol](./design-docs/0076-build-logs.md).

## Admin dashboard

- Use the `@nkzw/design` components and shared dashboard views. Admin data goes in the private Fate
  endpoint; the CLI API stays stable. [Admin UI](../packages/api/README.md#admin-ui)
- Check direct loads, client navigation and disabled features. Show the cached result while
  refreshing, and reserve space for deferred content.
- Typeaheads search the backend across pages and list each identity once. Selecting a result
  opens it in list search and fills the field in a form.
