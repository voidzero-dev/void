/** @jsxImportSource react */

import { Badge, Box } from '@nkzw/design';
import { Link } from '@void/react';
import {
  ArrowLeft,
  ArrowRight,
  Database,
  ExternalLink,
  GitBranch,
  Package,
  RefreshCw,
  ScrollText,
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Fragment } from 'react';
import type { PlatformUpgrade, PlatformUpgradeNote } from '../../platform-upgrade.ts';
import { AdminCard } from './AdminCard.tsx';
import { CopyButton } from './CopyButton.tsx';
import { formatDay } from './format.ts';
import { Layout } from './Layout.tsx';
import { PageStack } from './PageStack.tsx';

const UPGRADE_GUIDE = 'https://void.cloud/guide/platform/installation/maintenance#new-version';
const BUILD_GUIDE =
  'https://github.com/voidzero-dev/void/blob/main/platform/meta/development/runtime.md';

const NOTE_KINDS: Record<
  PlatformUpgradeNote['kind'],
  Readonly<{ color: string; Icon: LucideIcon; prefix: string }>
> = {
  new: { color: 'purple', Icon: ScrollText, prefix: '' },
  fixed: { color: 'green', Icon: Wrench, prefix: 'Fixed: ' },
  afterwards: { color: 'orange', Icon: RefreshCw, prefix: 'Afterwards: ' },
};

export function PlatformUpgradePage({
  platformName,
  username,
  upgrade,
  tz,
}: {
  platformName: string;
  username?: string;
  upgrade: PlatformUpgrade;
  tz?: string;
}) {
  const {
    version,
    platformVersion,
    databaseChanges,
    notes,
    versionsWithoutNotes,
    installedWithRuntimeFlag,
  } = upgrade;
  const releaseNotesUrl = `https://github.com/voidzero-dev/void/releases/tag/v${version}`;
  const severalVersions = new Set(notes.map((note) => note.version)).size > 1;
  return (
    <Layout platformName={platformName} username={username} title={`Void ${version}`}>
      <PageStack className="void-upgrade">
        <header className="void-upgrade-header">
          <div>
            <Link className="void-upgrade-link" href="/admin/status">
              <ArrowLeft size={14} aria-hidden="true" />
              Platform status
            </Link>
            <h1 className="void-versions">
              <span>{platformVersion}</span>
              <ArrowRight size={22} aria-label="to" />
              <strong>{version}</strong>
              <Badge>
                <Package aria-hidden="true" />
                <span suppressHydrationWarning>Published {formatDay(upgrade.publishedAt, tz)}</span>
              </Badge>
            </h1>
          </div>
          <a className="void-upgrade-link" href={releaseNotesUrl} target="_blank" rel="noreferrer">
            Full release notes
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        </header>

        {upgrade.direct && databaseChanges !== null && (
          <Box className="void-admin-card">
            <dl className="void-upgrade-answers">
              <div data-color={databaseChanges ? 'orange' : 'green'}>
                <Database size={18} aria-hidden="true" />
                <dt>Does the database change?</dt>
                <dd>
                  <strong>{databaseChanges ? 'Yes' : 'No'}</strong>
                  <p>
                    {databaseChanges
                      ? `The command ${installedWithRuntimeFlag ? 'without --runtime ' : ''}updates the platform’s own tables. It doesn’t touch the databases of your apps.`
                      : `${installedWithRuntimeFlag ? 'For the command without --runtime, the' : 'The'} database already has the tables that ${version} uses.`}
                  </p>
                </dd>
              </div>
            </dl>
          </Box>
        )}

        <div className="void-upgrade-columns">
          <AdminCard
            title="What changes"
            titleIcon={<Sparkles size={17} aria-hidden="true" />}
            headerAccessory={
              notes.length > 0 && (
                <span className="void-upgrade-count">
                  {notes.length} {notes.length === 1 ? 'change' : 'changes'}
                </span>
              )
            }
          >
            <ul className="void-upgrade-notes">
              {notes.map((note) => {
                const { color, Icon, prefix } = NOTE_KINDS[note.kind];
                return (
                  <li key={`${note.version} ${note.kind} ${note.title}`} data-color={color}>
                    <span className="void-upgrade-note-icon">
                      <Icon size={16} aria-hidden="true" />
                    </span>
                    <div>
                      <strong>
                        {prefix}
                        {note.title}
                      </strong>
                      <p>{note.description}</p>
                    </div>
                    {severalVersions && <small>{note.version}</small>}
                  </li>
                );
              })}
              {versionsWithoutNotes.length > 0 ? (
                <li>
                  <span className="void-upgrade-note-icon">
                    <ScrollText size={16} aria-hidden="true" />
                  </span>
                  <div>
                    <strong>No list of changes for {versionsWithoutNotes.join(', ')}</strong>
                    <p>Read the release notes on GitHub before you upgrade.</p>
                  </div>
                </li>
              ) : (
                notes.length === 0 && (
                  <li>
                    <span className="void-upgrade-note-icon">
                      <ScrollText size={16} aria-hidden="true" />
                    </span>
                    <div>
                      <strong>Nothing for this platform</strong>
                      <p>The changes are in features that are turned off here.</p>
                    </div>
                  </li>
                )
              )}
            </ul>
          </AdminCard>

          <UpgradeCommand upgrade={upgrade} />
        </div>
      </PageStack>
    </Layout>
  );
}

function UpgradeCommand({ upgrade }: { upgrade: PlatformUpgrade }) {
  const { version, platformVersion, laterVersion, installationId, installedWithRuntimeFlag } =
    upgrade;
  const command = `npx void@${version} platform upgrade ${installationId}`;
  return (
    <Box className="void-admin-card">
      <div className="void-upgrade-command">
        {laterVersion && (
          <p>
            <GitBranch size={17} aria-hidden="true" />
            {laterVersion} is out too. {platformVersion} can’t upgrade to it directly, so upgrade to{' '}
            {version} first.
          </p>
        )}
        {installedWithRuntimeFlag && (
          <p>
            <GitBranch size={17} aria-hidden="true" />
            {platformVersion} was installed with --runtime, by a rollback or from your own build.
          </p>
        )}
        {upgrade.direct ? (
          <div className="void-upgrade-option">
            <p>
              {installedWithRuntimeFlag && <Terminal size={17} aria-hidden="true" />}
              {installedWithRuntimeFlag
                ? 'After a rollback to a published version, run'
                : 'Run'}{' '}
              this on the computer that has the platform’s installation records. It needs a
              management token.
            </p>
            <Command text={command} />
            <a className="void-upgrade-link" href={UPGRADE_GUIDE} target="_blank" rel="noreferrer">
              How to upgrade
              <ExternalLink size={14} aria-hidden="true" />
            </a>
          </div>
        ) : (
          <p>
            <GitBranch size={17} aria-hidden="true" />
            {platformVersion} can’t upgrade directly to {version}, and npm has no version in between
            that it can upgrade to.
          </p>
        )}
        {installedWithRuntimeFlag && (
          <div className="void-upgrade-option">
            <p>
              <Terminal size={17} aria-hidden="true" />
              {upgrade.direct ? (
                <span>
                  If {platformVersion} is your own build, a published version would replace it.
                  Build {version} with your changes, then run this. It uses the CLI of {version}.
                </span>
              ) : (
                <span>
                  If {platformVersion} is your own build, first check that it works with the
                  database tables of {version}. Then add {platformVersion} to the compatibility list
                  of your {version} build.
                </span>
              )}
            </p>
            {upgrade.direct && (
              <Command text={`${command} --runtime packages/platform/dist/runtime`} />
            )}
            <a
              className="void-upgrade-link"
              href={upgrade.direct ? BUILD_GUIDE : `${BUILD_GUIDE}#upgrading-the-database`}
              target="_blank"
              rel="noreferrer"
            >
              {upgrade.direct ? 'How to build it' : 'How to add it'}
              <ExternalLink size={14} aria-hidden="true" />
            </a>
          </div>
        )}
      </div>
    </Box>
  );
}

function Command({ text }: { text: string }) {
  return (
    <div className="void-upgrade-copy">
      <code>
        {text.split(' ').map((word) => (
          <span key={word}>
            {/* On a phone, a path is wider than the box. */}
            {word.split(/(?<=\/)/).map((part) => (
              <Fragment key={part}>
                {part}
                <wbr />
              </Fragment>
            ))}{' '}
          </span>
        ))}
      </code>
      <CopyButton text={text} />
    </div>
  );
}
