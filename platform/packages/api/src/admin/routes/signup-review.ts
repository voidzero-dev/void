import type { Context } from 'hono';
import type { RefusedAccounts } from '../../auth/identities.ts';
import type { ApiEnv } from '../../env.ts';
import { getPlatformDisplayName } from '../../platform-identity.ts';
import { renderAdminPage } from '../react/server.ts';

/** The accounts an operator preview says the change would refuse, if it computed them. */
export function previewRefusals<Preview extends object>(
  preview: Preview,
): RefusedAccounts | undefined {
  return 'refusedAtNextSignIn' in preview
    ? (preview.refusedAtNextSignIn as RefusedAccounts | undefined)
    : undefined;
}

/**
 * Asks before a change that existing accounts would no longer pass at sign-in, naming them. The
 * page posts the form's own fields back with `confirm` to apply the change; null means apply now.
 */
export function reviewRefusals(
  context: Context<ApiEnv>,
  input: Readonly<{
    form: Record<string, string | File | Array<string | File>>;
    change: string;
    refused: RefusedAccounts | undefined;
    returnTo: string;
  }>,
): Promise<Response> | null {
  const { form, refused } = input;
  if (form.confirm === 'true' || !refused?.total) {
    return null;
  }
  return renderAdminPage(context, 'signupChangeReview', 'Review access change', {
    change: input.change,
    refused,
    action: new URL(context.req.url).pathname,
    returnTo: input.returnTo,
    fields: Object.entries(form).flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map((item) => [name, String(item)] as const),
    ),
    platformName: getPlatformDisplayName(context.env, context.req.url),
    username: context.get('user')?.login,
  });
}
