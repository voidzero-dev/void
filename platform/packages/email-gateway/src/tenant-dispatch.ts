import { deadline, within } from '@void/deploy-core/async';
import {
  EMAIL_PROTOCOL_VERSION,
  EMAIL_RECEIPT_PATH,
  encodeEmailEnvelope,
  readEmailActions,
  signEmailReceipt,
} from '@void/platform/email-protocol';
import type { EmailWireAction, EmailWireEnvelope } from '@void/platform/email-protocol';

const MAX_CONCURRENT_PER_PROJECT = 8;
const TENANT_DISPATCH_DEADLINE_MS = 20_000;
const TENANT_RESPONSE_DEADLINE_MS = 15_000;
const active = new Map<string, number>();

export async function dispatchBoundedEmailToTenant(
  stub: Pick<Fetcher, 'fetch'>,
  env: { EMAIL_SIGNING_SECRET: string },
  input: {
    projectId: string;
    deploymentId: string;
    envelope: EmailWireEnvelope;
    receiptId: string;
  },
): Promise<{ actions: Array<EmailWireAction>; receiptId: string }> {
  if (!input.deploymentId || !input.projectId) {
    throw new Error('email deployment identity missing');
  }
  const receiptId = input.receiptId;
  if (!/^[a-f0-9-]{16,64}$/.test(receiptId)) {
    throw new Error('invalid email receipt ID');
  }
  const count = active.get(input.projectId) ?? 0;
  if (count >= MAX_CONCURRENT_PER_PROJECT) {
    throw new Error('email project concurrency exceeded');
  }
  active.set(input.projectId, count + 1);
  const expiresAt = Date.now() + TENANT_DISPATCH_DEADLINE_MS;
  const signal = deadline(TENANT_DISPATCH_DEADLINE_MS, {
    reason: () => new Error('email tenant request timeout'),
  });
  let response: Response | undefined;
  try {
    const receipt = await signEmailReceipt(
      {
        version: EMAIL_PROTOCOL_VERSION,
        receiptId,
        projectId: input.projectId,
        deploymentId: input.deploymentId,
        recipient: input.envelope.to,
        expiresAt: Date.now() + 30_000,
      },
      env.EMAIL_SIGNING_SECRET,
    );
    response = await within(signal, (signal) =>
      stub.fetch(`https://worker${EMAIL_RECEIPT_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/vnd.void.email-envelope; version=1',
          'x-void-email-receipt': receipt,
          'x-void-email-recipient': input.envelope.to,
        },
        body: encodeEmailEnvelope(input.envelope),
        signal,
      }),
    );
    if (
      !response.ok ||
      response.headers.get('content-encoding') ||
      response.headers.get('content-type') !==
        `application/vnd.void.email-actions; version=${EMAIL_PROTOCOL_VERSION}` ||
      !response.body
    ) {
      throw new Error(`invalid email tenant response (${response.status})`);
    }
    const responseDeadline = Math.min(TENANT_RESPONSE_DEADLINE_MS, expiresAt - Date.now());
    if (responseDeadline <= 0) {
      throw new Error('email tenant request timeout');
    }
    const actions = await readEmailActions(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Fetch response bodies deliver byte streams.
      response.body as ReadableStream<Uint8Array>,
      responseDeadline,
    );
    return { actions, receiptId };
  } finally {
    void response?.body?.cancel().catch(() => {});
    const remaining = (active.get(input.projectId) ?? 1) - 1;
    if (remaining === 0) {
      active.delete(input.projectId);
    } else {
      active.set(input.projectId, remaining);
    }
  }
}
