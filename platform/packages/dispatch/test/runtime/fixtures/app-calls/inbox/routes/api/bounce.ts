/// <reference types="@cloudflare/workers-types" />
import { env } from 'cloudflare:workers';
import { defineHandler } from 'void';

export const allowApps = ['dashboard'];

type Binding = { fetch(request: Request): Promise<Response> };

// The nesting probe: calls the dashboard straight through the binding, without the SDK, so no
// depth goes with it and only the runtime's own limit stops the bounce.
export const GET = defineHandler(async (c) => {
  const left = Number(c.req.query('left'));
  if (left <= 0) {
    return c.text('bottom');
  }
  const binding = (env as unknown as Record<string, Binding>).__VOID_APP_DASHBOARD;
  try {
    const response = await binding.fetch(
      new Request(`https://app-call.invalid/api/bounce?left=${left - 1}`),
    );
    return c.text(await response.text(), response.status as 200);
  } catch (error) {
    return c.text(`inbox at ${left}: ${String(error)}`, 500);
  }
});
