import { Link, useHead, useRouter } from '@void/react';
import { Suspense, use } from 'react';
import type { PageClientProps } from 'void/routes';
import type { Props } from './[name].server.ts';
import { clientVisits } from './_helper.ts';

// Client navigations render at once from the URL. `/client-props/loader` runs the loader.
export const clientProps: PageClientProps<'/client-props/[name]'> = ({ params }) =>
  params.name === 'loader'
    ? undefined
    : { name: params.name, source: 'client', visits: Promise.resolve(clientVisits) };

function Visits({ visits }: Pick<Props, 'visits'>) {
  return <p data-testid="client-props-visits">Visits: {use(visits)}</p>;
}

export default function ClientPropsPage({ name, source, visits }: Props) {
  const router = useRouter();
  useHead({ title: `Profile ${name}` });
  return (
    <div>
      <h1>Profile {name}</h1>
      <p data-testid="client-props-source">{source}</p>
      <Suspense fallback={<p>Loading visits</p>}>
        <Visits visits={visits} />
      </Suspense>
      <Link href="/client-props/bob">Bob</Link>
      <button type="button" onClick={() => void router.refresh()}>
        Refresh
      </button>
    </div>
  );
}
