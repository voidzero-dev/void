/** @jsxImportSource react */

import { Pagination as PageLinks } from '@nkzw/design';
import { useRouter } from '@void/react';

/** `baseUrl` may carry a query (list filters); only `page` changes. */
function pageHref(baseUrl: string, page: number): string {
  const url = new URL(baseUrl, 'https://admin.invalid');
  url.searchParams.set('page', String(page));
  return url.pathname + url.search;
}

export function Pagination({
  page,
  totalPages,
  baseUrl,
}: {
  page: number;
  totalPages: number;
  baseUrl: string;
}) {
  const router = useRouter();
  return totalPages > 1 ? (
    <div
      onClick={(event) => {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        ) {
          return;
        }
        const link = (event.target as Element).closest('a');
        if (link) {
          event.preventDefault();
          void router.visit(link.pathname + link.search);
        }
      }}
    >
      <PageLinks
        label="Pagination"
        page={page}
        pages={totalPages}
        scrubbable={false}
        href={(next) => pageHref(baseUrl, next)}
      />
    </div>
  ) : null;
}
