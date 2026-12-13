import { useRouter } from '@void/solid';

// Middleware renders this page for /users/rerouted. See middleware/02.rerouted.ts.
export default function ReroutedPage() {
  const router = useRouter();
  return (
    <div>
      <h1>Rerouted</h1>
      <p data-testid="rerouted-prefetched">{String(router.isPrefetched('/users/rerouted'))}</p>
    </div>
  );
}
