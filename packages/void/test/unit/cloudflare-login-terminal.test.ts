import { stripVTControlCharacters } from 'node:util';
import type { AuthContext, CloudflareLoginProps } from '@cloudflare/workers-auth/cf';
import { log } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  createCloudflareAuthRunner,
  ensureCloudflareAuthentication,
} from '../../src/cli/cloudflare-auth.ts';
import { runCloudflareCommand } from '../../src/cli/cloudflare-cmd.ts';
import { loginCloudflare } from '../../src/cli/cloudflare-session.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as terminalOutput from '../../src/cli/output.ts';
import {
  bindCfProfile,
  cfProfileAuth,
  saveCfSession,
  startCloudflareStandIn,
  isolateCloudflareSessionHome,
} from '../helpers/cloudflare-session.ts';

type DeviceLogin = (ctx: AuthContext, props: CloudflareLoginProps) => Promise<boolean>;
const device = vi.hoisted(() => ({
  login: undefined as DeviceLogin | undefined,
  calls: [] as Array<CloudflareLoginProps | undefined>,
}));
// The device flow's authorization endpoint is always https on the auth domain, so the browser
// step is replaced; everything around it (profile choice, output, storage) is the real code.
vi.mock('@cloudflare/workers-auth/cf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cloudflare/workers-auth/cf')>();
  return {
    ...actual,
    createCfAuth: (ctx: AuthContext) => ({
      ...actual.createCfAuth(ctx),
      login: async (_compliance: unknown, props?: CloudflareLoginProps) => {
        device.calls.push(props);
        if (!device.login) {
          throw new Error('Unexpected browser login');
        }
        return await device.login(ctx, props ?? {});
      },
    }),
  };
});

const VERIFY = 'https://dash.cloudflare.com/oauth2/device/verify';
/** What the auth library prints during a device login, then saves the granted token. */
function approveDeviceLogin(token: string): DeviceLogin {
  return async (ctx, props) => {
    ctx.logger.log('Attempting to login via OAuth Device Authorization Grant...');
    ctx.logger.log(
      `To authorize cf, please visit:\n\n  ${VERIFY}\n\nand enter the code:\n\n  a1B2c3D4\n\nYou have 5 minutes to approve this request.`,
    );
    ctx.logger.log(`\nOpening a link in your default browser: ${VERIFY}?user_code=a1B2c3D4`);
    saveCfSession(props.profile ?? 'default', { token });
    ctx.logger.log('Successfully logged in.');
    return true;
  };
}

const paths = isolateCloudflareSessionHome();
const identities = {
  'synthetic-old': {
    email: 'old@example.test',
    accounts: [{ id: 'old-account', name: 'Old account' }],
  },
  'synthetic-new': {
    email: 'new@example.test',
    accounts: [{ id: 'new-account', name: 'New account' }],
  },
};
let output: Array<string>;
let stdinTty: PropertyDescriptor | undefined;
let stdoutTty: PropertyDescriptor | undefined;

beforeEach(() => {
  device.login = undefined;
  device.calls = [];
  output = [];
  vi.spyOn(console, 'log').mockImplementation((message) => {
    output.push(stripVTControlCharacters(String(message)));
  });
  vi.spyOn(terminalOutput, 'printSuccess').mockImplementation((message) => {
    output.push(message);
  });
  vi.spyOn(log, 'info').mockImplementation(() => {});
  stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
});
afterEach(() => {
  for (const [stream, descriptor] of [
    [process.stdin, stdinTty],
    [process.stdout, stdoutTty],
  ] as const) {
    if (descriptor) {
      Object.defineProperty(stream, 'isTTY', descriptor);
    } else {
      Reflect.deleteProperty(stream, 'isTTY');
    }
  }
  vi.restoreAllMocks();
});

const PROMPT = [
  'Opening Cloudflare login in your browser. Confirm the code a1B2c3D4 in your browser. Press Ctrl+C to cancel.',
  `Open this link if your browser did not open: ${VERIFY}?user_code=a1B2c3D4`,
];

describe('Cloudflare browser login', () => {
  it.each([
    ['the profile bound to the project', 'personal'],
    ['the default profile', undefined],
  ] as const)('signs in to %s when the session is missing, and resumes', async (_, bound) => {
    // `cf auth login` writes only the default profile. A project bound to another one stayed
    // on the old user after signing in.
    await startCloudflareStandIn(identities);
    saveCfSession('default', { token: 'synthetic-old', expiresAt: new Date(Date.now() - 1000) });
    if (bound) {
      bindCfProfile(bound, paths.project);
    }
    device.login = approveDeviceLogin('synthetic-new');

    const session = await ensureCloudflareAuthentication({
      runWrangler: createCloudflareAuthRunner(paths.project),
      interactive: true,
      requireAccounts: true,
    });

    expect(device.calls).toEqual([{ browser: true, device: true, profile: bound ?? 'default' }]);
    expect(session).toMatchObject({
      email: 'new@example.test',
      accounts: [{ id: 'new-account', name: 'New account' }],
      profile: bound ?? 'default',
    });
    expect(cfProfileAuth(bound ?? 'default').readAuthCredentials()?.oauth_token).toBe(
      'synthetic-new',
    );
    // Only Void's prompt is shown, never the library's own messages that name cf commands.
    expect(output).toEqual(PROMPT);
  });

  it('void cloudflare login replaces a working session', async () => {
    await startCloudflareStandIn(identities);
    saveCfSession('default', { token: 'synthetic-old' });
    device.login = approveDeviceLogin('synthetic-new');
    await runCloudflareCommand(paths.project, { subcommand: 'login' });
    expect(output).toEqual([...PROMPT, 'Successfully logged in to Cloudflare.']);
    expect(cfProfileAuth().readAuthCredentials()?.oauth_token).toBe('synthetic-new');
  });

  it('keeps the old session when browser login fails', async () => {
    await startCloudflareStandIn(identities);
    saveCfSession('default', { token: 'synthetic-old' });
    device.login = async () => {
      throw new Error('Device code expired before the request was approved.');
    };
    await expect(runCloudflareCommand(paths.project, { subcommand: 'login' })).rejects.toThrow(
      'Cloudflare browser sign-in did not complete. Run `void cloudflare login` to try again.',
    );
    expect(cfProfileAuth().readAuthCredentials()?.oauth_token).toBe('synthetic-old');
    expect(output).not.toContain('Successfully logged in to Cloudflare.');
  });

  it('requires a session Cloudflare accepts after login', async () => {
    await startCloudflareStandIn(identities);
    device.login = approveDeviceLogin('synthetic-unknown');
    await expect(runCloudflareCommand(paths.project, { subcommand: 'login' })).rejects.toThrow(
      'usable session',
    );
  });

  it('stops waiting for the browser when cancelled', async () => {
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    device.login = () => {
      started();
      return new Promise<boolean>(() => {});
    };
    const controller = new AbortController();
    const login = loginCloudflare(paths.project, { signal: controller.signal });
    await waiting;
    controller.abort(new Error('platform: Cancelled.'));
    await expect(login).rejects.toThrow('platform: Cancelled.');
  });
});
