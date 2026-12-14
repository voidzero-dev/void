import { Link } from '@void/solid';
import type { RouteUrl } from 'void/routes';
import type { Props } from './index.server.ts';

const aliasHref = '/client-props-alias/ada' as RouteUrl;

export default function ClientPropsHub(props: Props) {
  return (
    <div>
      <h1>Client Props</h1>
      <p>{props.people.length} people</p>
      <Link href="/client-props/ada">Ada</Link>
      <Link href="/client-props/grace" prefetch>
        Grace
      </Link>
      <Link href="/client-props/loader">From the loader</Link>
      <Link href={aliasHref}>Alias</Link>
    </div>
  );
}
