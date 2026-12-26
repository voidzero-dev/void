// `void prepare` and the dev server write `.void/app-names.d.ts`, which adds the names from
// `apps`, `callers` and `sandbox.images` in void.config.ts to these interfaces. They are global, like
// `VoidGeneratedEnvBindings`, because declaration bundling moves this module into a shared chunk
// that module augmentation can't name.
declare global {
  /** One key per name in `apps`: the names `callApp()` accepts. */
  // oxlint-disable-next-line typescript/no-empty-object-type -- Generated declarations add the keys.
  interface VoidAppNames {}
  /** One key per name in `callers`: the names `allowApps` accepts. */
  // oxlint-disable-next-line typescript/no-empty-object-type -- Generated declarations add the keys.
  interface VoidCallerNames {}
  /** One key per name in `sandbox.images`: what `getSandbox()` accepts besides `default`. */
  // oxlint-disable-next-line typescript/no-empty-object-type -- Generated declarations add the keys.
  interface VoidSandboxImageNames {}
}

/** A name from `apps` in void.config.ts, or any string before types are generated. */
export type AppName = keyof VoidAppNames extends never
  ? string
  : Extract<keyof VoidAppNames, string>;

/** A name from `callers` in void.config.ts, or any string before types are generated. */
export type CallerName = keyof VoidCallerNames extends never
  ? string
  : Extract<keyof VoidCallerNames, string>;

/**
 * A name from `sandbox.images` in void.config.ts, or `default` for `sandbox.image`. Any string
 * before types are generated.
 */
export type SandboxImageName = keyof VoidSandboxImageNames extends never
  ? string
  : 'default' | keyof VoidSandboxImageNames;

/** A route file's `export const allowApps`: the callers that may call every method it exports. */
export type AllowApps = ReadonlyArray<CallerName>;
