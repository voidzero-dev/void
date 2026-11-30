---
title: Scroll Position Restoration
status: implemented
---

# Scroll position restoration

The Pages navigation engine uses manual browser history scroll restoration. Before a client navigation, it saves the outgoing entry's scroll coordinates. A new visit normally scrolls to the top unless preserveScroll is requested; back and forward visits restore the saved coordinates. With the adapter option `scrollRestoration: false`, entries still get keys but no coordinates are saved. An entry shown before, whether reached by reload, back/forward, or a back-forward cache return, scrolls to its hash target or the top. The document navigation type also marks a reload or back/forward load whose entry has no key yet, such as a page reloaded before its client loaded. Hash targets are looked up as written, then percent-decoded, as the browser does. On a reload this happens after the initial render commits, so a client-rendered hash target exists.

Hash fragments remain in navigation URLs, and same-page hash navigation can move to its target without fetching page data. Scroll restoration is implemented in the shared [navigation engine](../../../packages/void/src/pages/navigation-engine.ts), with options exposed by the [Pages client](../../../packages/void/src/pages/client.ts).
