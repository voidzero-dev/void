import { getAccessIdentity, getCaller } from 'void';

/** What every hook of a room ran with, for the test to read at `/log`. */
export const log: Array<Record<string, unknown>> = [];

export function note(
  hook: string,
  ctx: { request: Request; user: unknown },
  extra: Record<string, unknown> = {},
): void {
  log.push({
    hook,
    caller: getCaller(),
    person: getAccessIdentity(ctx.request),
    user: ctx.user,
    ...extra,
  });
}
