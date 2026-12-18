import { betterAuth } from 'better-auth';
import type { BetterAuthOptions, DBAdapter, DBAdapterInstance } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { describe, expect, it } from 'vite-plus/test';
import { withPlatformAccess } from '../../src/runtime/auth/platform-access.ts';
import { envContext } from '../../src/runtime/env/raw.ts';

/** What a Void platform deploys a project's Worker with. */
const platformEnv = { __VOID_ACCESS_IDENTITY: '1', __PROJECT_ID: 'project-a' };
const origin = 'https://app.test';
const password = 'password-123456';

type MemoryRow = Record<string, unknown>;
type MemoryTables = Record<'user' | 'session' | 'account' | 'verification', Array<MemoryRow>>;

function memoryTables(): MemoryTables {
  return { user: [], session: [], account: [], verification: [] };
}

/** A memory database that logs each read and write as `<method> <model>`. */
function loggedDatabase(calls: Array<string>): DBAdapterInstance {
  const createAdapter = memoryAdapter(memoryTables());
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

/** What dispatch sends project-a's Worker once Access verified `email`. */
function dispatched(email: string): Record<string, string> {
  return {
    'void-access-email': email,
    'void-access-sub': `${email}-id`,
    'void-access-project': 'project-a',
    'void-access-audience': 'shared-aud',
  };
}

/** A browser's cookies: later cookies replace earlier ones, an empty value removes one. */
class CookieJar {
  readonly cookies = new Map<string, string>();

  apply(response: Response): this {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = cookie.split(';');
      const name = pair.slice(0, pair.indexOf('=')).trim();
      const value = pair.slice(pair.indexOf('=') + 1).trim();
      if (
        value === '' ||
        attributes.some((attribute) => /^\s*max-age\s*=\s*0\s*$/i.test(attribute))
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
    return this;
  }

  header(): Record<string, string> {
    const cookie = Array.from(this.cookies, ([name, value]) => `${name}=${value}`).join('; ');
    return cookie ? { cookie } : {};
  }
}

/**
 * A zero-config app on a platform Worker, the way Void builds Better Auth for each request, over
 * one memory database. Database hooks hold the next request that reaches `gate.point`, such as
 * `session:/sign-in/email` (after the password check, before the session is saved), so a race
 * with Access sign-in happens on cue.
 */
function platformApp(settings: { cookieCache?: boolean; signUpDuringCreate?: string } = {}) {
  const tables = memoryTables();
  const memory = memoryAdapter(tables);
  // Like D1: no transactions (Better Auth's memory adapter would isolate each one), and one user
  // per email.
  const database: DBAdapterInstance = (options) => {
    const adapter = memory(options);
    return {
      ...adapter,
      create: async (data) => {
        if (data.model === 'user' && tables.user.some((row) => row.email === data.data.email)) {
          throw new Error('UNIQUE constraint failed: user.email');
        }
        return await adapter.create(data);
      },
      transaction: async (run) => await run(adapter),
    };
  };
  const gate: { point: string | null; reached: () => void; release: Promise<void> | null } = {
    point: null,
    reached: () => {},
    release: null,
  };
  const hold = async (point: string) => {
    if (gate.point === point) {
      gate.point = null;
      gate.reached();
      await gate.release;
    }
  };
  const hooks: BetterAuthOptions['databaseHooks'] = {
    user: {
      create: {
        // `signUpDuringCreate`: a password sign-up for the email lands between Access's lookup and
        // its insert.
        before: async (user, ctx) => {
          if (user.email !== settings.signUpDuringCreate || !ctx) {
            return;
          }
          settings.signUpDuringCreate = undefined;
          const adapter = ctx.context.internalAdapter;
          const created = await adapter.createUser(
            { email: user.email, name: 'Signed Up' },
            { method: 'email' },
          );
          await adapter.linkAccount({
            providerId: 'credential',
            accountId: created.id,
            userId: created.id,
            password: await ctx.context.password.hash(password),
          });
        },
        after: async (_user, ctx) => hold(`user:${ctx?.path}`),
      },
    },
    account: {
      create: { before: async (_account, ctx) => void (await hold(`account:${ctx?.path}`)) },
    },
    session: {
      create: { before: async (_session, ctx) => void (await hold(`session:${ctx?.path}`)) },
    },
  };

  function send(request: Request): Promise<Response> {
    // Inside the Worker's env, which tells Void it runs on a platform.
    return envContext.run(platformEnv, () => {
      const auth = betterAuth(
        withPlatformAccess(
          {
            database,
            secret: 'local-test-secret-with-at-least-32-characters',
            baseURL: origin,
            emailAndPassword: { enabled: true },
            session: settings.cookieCache ? { cookieCache: { enabled: true, maxAge: 300 } } : {},
            databaseHooks: hooks,
          },
          { request, dev: false },
          { request, dev: false },
        ),
      );
      return auth.handler(request);
    });
  }

  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return send(
      new Request(`${origin}/api/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, ...headers },
        body: JSON.stringify(body),
      }),
    );
  }

  /** The signed-in user's email, as the session lookup behind each page reports it. */
  async function whoami(jar: CookieJar, headers: Record<string, string> = {}) {
    const response = await send(
      new Request(`${origin}/api/auth/get-session`, { headers: { ...headers, ...jar.header() } }),
    );
    jar.apply(response);
    const body: { user?: { email?: string } } | null = await response.json();
    return body?.user?.email ?? null;
  }

  async function signUp(email: string) {
    const response = await post('/sign-up/email', { email, password, name: 'Signed Up' });
    expect(response.status).toBe(200);
    return new CookieJar().apply(response);
  }

  function signIn(email: string) {
    return post('/sign-in/email', { email, password });
  }

  /** The account's password logins, and how many sessions it has. */
  function credentials(email: string) {
    const user = tables.user.find((row) => row.email === email);
    return {
      accounts: tables.account
        .filter((row) => row.userId === user?.id)
        .map((row) => row.providerId),
      sessions: tables.session.filter((row) => row.userId === user?.id).length,
      emailVerified: user?.emailVerified,
    };
  }

  /**
   * Holds the request `start` sends at `point`, lets Access sign `email` in meanwhile (taking the
   * account over), then lets the request finish.
   */
  async function takeOverDuring(point: string, email: string, start: () => Promise<Response>) {
    let release = () => {};
    const reached = new Promise<void>((resolve) => {
      gate.reached = resolve;
    });
    gate.release = new Promise<void>((resolve) => {
      release = resolve;
    });
    gate.point = point;
    const attempt = start();
    await reached;
    expect(await whoami(new CookieJar(), dispatched(email))).toBe(email);
    release();
    return await attempt;
  }

  return { tables, post, whoami, signUp, signIn, credentials, takeOverDuring };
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
            baseURL: origin,
            emailAndPassword: { enabled: true },
          },
          { request, dev: false },
          { request, dev: false },
        ),
      );

    await envContext.run(platformEnv, async () => {
      const signUp = new Request(`${origin}/api/auth/sign-up/email`);
      const response = await auth(signUp).api.signUpEmail({
        body: { email: 'person@example.test', password, name: 'Person' },
        asResponse: true,
      });
      const cookie = response.headers.getSetCookie()[0]?.split(';', 1)[0] ?? '';
      expect(cookie).toContain('session_token=');

      calls.length = 0;
      const page = new Request(`${origin}/`, { headers: { cookie } });
      const session = await auth(page).api.getSession({ headers: page.headers });
      expect(session?.user.email).toBe('person@example.test');
    });

    expect(calls.filter((call) => call.endsWith(' verification'))).toEqual([
      'findOne verification',
    ]);
    expect(calls.filter((call) => /^(create|update|delete)/.test(call))).toEqual([]);
  });

  it('takes over an account a password sign-up created while Access was creating it', async () => {
    const app = platformApp({ signUpDuringCreate: 'raced@example.test' });
    expect(await app.whoami(new CookieJar(), dispatched('raced@example.test'))).toBe(
      'raced@example.test',
    );
    expect((await app.signIn('raced@example.test')).status).toBe(401);
    expect(app.credentials('raced@example.test')).toEqual({
      accounts: [],
      sessions: 1,
      emailVerified: true,
    });
  });

  it('refuses a password sign-in that read the password before the takeover', async () => {
    const app = platformApp();
    await app.signUp('racer@example.test');
    const response = await app.takeOverDuring('session:/sign-in/email', 'racer@example.test', () =>
      app.signIn('racer@example.test'),
    );
    expect(response.status).toBe(401);
    expect(await app.whoami(new CookieJar().apply(response))).toBeNull();
    expect(app.credentials('racer@example.test')).toEqual({
      accounts: [],
      sessions: 1,
      emailVerified: true,
    });
  });

  it('refuses a sign-up whose password login lands after the takeover', async () => {
    const app = platformApp();
    const response = await app.takeOverDuring('user:/sign-up/email', 'split@example.test', () =>
      app.post('/sign-up/email', { email: 'split@example.test', password, name: 'Split' }),
    );
    expect(response.status).toBe(401);
    // Better Auth runs the guard once the request is done, so a cookie may name the deleted session.
    expect(await app.whoami(new CookieJar().apply(response))).toBeNull();
    // Only Access's session, and no password.
    expect(app.credentials('split@example.test')).toEqual({
      accounts: [],
      sessions: 1,
      emailVerified: true,
    });
    expect((await app.signIn('split@example.test')).status).toBe(401);
  });

  it('refuses a sign-up held before its password login, and leaves it no cached session', async () => {
    const app = platformApp({ cookieCache: true });
    const response = await app.takeOverDuring('account:/sign-up/email', 'held@example.test', () =>
      app.post('/sign-up/email', { email: 'held@example.test', password, name: 'Held' }),
    );
    expect(response.status).toBe(401);
    const jar = new CookieJar().apply(response);
    expect(Array.from(jar.cookies.keys()).filter((name) => name.endsWith('session_data'))).toEqual(
      [],
    );
    expect(await app.whoami(jar)).toBeNull();
    expect(app.credentials('held@example.test')).toEqual({
      accounts: [],
      sessions: 1,
      emailVerified: true,
    });
  });

  it('refuses the new session of a password change that raced the takeover', async () => {
    const app = platformApp();
    const attacker = await app.signUp('changer@example.test');
    const response = await app.takeOverDuring(
      'session:/change-password',
      'changer@example.test',
      () =>
        app.post(
          '/change-password',
          { currentPassword: password, newPassword: 'password-654321', revokeOtherSessions: true },
          attacker.header(),
        ),
    );
    expect(response.status).toBe(401);
    expect(await app.whoami(attacker.apply(response))).toBeNull();
    expect(app.credentials('changer@example.test')).toEqual({
      accounts: [],
      sessions: 1,
      emailVerified: true,
    });
  });

  it('still signs the person in through Access while the takeover holds', async () => {
    const app = platformApp();
    await app.signUp('returning@example.test');
    expect(await app.whoami(new CookieJar(), dispatched('returning@example.test'))).toBe(
      'returning@example.test',
    );
    // Another browser, while the takeover still holds off every other sign-in.
    const second = new CookieJar();
    expect(await app.whoami(second, dispatched('returning@example.test'))).toBe(
      'returning@example.test',
    );
    expect(Array.from(second.cookies.keys()).some((name) => name.endsWith('session_token'))).toBe(
      true,
    );
    expect(app.credentials('returning@example.test').sessions).toBe(2);
  });
});
