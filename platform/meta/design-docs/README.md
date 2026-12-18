# Design decisions

Keep a record here when changing one part of Void could break an assumption elsewhere, or when a plausible alternative was ruled out for a reason worth preserving. Put feature usage in the [guides](../../../docs/guide/), operational procedures in the [operations guide](../operations.md), and implementation examples in tests. Git retains superseded records.

## Framework

- How apps are compiled: [shared application analysis](./0086-shared-application-analysis.md), [typed routing runtime](./0089-typed-routing-runtime.md), [Pages error recovery](./0093-pages-error-boundaries.md).
- What must survive an upgrade: [persistent resource names](./0087-persistent-resource-names.md), [migration execution](./0072-migration-runner-stability.md), [Cloudflare transport compatibility](./0088-typed-cloudflare-transport.md).
- Testing apps: [app test harness](./0100-app-test-harness.md).

## Deployments and routing

- Publishing and recovering a deployment: [durable deployments](./0085-durable-platform-deployments.md), [content-addressed Worker modules](./0097-content-addressed-worker-modules.md) (proposed), [release module packs](./0098-durable-object-release-packs.md) (proposed), [asset packs](./0099-deployment-asset-packs.md) (proposed), [queue cutover](./0062-transactional-queue-setup.md), [managed Sandbox restoration](./0082-managed-sandbox-restoration.md), [Sandbox snapshots](./0106-sandbox-snapshots.md).
- Storing and serving assets: [direct R2 uploads](./0068-direct-r2-asset-upload.md), [scoped storage migration](./0084-scoped-r2-asset-migration.md), [Workers for Platforms fallback](./0066-wfp-asset-r2-fallback.md), [hashed assets across a cutover](./0096-deployment-asset-skew.md).
- Routing and domains: [ISR route selection and storage](./0077-route-aware-isr-ttl.md), [host-prefixed rules](./0066-host-prefixed-redirect-sources.md), [certificate validation](./0073-custom-domain-http-dcv-migration.md).
- GitHub deployments: [identity and installations](./0074-github-deploy-identity-linking.md), [check runs](./0075-compare-failure-logging-github-check-runs.md), [build log delivery](./0076-build-logs.md).

## Platform

- Infrastructure: [PostgreSQL for platform metadata](./0015-platform-d1-to-planetscale.md), [project secrets](./0058-project-secret-storage-transition.md), [cron scheduling](./0046-cron-scheduler.md), [email](./0078-email-cf-native.md).
- Operator controls: [operator CLI](./0078-platform-operator-cli.md), [installation plans](./0090-installation-plans.md), [usage enforcement](./0024-event-driven-usage-enforcement.md), [AI Gateway logging](./0094-ai-gateway-logging-policy.md), [unused projects and owners who leave](./0104-unused-projects-and-owners-who-leave.md) (proposed).
- Identity and access: [platform login](./0080-platform-login-methods.md), [project teams and ownership](./0080-project-teams.md), [Zero Trust protection](./0083-project-zero-trust.md), [cross-project Access token replay](./0102-cross-project-access-token-replay.md), [connected apps](./0091-connected-apps.md), [restrictions when any employee can publish](./0101-employee-publishing-restrictions.md) (proposed), [app-to-app calls with identity](./0105-app-to-app-calls.md), [HTTP headers and trust levels](./0103-void-http-headers.md).
- Project analytics: [Void Insights](./0107-void-insights.md) (accepted; scheduled rollups from Analytics Engine, custom reports), [People analytics](./0108-people-analytics.md) (accepted; signed-in people per project from the usage queue, kept in Postgres).
- Previews and release policy: [private checkpoints](./0092-private-checkpoint-previews.md), [security audits on deploy](./0095-security-audits.md).
