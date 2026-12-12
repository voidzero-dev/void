import { Link, useHead, useRouter } from '@void/solid';
import type { PageClientProps } from 'void/routes';
import type { Props } from './[name].server.ts';
import { clientVisits } from './_helper.ts';

// Client navigations render at once from the URL. `/client-props/loader` runs the loader.
export const clientProps: PageClientProps<'/client-props/[name]'> = ({ params }) =>
  params.name === 'loader'
    ? undefined
    : { name: params.name, source: 'client', visits: Promise.resolve(clientVisits) };

export default function ClientPropsPage(props: Props) {
  const router = useRouter();
  useHead(() => ({ title: `Profile ${props.name}` }));
  return (
    <div>
      <h1>Profile {props.name}</h1>
      <p data-testid="client-props-source">{props.source}</p>
      {props.visits.loading ? (
        <p>Loading visits</p>
      ) : (
        <p data-testid="client-props-visits">Visits: {props.visits.value}</p>
      )}
      <Link href="/client-props/bob">Bob</Link>
      <button type="button" onClick={() => void router.refresh()}>
        Refresh
      </button>
    </div>
  );
}
