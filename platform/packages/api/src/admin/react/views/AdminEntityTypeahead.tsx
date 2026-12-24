/** @jsxImportSource react */

import { Typeahead, TypeaheadItem } from '@astryxdesign/core/Typeahead';
import type { SearchSource, SearchableItem } from '@astryxdesign/core/Typeahead';
import { useMemo } from 'react';
import { useFateClient } from 'react-fate';
import { loadSuggestions } from '../../fate/views.ts';

export type AdminEntitySuggestion = SearchableItem<{ description: string }>;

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
  const source = useMemo<SearchSource<AdminEntitySuggestion>>(
    () => ({
      bootstrap: () => [],
      search: async (query: string) => {
        const suggestions = await loadSuggestions(
          fate,
          kind,
          `/admin/${kind}?search=${encodeURIComponent(query)}`,
        );
        return suggestions
          .filter((user) => !excludedIds.has(user.id))
          .map((user) => ({
            id: user.id,
            label: user.label,
            auxiliaryData: { description: user.description },
          }));
      },
    }),
    [fate, excludedIds, kind],
  );

  return (
    <Typeahead
      label={label}
      placeholder={
        kind === 'users' ? 'Search by login, email, or ID' : 'Search by project name or ID'
      }
      searchSource={source}
      value={selected}
      onChange={onChange}
      // Typing drops the earlier pick so the form never submits a user the
      // field no longer shows. A pick itself reports an empty query right after
      // `onChange(item)`; clearing on that would undo the pick.
      onChangeQuery={(query: string) => {
        if (query !== '') {
          onChange(null);
        }
      }}
      renderItem={(item: AdminEntitySuggestion) => (
        <TypeaheadItem item={item} description={item.auxiliaryData?.description} />
      )}
      minQueryLength={2}
      width="min(100%, 320px)"
      emptySearchText={kind === 'users' ? 'No eligible users found.' : 'No projects found.'}
    />
  );
}
