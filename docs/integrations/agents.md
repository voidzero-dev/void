---
description: "Set up coding agents with void init, including project instructions and links to Void's docs and skills."
outline: deep
---

# Using Void with Coding Agents

`void init` sets up coding agents as part of project initialization:

::: code-group

```sh [npm]
npx void init
```

```sh [pnpm]
pnpm void init
```

```sh [yarn]
yarn void init
```

```sh [bun]
bunx void init
```

```sh [vp]
vpx void init
```

:::

New projects get an `AGENTS.md` pointing to the Void docs. In existing projects, interactive setup asks before updating the Void section and preserves your other instructions. CI and non-interactive runs skip this step in existing projects.

Read the docs for your installed version at `node_modules/void/docs/`. Start with `guide/quickstart.md` for setup or `reference/cli.md` for commands.

## Skills

Void ships two skills:

- **`void`:** commands and docs for app development.
- **`migrate-vite-cloudflare-to-void`:** migration skill for converting existing `@cloudflare/vite-plugin` apps to Void.

When `void init` detects a supported agent, it links the skills from your installed Void package. For example, Claude Code uses `.claude/skills/` and Codex uses `.agents/skills/`. Globally installed skills can use their bundled docs when no local package is available. Running `void init` again repairs skill links that point nowhere, for example after you move the project. It warns about and leaves alone any other file or link already at that path.
