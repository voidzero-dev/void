import type { Context } from 'hono';
import { watchResponse } from '../../pages/context-method.ts';

/** Whether the context still has the body of a file or page, and not a response that replaced it. */
export type FollowedBody = { isSent: boolean };

const hasSameBody = (one: Response, other: Response): boolean =>
  one === other || one.body === other.body;

/**
 * Follows a response's body through the context. Only something that assigns `c.res` can replace it. A
 * header that is set later makes Hono build another response around the same bytes, and reading a
 * `clone()` gives the response another stream, so comparing either at the end would miss the body. A
 * 304 in its place says that the browser already has it.
 */
export function followBody(c: Context, response: Response): FollowedBody {
  const body: FollowedBody = { isSent: false };
  watchResponse(c, (assigned, before) => {
    body.isSent =
      assigned !== undefined &&
      (hasSameBody(assigned, response) ||
        (body.isSent &&
          (assigned.status === 304 || (before !== undefined && hasSameBody(assigned, before)))));
  });
  return body;
}
