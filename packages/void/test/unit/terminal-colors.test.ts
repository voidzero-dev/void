import { expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';

async function renderLogger(color: boolean): Promise<string> {
  const env = { ...process.env };
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  if (color) {
    env.FORCE_COLOR = '1';
  } else {
    env.NO_COLOR = '1';
  }
  const logger = new URL('../../src/log.ts', import.meta.url).href;
  return await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { setShowTimestamp, voidLog, voidWarn, voidError } from ${JSON.stringify(logger)};
       setShowTimestamp(false);
       voidLog('Ready'); voidWarn('Missing cache'); voidError('Missing secret');`,
    ],
    { env, encoding: 'utf8', timeout: 10_000 },
  );
}

it('honors NO_COLOR for dev messages and severity output', async () => {
  expect(await renderLogger(false)).toBe(
    '[void] Ready\n[void] Missing cache\n[void] Missing secret\n',
  );
});

it('uses blue branding while keeping warnings and errors distinct', async () => {
  const output = await renderLogger(true);
  expect(output).toContain('\u001b[34m[void]');
  expect(output).toContain('\u001b[33mMissing cache');
  expect(output).toContain('\u001b[31mMissing secret');
  expect(output).not.toContain('\u001b[36m');
});
