# Design archive

These records explain implemented Void framework and platform decisions. Keep unresolved proposals, task lists, release signoff, commercial strategy, and private operational inventories outside this archive. Git history preserves earlier drafts and superseded approaches.

Start with maintained guides for current usage and operations:

- [Self-host a Void platform](../../../docs/guide/self-hosted-platform.md)
- [Platform Administration](../../../docs/guide/platform-administration.md)
- [Platform architecture](../architecture.md)
- [Platform development](../../README.md)
- [Release acceptance](../release-acceptance.md)

Public packages are under packages/ and platform implementations are under platform/packages/. These design records explain why the implementation takes its current shape; the linked source, tests, and maintained guides define exact behavior.

## Records by area

### Framework and routing

- [Typed File-Based API Routes](./0002-routing-redesign.md)
- [Meta-Framework Integration](./0004-frameworks.md)
- [Direct Cloudflare Deployment](./0005-raw-cf.md)
- [Headers and Redirects](./0032-headers-redirects.md)
- [Remote Bindings in Development](./0036-remote-bindings.md)
- [Node.js Deploy Target](./0037-node-target.md)
- [Vinext Framework Support](./0044-vinext-support.md)
- [URL Rewrites](./0064-rewrites.md)
- [Host-Prefixed Sources for Redirects and Rewrites](./0066-host-prefixed-redirect-sources.md)
- [Shared application analysis](./0086-shared-application-analysis.md)
- [Typed Cloudflare transport](./0088-typed-cloudflare-transport.md)
- [Typed routing runtime](./0089-typed-routing-runtime.md)

### Pages and rendering

- [Pages Mode](./0013-pages.md)
- [Typed Page Forms](./0016-typed-useform.md)
- [Pages View Transitions](./0017-view-transitions.md)
- [Deploy-Time Prerendering](./0020-prerender.md)
- [Islands Mode](./0022-islands-design.md)
- [Deferred Page Props](./0025-deferred-props.md)
- [Markdown Pages](./0027-markdown-pages.md)
- [Page Link Prefetch](./0029-prefetch.md)
- [Local Static Output](./0031-local-ssg.md)
- [Page Head Management](./0033-head-management.md)
- [Named Page Layouts](./0034-named-layouts.md)
- [Named Page Actions](./0056-named-page-actions.md)
- [Scroll Position Restoration](./0059-scroll-restoration.md)
- [Development CSS Asset Collection](./0071-dev-css-asset-collection-fouc-prevention.md)
- [Pages not-found and error boundaries](./0093-pages-error-boundaries.md)

### Data, bindings, and real-time APIs

- [Workers AI](./0019-workers-ai.md)
- [Platform Cron Scheduler](./0046-cron-scheduler.md)
- [Multi-Provider AI](./0049-multi-provider-ai.md)
- [First-Class Drizzle Database Integration](./0050-drizzle-first-class.md)
- [WebSocket Routes](./0051-websockets.md)
- [PostgreSQL via Hyperdrive](./0052-postgres-hyperdrive.md)
- [Better Auth Integration](./0057-better-auth-integration.md)
- [Compensated Queue Setup During Deploy](./0062-transactional-queue-setup.md)
- [Server-Sent Event Helpers](./0069-sse-helpers.md)
- [Live Event Streams](./0070-live-event-streams.md)
- [Stable Migration Execution](./0072-migration-runner-stability.md)
- [Cloudflare-Native Email Design](./0078-email-cf-native.md)
- [Managed Sandbox Restoration](./0082-managed-sandbox-restoration.md)
- [Persistent resource names](./0087-persistent-resource-names.md)
- [AI Gateway logging policy](./0094-ai-gateway-logging-policy.md)

### Deployments, assets, and caching

- [Incremental Static Regeneration](./0008-isr.md)
- [Worker and Static Asset Serving](./0028-per-worker-assets.md)
- [Dispatch-Level Asset Caching](./0042-dispatch-asset-caching.md)
- [Deployment Status Streaming](./0045-deploy-status-streaming.md)
- [Versioned Deployments](./0054-versioned-deployments.md)
- [Workers for Platforms Asset Fallback](./0066-wfp-asset-r2-fallback.md)
- [Direct R2 Asset Upload](./0068-direct-r2-asset-upload.md)
- [Route-Aware ISR TTL Resolution](./0077-route-aware-isr-ttl.md)
- [Scoped R2 asset migration](./0084-scoped-r2-asset-migration.md)
- [Durable platform deployments](./0085-durable-platform-deployments.md)
- [Hashed assets across a deployment cutover](./0096-deployment-asset-skew.md)

### Platform operations and builds

- [Managed Build Service](./0010-builds.md)
- [Platform Metadata in PostgreSQL](./0015-platform-d1-to-planetscale.md)
- [Event-Driven Usage Enforcement](./0024-event-driven-usage-enforcement.md)
- [User Worker Log Collection](./0043-tail-worker.md)
- [Project Secret Storage Transition](./0058-project-secret-storage-transition.md)
- [Real-Time 5xx Error Alerting](./0061-realtime-5xx-alerting.md)
- [Custom Domain HTTP Certificate Validation](./0073-custom-domain-http-dcv-migration.md)
- [GitHub Identity Linking and Shared Organization Installations](./0074-github-deploy-identity-linking.md)
- [GitHub Comparison Logging and Check Runs](./0075-compare-failure-logging-github-check-runs.md)
- [Build Log Delivery and Presentation](./0076-build-logs.md)
- [Platform Operator CLI](./0078-platform-operator-cli.md)
- [Installation plans](./0090-installation-plans.md)

### Identity, projects, and security

- [Configurable Platform Login Methods](./0080-platform-login-methods.md)
- [Project teams and ownership transfer](./0080-project-teams.md)
- [Actionable project permission errors](./0081-project-permission-errors.md)
- [Project Cloudflare Zero Trust protection](./0083-project-zero-trust.md)
- [Connected apps and publish approval](./0091-connected-apps.md)
- [Private checkpoint previews](./0092-private-checkpoint-previews.md)
- [Security audits on deploy](./0095-security-audits.md)

When a later decision changes behavior, update the relevant record and maintained guide. Remove superseded proposals from this directory once their final decision is captured.
