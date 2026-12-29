import { createMemo, createSignal } from 'solid-js';
import { getCount, getSmokeData } from './smoke.server.ts';

const App = () => {
  const [count, setCount] = createSignal(0);
  const smoke = createMemo(() => getSmokeData());
  return (
    <main>
      <h1>Solid start mode + Void</h1>
      <p>
        D1 user: <span data-testid="d1-user">{smoke().d1User}</span>
      </p>
      <p>
        KV value: <span data-testid="kv-value">{smoke().kvValue}</span>
      </p>
      <p>
        Runtime: <span data-testid="runtime">{smoke().runtime}</span>
      </p>
      <p>
        Env default: <span data-testid="schema-default">{String(smoke().schemaDefault)}</span>
      </p>
      <button id="increment" type="button" onClick={() => setCount((value) => value + 1)}>
        clicked {count()}
      </button>
      <button id="server-count" type="button" onClick={async () => setCount(await getCount())}>
        ask the server
      </button>
    </main>
  );
};

export default App;
