import type { Context } from 'hono';
import { AuthenticationConfigurationError } from '../../auth/configuration.ts';
import { REFUSED_ACCOUNTS_SHOWN } from '../../auth/identities.ts';
import type { RefusedAccounts, SignupReview } from '../../auth/identities.ts';
import { hashLoginProof } from '../../auth/proofs.ts';
import type { ApiEnv } from '../../env.ts';
import { executeAuditedMutation, operatorAuditIntent } from '../../operator/audit.ts';
import type { OperatorAuditIntent } from '../../operator/audit.ts';
import { configureAuthenticationAdmission } from '../../operator/auth-config.ts';
import { getPlatformDisplayName } from '../../platform-identity.ts';
import { renderAdminPage } from '../react/server.ts';

export async function saveSignupPolicy(context: Context<ApiEnv>, returnTo: string) {
  const form = await context.req.parseBody({ all: true });
  const connections = Array.isArray(form.connections)
    ? form.connections.map(String)
    : form.connections
      ? [String(form.connections)]
      : [];
  const body = {
    revision: Number(form.revision),
    admission: { mode: String(form.mode), connections, access: form.access === 'true' },
  };
  return saveSignupChange(context, {
    form,
    change: 'This signup policy',
    intent: operatorAuditIntent('config/auth/admission', body),
    run: (dryRun, review) => configureAuthenticationAdmission(context, { ...body, dryRun }, review),
    returnTo,
  });
}

// Include the IDs beyond the first 100 shown on the page.
function reviewDigest(refused: RefusedAccounts) {
  return hashLoginProof(JSON.stringify(refused.accounts.map(({ id }) => id)));
}

/** A review page is read-only. A rejected submission and a save both need an audit event. */
export async function saveSignupChange(
  context: Context<ApiEnv>,
  input: Readonly<{
    form: Record<string, string | File | Array<string | File>>;
    change: string;
    intent: OperatorAuditIntent;
    run: (dryRun: boolean, review: SignupReview) => Promise<object>;
    returnTo: string;
  }>,
): Promise<Response> {
  const { form, intent, run } = input;
  const review: SignupReview = {
    async check(accounts) {
      if (accounts?.total && form.confirm !== (await reviewDigest(accounts))) {
        throw new AuthenticationConfigurationError(
          'The affected accounts changed. Review the change again before saving.',
          'revision_conflict',
        );
      }
    },
  };
  let preview;
  try {
    preview = await run(true, review);
  } catch (error) {
    return executeAuditedMutation(context, intent, async () => {
      throw error;
    });
  }
  const refused =
    'refusedAtNextSignIn' in preview
      ? (preview.refusedAtNextSignIn as RefusedAccounts | undefined)
      : undefined;
  const confirm = refused?.total ? await reviewDigest(refused) : undefined;
  if (!refused?.total || form.confirm === confirm) {
    return executeAuditedMutation(context, intent, async () => {
      await run(false, review);
      return { response: context.redirect(input.returnTo), succeeded: true };
    });
  }
  return renderAdminPage(context, 'signupChangeReview', 'Review access change', {
    change: input.change,
    refused: { total: refused.total, accounts: refused.accounts.slice(0, REFUSED_ACCOUNTS_SHOWN) },
    changed: form.confirm !== undefined,
    action: new URL(context.req.url).pathname,
    returnTo: input.returnTo,
    fields: Object.entries({ ...form, confirm }).flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map((item) => [name, String(item)] as const),
    ),
    platformName: getPlatformDisplayName(context.env, context.req.url),
    username: context.get('user')?.login,
  });
}
