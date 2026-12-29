/// <reference types="@cloudflare/workers-types" />
import { env } from 'cloudflare:workers';
import { defineHandler } from 'void';

export const allowApps = ['inbox'];

type Binding = { fetch(request: Request): Promise<Response> };

// The nesting probe's other half: see the inbox's `routes/api/bounce.ts`.
export const GET = defineHandler(async (c) => {
  const left = Number(c.req.query('left'));
  if (left <= 0) {
    return c.text('bottom');
  }
  const binding = (env as unknown as Record<string, Binding>).__VOID_APP_INBOX;
  try {
    const response = await binding.fetch(
      new Request(`https://app-call.invalid/api/bounce?left=${left - 1}`),
    );
    return c.text(await response.text(), response.status as 200);
  } catch (error) {
    return c.text(`dashboard at ${left}: ${String(error)}`, 500);
  }
});
