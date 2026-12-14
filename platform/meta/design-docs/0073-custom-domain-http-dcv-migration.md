---
title: Custom Domain HTTP Certificate Validation
status: implemented
---

# Custom domain HTTP certificate validation

Custom domains use HTTP certificate validation so Cloudflare can issue and
renew the certificate without a user-managed ACME record. Hostname ownership
is checked separately. Publish the traffic CNAME and any ownership TXT record
shown by the CLI. Cloudflare may accept the CNAME itself as proof, including
an existing wildcard CNAME pointing at the platform.

The [activation check](../../packages/api/src/provisioning/activate-domain.ts)
requires an active hostname, an active certificate, and no outstanding DNS or
HTTP ownership challenge. It also needs a deployed project to publish routing.
The same check works for older certificates validated by TXT. After seven days the cleanup job
rechecks pending registrations with Cloudflare before removing unverified domains.
It preserves verified hostnames. See the
[domain commands](../../../docs/reference/cli/domains.md).
