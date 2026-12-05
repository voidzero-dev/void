# @void/webmcp

[WebMCP](https://webmachinelearning.github.io/webmcp/) tools for [Void](https://void.cloud) Pages. Let AI agents in the browser fill in and submit your forms, read page data, and navigate your app.

## Setup

Install alongside `void` and your framework adapter:

```sh
npm install @void/webmcp
```

Add `voidWebMcp()` to your Vite config to offer a `navigate` tool. For example, with React:

```ts
import { voidReact } from '@void/react/plugin';
import { voidWebMcp } from '@void/webmcp/plugin';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidReact(), voidWebMcp()],
});
```

Offer tools from your pages with `useFormTool()` and `useAgentTool()`:

```tsx
import { useForm } from '@void/react';
import { useFormTool } from '@void/webmcp/react';

const form = useForm('/users', { name: '', email: '' });
useFormTool(form, {
  name: 'add_user',
  description: 'Add a person to the user directory. Use when the user asks to add someone.',
});
```

Vue, Svelte, and Solid import from `@void/webmcp/vue`, `@void/webmcp/svelte`, and `@void/webmcp/solid`. Where the browser does not support WebMCP, these APIs do nothing.

## Documentation

See [WebMCP](https://void.cloud/guide/pages-routing/webmcp) for form tools, component tools, input schemas, and the `navigate` tool.

Read the [Void documentation](https://void.cloud) online or use the Markdown guides and references in `node_modules/void/docs/`, included with the `void` package.
