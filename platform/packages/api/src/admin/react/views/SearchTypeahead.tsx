/** @jsxImportSource react */

import { Typeahead, TypeaheadDataSource, TypeaheadDataSourceEntry } from '@nkzw/design';
import { useEffect, useMemo, useRef, useState } from 'react';

export type SearchSuggestion = Readonly<{
  id: string;
  label: string;
  keywords?: ReadonlyArray<string | null | undefined>;
  description?: string;
}>;

type Suggestions = ReadonlyArray<string | SearchSuggestion | null | undefined>;
const empty: Suggestions = [];

export function SearchTypeahead({
  label,
  onChange,
  onSelect,
  onClear,
  suggestions = empty,
  remoteSearch,
  initialValue = '',
  initialSelection,
  width = 320,
  placeholder = label,
  id,
  selectionOnly = false,
}: {
  label: string;
  onChange: (value: string) => void;
  onSelect?: (id: string, item: SearchSuggestion) => void;
  onClear?: () => void;
  suggestions?: Suggestions;
  remoteSearch?: (query: string) => Promise<ReadonlyArray<SearchSuggestion>>;
  initialValue?: string;
  initialSelection?: SearchSuggestion;
  width?: number;
  placeholder?: string;
  id?: string;
  selectionOnly?: boolean;
}) {
  const [query, setQuery] = useState(initialSelection?.label ?? initialValue);
  const [result, setResult] = useState<{ query: string; items: Suggestions; failed?: boolean }>();
  const picked = useRef(false);
  useEffect(() => {
    if (!remoteSearch || query.trim().length < 2) {
      return;
    }
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const items = await remoteSearch(query);
        if (active) {
          setResult({ query, items });
        }
      } catch {
        if (active) {
          setResult({ query, items: empty, failed: true });
        }
      }
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, remoteSearch]);

  // Scope each server response to its query. Fate also matches substrings and IDs
  // that need not be present in the visible label.
  const remote = remoteSearch && result?.query === query ? result : undefined;
  const { source, entries } = useMemo(() => {
    const unique = new Map<string, SearchSuggestion>();
    for (const suggestion of remoteSearch ? (remote?.items ?? empty) : suggestions) {
      if (!suggestion) {
        continue;
      }
      const item =
        typeof suggestion === 'string' ? { id: suggestion, label: suggestion } : suggestion;
      unique.set(item.id, item);
    }
    const entries = [...unique.values()].map(
      (item) =>
        new TypeaheadDataSourceEntry(
          item.label,
          item.id,
          item,
          remote ? [remote.query] : item.keywords?.filter((word): word is string => !!word),
        ),
    );
    const source = new TypeaheadDataSource<SearchSuggestion>(null, 12);
    source.addEntries(entries);
    return { source, entries };
  }, [remote, remoteSearch, suggestions]);

  return (
    <div className="void-search-field" style={{ width }}>
      <Typeahead
        id={id}
        inputProps={{ 'aria-label': label }}
        placeholder={placeholder}
        dataSource={source}
        value={query}
        clearable
        icon
        emptySuggestions={remoteSearch ? undefined : entries.slice(0, 12)}
        emptyResult={
          remote?.failed
            ? 'Search unavailable. Try again.'
            : remote
              ? 'No matching results.'
              : undefined
        }
        renderItem={({ data }) => (
          <span className="void-search-result">
            {data.label}
            {data.description && <small>{data.description}</small>}
          </span>
        )}
        onSelect={({ data }) => {
          picked.current = true;
          onChange(data.id);
          onSelect?.(data.id, data);
        }}
        onValueChange={(value) => {
          setQuery(value);
          // Apollo reports the display label immediately after the selected ID.
          if (picked.current) {
            picked.current = false;
            return;
          }
          onChange(selectionOnly ? '' : value);
          if (!value) {
            onClear?.();
          }
        }}
      />
    </div>
  );
}
