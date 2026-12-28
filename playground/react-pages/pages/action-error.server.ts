import { email as valibotEmail, minLength, object, pipe, string } from 'valibot';
import { defineHandler } from 'void';

let successfulSubmissions = 0;
// All visitors share these, so they hold no text that a visitor submitted.
let lastForm = 'none';

export type Props = Readonly<{
  successfulSubmissions: number;
  lastForm: string;
}>;

const messageSchema = object({
  message: pipe(string(), minLength(1, 'Message is required')),
});

const profileSchema = object({
  name: pipe(string(), minLength(1, 'Name is required')),
  email: pipe(string(), valibotEmail('Email must be valid')),
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function json(body: unknown, status: number, statusText: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/json' },
  });
}

export const loader = defineHandler<Props>(() => ({
  successfulSubmissions,
  lastForm,
}));

export const actions = {
  default: defineHandler(() => {
    return new Response('Conflict', { status: 409, statusText: 'Conflict' });
  }),

  success: defineHandler.withValidator({
    body: messageSchema,
  })(async () => {
    successfulSubmissions += 1;
    lastForm = 'message';
  }),

  validation: defineHandler.withValidator({
    body: profileSchema,
  })(async () => {
    successfulSubmissions += 1;
    lastForm = 'validation';
  }),

  missing: defineHandler(() => {
    return json({ reason: 'This record no longer exists.' }, 404, 'Not Found');
  }),

  rateLimit: defineHandler(() => {
    return json({ retryAfter: 30 }, 429, 'Too Many Requests');
  }),

  unauthorized: defineHandler(() => {
    return new Response('Sign in required', { status: 401, statusText: 'Unauthorized' });
  }),

  forbidden: defineHandler(() => {
    return new Response('Not allowed', { status: 403, statusText: 'Forbidden' });
  }),

  server: defineHandler(() => {
    return new Response('Server exploded', { status: 500, statusText: 'Internal Server Error' });
  }),

  slow: defineHandler.withValidator({
    body: messageSchema,
  })(async () => {
    await sleep(1500);
    successfulSubmissions += 1;
    lastForm = 'slow';
  }),
};
