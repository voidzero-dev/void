/** @jsxImportSource react */

import { Link } from '@void/react';
import { ArrowRight, CircleArrowUp } from 'lucide-react';
import { formatDay } from './format.ts';
import { useAdminChrome } from './Layout.tsx';

export function NewVersionNotice({ tz }: { tz?: string }) {
  const newVersion = useAdminChrome()?.newVersion;
  return newVersion ? (
    <section className="void-new-version" aria-label="New version">
      <CircleArrowUp className="void-new-version-icon" size={19} aria-hidden="true" />
      <div>
        <strong>Void {newVersion.version} is out</strong>
        <p suppressHydrationWarning>
          Published {formatDay(newVersion.publishedAt, tz)}. This platform runs{' '}
          {newVersion.platformVersion}.
        </p>
      </div>
      <Link
        className="nkzw-button"
        data-variant="primary"
        data-icon="end"
        href="/admin/status/upgrade"
      >
        See what changes
        <span className="nkzw-button-icon">
          <ArrowRight aria-hidden="true" />
        </span>
      </Link>
    </section>
  ) : null;
}
