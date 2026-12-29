import { stripVTControlCharacters } from 'node:util';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { CliCommandError } from '../../src/cli/cli-command.ts';
import { printCliError } from '../../src/cli/cli-run.ts';
import { PlatformApiError } from '../../src/cli/client.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

async function jsonReport(error: unknown): Promise<unknown> {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  await printCliError(error, true);
  expect(write).toHaveBeenCalledTimes(1);
  return JSON.parse(String(write.mock.calls[0]?.[0]));
}

it('keeps a platform error code and status in the JSON report', async () => {
  const error = new PlatformApiError(
    'Failed to bypass',
    409,
    JSON.stringify({ error: 'no_public_request' }),
  );
  expect(await jsonReport(error)).toMatchObject({ error: 'no_public_request', status: 409 });
});

it('reports a platform refusal without a code as request_failed', async () => {
  // An older platform may answer with a status and no error code.
  const error = new PlatformApiError('Failed to bypass', 503, 'Service Unavailable');
  expect(await jsonReport(error)).toMatchObject({ error: 'request_failed', status: 503 });
});

it('keeps a refusal’s details and code', async () => {
  const error = new CliCommandError('project: blocked', 'urgent_findings', 409, {
    blockers: { count: 1, ids: ['F-1'] },
  });
  expect(await jsonReport(error)).toEqual({
    blockers: { count: 1, ids: ['F-1'] },
    error: 'urgent_findings',
    message: 'project: blocked',
    status: 409,
  });
});

it('reports any other failure as invalid_command', async () => {
  expect(await jsonReport(new Error('db: Unknown option'))).toEqual({
    error: 'invalid_command',
    message: 'db: Unknown option',
  });
});

/**
 * What an 80-column terminal, or a log without one, gets after the error symbol. Terminals without
 * Unicode get `x` for it, and Windows counts as one unless its environment says otherwise.
 */
async function printed(message: string): Promise<string> {
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  Object.defineProperty(process.stderr, 'columns', { value: 80, configurable: true });
  await printCliError(new Error(message), false);
  expect(stdout).not.toHaveBeenCalled();
  const output = stripVTControlCharacters(
    write.mock.calls.map(([chunk]) => String(chunk)).join(''),
  );
  expect(output).toMatch(/^[■x] /);
  return output.slice(2);
}

it('prints a command to run without a line break in it', async () => {
  const message =
    'platform: This platform runs Void 1.22.0, but this CLI is 1.21.1. Run `npx void@1.22.0 platform repair example-a1b2c3d4 --yes`.';
  expect(await printed(message)).toBe(`${message}\n`);
});

it('still wraps an error that has no command', async () => {
  expect(
    await printed(
      'deploy: Set `name` in void.config.ts. A project needs a name before its first deploy, and `account` too.',
    ),
  ).toBe(
    [
      'deploy: Set `name` in void.config.ts. A project needs a name before its first ',
      '  deploy, and `account` too.',
      '',
    ].join('\n'),
  );
});
