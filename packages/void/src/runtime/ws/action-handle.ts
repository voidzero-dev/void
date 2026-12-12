import type { RoomActionContext } from './index.ts';

// Preserve unions of callable signatures so calls must work in every route environment.
/** @internal An action as a caller sees it: the context is filled in, and the result is async. */
export type ActionHandle<T> = T extends (context: RoomActionContext, ...args: infer A) => infer R
  ? (...args: A) => Promise<Awaited<R>>
  : never;
