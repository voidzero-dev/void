import { deadline, within } from '@void/deploy-core/async';

export const EMAIL_PROVIDER_DEADLINE_MS = 30_000;
const EMAIL_PROVIDER_BATCH_DEADLINE_MS = 60_000;

class EmailProviderTimeoutError extends Error {
  constructor() {
    super('email provider outcome unknown after timeout');
    this.name = 'EmailProviderTimeoutError';
  }
}

/**
 * One absolute batch budget, with a shorter ceiling for each provider
 * submission. It hands out milliseconds, less a per-call reserve, to calls that
 * take a timeout, so it keeps an end time rather than one signal.
 */
export function createEmailProviderDeadline(totalMs = EMAIL_PROVIDER_BATCH_DEADLINE_MS) {
  const endsAt = Date.now() + totalMs;
  return {
    remainingMs(reserveMs = 0): number {
      return Math.max(0, endsAt - Date.now() - reserveMs);
    },
    expired(reserveMs = 0): boolean {
      return Date.now() >= endsAt - reserveMs;
    },
    /** Settles with `submit()`, or rejects once its share of the budget runs out. */
    run<T>(submit: () => Promise<T>, reserveMs = 0): Promise<T> {
      const remaining = Math.min(EMAIL_PROVIDER_DEADLINE_MS, endsAt - Date.now() - reserveMs);
      return within(deadline(remaining, { reason: () => new EmailProviderTimeoutError() }), submit);
    },
  };
}

export type EmailProviderDeadline = ReturnType<typeof createEmailProviderDeadline>;
