---
title: Worker and Static Asset Serving
status: implemented
---

# Worker and static asset serving

Worker-backed deployments attach Cloudflare per-worker assets so the user
Worker can fetch its own files through the ASSETS binding. Dispatch uses that
native asset path for ordinary Worker requests. This supports frameworks
that expect the Cloudflare assets binding without embedding an asset manifest
inside their code.

For static sites and SPAs, dispatch applies the deployment's serving manifest and
serves the files directly. These deployments need no tenant Worker. The CLI
uploads changed files to project-scoped R2 objects. Worker deployments also
keep their asset bytes there so dispatch can recover from a verified
[missing-asset response](./0066-wfp-asset-r2-fallback.md).

Routing and serving manifests live in KV. Retained deployments keep their
manifests for rollback. Cleanup protects bytes referenced by active and
retained deployments. Older manifests can still point to KV or unscoped R2
objects. The [migration record](./0084-scoped-r2-asset-migration.md) describes
how to move those files without breaking rollback.

See [direct uploads](./0068-direct-r2-asset-upload.md),
[dispatch](../../packages/dispatch/src/index.ts), and the
[static assets guide](../../../docs/guide/edge/static-assets.md).
