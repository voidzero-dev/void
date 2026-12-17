import { setTimeout as delay } from 'node:timers/promises';
import { publicPackages, releasePolicy } from './release-policy.ts';

async function registry(version: string): Promise<void> {
  const packages = publicPackages();
  const { npmTag } = releasePolicy('v' + version, packages);
  const pending = new Set(packages.map((pkg) => pkg.name));
  for (let i = 0; i < 60; i++) {
    await Promise.all(
      [...pending].map(async (name) => {
        try {
          const response = await fetch('https://registry.npmjs.org/' + name.replace('/', '%2f'), {
            cache: 'no-store',
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) {
            return;
          }
          const data = (await response.json()) as {
            'dist-tags': Record<string, string>;
            versions: Record<string, { dist: { integrity: string } }>;
          };
          if (data['dist-tags'][npmTag] === version && data.versions[version]?.dist.integrity) {
            pending.delete(name);
          }
        } catch (error) {
          console.warn(name, error);
        }
      }),
    );
    if (!pending.size) {
      console.log('Verified ' + packages.length + ' packages on ' + npmTag + ' at ' + version);
      return;
    }
    console.log('Waiting for npm:', ...pending);
    await delay(30_000);
  }
  throw new Error(
    'Check registry propagation for ' + [...pending].join(', ') + '. Do not republish.',
  );
}

const version = process.argv[2] ?? publicPackages().find((pkg) => pkg.name === 'void')?.version;
if (!version) {
  throw new Error('Missing version');
}
await registry(version);
