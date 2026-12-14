import { describe, expect, it } from 'vite-plus/test';
import { deployErrorCauses } from '../../src/deploy/shared.ts';

describe('deployErrorCauses', () => {
  it('lists the cause chain outermost to root without query parameters', () => {
    const root = new Error('Client has encountered a connection error and is not queryable');
    const query = new Error('Failed query: select id from projects\nparams: prj_1,token', {
      cause: root,
    });
    const error = new Error('deployment failed', { cause: query });
    expect(deployErrorCauses(error, error.message)).toEqual([
      'Failed query: select id from projects',
      'Client has encountered a connection error and is not queryable',
    ]);
  });

  it('skips the headline and repeated causes, and bounds the list', () => {
    let cause: unknown = new Error('root');
    for (let index = 0; index < 6; index++) {
      cause = new Error(`level ${index}`, { cause });
    }
    const error = new Error('headline', {
      cause: new Error('headline', { cause: new Error('x'.repeat(300), { cause }) }),
    });
    const causes = deployErrorCauses(error, 'headline');
    expect(causes).toHaveLength(4);
    expect(causes[0]).toHaveLength(200);
    expect(causes[0].endsWith('…')).toBe(true);
    expect(causes.slice(1)).toEqual(['level 5', 'level 4', 'level 3']);
  });

  it('returns nothing for an error without a cause', () => {
    expect(deployErrorCauses(new Error('worker upload failed'), 'worker upload failed')).toEqual(
      [],
    );
  });
});
