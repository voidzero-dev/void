import type { Props } from './request-kind.server.ts';

export default function RequestKindPage({ kind }: Props) {
  return <p data-testid="request-kind">{kind}</p>;
}
