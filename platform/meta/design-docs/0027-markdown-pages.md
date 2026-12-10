---
title: Markdown Pages
status: implemented
---

# Markdown pages

Markdown files participate in Pages routing. The markdown adapter compiles
body content, reads frontmatter for page metadata, and renders through the
same layout and head pipeline as other Pages routes. Island imports can make
selected components interactive without turning the whole markdown page
into a client application.

The [Markdown plugin](../../../packages/md/src/plugin.ts) extracts the page's
script block before compiling its body. Island imports go through the island
pipeline. Remaining browser code becomes a client module loaded only for that
page. Pages without client code add no such chunk. See the
[Markdown guide](../../../docs/guide/pages-routing/markdown.md) for the syntax.
