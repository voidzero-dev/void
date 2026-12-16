---
description: 'Declare environment variables in env.ts and read the typed values from void/env. Use .env locally and secrets in production.'
---

# Environment variables

Declare your environment variables in `env.ts`, then read them through `env` from `void/env`. Use `.env` for local values and `void secret put` for production server values.

## Define the schema

Create `env.ts` at the project root:

For a package with `"type": "commonjs"` in `package.json`, use `env.mts`.

```ts
import { defineEnv, number, string, url } from 'void/env';

export default defineEnv({
  DATABASE_URL: url(),
  STRIPE_KEY: string(),
  PORT: number().default(3000),
  VITE_API_ORIGIN: url(),
});
```

Import the typed `env` object in your app:

```ts
import { env } from 'void/env';

const databaseUrl = env.DATABASE_URL;
```

The built-in helpers are `string()`, `number()`, `boolean()`, `url()`, `email()`, `oneOf([...])`, and `json<T>()`. They support `.optional()` and `.default(value)`. Any [Standard Schema](https://standardschema.dev/) validator can also be used directly.

Defaults are source-code constants. They are appropriate for non-sensitive fallback behavior; do not put credentials in a default.

## Local development

Put local values in a single root `.env` file:

```ini
DATABASE_URL=postgres://localhost/my-app
STRIPE_KEY=sk_test_example
VITE_API_ORIGIN=http://localhost:5173
```

An unquoted value ends at `#`, which starts a comment. Quote a value that contains `#`, such as `DATABASE_URL="postgres://user:p#ss@localhost/my-app"`.

Keep `.env` out of Git. Other dotenv files, including `.env.local`, `.env.production`, `.env.example`, and Wrangler’s `.dev.vars*`, are not supported.

Names starting with `__VOID_` are reserved for Void. Void stops with an error if `.env` or `env.ts` defines one.

Run the local check at any time:

```sh
void env check
```

Local database, migration, auth, and dev-server tooling all read the same `.env` file. Shell values override it.

## Production server values

Every schema key that is not client-prefixed is a server value. Set it remotely:

```sh
void secret put DATABASE_URL
void secret put STRIPE_KEY
```

For bulk upload, prepare a dotenv-formatted file containing only production server values:

```sh
void secret sync production-secrets.txt
```

Secret commands validate values against `env.ts` before upload. Production values are encrypted and validated again at Worker startup.

Client-prefixed keys are rejected by secret commands. Keep local development credentials and `VITE_*` values out of the production secrets file.

`void deploy` requires every required server key to exist remotely. It never uploads `.env` values.

The same secret commands work for direct Cloudflare deployments. Schema-declared server values must be Worker secrets, not plaintext `vars`.

### Push secrets from CI

If your production values live in another secret store, CI can copy them into a project on a Void platform. As the project owner, create a secrets token:

```sh
void project token create --name secrets-sync --allow secrets
```

A secrets token can list, set and delete the project's secrets and nothing else. It can't deploy, and the deploy token you use for `void deploy` can't write secrets, so a leak of either one is contained. A workflow that does both stores both.

Store the printed token in CI as `VOID_SECRETS_TOKEN`, next to `VOID_API_URL` and the project's slug as `VOID_PROJECT`. The CLI reads `VOID_TOKEN`, so the secrets job sets it from `VOID_SECRETS_TOKEN`. A CI checkout has no project link, since new apps ignore `.void`, so each command passes `--project`. If Cloudflare Access protects the platform, the same `VOID_ACCESS_CREDENTIALS` you use for `void deploy` covers secret commands. Only the API origin is needed.

Run the job in the app's checkout after installing dependencies, since secret commands validate values against `env.ts`. In this example, `store-cli` stands for your store's command-line tool:

```sh
set -euo pipefail
export VOID_TOKEN="$VOID_SECRETS_TOKEN"
void connect "$VOID_API_URL" --no-login

# One value. $(...) drops the trailing newline the store prints.
value="$(store-cli read production/app/STRIPE_KEY)"
printf '%s' "$value" | void secret put STRIPE_KEY --project "$VOID_PROJECT"

# Many values, from a dotenv file outside the checkout, removed even if sync fails.
umask 077
trap 'rm -f "$RUNNER_TEMP/production.env"' EXIT
store-cli export --format dotenv production/app > "$RUNNER_TEMP/production.env"
void secret sync "$RUNNER_TEMP/production.env" --yes --project "$VOID_PROJECT"
```

`sync` sets the secrets in the file and never deletes any. If the store returns only some values, the others stay as they were. To remove a secret, run `void secret delete <name>`. With `set -euo pipefail`, a failed read stops the job before anything is uploaded.

The token can't read secret values. Platform administrators can see every write in the project's [audit log](./platform/administration/projects.md#project-audit-log), with the token's name. Rotate it with `void project token renew <id>`.

## Client values

Keys beginning with `VITE_` are client values, even if your framework customizes Vite's `envPrefix`.

Client values are embedded in browser JavaScript and are never secrets. Supply them through the build shell or use a schema default:

```sh
VITE_API_ORIGIN=https://api.example.com void deploy
```

```ts
export default defineEnv({
  VITE_API_ORIGIN: url().default('https://api.example.com'),
});
```

Builds ignore client values from `.env`; this prevents a developer's local value from silently becoming production configuration.

Server rendering uses the same public build values as the browser.

## Validation and redaction

```sh
void env check           # validate .env + shell for local development
void env check --remote  # validate build-time client values and remote server names
void env types           # regenerate .void/env.d.ts
```

Invalid-value diagnostics redact the supplied value by default. Set `VOID_ENV_UNMASK=1` only for deliberate local debugging; Void prints a notice when redaction is disabled.

## Imports inside `env.ts`

Use relative imports or package names inside `env.ts`. TypeScript path aliases and imports that need Vite transforms are not supported.
