import { defineCspStarterContract } from '../../../../test/csp-starter-contract.ts';

defineCspStarterContract({
  framework: 'react',
  aboutPage: `import { Link, useNonce } from '@void/react';

export default function About() {
  return (
    <main>
      <style href="csp-about" precedence="page" nonce={useNonce()}>{'.csp-about { color: rgb(0, 128, 0); }'}</style>
      <h1 className="csp-about">About</h1>
      <Link href="/" data-testid="csp-home">Home</Link>
    </main>
  );
}
`,
});
