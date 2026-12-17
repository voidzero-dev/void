import { Link, useNonce } from '@void/solid';
import { createSignal, Show } from 'solid-js';

export default function CspNoncePage() {
  const nonce = useNonce();
  const [added, setAdded] = createSignal(false);
  return (
    <div class="csp-nonce-page">
      <h1>CSP Nonce</h1>
      <style nonce={nonce}>
        {'.csp-nonce-page { & > .csp-server-styled { color: rgb(0, 128, 0); } }'}
      </style>
      <p class="csp-server-styled">Styled on the server</p>
      <button type="button" onClick={() => setAdded(true)}>
        Add a style
      </button>
      <Show when={added()}>
        <style nonce={nonce}>
          {'.csp-nonce-page { & > .csp-client-styled { color: rgb(0, 0, 255); } }'}
        </style>
        <p class="csp-client-styled">Styled in the browser</p>
      </Show>
      <Link href="/" data-testid="csp-home">
        Home
      </Link>
    </div>
  );
}
