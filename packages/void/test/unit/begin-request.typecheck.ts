import { describe, expectTypeOf, it } from 'vite-plus/test';
import { beginRequest, waitUntil } from '../../src/runtime/request-local.ts';

type Row = { id: string };
/** A query that runs once something awaits it, as Drizzle's do. */
declare const query: PromiseLike<Array<Row>> & { where(id: string): PromiseLike<Array<Row>> };
/** One whose `then()` only takes a callback and returns nothing, so it isn't a `PromiseLike`. */
declare const callbackQuery: { name: string; then(resolve: (count: number) => void): void };
declare const maybe: boolean;

describe('beginRequest', () => {
  it('returns what the function returns', () => {
    expectTypeOf(beginRequest(() => Number('1'))).toEqualTypeOf<number>();
    expectTypeOf(beginRequest(() => ({ id: 'a' }))).toEqualTypeOf<{ id: string }>();
    expectTypeOf(beginRequest(() => {})).toEqualTypeOf<void>();
    expectTypeOf(beginRequest(async () => Number('1'))).toEqualTypeOf<Promise<number>>();
  });

  it('returns a promise of what a query answers, not the query, which has started', () => {
    const rows = beginRequest(() => query);
    expectTypeOf(rows).toEqualTypeOf<Promise<Array<Row>>>();
    waitUntil(rows);
    expectTypeOf(beginRequest(async () => query)).toEqualTypeOf<Promise<Array<Row>>>();
    expectTypeOf(beginRequest(() => (maybe ? query : null))).toEqualTypeOf<Promise<
      Array<Row>
    > | null>();
  });

  it('returns a promise for anything with a `then` method, which it calls', () => {
    const count = beginRequest(() => callbackQuery);
    expectTypeOf(count).toEqualTypeOf<Promise<number>>();
    // @ts-expect-error -- the query's own properties are gone.
    void count.name;
    expectTypeOf(beginRequest(async () => callbackQuery)).toEqualTypeOf<Promise<number>>();
    expectTypeOf(
      beginRequest(() => (maybe ? callbackQuery : null)),
    ).toEqualTypeOf<Promise<number> | null>();
    const steps = { first: 'read', then: 'write' };
    expectTypeOf(beginRequest(() => steps)).toEqualTypeOf<{ first: string; then: string }>();
  });
});
