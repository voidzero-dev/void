/** @jsxImportSource react */

import { Field, Button } from '@nkzw/design';
import { X } from 'lucide-react';
import { useCallback } from 'react';
import { useFateClient } from 'react-fate';
import { loadSuggestions } from '../../fate/views.ts';
import { SearchTypeahead } from './SearchTypeahead.tsx';
import type { SearchSuggestion } from './SearchTypeahead.tsx';

export type AdminEntitySuggestion = SearchSuggestion;
const noExcludedUsers: ReadonlySet<string> = new Set();

export function AdminEntityTypeahead({
  label,
  selected,
  onChange,
  kind = 'users',
  excludedIds = noExcludedUsers,
}: {
  label: string;
  selected: AdminEntitySuggestion | null;
  onChange: (user: AdminEntitySuggestion | null) => void;
  kind?: 'users' | 'projects';
  excludedIds?: ReadonlySet<string>;
}) {
  const fate = useFateClient();
  const search = useCallback(
    async (query: string) => {
      const suggestions = await loadSuggestions(
        fate,
        kind,
        `/admin/${kind}?search=${encodeURIComponent(query)}`,
      );
      return suggestions.filter((item) => !excludedIds.has(item.id));
    },
    [excludedIds, fate, kind],
  );
  return (
    <Field label={label}>
      {({ id }) =>
        selected ? (
          <Button
            id={id}
            className="void-picked"
            type="button"
            autoFocus
            icon={<X size={15} />}
            iconPosition="end"
            appearance="tinted"
            aria-label={`Remove ${selected.label}`}
            onClick={() => onChange(null)}
          >
            {selected.label}
          </Button>
        ) : (
          <SearchTypeahead
            id={id}
            label={label}
            selectionOnly
            remoteSearch={search}
            placeholder={
              kind === 'users' ? 'Search by login, email, or ID' : 'Search by project name or ID'
            }
            onChange={() => onChange(null)}
            onSelect={(_, item) => onChange(item)}
          />
        )
      }
    </Field>
  );
}
