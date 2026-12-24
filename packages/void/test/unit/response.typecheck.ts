import { expectTypeOf } from 'vite-plus/test';
import { convertReturnValue } from '../../src/runtime/handler/response.ts';

// Callers pass it straight to map(), so a second parameter would receive the index.
expectTypeOf(convertReturnValue).parameters.toEqualTypeOf<[value: unknown]>();
expectTypeOf([1, 2].map(convertReturnValue)).toEqualTypeOf<Array<Response>>();
expectTypeOf(Array.from([1, 2], convertReturnValue)).toEqualTypeOf<Array<Response>>();
