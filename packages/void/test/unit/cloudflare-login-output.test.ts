import { stripVTControlCharacters } from 'node:util';
import { expect, it, vi } from 'vite-plus/test';
import {
  cloudflareDeviceCode,
  cloudflareVerificationUrl,
  createCloudflareLoginOutput,
} from '../../src/cli/cloudflare-login-output.ts';

it('extracts the device code from cf output, including streamed and colored output', () => {
  expect(cloudflareDeviceCode('and enter the code:\n\n  a1B2c3D4\n')).toBe('a1B2c3D4');
  expect(cloudflareDeviceCode('and enter the code:\n')).toBeNull();
  expect(cloudflareDeviceCode('and enter the code:\n  \u001b[34ma1B2c3D4\u001b[0m\n')).toBe(
    'a1B2c3D4',
  );
  expect(
    cloudflareDeviceCode(
      'Opening a link in your default browser: https://dash.cloudflare.com/oauth2/device/verify?user_code=a1B2c3D4\n',
    ),
  ).toBe('a1B2c3D4');
});

it('extracts only the complete verification URL supplied by cf', () => {
  const url = 'https://dash.cloudflare.com/oauth2/device/verify?user_code=a1B2c3D4';
  expect(cloudflareVerificationUrl(`Opening a link in your default browser: ${url}\n`)).toBe(url);
  expect(cloudflareVerificationUrl(`To authorize cf, please visit:\n\n  ${url}\n`)).toBe(url);
  expect(
    cloudflareVerificationUrl(`Visit this link to authenticate: \u001b[34m${url}\u001b[0m\n`),
  ).toBe(url);
  expect(
    cloudflareVerificationUrl('Opening a link in your default browser: https://dash.cloud'),
  ).toBeNull();
  expect(cloudflareVerificationUrl('and enter the code:\n  a1B2c3D4\n')).toBeNull();
});

it('shows only the Void prompt and the link that carries the code', () => {
  const printed: Array<string> = [];
  vi.spyOn(console, 'log').mockImplementation((message) => {
    printed.push(stripVTControlCharacters(String(message)));
  });
  try {
    const login = createCloudflareLoginOutput();
    login.logger.log('Attempting to login via OAuth Device Authorization Grant...');
    login.logger.log(
      'To authorize cf, please visit:\n\n  https://dash.cloudflare.com/oauth2/device/verify\n\nand enter the code:\n\n  a1B2c3D4\n\nYou have 5 minutes to approve this request.',
    );
    login.logger.log(
      '\nOpening a link in your default browser: https://dash.cloudflare.com/oauth2/device/verify?user_code=a1B2c3D4',
    );
    login.logger.warn('Migrated credentials into the encrypted store.');
    login.logger.log('Successfully logged in.');
    login.finish();
    expect(printed).toEqual([
      'Opening Cloudflare login in your browser. Confirm the code a1B2c3D4 in your browser. Press Ctrl+C to cancel.',
      'Open this link if your browser did not open: https://dash.cloudflare.com/oauth2/device/verify?user_code=a1B2c3D4',
    ]);
    expect(login.problems()).toBe('Migrated credentials into the encrypted store.');
  } finally {
    vi.restoreAllMocks();
  }
});
