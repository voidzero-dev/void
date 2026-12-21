# Core SDK and CLI

## From app source to a Worker

- The Vite plugin, type generation and deploy targets share [application analysis](./src/application-analysis.ts)
  and [route analysis](./src/application-routing.ts). Fix discovery there so dev, build and types
  agree. Use the [AST helpers](./src/shared/ast.ts) and [filename parser](./src/router/parse-filename.ts).
- The [routing compiler](./src/router/compile.ts) emits imports, metadata and calls. Request
  handling belongs in the [runtime](./src/runtime/routing/index.ts), where tests run the code that ships.
- Worker and browser code must not import Vite, the CLI or Node-only modules. Keep the plugin's
  redirect from bare `void` to `void/handler`. Resolve ESM-only subpaths with `import.meta.resolve()`.
- Set response headers with `c.header()`. Reading `c.res` before the handler returns makes Hono
  create the response early, and middleware headers then override the handler's.
- Load optional integrations where they are used, so the plugin entry stays cheap to import.
- After changing exports, dependencies or module identity, test a
  [packed consumer](../../TESTING.md#prepublish-test). List bundled code, including transitives, in
  `inlinedDependencies`, and packages used only for their manifest in `manifestOnlyDependencies`.
  Run `vp pack` here and resolve missing or unused `deps.onlyBundle` entries.

## Configuration and CLI

- Authored settings live in `void.config.ts`, generated resource state in `void.lock.json`. Keep
  resource IDs, instance keys and migration history when inferring, adopting or renaming.
  A one-off deploy target must not change the saved destination.
- Change a config option's types, validation, [JSON schema](./schema.json) and
  [reference](../../docs/reference/config.md) together.
- Define a command once, in the [command table](./src/cli/commands.ts). Parsing, help, the menu, JSON
  errors and the [CLI reference](../../docs/reference/cli.md) come from it. Table files have no
  runtime imports; `run` loads the implementation.
- Print with the [output helpers](./src/cli/output.ts). Keep JSON and copyable commands free of
  formatting. Guide users with Void commands, and name Wrangler only for a literal file or variable.
- Keep `create-void` and `void init` starters aligned, and check them with their declared
  dependencies. `void init` preserves existing agent instructions and Git repositories.
