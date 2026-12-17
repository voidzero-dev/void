import { BodyTooLarge, deadline, readBytes } from '@void/deploy-core/async';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { hmacVerifyState } from '../auth/hmac.ts';
import {
  admitEmailAction,
  claimRelayedEmailReceipt,
  completeRelayedEmailReceipt,
  EmailAdmissionError,
  recordEmailReceipt,
  transitionEmailRecipients,
} from '../email/admission.ts';
import type { EmailReceiptRouteFence } from '../email/admission.ts';
import type { EmailAdmissionInput } from '../email/admission.ts';
import type { ApiEnv } from '../env.ts';

const app = new Hono<ApiEnv>();

app.use('*', async (context, next) => {
  const signature = context.req.header('x-void-internal');
  if (!signature) {
    return context.json({ error: 'invalid internal auth' }, 403);
  }
  if (!context.req.raw.body) {
    return context.json({ error: 'invalid body' }, 400);
  }
  const signal = deadline(5000);
  let bytes: Uint8Array;
  try {
    bytes = await readBytes(context.req.raw, { limit: 32_768, signal });
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return context.json({ error: 'action request too large' }, 413);
    }
    if (signal.aborted) {
      return context.json({ error: 'action request timed out' }, 408);
    }
    throw error;
  }
  let raw: string;
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return context.json({ error: 'invalid body' }, 400);
  }
  if (
    !context.env.EMAIL_SIGNING_SECRET ||
    !(await hmacVerifyState(raw, signature, context.env.EMAIL_SIGNING_SECRET))
  ) {
    return context.json({ error: 'invalid internal auth' }, 403);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return context.json({ error: 'invalid body' }, 400);
  }
  context.set('emailActionBody' as never, body as never);
  await next();
});

function admissionErrorResponse(context: Context<ApiEnv>, error: unknown): Response {
  if (!(error instanceof EmailAdmissionError)) {
    throw error;
  }
  const status =
    error.code === 'NOT_FOUND'
      ? 404
      : error.code === 'CONFLICT' || error.code === 'INVALID_STATE'
        ? 409
        : 400;
  return context.json({ error: error.message, code: error.code }, status);
}

function receiptRoute(value: unknown): EmailReceiptRouteFence | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const route = value as Record<string, unknown>;
  if (
    typeof route.routeId !== 'string' ||
    typeof route.routeGeneration !== 'number' ||
    typeof route.connectionId !== 'string' ||
    (route.addressing !== 'shared' && route.addressing !== 'custom') ||
    typeof route.domain !== 'string' ||
    typeof route.projectSlug !== 'string'
  ) {
    return undefined;
  }
  return route as EmailReceiptRouteFence;
}

app.post('/admit', async (context) => {
  const body = context.get('emailActionBody' as never) as EmailAdmissionInput;
  if (
    !body ||
    typeof body !== 'object' ||
    typeof body.projectId !== 'string' ||
    typeof body.key !== 'string' ||
    typeof body.digest !== 'string' ||
    typeof body.from !== 'string' ||
    !Array.isArray(body.recipients) ||
    !body.recipients.every((r) => typeof r === 'string') ||
    !['direct', 'forward', 'reply'].includes(body.kind) ||
    !['binding', 'send_raw', 'native_forward', 'native_reply'].includes(body.transport)
  ) {
    return context.json({ error: 'invalid admission request' }, 400);
  }
  try {
    return context.json(
      await admitEmailAction(context.get('db'), {
        ...body,
        sharedSenderDomain: context.env.EMAIL_SENDER_DOMAIN ?? '',
      }),
    );
  } catch (error) {
    return admissionErrorResponse(context, error);
  }
});

app.post('/receipts', async (context) => {
  const body = context.get('emailActionBody' as never) as {
    receiptId?: unknown;
    projectId?: unknown;
    status?: unknown;
    route?: unknown;
  };
  if (
    typeof body?.receiptId !== 'string' ||
    typeof body.projectId !== 'string' ||
    typeof body.status !== 'string'
  ) {
    return context.json({ error: 'invalid receipt' }, 400);
  }
  try {
    const route = receiptRoute(body.route);
    if (body.route !== undefined && !route) {
      return context.json({ error: 'invalid receipt' }, 400);
    }
    await recordEmailReceipt(context.get('db'), {
      receiptId: body.receiptId,
      projectId: body.projectId,
      status: body.status,
      ...(route ? { route } : {}),
    });
    return context.json({ ok: true });
  } catch (error) {
    return admissionErrorResponse(context, error);
  }
});

app.post('/receipts/claim', async (context) => {
  const body = context.get('emailActionBody' as never) as Record<string, unknown>;
  if (
    typeof body?.receiptId !== 'string' ||
    typeof body.projectId !== 'string' ||
    typeof body.payloadDigest !== 'string'
  ) {
    return context.json({ error: 'invalid relay claim' }, 400);
  }
  try {
    const route = receiptRoute(body.route);
    if (body.route !== undefined && !route) {
      return context.json({ error: 'invalid relay claim' }, 400);
    }
    return context.json(
      await claimRelayedEmailReceipt(context.get('db'), {
        receiptId: body.receiptId,
        projectId: body.projectId,
        payloadDigest: body.payloadDigest,
        ...(route ? { route } : {}),
      }),
    );
  } catch (error) {
    return admissionErrorResponse(context, error);
  }
});

app.post('/receipts/complete', async (context) => {
  const body = context.get('emailActionBody' as never) as Record<string, unknown>;
  if (
    typeof body?.receiptId !== 'string' ||
    typeof body.projectId !== 'string' ||
    typeof body.payloadDigest !== 'string' ||
    typeof body.reject !== 'boolean'
  ) {
    return context.json({ error: 'invalid relay completion' }, 400);
  }
  try {
    await completeRelayedEmailReceipt(context.get('db'), {
      receiptId: body.receiptId,
      projectId: body.projectId,
      payloadDigest: body.payloadDigest,
      reject: body.reject,
    });
    return context.json({ ok: true });
  } catch (error) {
    return admissionErrorResponse(context, error);
  }
});

app.post('/:id/start', async (context) => {
  const body = context.get('emailActionBody' as never) as { recipients?: unknown };
  if (!Array.isArray(body?.recipients) || !body.recipients.every((r) => typeof r === 'string')) {
    return context.json({ error: 'invalid recipients' }, 400);
  }
  try {
    return context.json({
      recipients: await transitionEmailRecipients(
        context.get('db'),
        context.req.param('id'),
        body.recipients,
        'attempt_started',
      ),
    });
  } catch (error) {
    return admissionErrorResponse(context, error);
  }
});

app.post('/:id/finish', async (context) => {
  const body = context.get('emailActionBody' as never) as {
    recipients?: unknown;
    state?: unknown;
    providerReference?: unknown;
    errorCode?: unknown;
  };
  if (
    !Array.isArray(body?.recipients) ||
    !body.recipients.every((r) => typeof r === 'string') ||
    !['provider_accepted', 'failed', 'outcome_unknown', 'cancelled'].includes(String(body.state)) ||
    (body.providerReference !== undefined && typeof body.providerReference !== 'string') ||
    (body.errorCode !== undefined && typeof body.errorCode !== 'string')
  ) {
    return context.json({ error: 'invalid outcome' }, 400);
  }
  try {
    return context.json({
      recipients: await transitionEmailRecipients(
        context.get('db'),
        context.req.param('id'),
        body.recipients,
        body.state as 'provider_accepted' | 'failed' | 'outcome_unknown' | 'cancelled',
        {
          providerReference: body.providerReference,
          errorCode: body.errorCode,
        },
      ),
    });
  } catch (error) {
    return admissionErrorResponse(context, error);
  }
});

export default app;
