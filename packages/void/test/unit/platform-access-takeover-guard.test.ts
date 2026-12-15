import { betterAuth } from 'better-auth';
import type { DBAdapter, DBAdapterInstance } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { describe, expect, it } from 'vite-plus/test';
import { withPlatformAccess } from '../../src/runtime/auth/platform-access.ts';
import { envContext } from '../../src/runtime/env/raw.ts';

/** What a Void platform deploys a project's Worker with. */
const platformEnv = { __VOID_ACCESS_IDENTITY: '1', __PROJECT_ID: 'project-a' };

/** A memory database that logs each read and write as `<method> <model>`. */
function loggedDatabase(calls: Array<string>): DBAdapterInstance {
  const createAdapter = memoryAdapter({ user: [], session: [], account: [], verification: [] });
  return (options) => {
    const adapter = createAdapter(options);
    const log = (method: string, model: string) => calls.push(`${method} ${model}`);
    const logged: DBAdapter = {
      ...adapter,
      create: (data) => (log('create', data.model), adapter.create(data)),
      findOne: (data) => (log('findOne', data.model), adapter.findOne(data)),
      findMany: (data) => (log('findMany', data.model), adapter.findMany(data)),
      count: (data) => (log('count', data.model), adapter.count(data)),
      update: (data) => (log('update', data.model), adapter.update(data)),
      updateMany: (data) => (log('updateMany', data.model), adapter.updateMany(data)),
      delete: (data) => (log('delete', data.model), adapter.delete(data)),
      deleteMany: (data) => (log('deleteMany', data.model), adapter.deleteMany(data)),
    };
    return logged;
  };
}

describe('the Access takeover guard on a platform Worker', () => {
  it('costs one verification read on a session lookup, and writes nothing', async () => {
    const calls: Array<string> = [];
    const database = loggedDatabase(calls);
    // Void builds Better Auth for each request.
    const auth = (request: Request) =>
      betterAuth(
        withPlatformAccess(
          {
            database,
            secret: 'local-test-secret-with-at-least-32-characters',
            baseURL: 'https://app.test',
            emailAndPassword: { enabled: true },
          },
          { request, dev: false },
        ),
      );

    await envContext.run(platformEnv, async () => {
      const signUp = new Request('https://app.test/api/auth/sign-up/email');
      const response = await auth(signUp).api.signUpEmail({
        body: { email: 'person@example.test', password: 'password-123456', name: 'Person' },
        asResponse: true,
      });
      const cookie = response.headers.getSetCookie()[0]?.split(';', 1)[0] ?? '';
      expect(cookie).toContain('session_token=');

      calls.length = 0;
      const page = new Request('https://app.test/', { headers: { cookie } });
      const session = await auth(page).api.getSession({ headers: page.headers });
      expect(session?.user.email).toBe('person@example.test');
    });

    expect(calls.filter((call) => call.endsWith(' verification'))).toEqual([
      'findOne verification',
    ]);
    expect(calls.filter((call) => /^(create|update|delete)/.test(call))).toEqual([]);
  });
});
