import { useRouter } from '@void/react';
import type { Props } from './visit-await.server.ts';

declare global {
  interface Window {
    __visitAwaitObserved?: string | null;
    __visitAwaitRenders?: number;
  }
}

export default function VisitAwaitPage({ title }: Props) {
  const router = useRouter();

  if (typeof window !== 'undefined') {
    // oxlint-disable-next-line react-hooks-js/immutability -- The client test counts this page's renders.
    window.__visitAwaitRenders = (window.__visitAwaitRenders ?? 0) + 1;
  }

  return (
    <div>
      <h1>{title}</h1>
      <button
        type="button"
        onClick={async () => {
          window.__visitAwaitObserved = null;
          await router.visit('/users', {
            resolveOn: router.query.get('resolveOn') === 'commit' ? 'commit' : undefined,
          });
          window.__visitAwaitObserved = document.querySelector('h1')?.textContent ?? '';
        }}
      >
        Visit users
      </button>
    </div>
  );
}
