import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  formatCloudflareUserMessage,
  logCloudflareUserError,
} from '../../src/cli/cloudflare-user-output.ts';
import { styleDeployFailure } from '../../src/cli/deploy-errors.ts';

describe('Cloudflare user output', () => {
  it.each(['engineering-team', 'wrangler-demo'])(
    'keeps the entire %s upgrade command copyable',
    (name) => {
      const command = `void platform upgrade ${name}-a1b2c3d4e5f6 --ai-search`;
      const chunks: Array<string> = [];
      const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        chunks.push(String(chunk));
        return true;
      });
      try {
        logCloudflareUserError(
          `deploy: This Void platform does not enable AI Search, which \`cloudflare.ai_search_namespaces\` in void.config.ts binds. Ask its administrator to run \`${command}\`, or deploy with \`void deploy --platform cloudflare\`.`,
          styleDeployFailure,
        );
      } finally {
        write.mockRestore();
      }
      expect(stripVTControlCharacters(chunks.join(''))).toContain(command);
    },
  );

  it('styles an error after rewriting the commands it names', () => {
    const chunks: Array<string> = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const style = vi.fn((text: string) => text.toUpperCase());
    try {
      logCloudflareUserError('deploy: run `wrangler deploy` again.', style);
    } finally {
      write.mockRestore();
    }
    // The rewrite reads the backticks, so the style must see the rewritten text.
    expect(style).toHaveBeenCalledWith('deploy: run `void deploy --platform cloudflare` again.');
    expect(chunks.join('')).toContain('DEPLOY: RUN `VOID DEPLOY --PLATFORM CLOUDFLARE` AGAIN.');
  });

  it('keeps real config names and environment variables recognizable', () => {
    expect(
      formatCloudflareUserMessage(
        'Fix /app/wrangler.jsonc and unset WRANGLER_CI_OVERRIDE_NAME or CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH.',
      ),
    ).toBe(
      'Fix /app/wrangler.jsonc and unset WRANGLER_CI_OVERRIDE_NAME or CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH.',
    );
  });

  it('maps actionable commands to Void and hides implementation details', () => {
    expect(
      formatCloudflareUserMessage(
        'Wrangler failed. Run `wrangler secret list`, then `wrangler deploy`. The wrangler uploader changed.',
      ),
    ).toBe(
      'Cloudflare tooling failed. Run `void secret list`, then `void deploy --platform cloudflare`. The Cloudflare deployment tool changed.',
    );
  });

  it('turns unsupported low-level commands into Cloudflare operations', () => {
    expect(formatCloudflareUserMessage('Refusing to run `wrangler queues info example`.')).toBe(
      'Refusing to run the underlying Cloudflare operation.',
    );
  });
});
