import { defineCspStarterContract } from '../../../../test/csp-starter-contract.ts';

defineCspStarterContract({
  framework: 'solid',
  aboutPage: `import { Link, useNonce } from '@void/solid';

export default function About() {
  const nonce = useNonce();
  return (
    <main>
      <style nonce={nonce}>{'.csp-about { color: rgb(0, 128, 0); }'}</style>
      <h1 class="csp-about">About</h1>
      <Link href="/" data-testid="csp-home">Home</Link>
    </main>
  );
}
`,
});
