import { Link } from '@void/solid';
import type { Props } from './request-kind.server.ts';

export default function RequestKindPage(props: Props) {
  return (
    <div>
      <h1>Request Kind</h1>
      <p data-testid="request-kind">{props.kind}</p>
      <Link href="/request-kind?navigation" prefetch data-testid="navigation-link">
        Client navigation
      </Link>
      <Link href="/request-kind?prefetch" prefetch data-testid="prefetch-link">
        Client navigation that checks for a prefetch
      </Link>
    </div>
  );
}
