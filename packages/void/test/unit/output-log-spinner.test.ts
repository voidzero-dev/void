import type { SpinnerResult } from '@voidzero-dev/vite-plus-prompts';
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { ensurePlatformAccessToken } from '../../src/cli/cf-access.ts';
import { applyDeployEvent } from '../../src/cli/deploy-managed-events.ts';
import { createSpinner, log } from '../../src/cli/output.ts';

const calls = vi.hoisted((): Array<string> => []);
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawnSync: (_command: string, args: Array<string>) => {
    calls.push(`cloudflared ${args[1]}`);
    return { status: 1, stdout: '' };
  },
}));
vi.mock('../../src/cli/keyring.ts', () => ({
  readKeyringPassword: () => null,
  writeKeyringPassword: () => true,
}));
const native = vi.hoisted((): SpinnerResult => ({
  start: () => calls.push('spinner.start'),
  stop: () => calls.push('spinner.stop'),
  pause: () => calls.push('spinner.pause'),
  resume: () => calls.push('spinner.resume'),
  message: () => {},
  cancel: () => {},
  error: () => {},
  clear: () => {},
  isCancelled: false,
}));
vi.mock('@voidzero-dev/vite-plus-prompts', async (original) => {
  const actual = await original<typeof import('@voidzero-dev/vite-plus-prompts')>();
  return {
    ...actual,
    isCI: () => false,
    settings: { ...actual.settings, accessible: false },
    spinner: () => native,
    log: {
      ...actual.log,
      warn: (message: string) => calls.push(`log.warn ${message.split(' ', 1)[0]}`),
      info: (message: string) => calls.push(`log.info ${message}`),
    },
  };
});

beforeEach(() => {
  calls.length = 0;
});

it('moves the spinner out of the way when a deploy event prints a warning', () => {
  const progress = createSpinner(undefined, true);
  progress.start('Uploading worker');
  applyDeployEvent(
    { event: 'queue_consumer_conflict', queue: 'jobs', ownerScript: 'other-worker' },
    progress,
  );
  progress.stop('Deployed');
  expect(calls).toEqual([
    'spinner.start',
    'spinner.pause',
    'log.warn Queue',
    'spinner.resume',
    'spinner.stop',
  ]);
});

it('gives the terminal to the Cloudflare Access sign-in while a spinner runs', () => {
  const streams = [process.stdin, process.stdout];
  const terminals = streams.map((stream) => stream.isTTY);
  const setTerminals = (values: ReadonlyArray<boolean>) =>
    streams.forEach((stream, index) => {
      Object.defineProperty(stream, 'isTTY', { configurable: true, value: values[index] });
    });
  const message = vi.spyOn(console, 'error').mockImplementation(() => {});
  setTerminals([true, true]);
  try {
    const progress = createSpinner(undefined, true);
    progress.start('Discovering platform installations');
    expect(() => ensurePlatformAccessToken('https://api.example.com', true)).toThrow(
      'The Cloudflare Access sign-in for https://api.example.com failed.',
    );
    progress.clear();
  } finally {
    setTerminals(terminals);
    message.mockRestore();
  }
  expect(calls).toEqual([
    'spinner.start',
    'cloudflared token',
    'spinner.pause',
    'cloudflared login',
    'spinner.resume',
    'cloudflared token',
  ]);
});

it('prints directly when no spinner is running', () => {
  const progress = createSpinner(undefined, true);
  progress.start('Checking for changes');
  progress.stop('Checked for changes');
  log.info('Skipping 26 unchanged assets');
  expect(calls).toEqual(['spinner.start', 'spinner.stop', 'log.info Skipping 26 unchanged assets']);
});
