// Ordered candidates for script-only conventions such as env and seed files.
export const SCRIPT_EXTENSIONS = ['ts', 'mts', 'js', 'mjs'] as const;
export const COMMONJS_EXTENSIONS = ['cts', 'cjs'] as const;
export const MODULE_EXTENSIONS: ReadonlyArray<string> = [
  ...SCRIPT_EXTENSIONS,
  ...COMMONJS_EXTENSIONS,
];

// Page server companions use the first matching extension.
export const ROUTE_EXTENSIONS = ['ts', 'tsx', 'js', 'jsx', 'mjs', 'mts'] as const;

// Includes the leading dot returned by extname().
export const ROUTE_EXTENSIONS_SET: ReadonlySet<string> = new Set(
  ROUTE_EXTENSIONS.map((ext) => `.${ext}`),
);

const DECLARATION_EXTENSIONS = ['ts', 'mts', 'cts'];
const DECLARATION_SUFFIXES = DECLARATION_EXTENSIONS.map((ext) => `.d.${ext}`);
export const DECLARATION_GLOB: string = `**/*.d.{${DECLARATION_EXTENSIONS.join(',')}}`;

export function isDeclarationFile(path: string): boolean {
  return DECLARATION_SUFFIXES.some((suffix) => path.endsWith(suffix));
}
