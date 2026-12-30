/** @jsxImportSource react */

import { Badge, Box, Button, Switch } from '@nkzw/design';
import { Check, CircleX, Clock, RefreshCw } from 'lucide-react';
import { useRef, useState } from 'react';
import type { PlatformVersionStatus } from '../../platform-upgrade.ts';
import { formatDayAndTime } from './format.ts';

export function PlatformVersionLine({ version }: { version: PlatformVersionStatus }) {
  return (
    <>
      <div className="void-versions">
        <strong>{version.platformVersion}</strong>
        {version.upToDate && (
          <Badge tone="success">
            <Check aria-hidden="true" />
            Up to date
          </Badge>
        )}
      </div>
      {!version.comparable && (
        <p>
          Void can’t tell if npm has a newer version, because {version.platformVersion} isn’t a
          version number like 1.21.1.
        </p>
      )}
    </>
  );
}

export function DailyVersionCheckSwitch({ daily }: { daily: boolean }) {
  const form = useRef<HTMLFormElement>(null);
  return (
    <form ref={form} method="post" action="/admin/status/daily-version-check">
      <input type="hidden" name="daily" value={daily ? 'off' : 'on'} />
      <Switch
        id="daily-version-check"
        label="Look for new versions every day"
        checked={daily}
        onChange={() => form.current?.requestSubmit()}
      />
    </form>
  );
}

export function VersionCheckCard({ version, tz }: { version: PlatformVersionStatus; tz?: string }) {
  const [checking, setChecking] = useState(false);
  const { askedAt, answeredAt } = version;
  return (
    <Box className="void-admin-card void-version-card">
      <div className="void-version-check">
        <div>
          <Clock size={16} aria-hidden="true" />
          <span>Checked npm</span>
          <time suppressHydrationWarning dateTime={answeredAt ?? undefined}>
            {answeredAt ? formatDayAndTime(answeredAt, tz) : 'not yet'}
          </time>
        </div>
        {askedAt && askedAt !== answeredAt && (
          <div data-state="error">
            <CircleX size={16} aria-hidden="true" />
            <span>npm didn’t answer</span>
            <time suppressHydrationWarning dateTime={askedAt}>
              {formatDayAndTime(askedAt, tz)}
            </time>
          </div>
        )}
        <form method="post" action="/admin/status/check-version" onSubmit={() => setChecking(true)}>
          <Button
            id="check-version"
            type="submit"
            size="small"
            variant="quiet"
            icon={<RefreshCw />}
            disabled={checking}
          >
            {checking ? 'Checking…' : 'Check now'}
          </Button>
        </form>
      </div>
    </Box>
  );
}
