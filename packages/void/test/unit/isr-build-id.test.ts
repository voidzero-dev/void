import { describe, expect, it } from 'vite-plus/test';
import { ISR_BUILD_ID_PLACEHOLDER, stampIsrBuildId } from '../../src/router/isr-build-id.ts';

function bundle(page: string) {
  return {
    'routes.js': {
      type: 'chunk' as const,
      fileName: 'routes.js',
      code: `const a = "${ISR_BUILD_ID_PLACEHOLDER}", b = "${ISR_BUILD_ID_PLACEHOLDER}";`,
    },
    'page.js': { type: 'chunk' as const, fileName: 'page.js', code: page },
    'style.css': { type: 'asset' as const, fileName: 'style.css', source: 'body{}' },
  };
}

describe('stampIsrBuildId', () => {
  it('replaces the placeholder with a same-length digest of the bundle', () => {
    const first = bundle('render()');
    stampIsrBuildId(first);
    const code = first['routes.js'].code;
    expect(code).not.toContain(ISR_BUILD_ID_PLACEHOLDER);
    expect(code).toHaveLength(bundle('render()')['routes.js'].code.length);
    const [, a, b] = /"([0-9a-f]+)", b = "([0-9a-f]+)"/.exec(code) ?? [];
    expect(a).toHaveLength(ISR_BUILD_ID_PLACEHOLDER.length);
    expect(b).toBe(a);
    expect(first['page.js'].code).toBe('render()');

    const same = bundle('render()');
    stampIsrBuildId(same);
    expect(same['routes.js'].code).toBe(code);

    const changed = bundle('render(2)');
    stampIsrBuildId(changed);
    expect(changed['routes.js'].code).not.toBe(code);
  });

  it('gives a new id when only the client build id changes', () => {
    const first = bundle('render()');
    stampIsrBuildId(first, 'client-1');
    const same = bundle('render()');
    stampIsrBuildId(same, 'client-1');
    expect(same['routes.js'].code).toBe(first['routes.js'].code);

    const changed = bundle('render()');
    stampIsrBuildId(changed, 'client-2');
    expect(changed['routes.js'].code).not.toBe(first['routes.js'].code);
  });

  it('leaves a bundle without the placeholder alone', () => {
    const client = { 'app.js': { type: 'chunk' as const, fileName: 'app.js', code: 'app()' } };
    stampIsrBuildId(client);
    expect(client['app.js'].code).toBe('app()');
  });
});
