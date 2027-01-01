/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { useRouter } from '@void/react';
import { useCallback } from 'react';
import { useFateClient } from 'react-fate';
import { loadSuggestions } from '../../fate/views.ts';
import { SearchTypeahead } from './SearchTypeahead.tsx';
import type { SearchSuggestion } from './SearchTypeahead.tsx';

export function SearchForm({
  action,
  kind,
  label,
  value,
  onChange,
  initialValue,
  initialSelection,
}: {
  action: string;
  kind: 'users' | 'projects' | 'deployments';
  label: string;
  value: string;
  onChange: (value: string) => void;
  initialValue?: string;
  initialSelection?: SearchSuggestion;
}) {
  const fate = useFateClient();
  const router = useRouter();
  const remoteSearch = useCallback(
    (query: string) => loadSuggestions(fate, kind, `${action}?search=${encodeURIComponent(query)}`),
    [action, fate, kind],
  );

  return (
    <form method="get" action={action} className="void-admin-search">
      <input type="hidden" name="search" value={value} />
      <SearchTypeahead
        key={initialValue ?? ''}
        label={label}
        onChange={onChange}
        onSelect={(id) => void router.visit(`${action}/${encodeURIComponent(id)}`)}
        onClear={() => {
          if (initialValue) {
            void router.visit(action);
          }
        }}
        remoteSearch={remoteSearch}
        initialValue={initialValue}
        initialSelection={initialSelection}
      />
      <Button type="submit" variant="primary">
        Search
      </Button>
    </form>
  );
}
