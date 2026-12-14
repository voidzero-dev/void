import { Hono } from 'hono';
import type { Context } from 'hono';
import { AuthenticationConfigurationError } from '../../auth/configuration.ts';
import type { RefusedAccounts } from '../../auth/identities.ts';
import type { ApiEnv } from '../../env.ts';
import {
  allowOperatorSignup,
  parseAccessList,
  removeOperatorSignup,
  setOperatorSignup,
} from '../../operator/access-service.ts';
import { executeAuditedMutation, operatorAuditIntent } from '../../operator/audit.ts';
import { configureAuthenticationAdmission } from '../../operator/auth-config.ts';
import { OperatorError } from '../../operator/common.ts';
import { getPlatformDisplayName } from '../../platform-identity.ts';
import { renderFateListPage } from '../fate/render.ts';
import { renderOperationError } from '../operation-error.tsx';
import { renderAdminPage } from '../react/server.ts';
import { admissionFormBody } from './auth-config.tsx';

const app = new Hono<ApiEnv>();
app.onError((error, context) =>
  error instanceof AuthenticationConfigurationError
    ? renderAdminPage(
        context,
        'authError',
        'Access',
        {
          message: error.message,
          platformName: getPlatformDisplayName(context.env, context.req.url),
          username: context.get('user')?.login,
        },
        { status: error.status },
      )
    : renderOperationError(error, context),
);

app.get('/', (context) => renderFateListPage(context, 'signupControl'));

function refusals<Preview extends object>(preview: Preview): RefusedAccounts | undefined {
  return 'refusedAtNextSignIn' in preview
    ? (preview.refusedAtNextSignIn as RefusedAccounts | undefined)
    : undefined;
}

/**
 * Asks before a change that existing accounts would no longer pass at sign-in, naming them. The
 * form posts its own fields back with `confirm` to apply the change.
 */
function reviewRefusals(
  context: Context<ApiEnv>,
  form: Record<string, string | File | Array<string | File>>,
  change: string,
  refused: RefusedAccounts | undefined,
): Promise<Response> | null {
  if (form.confirm === 'true' || !refused?.total) {
    return null;
  }
  return renderAdminPage(context, 'signupChangeReview', 'Review access change', {
    change,
    refused,
    action: new URL(context.req.url).pathname,
    fields: Object.entries(form).flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map((item) => [name, String(item)] as const),
    ),
    platformName: getPlatformDisplayName(context.env, context.req.url),
    username: context.get('user')?.login,
  });
}

app.post('/policy', async (context) => {
  const form = await context.req.parseBody({ all: true });
  const body = admissionFormBody(form);
  const review = reviewRefusals(
    context,
    form,
    'This signup policy',
    refusals(await configureAuthenticationAdmission(context, { ...body, dryRun: true })),
  );
  if (review) {
    return review;
  }
  return executeAuditedMutation(
    context,
    operatorAuditIntent('config/auth/admission', body),
    async () => {
      await configureAuthenticationAdmission(context, body);
      return { response: context.redirect('/admin/signup-control'), succeeded: true };
    },
  );
});

// Forms carry the state the administrator chose, so a repeated or stale submission cannot invert it.
app.post('/toggle', async (context) => {
  const target = (await context.req.parseBody()).enabled;
  if (target !== 'true' && target !== 'false') {
    throw new OperatorError(400, 'Choose whether signup is restricted.');
  }
  const enabled = target === 'true';
  return executeAuditedMutation(
    context,
    operatorAuditIntent(enabled ? 'signup/restrict' : 'signup/open'),
    async () => {
      await setOperatorSignup(context, enabled);
      return { response: context.redirect('/admin/signup-control'), succeeded: true };
    },
  );
});

app.post('/add', async (context) => {
  const body = await context.req.parseBody();
  const type = String(body.type ?? '');
  const note = String(body.note ?? '');
  const patterns = type === 'identity' ? [] : parseAccessList(String(body.pattern ?? ''));
  const entries =
    type === 'identity'
      ? [
          {
            type,
            connectionId: String(body.connectionId ?? ''),
            subject: String(body.subject ?? ''),
            ...(note ? { note } : {}),
          },
        ]
      : patterns.map((pattern) => ({
          type,
          pattern,
          ...(note ? { note } : {}),
        }));
  return executeAuditedMutation(
    context,
    operatorAuditIntent(
      'signup/allow',
      type === 'identity'
        ? {
            type,
            connectionId: String(body.connectionId ?? ''),
            subject: String(body.subject ?? ''),
            note,
          }
        : { type, patterns, note },
    ),
    async () => {
      await allowOperatorSignup(context, entries);
      return { response: context.redirect('/admin/signup-control'), succeeded: true };
    },
  );
});

// Name the grant by value: a position shifts when another administrator edits the list.
app.post('/delete', async (context) => {
  const body = await context.req.parseBody();
  const entry =
    body.type === 'identity'
      ? { type: body.type, connectionId: body.connectionId, subject: body.subject }
      : { type: body.type, pattern: body.pattern };
  const review = reviewRefusals(
    context,
    body,
    'Removing this grant',
    refusals(await removeOperatorSignup(context, entry, true)),
  );
  if (review) {
    return review;
  }
  return executeAuditedMutation(context, operatorAuditIntent('signup/remove', entry), async () => {
    await removeOperatorSignup(context, entry);
    return { response: context.redirect('/admin/signup-control'), succeeded: true };
  });
});

export default app;
