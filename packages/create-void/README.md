# create-void

Create a full-stack Vite app with [Void](https://void.cloud), ready for local development and deployment to Cloudflare.

## Getting Started

Use Node.js 24.22+ or 26.12+:

```sh
npm create void@latest my-app
cd my-app
npm run dev
```

The setup command asks which framework and starter to use. Choose React, Vue, Svelte, or Solid, then pick a database (D1, PostgreSQL, or MySQL) or Static Pages. To use the Next.js App Router API, choose the experimental [vinext starter](https://void.cloud/reference/cli/setup#vinext-starter), with D1 or no database. It installs dependencies and configures TypeScript and coding agents for the new app.

Starters include the Cloudflare Oxlint config: run `vp check` to format, lint, and typecheck your code.

Choose Cloudflare during setup to deploy to your own account, or connect to your team’s Void platform. When you’re ready to publish, run:

```sh
npx void deploy
```

## Documentation

Follow the [Quickstart](https://void.cloud/guide/quickstart) to explore your new app. For an existing Vite app, install `void` and run `npx void init`.

Read the [Void documentation](https://void.cloud) online or use the Markdown guides and references in `node_modules/void/docs/`, included with the `void` package.
