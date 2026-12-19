import { defineHandler } from 'void';
import { AppCallError, callApp } from 'void/apps';

// Calls `?app=` at `?path=` with this request's method and body, as app code would, and answers
// with the callee's response, or `{ appCallError }` when `callApp()` threw.
const call = defineHandler(async (c) => {
  const request = c.req.raw;
  const contentType = request.headers.get('content-type');
  try {
    return await callApp(c.req.query('app') ?? 'inbox', c.req.query('path') ?? '/api/whoami', {
      method: request.method,
      headers: contentType ? { 'content-type': contentType } : {},
      body: request.method === 'GET' ? null : request.body,
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    if (error instanceof AppCallError) {
      return c.json({ appCallError: error.code }, 502);
    }
    throw error;
  }
});

export const GET = call;
export const POST = call;
