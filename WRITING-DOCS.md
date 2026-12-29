# Writing Void docs

Write for someone using Void for the first time. Open with what they can do.
“Create a Void app, run it locally, and deploy it” gives the quickstart a clear
finish line. Keep those steps together. A reader adding Void to an existing app
can follow a link to that path. [Void quickstart](./docs/guide/quickstart.md)

## Teach through one example

Choose a task someone would actually do. In the D1 guide, you change your name
on `/profile`. The form redirects, and you expect to see the name you just saved.
That gives you a reason to learn what a bookmark does. The guide can now show how
to carry it across the redirect. [D1 bookmarks](./docs/guide/database/d1.md#cross-request-bookmarks)

Give the smallest working example, including the filename and imports when they
matter. Tell the reader what they can see or try afterward. As you introduce
another option, extend the same example so they can see what changes.
Fate’s [Views](https://fate.technology/guide/views) and
[Requests](https://fate.technology/guide/requests) guides are models for this style.

## Put detail where it helps

Use short paragraphs and direct verbs. Name the command to run and what it does.
Put a required plan or permission before the step that needs it. Put recovery
instructions beside the failure the reader can recognize. Introduce advanced
options after the first working example. Link to the reference for the full list.

Give app developers and platform admins their own paths when their tasks differ.
Keep contributor procedures and implementation history in the repo’s maintainer
docs. A package README needs only enough to get someone started and point them
to the relevant guide.

For shared Pages APIs, use one example when the syntax is shared. If only the
import differs, name the other adapter packages in a comment. When the syntax
differs, show React, Vue, Svelte, and Solid in a VitePress code group.
Framework-specific guides can use their own syntax.

## Review in two passes

1. **Follow the guide as a newcomer.** Run the commands, type-check the examples,
   check the links, and verify the promised result. Keep the defaults, limits,
   and recovery steps that affect what the reader does.
2. **Read it again for cuts.** What would the reader lose if this paragraph
   disappeared? Cut repeated setup, narration of obvious code, and sentences
   about unrelated things Void doesn’t do.

To preview with a local theme, set `@voidzero-dev/vitepress-theme` in `docs/package.json`
to `link:../../../theme` and run `vp install`. Revert it before committing.
