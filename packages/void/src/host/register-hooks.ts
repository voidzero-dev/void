import nodeModule from 'node:module';

/** Node's `registerHooks`. Bun has none, and an import of the name itself would fail there. */
export const registerHooks: typeof nodeModule.registerHooks | undefined = nodeModule.registerHooks;
