// The Void CLI. cli.ts checks the runtime and then loads this module. Everything else loads
// on demand, so `void --version` and `void --help` stay fast.

import { takeColorFlags } from './color-flags.ts';

const args = takeColorFlags(process.argv.slice(2));

if (args[0] === '-v' || args[0] === '--version') {
  const { getOwnVersion } = await import('./agents.ts');
  console.log(getOwnVersion());
} else {
  const [{ runCli }, { voidCommand }] = await Promise.all([
    import('./cli-run.ts'),
    import('./commands.ts'),
  ]);
  await runCli(voidCommand, args);
}
