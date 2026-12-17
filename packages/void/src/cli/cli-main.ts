// The Void CLI. cli.ts checks the runtime and then loads this module. Everything else loads
// on demand, so `void --version` and `void --help` stay fast.

import { takeColorFlags } from './color-flags.ts';

const args = takeColorFlags(process.argv.slice(2));
const LEGACY = new Set(['platform', 'project', 'db', 'email', 'gen', 'github']);

if (args[0] === '-v' || args[0] === '--version') {
  const { getOwnVersion } = await import('./agents.ts');
  console.log(getOwnVersion());
} else if (LEGACY.has(args[0] === 'help' ? (args[1] ?? '') : (args[0] ?? ''))) {
  const { runLegacyCli } = await import('./cli-legacy.ts');
  await runLegacyCli(args);
} else {
  const [{ runCli }, { voidCommand }] = await Promise.all([
    import('./cli-run.ts'),
    import('./commands.ts'),
  ]);
  await runCli(voidCommand, args);
}
