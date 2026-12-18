import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  BUILD,
  SERVE,
  createVoidProject,
  removeVoidProjects,
  resolveCloudflareConfig,
} from '../helpers/plugin-cloudflare-config.ts';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

async function createProjectRoot(
  voidConfig: Record<string, unknown> = {},
  { usesVoidEmail = true }: { usesVoidEmail?: boolean } = {},
): Promise<string> {
  return await createVoidProject(voidConfig, {
    'routes/api/notify.ts': usesVoidEmail
      ? // An app that actually sends mail, so `needsEmail` is inferred the way it
        // would be for a real project rather than forced through config.
        `
import { sendEmail } from "void/email";

export async function POST() {
  await sendEmail({ to: "a@example.com", subject: "hi", text: "hi" });
  return Response.json({});
}
`
      : // An app that never imports `void/email` and drives Cloudflare's email
        // API through its own binding, so `needsEmail` is inferred false.
        `
import { env } from "cloudflare:workers";

export async function POST() {
  await env.MAILER.send({});
  return Response.json({});
}
`,
  });
}

/** A root wrangler.jsonc as `void deploy --platform cloudflare` leaves it. */
function provisionedRootConfig(): Record<string, unknown> {
  return {
    assets: { binding: 'ASSETS' },
    send_email: [{ name: 'SEND_EMAIL' }],
    vars: { __VOID_EMAIL_FROM: 'Acme <noreply@mail.acme.com>' },
  };
}

afterEach(async () => {
  await removeVoidProjects();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('mergeBindings email config (void dev)', () => {
  it('strips send_email under serve so the dev inbox is the only sink', async () => {
    const root = await createProjectRoot({ email: { from: 'Acme <noreply@mail.acme.com>' } });
    const resolved = provisionedRootConfig();

    const result = await resolveCloudflareConfig(root, resolved, SERVE);

    expect('send_email' in resolved).toBe(false);
    expect('send_email' in result).toBe(false);
  });

  it('injects __VOID_EMAIL_FROM from void.json email.from under serve', async () => {
    const root = await createProjectRoot({ email: { from: 'Acme <noreply@mail.acme.com>' } });

    const result = await resolveCloudflareConfig(root, { assets: { binding: 'ASSETS' } }, SERVE);

    expect((result.vars as Record<string, string>).__VOID_EMAIL_FROM).toBe(
      'Acme <noreply@mail.acme.com>',
    );
  });

  it('does not invent a sender when email.from is unset', async () => {
    const root = await createProjectRoot();

    const result = await resolveCloudflareConfig(root, { assets: { binding: 'ASSETS' } }, SERVE);

    expect((result.vars as Record<string, string> | undefined)?.__VOID_EMAIL_FROM).toBeUndefined();
  });

  it('strips send_email under serve even when email.from is unset', async () => {
    const root = await createProjectRoot();
    const resolved = { send_email: [{ name: 'SEND_EMAIL' }] };

    const result = await resolveCloudflareConfig(root, resolved, SERVE);

    expect('send_email' in resolved).toBe(false);
    expect('send_email' in result).toBe(false);
  });

  it('leaves a SEND_EMAIL entry alone when the app does not import void/email', async () => {
    const root = await createProjectRoot({}, { usesVoidEmail: false });
    const resolved = { send_email: [{ name: 'SEND_EMAIL' }] };

    const result = await resolveCloudflareConfig(root, resolved, SERVE);

    expect(resolved.send_email).toEqual([{ name: 'SEND_EMAIL' }]);
    expect('send_email' in result).toBe(false);
  });

  it('strips only the SEND_EMAIL entry when the app also carries its own binding', async () => {
    const root = await createProjectRoot({ email: { from: 'Acme <noreply@mail.acme.com>' } });
    const resolved = {
      ...provisionedRootConfig(),
      send_email: [{ name: 'MAILER' }, { name: 'SEND_EMAIL' }, { name: 'ALERTS' }],
    };

    const result = await resolveCloudflareConfig(root, resolved, SERVE);

    expect(resolved.send_email).toEqual([{ name: 'MAILER' }, { name: 'ALERTS' }]);
    expect('send_email' in result).toBe(false);
  });
});

describe('mergeBindings dev inbox vars (void dev)', () => {
  it('injects the inbox binding var and the dev-trigger token together under serve', async () => {
    const root = await createProjectRoot();

    const result = await resolveCloudflareConfig(root, { assets: { binding: 'ASSETS' } }, SERVE);

    const vars = result.vars as Record<string, string>;
    expect(vars.__VOID_EMAIL_DEV_INBOX).toBe('ASSETS');
    const persisted = (await readFile(join(root, '.void', 'dev-trigger-token'), 'utf8')).trim();
    expect(persisted.length).toBeGreaterThan(0);
    expect(vars.__VOID_EMAIL_DEV_INBOX_TOKEN).toBe(persisted);
  });

  it('injects neither var when the app does not import void/email', async () => {
    const root = await createProjectRoot({}, { usesVoidEmail: false });

    const result = await resolveCloudflareConfig(root, { assets: { binding: 'ASSETS' } }, SERVE);

    const vars = result.vars as Record<string, string> | undefined;
    expect(vars?.__VOID_EMAIL_DEV_INBOX).toBeUndefined();
    expect(vars?.__VOID_EMAIL_DEV_INBOX_TOKEN).toBeUndefined();
  });

  it('injects neither var on build — a production wrangler.json carries no dev token', async () => {
    const root = await createProjectRoot();

    const result = await resolveCloudflareConfig(root, { assets: { binding: 'ASSETS' } }, BUILD);

    const vars = result.vars as Record<string, string> | undefined;
    expect(vars?.__VOID_EMAIL_DEV_INBOX).toBeUndefined();
    expect(vars?.__VOID_EMAIL_DEV_INBOX_TOKEN).toBeUndefined();
  });
});

describe('dev-trigger token file mode (inbox credential)', () => {
  const tokenPath = (root: string) => join(root, '.void', 'dev-trigger-token');
  const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

  it.skipIf(process.platform === 'win32')(
    'creates a fresh token file owner-only (0600)',
    async () => {
      const root = await createProjectRoot();

      await resolveCloudflareConfig(root, { assets: { binding: 'ASSETS' } }, SERVE);

      expect(await modeOf(tokenPath(root))).toBe(0o600);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'tightens a pre-existing 0644 token file to 0600 and keeps its value',
    async () => {
      const root = await createProjectRoot();
      await mkdir(join(root, '.void'), { recursive: true });
      await writeFile(tokenPath(root), 'stable-token\n');
      await chmod(tokenPath(root), 0o644);
      expect(await modeOf(tokenPath(root))).toBe(0o644);

      const result = await resolveCloudflareConfig(root, { assets: { binding: 'ASSETS' } }, SERVE);

      expect(await modeOf(tokenPath(root))).toBe(0o600);
      // Tightening never rotates: saved curl scripts and the worker keep working.
      expect(await readFile(tokenPath(root), 'utf8')).toBe('stable-token\n');
      const vars = result.vars as Record<string, string>;
      expect(vars.__VOID_EMAIL_DEV_INBOX_TOKEN).toBe('stable-token');
    },
  );

  it('leaves an already owner-only token file alone', async () => {
    const root = await createProjectRoot();
    await mkdir(join(root, '.void'), { recursive: true });
    await writeFile(tokenPath(root), 'stable-token\n', { mode: 0o600 });
    const before = await stat(tokenPath(root));

    const result = await resolveCloudflareConfig(root, { assets: { binding: 'ASSETS' } }, SERVE);

    // Same inode, same mode, same ctime: no chmod was issued on a file that
    // was already tight, so a read-only or foreign-owned token still loads.
    const after = await stat(tokenPath(root));
    expect(after.mode).toBe(before.mode);
    expect(after.ctimeMs).toBe(before.ctimeMs);
    expect(after.ino).toBe(before.ino);
    const vars = result.vars as Record<string, string>;
    expect(vars.__VOID_EMAIL_DEV_INBOX_TOKEN).toBe('stable-token');
  });
});

describe('mergeBindings email config (build)', () => {
  it('passes a root send_email binding through untouched', async () => {
    const root = await createProjectRoot({ email: { from: 'Acme <noreply@mail.acme.com>' } });
    const resolved = provisionedRootConfig();

    const result = await resolveCloudflareConfig(root, resolved, BUILD);

    expect(resolved.send_email).toEqual([{ name: 'SEND_EMAIL' }]);
    expect('send_email' in result).toBe(false);
  });

  it('leaves __VOID_EMAIL_FROM to the root wrangler config on build', async () => {
    const root = await createProjectRoot({ email: { from: 'Acme <noreply@mail.acme.com>' } });

    const result = await resolveCloudflareConfig(root, { assets: { binding: 'ASSETS' } }, BUILD);

    expect((result.vars as Record<string, string> | undefined)?.__VOID_EMAIL_FROM).toBeUndefined();
  });
});
