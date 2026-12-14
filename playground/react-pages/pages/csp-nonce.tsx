import { Link, useNonce } from '@void/react';
import { useState } from 'react';

export default function CspNoncePage() {
  const nonce = useNonce();
  const [added, setAdded] = useState(false);
  return (
    <div className="csp-nonce-page">
      <h1>CSP Nonce</h1>
      <style href="csp-nonce-server" precedence="csp-nonce" nonce={nonce}>
        {'.csp-nonce-page { & > .csp-server-styled { color: rgb(0, 128, 0); } }'}
      </style>
      <p className="csp-server-styled">Styled on the server</p>
      <button type="button" onClick={() => setAdded(true)}>
        Add a style
      </button>
      {added && (
        <>
          <style nonce={nonce}>
            {'.csp-nonce-page { & > .csp-client-styled { color: rgb(0, 0, 255); } }'}
          </style>
          <p className="csp-client-styled">Styled in the browser</p>
        </>
      )}
      <Link href="/" data-testid="csp-home">
        Home
      </Link>
    </div>
  );
}
