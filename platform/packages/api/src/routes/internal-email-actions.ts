import { Hono } from 'hono';
import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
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
import { emailErrorSentence } from '../email/domain-service.ts';
import type { ApiEnv } from '../env.ts';

const app = new Hono<ApiEnv>();

function invalidInternalSignature<ErrorContext extends Context<ApiEnv>>(context: ErrorContext) {
  return apiError(
    context,
    403,
    'invalid_internal_signature',
    'Internal email requests must carry a valid platform signature.',
  );
}

function actionRequestTooLarge<ErrorContext extends Context<ApiEnv>>(context: ErrorContext) {
  return apiError(context, 413, 'request_too_large', 'The action request is too large.');
}

app.use('*', async (context, next) => {
  const signature = context.req.header('x-void-internal');
  if (!signature) {
    return invalidInternalSignature(context);
  }
  if (Number(context.req.header('content-length')) > 32_768) {
    void context.req.raw.body?.cancel().catch(() => {});
    return actionRequestTooLarge(context);
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined =
    context.req.raw.body?.getReader();
  if (!reader) {
    return apiError(context, 400, 'invalid_request', 'The action request has no body.');
  }
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  const deadline = Date.now() + 5000;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('action request timed out');
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('action request timed out')), remaining);
        }),
      ]).finally(() => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      });
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > 32_768) {
        void reader.cancel().catch(() => {});
        return actionRequestTooLarge(context);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'action request timed out') {
      return apiError(context, 408, 'request_timeout', 'The action request timed out.');
    }
    throw error;
  } finally {
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // A timed-out read may still be settling after cancellation.
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let raw: string;
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return apiError(context, 400, 'invalid_request', 'The action request is not valid UTF-8.');
  }
  if (
    !context.env.EMAIL_SIGNING_SECRET ||
    !(await hmacVerifyState(raw, signature, context.env.EMAIL_SIGNING_SECRET))
  ) {
    return invalidInternalSignature(context);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return apiError(context, 400, 'invalid_json', 'The action request is not valid JSON.');
  }
  context.set('emailActionBody' as never, body as never);
  await next();
});

function admissionErrorResponse(context: Context<ApiEnv>, error: unknown): Response {
  if (!(error instanceof EmailAdmissionError)) {
    throw error;
  }
  // `code` keeps the admission code the response carried before `error` became one.
  const extra = { code: error.code };
  const message = emailErrorSentence(error.message);
  switch (error.code) {
    case 'NOT_FOUND':
      return apiError(context, 404, 'email_admission_not_found', message, extra);
    case 'CONFLICT':
      return apiError(context, 409, 'email_admission_conflict', message, extra);
    case 'INVALID_STATE':
      return apiError(context, 409, 'email_admission_invalid_state', message, extra);
    case 'INVALID_REQUEST':
      return apiError(context, 400, 'invalid_email_admission', message, extra);
  }
}

function invalidReceipt(context: Context<ApiEnv>) {
  return apiError(context, 400, 'invalid_receipt', 'The receipt is missing or has invalid fields.');
}

function invalidRelayClaim(context: Context<ApiEnv>) {
  return apiError(
    context,
    400,
    'invalid_relay_claim',
    'The relay claim is missing or has invalid fields.',
  );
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
    return apiError(
      context,
      400,
      'invalid_admission_request',
      'The admission request is missing or has invalid fields.',
    );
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
    return invalidReceipt(context);
  }
  try {
    const route = receiptRoute(body.route);
    if (body.route !== undefined && !route) {
      return invalidReceipt(context);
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
    return invalidRelayClaim(context);
  }
  try {
    const route = receiptRoute(body.route);
    if (body.route !== undefined && !route) {
      return invalidRelayClaim(context);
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
    return apiError(
      context,
      400,
      'invalid_relay_completion',
      'The relay completion is missing or has invalid fields.',
    );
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
    return apiError(context, 400, 'invalid_recipients', 'Recipients must be a list of strings.');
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
    return apiError(
      context,
      400,
      'invalid_outcome',
      'The outcome is missing or has invalid fields.',
    );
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
