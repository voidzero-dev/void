---
description: 'Run Workers AI models and provider APIs from server code. Provider requests go through Cloudflare AI Gateway.'
outline: deep
---

# AI

Run Workers AI models and provider APIs from server code with `ai` from `void/ai`. Provider requests use Cloudflare's [AI Gateway](https://developers.cloudflare.com/ai-gateway/).

## Local Development

For a direct Cloudflare project, connect your account and start development:

```sh
void connect --platform cloudflare
npm run dev
```

When the app imports `void/ai`, Void enables a remote Workers AI binding during
development and preview.
The binding isn't available during a build, including prerendering, so call `ai` at request time.
Requests use your Cloudflare account and its allowance;
Workers AI has no local simulator. Development and preview use the same
Cloudflare login as `void connect`; sign in with `void cloudflare login`. A
`CLOUDFLARE_API_TOKEN` takes precedence; use one in an automated environment.

If development stops with a Cloudflare authentication error, run
`void cloudflare login` in a terminal as a user who can access the deployment
account shown by `void cloudflare status`, or set `CLOUDFLARE_API_TOKEN`.
`wrangler login` does not affect development.

For a team platform, use `void connect <platform-url>` and link your project.
Development requests use that platform's account and usage limits.
If the platform reports that AI is disabled, ask your administrator to enable it.
[`void platform status`](/reference/cli/platform#platform-features) shows whether it is on.
This also applies to model listing, Markdown conversion, and provider-native requests.

## Basic Usage

Call `ai.run()` with a model name and inputs. Model names and input types are fully typed from `@cloudflare/workers-types`.

```ts
import { defineHandler } from 'void';
import { ai } from 'void/ai';

export const POST = defineHandler(async (c) => {
  const { prompt } = await c.req.json<{ prompt: string }>();

  const result = await ai.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    messages: [{ role: 'user', content: prompt }],
  });
  return c.json(result);
});
```

AI methods return promises. Await them to receive the result, or return the promise directly from a handler. See [Usage Limits](#usage-limits) for limit errors.

You can use any model available through Cloudflare's AI binding, including Workers AI models such as `@cf/meta/llama-3.3-70b-instruct-fp8-fast` and Cloudflare Gateway models such as `google/gemini-2.5-flash` or `openai/gpt-4.1-mini`. The input object must match the selected Cloudflare model's schema. Models that return binary data, such as generated images, are returned as a `Blob` from `ai.run()`.

## Streaming

Use `ai.stream()` to get a streaming response with SSE headers that you can return directly from a route handler:

```ts
import { defineHandler } from 'void';
import { ai } from 'void/ai';

export const POST = defineHandler(async (c) => {
  const { prompt } = await c.req.json<{ prompt: string }>();

  return ai.stream('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    messages: [{ role: 'user', content: prompt }],
  });
});
```

If generation stops with an error, Void keeps completed SSE events, drops the unfinished event, and sends `void:error` or `void:limit`. `fetchStream()` from `void/client` throws `UsageLimit` for limits before or during streaming and `StreamError` for other terminal events. Catch the error in your UI to stop its generating state, retain partial output, and offer retry. This also applies to streaming provider responses and `ai.run()` with `stream: true`.

Void buffers up to 1 MiB of an unfinished event. Larger events stream through directly. If the connection fails midway through one of those events, the stream fails directly because appending a terminal event would corrupt the data already sent.

To stop generating early, `break` out of the `for await` loop. `fetchStream()` then cancels the response, so the server stops generating and the connection closes. It does the same once it reads `data: [DONE]`.

## Listing Models

Use `ai.models()` to list available models:

```ts
const models = await ai.models();

const textModels = await ai.models({ task: 'Text Generation' });
```

## Markdown Conversion

Use `ai.toMarkdown()` to convert documents to Markdown. Pass each document as a `Blob` or `File` with its type:

```ts
import { defineHandler } from 'void';
import { ai } from 'void/ai';

export const POST = defineHandler(async (c) => {
  const pdfBytes = await c.req.arrayBuffer();
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });

  return ai.toMarkdown([{ name: 'document.pdf', blob }]);
});
```

Bytes that aren't in a `Blob`, such as an `ArrayBuffer` or `Uint8Array`, throw a `TypeError`. Cloudflare lists the [supported formats](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/).

On a team platform that can't convert files yet, `ai.toMarkdown()` throws an error that asks for `void platform upgrade`. The files in one call count toward the platform's [request limit](#request-limit).

## Files as Model Input

Models that read audio or images take them as a base64 string or an array of numbers. The model's page in the [Workers AI catalog](https://developers.cloudflare.com/workers-ai/models/) shows which one:

```ts
const audio = Array.from(new Uint8Array(await c.req.arrayBuffer()));
const result = await ai.run('@cf/openai/whisper', { audio });
```

A `Uint8Array` isn't an array of numbers: JSON turns it into an object. Convert it with `Array.from(bytes)`.

On a direct deployment, some models also take `{ body: stream, contentType }`. This doesn't work on a team platform, because it sends every call through AI Gateway, which doesn't accept streams.

On a team platform, `ai.run()`, `ai.stream()` and `ai.image()` throw a `TypeError` for a stream, `FormData`, `Blob`, `ArrayBuffer` or `DataView`.

## Request Limit on a Team Platform {#request-limit}

A team platform accepts up to 8 MiB of JSON in one AI call. How much of a file fits depends on how it is sent:

| Sent as          | Used by                                                                                        | Fits        |
| ---------------- | ---------------------------------------------------------------------------------------------- | ----------- |
| Base64           | `ai.toMarkdown()`, files and streams in `ai.provider().fetch()`, base64 strings in model input | about 6 MiB |
| Array of numbers | Model input                                                                                    | about 2 MiB |

In `vp dev`, a call to a linked platform also fails if its upload takes longer than 60 seconds or stops for five.

## Calling the Binding Directly

A library that expects a Workers AI binding, or code that calls one itself, can name it in `cloudflare.ai`:

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: { ai: { binding: 'AI' } },
});
```

Then `c.env.AI.run()` works on a direct deployment and on a team platform. On a team platform, the binding goes through the platform, like `void/ai`: `run()`, `models()` and `toMarkdown()` work and share the same allowance and gateway, while `gateway()` and `autorag()` throw. [`websearch()`](#web-search) needs its own switch. Over the allowance, a call rejects with the error `AI usage limit exceeded`. The platform must enable AI, or `void deploy` stops before building.

On a team platform, `toMarkdown()` on the binding takes a `Blob` but not a `File`. Convert a `File` first with `new Blob([file], { type: file.type })`.

## Usage Limits

Workers AI usage is measured in [neurons](https://developers.cloudflare.com/workers-ai/platform/pricing/).
On a direct deployment, usage belongs to your Cloudflare account. Provider-native
requests also use your provider credentials and their billing terms.

A team platform uses its own Cloudflare account and may apply per-user limits. Ask your administrator about the available allowance.

Usage limits reject the operation's promise with `UsageLimit` from `void/limits`. It includes `resource`, `reason`, and an optional `retryAt` timestamp. In Void route handlers and Pages actions, an uncaught limit produces a structured HTTP 429 with retry information. In queues, scheduled jobs, and other server code, it remains a rejected promise.

Handling a limit is optional. Use `instanceof UsageLimit` when you want a fallback or a message tailored to your app:

```ts
import { defineHandler } from 'void';
import { ai } from 'void/ai';
import { UsageLimit } from 'void/limits';

export const POST = defineHandler(async (c) => {
  const { prompt } = await c.req.json<{ prompt: string }>();
  try {
    const result = await ai.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
      messages: [{ role: 'user', content: prompt }],
    });
    return c.json(result);
  } catch (error) {
    if (error instanceof UsageLimit) {
      return error.response({ message: 'Try again shortly. Your prompt has been kept.' });
    }
    throw error;
  }
});
```

`error.response()` creates the structured HTTP 429 and accepts an optional custom `message`. Other failures reject normally. When using `fetchStream()`, the same `instanceof UsageLimit` check gives your client access to the message and retry information.

## Cloudflare Gateway Models

`ai.run()` mirrors Cloudflare's `env.AI.run()` model naming and input schemas. Third-party models use Cloudflare model IDs and Cloudflare-managed credentials.

```ts
const result = await ai.run('google/gemini-2.5-flash', {
  contents: [
    {
      role: 'user',
      parts: [{ text: 'Explain Durable Objects in one paragraph.' }],
    },
  ],
});
```

Pass AI Gateway options as the third argument: `ai.run(model, inputs, { gateway: { skipCache: true } })`.

On a team platform, Void selects the gateway and request metadata, and administrators control the [logging policy](./platform/administration/projects.md#ai-logging). Apps can still set cache options such as `skipCache` and `cacheTtl`. The same logging policy applies in `vp dev` for a linked project. An unlinked project uses your own Cloudflare account and gateway settings.

For provider-native requests on a direct deployment, configure [`ai.gateway`](../integrations/cloudflare.md#ai-self-host).

## Web Search {#web-search}

Search the web from your app, or give a model search results to answer with. `websearch()` is a method of the binding, so [name it in `cloudflare.ai`](#calling-the-binding-directly) first:

```ts
// routes/api/search.ts
import { defineHandler } from 'void';

export const GET = defineHandler(async (c) => {
  const response = await c.env.AI.websearch({
    gatewayId: 'default',
    query: c.req.query('q') ?? 'Cloudflare Birthday Week',
    provider: 'ceramic',
    limit: 5,
  });
  if (!response.ok) {
    return c.json({ error: 'Search failed.' }, 502);
  }
  return await response.json();
});
```

Each result in `items` has a `url`, `title` and `description`. A search returns at most 10. It's paid from your [AI Gateway credits](https://developers.cloudflare.com/ai-gateway/features/unified-billing/) or with your own key for the [provider](https://developers.cloudflare.com/web-search/providers/). Results are text from other sites, so don't let a model treat them as instructions.

A Void platform supports it once its administrator [turns Web Search on](/reference/cli/platform-installation#lifecycle-commands). Until then, `websearch()` throws. [`void platform status`](/reference/cli/platform#platform-features) shows whether yours has it. The platform uses its own gateway and pays for the searches, so it ignores `gatewayId` and `byokAlias`. Cloudflare logs the text of each search, so it also throws if an administrator has set the project's [AI logging](./platform/administration/projects.md#ai-logging) to `off` or `metadata`.

## Provider-Native Requests

Use `ai.provider(provider).fetch(path, init)` for a provider-native API with your
own provider key. The request goes through the configured Cloudflare AI Gateway
and retains the provider's native HTTP shape. On a team platform, it also passes
through that installation's proxy. AI Gateway cache, timeout and retry headers,
such as `cf-aig-cache-ttl` and `cf-aig-max-attempts`, still apply there; the
platform ignores logging, metadata and cost headers.

Pass an `AbortSignal` to cancel a request or stop reading its response stream:

```ts
import { ai } from 'void/ai';

const response = await ai.provider('openai').fetch('/chat/completions', {
  signal: AbortSignal.timeout(30_000),
  body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'Hello' }] },
});
```

If you cancel while reading the stream, the read rejects with `signal.reason`. Catch it where you read the response. An aborted stream won’t send a final `void:error` event.

### OpenAI

```ts
import { defineHandler } from 'void';
import { ai } from 'void/ai';

export const POST = defineHandler(async (c) => {
  const { prompt } = await c.req.json<{ prompt: string }>();

  return ai.provider('openai').fetch('/chat/completions', {
    body: {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 512,
    },
  });
});
```

### Google AI Studio

```ts
const response = await ai
  .provider('google-ai-studio')
  .fetch('/v1/models/gemini-2.5-flash:generateContent', {
    body: {
      contents: [
        {
          role: 'user',
          parts: [{ text: 'What is Cloudflare?' }],
        },
      ],
    },
  });
```

### Custom Providers

For providers that are not in Void's default key map, pass the secret name and API-key header:

```ts
const response = await ai
  .provider('custom-provider', {
    apiKeyEnv: 'CUSTOM_PROVIDER_API_KEY',
    apiKeyHeader: 'x-api-key',
    apiKeyPrefix: '',
  })
  .fetch('/v1/respond', {
    body: { prompt: 'Hello' },
  });
```

### Image Generation

Use `ai.run()` or `ai.image()` for Cloudflare-native image models:

```ts
export const POST = defineHandler(async (c) => {
  const { prompt } = await c.req.json<{ prompt: string }>();
  return ai.image('@cf/black-forest-labs/flux-1-schnell', { prompt });
});
```

Use `ai.provider().fetch()` for provider-native image APIs. Match the [provider's request schema](https://developers.openai.com/api/reference/resources/images/methods/generate):

```ts
export const POST = defineHandler(async (c) => {
  const { prompt } = await c.req.json<{ prompt: string }>();

  return ai.provider('openai').fetch('/images/generations', {
    body: {
      model: 'gpt-image-2.5-sunburst',
      prompt,
      size: '1024x1024',
    },
  });
});
```

For multipart provider APIs, pass `FormData`:

```ts
export const POST = defineHandler(async (c) => {
  const body = await c.req.parseBody();
  const form = new FormData();
  form.set('model', 'gpt-image-2.5-sunburst');
  form.set('prompt', String(body.prompt));
  form.set('image', body.image as Blob, 'source.png');

  return ai.provider('openai').fetch('/images/edits', { body: form });
});
```

The body can also be a `Blob`, bytes or a `ReadableStream`. On a team platform, Void reads the stream before sending the request. If the stream exceeds 6 MiB, Void cancels it and throws an error. Even a smaller stream can exceed the [8 MiB request limit](#request-limit) after base64 encoding and JSON metadata. In that case, `fetch()` returns a response with status `413`. Check `response.ok` before reading the result.

### Provider Key Convention

Provider-native requests use a project secret, such as `OPENAI_API_KEY` for OpenAI or `GOOGLE_API_KEY` for Google AI Studio.

See the [provider key reference](../reference/api/resources.md#provider-keys) for supported providers and their secret names.

OpenAI-style providers use `Authorization: Bearer <key>`. Google AI Studio uses `x-goog-api-key`. Use `apiKeyHeader` and `apiKeyPrefix` for custom providers.

For production, add your API key as a project secret:

```bash
void secret put OPENAI_API_KEY=sk-...
```

For local development, add it to `.env` in your project root:

```dotenv
OPENAI_API_KEY=sk-...
```

### Streaming with Provider-Native APIs

Return the provider response directly. For example, add `stream: true` to the OpenAI request body shown above.
