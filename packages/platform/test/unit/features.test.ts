import { expect, it } from 'vite-plus/test';
import { PLATFORM_FEATURES } from '../../src/index.ts';

it('keeps the runtime token permissions that earlier versions exported', () => {
  const permissions = Object.entries(PLATFORM_FEATURES).flatMap(([name, { runtimeTokenCheck }]) =>
    runtimeTokenCheck ? [[name, runtimeTokenCheck]] : [],
  );
  expect(Object.fromEntries(permissions)).toEqual({
    customDomains: 'Zone → SSL and Certificates → Edit on the application zone',
    artifacts: 'Account → Artifacts → Write',
    aiSearch: 'Account → AI Search → Write',
    vectorize: 'Account → Vectorize → Write',
    pipelines: 'Account → Pipelines → Write',
  });
});
