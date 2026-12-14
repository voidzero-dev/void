import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { parseAccountArgs } from '../../src/cli/account-args.ts';

const state = vi.hoisted(() => ({
  token: 'existing-token' as string | undefined,
  removeToken: vi.fn(() => true),
  signOutEverywhere: vi.fn(async () => {}),
}));
vi.mock('../../src/cli/auth.ts', () => ({
  getToken: () => state.token,
  removeToken: state.removeToken,
}));
vi.mock('../../src/cli/client.ts', () => ({
  PlatformClient: class {
    signOutEverywhere = state.signOutEverywhere;
  },
}));
vi.mock('../../src/cli/output.ts', () => ({
  printSuccess: vi.fn(),
  log: { info: vi.fn(), error: vi.fn() },
}));
import { runAccountCommand } from '../../src/cli/account-cmd.ts';

beforeEach(() => {
  vi.clearAllMocks();
  state.token = 'existing-token';
});

describe('void account logout', () => {
  it('parses --everywhere and rejects other arguments', () => {
    expect(parseAccountArgs(['logout'])).toEqual({ subcommand: 'logout', everywhere: false });
    expect(parseAccountArgs(['logout', '--everywhere'])).toEqual({
      subcommand: 'logout',
      everywhere: true,
    });
    expect(() => parseAccountArgs(['logout', '--all'])).toThrow('Usage');
  });

  it('ends every session on the platform before removing the local token', async () => {
    await runAccountCommand('/app', { subcommand: 'logout', everywhere: true });
    expect(state.signOutEverywhere).toHaveBeenCalledOnce();
    expect(state.removeToken).toHaveBeenCalledWith('/app');
    expect(state.signOutEverywhere.mock.invocationCallOrder[0]).toBeLessThan(
      state.removeToken.mock.invocationCallOrder[0],
    );
  });

  it('keeps the local token when the platform cannot sign out everywhere', async () => {
    state.signOutEverywhere.mockRejectedValueOnce(new Error('offline'));
    await expect(
      runAccountCommand('/app', { subcommand: 'logout', everywhere: true }),
    ).rejects.toThrow('offline');
    expect(state.removeToken).not.toHaveBeenCalled();
  });

  it('only removes the local token without --everywhere', async () => {
    await runAccountCommand('/app', { subcommand: 'logout', everywhere: false });
    expect(state.signOutEverywhere).not.toHaveBeenCalled();
    expect(state.removeToken).toHaveBeenCalledWith('/app');
  });
});
