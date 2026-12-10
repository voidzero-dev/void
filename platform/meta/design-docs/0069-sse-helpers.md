---
title: Server-Sent Event Helpers
status: implemented
---

# Server-Sent Event helpers

void/sse provides eventStream() for a request-owned SSE response. It formats events and comments, sends keepalives, validates frame fields, and closes with the request or producer. void/sse/client provides browser consumption helpers. This is intended for streams whose producer is the request itself; cross-request topic delivery uses void/live.

The runtime lives in [server helpers](../../../packages/void/src/runtime/sse/index.ts) and [client helpers](../../../packages/void/src/runtime/sse/client.ts). The [SSE guide](../../../docs/guide/sse.md) describes the public contract.
