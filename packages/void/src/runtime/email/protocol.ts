// Generated email handlers import the wire protocol through Void so consumer
// projects do not need a direct dependency on @void/platform.
export {
  EMAIL_PROTOCOL_VERSION,
  encodeEmailActions,
  readEmailEnvelope,
} from '@void/platform/email-protocol';
import { deadline, readBytes, within } from '@void/deploy-core/async';

const RECEIPT_VERIFICATION_DEADLINE_MS = 5000;
const MAX_RECEIPT_VERIFICATION_BYTES = 2 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

type ReceiptVerificationInput = {
  receipt: string;
  projectId: string;
  deploymentId: string;
  recipient: string;
};

type ReceiptVerifier = {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
};

/**
 * Settle `run()` within `ms`, or reject with `onTimeout()`. `run` is not
 * called when `ms` has already elapsed.
 */
export function withTimeout<T>(
  ms: number,
  run: () => Promise<T>,
  onTimeout: () => Error,
): Promise<T> {
  return within(deadline(ms, { reason: onTimeout }), run);
}

/**
 * Read a JSON body of at most `maxBytes` before `signal` aborts. A declared
 * length must be exact.
 */
export async function readBoundedJson(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  { rejectEncoding = false }: { rejectEncoding?: boolean } = {},
): Promise<unknown> {
  const declared = response.headers.get('content-length');
  if (
    (rejectEncoding && response.headers.has('content-encoding')) ||
    (declared !== null && !/^\d+$/.test(declared))
  ) {
    void response.body?.cancel().catch(() => {});
    throw new Error('email response refused before reading');
  }
  if (!response.body) {
    throw new Error('email response is empty');
  }
  const bytes = await readBytes(response, { limit: maxBytes, signal });
  if (declared !== null && bytes.byteLength !== Number(declared)) {
    throw new Error('email response length mismatch');
  }
  return JSON.parse(decoder.decode(bytes));
}

/** Validate a gateway receipt without exposing the signing secret to the tenant worker. */
export async function verifyEmailReceiptThroughProxy(
  proxy: ReceiptVerifier,
  projectToken: string,
  input: ReceiptVerificationInput,
): Promise<boolean> {
  const signal = deadline(RECEIPT_VERIFICATION_DEADLINE_MS, {
    reason: () => new Error('email receipt verification timeout'),
  });
  let response: Response | undefined;
  try {
    response = await within(signal, (signal) =>
      proxy.fetch('https://proxy/email/verify-receipt', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-void-internal': projectToken },
        body: JSON.stringify(input),
        signal,
      }),
    );
    if (!response.ok) {
      return false;
    }
    const body = await readBoundedJson(response, MAX_RECEIPT_VERIFICATION_BYTES, signal, {
      rejectEncoding: true,
    });
    return (
      !!body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      (body as Record<string, unknown>).valid === true
    );
  } catch {
    return false;
  } finally {
    void response?.body?.cancel().catch(() => {});
  }
}
