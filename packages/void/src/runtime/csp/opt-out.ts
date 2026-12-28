import type { Context } from 'hono';
import { followBody } from '../routing/followed-body.ts';
import type { FollowedBody } from '../routing/followed-body.ts';

const REWRITTEN_KEY = '__voidPageWithoutPolicy';

/** Requests whose page has no Void policy, because it ran with `csp: false`. */
const withoutPolicy = new WeakSet<Request>();

export function markWithoutPolicy(request: Request): void {
  withoutPolicy.add(request);
}

/** Tells the pass that rewrote a request that its response is a page without a policy. */
export function keepWithoutPolicy(c: Context, rewritten: Request, response: Response): void {
  if (withoutPolicy.has(rewritten)) {
    c.set(REWRITTEN_KEY, followBody(c, response));
  }
}

/** Whether the final response is still a page that a rewrite got without a policy. */
export const sendsPageWithoutPolicy = (c: Context): boolean =>
  (c.get(REWRITTEN_KEY) as FollowedBody | undefined)?.isSent === true;
