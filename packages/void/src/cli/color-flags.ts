/**
 * Take `--color` and `--no-color` out of the arguments, before any command parses them. picocolors
 * has already read them from `process.argv`; the matching `FORCE_COLOR` or `NO_COLOR` carries the
 * choice to child processes such as the app's build. Arguments after `--` belong to another program.
 */
export function takeColorFlags(argv: Array<string>): Array<string> {
  const end = argv.includes('--') ? argv.indexOf('--') : argv.length;
  const own = argv.slice(0, end);
  if (own.includes('--no-color')) {
    process.env.NO_COLOR = '1';
    delete process.env.FORCE_COLOR;
  } else if (own.includes('--color') && !process.env.NO_COLOR) {
    // As in picocolors, `NO_COLOR` wins over `--color`.
    process.env.FORCE_COLOR = '1';
  }
  return [...own.filter((arg) => arg !== '--color' && arg !== '--no-color'), ...argv.slice(end)];
}
