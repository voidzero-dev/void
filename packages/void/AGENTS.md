# Core SDK and CLI

## From app source to a Worker

- Share [application analysis](./src/application-analysis.ts) and [route analysis](./src/application-routing.ts)
  between the Vite plugin, type generation and deploy targets. Use the existing
  [AST helpers](./src/shared/ast.ts) for JS/TS analysis and the [filename parser](./src/router/parse-filename.ts)
  for route conventions. A fix to discovery should agree across dev, build and generated types.
- The [routing compiler](./src/router/compile.ts) emits imports, metadata and calls to the
  [runtime](./src/runtime/routing/index.ts). Put request handling in the runtime so tests
  exercise the same code that ships. Preserve the plugin's redirect from bare `void` to
  `void/handler` in app code. Worker and browser imports must stay free of Vite, CLI and
  Node-only dependencies. Resolve ESM-only subpaths with `import.meta.resolve()`.
  Set response headers with `c.header()`. Don't read `c.res` in middleware before the handler
  returns: Hono then creates the response early, and middleware headers override the handler's.
- Keep the plugin entry cheap to import. Load optional integrations where they are used.
  For changes to exports, dependencies or module identity, verify the built package in
  a [packed consumer](../../TESTING.md#prepublish-test). In `package.json`,
  `inlinedDependencies` lists code shipped in the bundle, including transitives.
  `manifestOnlyDependencies` lists packages used only for their manifest. Run `vp pack`
  from `packages/void` and resolve missing or unused `deps.onlyBundle` entries.

## Configuration and CLI

- Keep authored settings in `void.config.ts` and generated resource state in `void.lock.json`.
  Preserve existing resource IDs, instance keys and migration history when inferring, adopting
  or renaming resources. A one-off deploy target must preserve the app's saved destination.
- For a public config change, update the types, validation, [JSON schema](./schema.json)
  and [config reference](../../docs/reference/config.md) together. For a new CLI command,
  update its help, the interactive command-group hint, and the [CLI reference](../../docs/reference/cli.md).
- Guide users through Cloudflare with the Void CLI. Mention Wrangler when users need to recognize
  a literal file or variable. Use the [shared output helpers](./src/cli/output.ts) for completed
  actions (`printSuccess`), progress (`log.step`), and human-readable links. Keep JSON output
  and copyable commands free of terminal formatting.
- Keep `create-void` and `void init` starters aligned. Check generated projects with their
  declared dependencies. Keep the [agent template](./AGENTS_TEMPLATE.md) to a brief description
  of Void and a pointer to the installed docs. Preserve surrounding instructions in existing projects,
  and retain their noninteractive behavior.

## Image optimization

- Keep `void/image`'s browser entry free of Node imports. The image plugin injects
  `virtual:void/image-config` into both entries; don't prebundle them away. Keep source
  inference, endpoint mounting and the emitted Images binding in agreement.
- Keep `?image` asset cache metadata in the client manifest and out of the Worker
  bypass rules. Use Rolldown's immutability metadata; a filename alone is insufficient.
- Managed deployments check the platform's Images capability and bind its metered
  proxy. Await the transformation result's methods because they cross RPC.
- **Git setup in `void init`** — match `vp create`'s Yes-default prompt, `--git` / `--no-git`, CI/non-TTY opt-in, plain `git init`, nonfatal failures, and optional initial-commit hint. Preserve existing and parent repositories; skip workspace members and reject explicit Git flags there. Git flags alone keep the full wizard; targeted setup skips Git unless explicitly requested. Never stage or commit automatically.
