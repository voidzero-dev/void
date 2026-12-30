/** @jsxImportSource react */

import { Badge, Button, Switch } from '@nkzw/design';
import type { PlatformCapabilityName, PlatformFeatureGroup } from '@void/platform';
import { Link } from '@void/react';
import {
  ArrowRight,
  Check,
  ChevronRight,
  CircleDashed,
  ExternalLink,
  History,
  KeyRound,
  Lock,
  Minus,
  RefreshCw,
  UserRound,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useRefetch, useRequest, useView } from 'react-fate';
import { FeaturesView, featuresRequest } from '../../fate/views.ts';
import type { FeatureEventData, FeatureRowData } from '../../features-data.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminCard } from './AdminCard.tsx';
import {
  FEATURE_GROUPS,
  FEATURE_ICONS,
  FEATURE_ORDER,
  FeatureAvatar,
  FeatureDialog,
  FeatureIcon,
  permissionNames,
  postFeature,
  savedButNotPublished,
} from './FeatureDialog.tsx';
import type { FeatureChangeDialog, FeatureChangePreview } from './FeatureDialog.tsx';
import { formatEventAge, formatNumber } from './format.ts';
import { InlineCode } from './InlineCode.tsx';
import { Layout } from './Layout.tsx';
import { Notice } from './Notice.tsx';
import { PageStack } from './PageStack.tsx';
import { SectionStack } from './SectionStack.tsx';

const EMAIL_GUIDE = 'https://void.cloud/guide/platform/installation/credentials#enable-email';

type CheckFeature = (feature: FeatureRowData, on: boolean) => Promise<void>;

/** The page's data has these after a check, with the buttons to solve them. */
const TOKEN_PROBLEM_ERRORS: ReadonlySet<string | undefined> = new Set([
  'token_permission_missing',
  'token_check_failed',
]);

export function FeaturesPage({ path, platformName, username }: AdminPageProps) {
  const request = featuresRequest(path);
  const { features: ref } = useRequest(request);
  const data = useView(FeaturesView, ref);
  const refetch = useRefetch(request);
  const [checking, setChecking] = useState<string | null>(null);
  const [message, setMessage] = useState<Readonly<{ name: string; text: string }> | null>(null);
  const [dialog, setDialog] = useState<FeatureChangeDialog | null>(null);
  const isChecking = useRef(false);
  const setupSteps = useCustomDomainSteps(
    data?.features.some(({ capability, on }) => capability === 'customDomains' && !on) === true,
  );
  const refreshing = useRef(Promise.resolve());
  if (!data) {
    throw new Error('Features are unavailable.');
  }
  const { features, readOnlyReason, events, signIn, tokensUrl, securityChrome, tz } = data;

  // `refetch` joins a request that is already running, whose response can be from before a change. So
  // each one starts after the last.
  const refresh = () => {
    const refreshed = refreshing.current.then(async () => {
      await refetch();
    });
    refreshing.current = refreshed.then(
      () => {},
      () => {},
    );
    return refreshed;
  };
  // The change is saved by now, so a failed refresh only leaves the old state on screen.
  const refreshOrReload = () => refresh().catch(() => window.location.reload());

  const check: CheckFeature = async (feature, on) => {
    if (isChecking.current) {
      return;
    }
    isChecking.current = true;
    setChecking(feature.name);
    setMessage(null);
    const result = await postFeature<FeatureChangePreview & { changed: boolean }>(feature.name, {
      state: on ? 'on' : 'off',
      dryRun: true,
    });
    isChecking.current = false;
    setChecking(null);
    if (!result.ok) {
      if (!TOKEN_PROBLEM_ERRORS.has(result.error)) {
        setMessage({ name: feature.name, text: result.message });
      }
    } else if (result.body.changed) {
      setDialog({ feature, on, preview: result.body });
    }
    // The check itself changes what the page says about the token, and another administrator can
    // have changed the feature.
    if (on || !result.ok || !result.body.changed) {
      await refreshOrReload();
    }
  };

  const isSettingUp = (feature: FeatureRowData) =>
    feature.capability === 'customDomains' && !feature.on && !!setupSteps;
  const needsYou = features.filter(
    (feature) => feature.tokenProblem || isSettingUp(feature),
  ).length;
  const on = features.filter((feature) => feature.on).length;
  const off = features.length - on - needsYou;
  const group = (name: PlatformFeatureGroup) => (
    <FeatureGroupCard
      name={name}
      features={features.filter((feature) => feature.group === name)}
      checking={checking}
      message={message}
      readOnly={readOnlyReason !== null}
      tokensUrl={tokensUrl}
      setupSteps={setupSteps}
      check={check}
    />
  );

  return (
    <Layout
      title="Features"
      platformName={platformName}
      username={username}
      securityChrome={securityChrome}
    >
      <PageStack>
        <header className="void-features-header">
          <SectionStack as="div" gap={2}>
            <h1>Features</h1>
            <p>
              Turn parts of the platform on or off. A change reaches every location within about a
              minute, and nothing is deployed.
            </p>
          </SectionStack>
          <div className="void-features-totals">
            <Badge tone="success">
              <Check aria-hidden="true" />
              {on} on
            </Badge>
            <Badge>
              <Minus aria-hidden="true" />
              {off} off
            </Badge>
            {needsYou > 0 && (
              <Badge className="void-warning">
                <UserRound aria-hidden="true" />
                {needsYou} need{needsYou === 1 ? 's' : ''} you
              </Badge>
            )}
          </div>
        </header>
        {readOnlyReason && (
          <Notice status="info" title={<InlineCode>{readOnlyReason}</InlineCode>} />
        )}
        <div className="void-features-columns">
          <div>
            {group('ai')}
            {group('code')}
            {events.length > 0 && <RecentFeatureChanges events={events} tz={tz} />}
          </div>
          <div>
            {group('media')}
            {group('domains')}
          </div>
        </div>
        <FeaturesElsewhere signIn={signIn} />
      </PageStack>
      {dialog && (
        <FeatureDialog
          {...dialog}
          tz={tz}
          onClose={() => setDialog(null)}
          // The page can then say that a permission is missing, or what someone else changed. A reload
          // would lose the dialog's error.
          onFailed={() => refresh().catch(() => {})}
          onChanged={async (published) => {
            setDialog(null);
            if (!published) {
              setMessage({
                name: dialog.feature.name,
                text: savedButNotPublished(dialog.on),
              });
            }
            await refreshOrReload();
          }}
        />
      )}
    </Layout>
  );
}

/**
 * How many steps of custom domains are done, while they are off. The page loads without asking
 * Cloudflare, so this comes after it, and stays null when Cloudflare doesn't say.
 */
function useCustomDomainSteps(isOff: boolean): number | null {
  const [steps, setSteps] = useState<number | null>(null);
  useEffect(() => {
    if (!isOff) {
      return;
    }
    const controller = new AbortController();
    fetch('/admin/features/custom-domains/steps', {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then((response) =>
        response.ok ? response.json<{ stepsDone: number | null }>() : { stepsDone: null },
      )
      .then(({ stepsDone }) => setSteps(stepsDone))
      .catch(() => {});
    return () => controller.abort();
  }, [isOff]);
  return steps;
}

function FeatureGroupCard({
  name,
  features,
  ...row
}: {
  name: PlatformFeatureGroup;
  features: ReadonlyArray<FeatureRowData>;
  checking: string | null;
  message: Readonly<{ name: string; text: string }> | null;
  readOnly: boolean;
  tokensUrl: string;
  setupSteps: number | null;
  check: CheckFeature;
}) {
  const { title, color, Icon } = FEATURE_GROUPS[name];
  return (
    <div className="void-feature-group" data-color={color}>
      <AdminCard
        title={title}
        titleIcon={<Icon aria-hidden="true" size={18} strokeWidth={1.75} />}
        headerAccessory={
          <span className="void-feature-count">
            {features.filter((feature) => feature.on).length} of {features.length} on
          </span>
        }
      >
        <ul className="void-feature-list">
          {[...features]
            .sort(
              (a, b) => FEATURE_ORDER.indexOf(a.capability) - FEATURE_ORDER.indexOf(b.capability),
            )
            .map((feature) => (
              <FeatureRow key={feature.name} feature={feature} {...row} />
            ))}
        </ul>
      </AdminCard>
    </div>
  );
}

function FeatureRow({
  feature,
  checking,
  message,
  readOnly,
  tokensUrl,
  setupSteps,
  check,
}: {
  feature: FeatureRowData;
  checking: string | null;
  message: Readonly<{ name: string; text: string }> | null;
  readOnly: boolean;
  tokensUrl: string;
  setupSteps: number | null;
  check: CheckFeature;
}) {
  const { name, capability, title, summary, on, saved, needs, planNote, tokenProblem } = feature;
  const { permissions, projectCount } = feature;
  const NeededIcon = needs && FEATURE_ICONS[needs.capability];
  const checkAgain = (label: string) => (
    <Button
      size="small"
      variant="quiet"
      icon={<RefreshCw />}
      disabled={readOnly || checking !== null}
      onClick={() => void check(feature, true)}
    >
      {label}
    </Button>
  );
  const isCustomDomains = capability === 'customDomains';
  const hasSteps = isCustomDomains && !on;
  const { checked, unchecked } = permissions;
  return (
    <li className="void-feature" data-on={on} aria-busy={checking === name}>
      <FeatureIcon name={capability} />
      <div className="void-feature-main">
        <div className="void-feature-title">
          <b>{title}</b>
          {hasSteps && setupSteps !== null && (
            <Badge className="void-info">
              <CircleDashed aria-hidden="true" />
              {setupSteps} of 4 steps
            </Badge>
          )}
          {tokenProblem === 'missing' && !hasSteps && (
            <Badge className="void-warning">
              <KeyRound aria-hidden="true" />
              Needs a permission
            </Badge>
          )}
          {tokenProblem === 'unchecked' && !hasSteps && (
            <Badge>
              <CircleDashed aria-hidden="true" />
              Couldn’t check
            </Badge>
          )}
          {needs && NeededIcon && (
            <Badge>
              <NeededIcon aria-hidden="true" />
              Needs {needs.title}
            </Badge>
          )}
          {capability === 'email' && !on && (
            <Badge>
              <Lock aria-hidden="true" />
              Set up with the CLI
            </Badge>
          )}
        </div>
        <p>{summary}</p>
      </div>
      {capability === 'securityAudits' ? (
        <div className="void-feature-use">
          <FeatureLink href="/admin/security">Settings</FeatureLink>
        </div>
      ) : (
        (projectCount > 0 || (isCustomDomains && on)) && (
          <div className="void-feature-use">
            {projectCount > 0 && (
              <>
                <span className="void-feature-avatars" aria-hidden="true">
                  {feature.projects.map((slug) => (
                    <FeatureAvatar key={slug} name={slug} />
                  ))}
                </span>
                <span>{countProjects(projectCount)}</span>
              </>
            )}
            {isCustomDomains && on && (
              <FeatureLink href="/admin/features/custom-domains">Setup</FeatureLink>
            )}
          </div>
        )
      )}
      <div className="void-feature-switch">
        {capability === 'email' ? (
          on ? (
            <FeatureLink href="/admin/email">Settings</FeatureLink>
          ) : (
            <a
              className="void-feature-link"
              href={EMAIL_GUIDE}
              target="_blank"
              rel="noreferrer"
              aria-label="How to set up Email"
            >
              How to <ExternalLink aria-hidden="true" size={14} />
            </a>
          )
        ) : hasSteps ? (
          <Link
            className="nkzw-button"
            data-size="small"
            data-icon="end"
            href="/admin/features/custom-domains"
          >
            {setupSteps ? 'Continue' : 'Set up'}
            <span className="nkzw-button-icon">
              <ArrowRight aria-hidden="true" />
            </span>
          </Link>
        ) : (
          <Switch
            label={title}
            checked={saved}
            // The one that is checked stays enabled, so it keeps the focus for after the dialog.
            disabled={readOnly || (checking !== null && checking !== name)}
            onChange={(checked) => void check(feature, checked)}
          />
        )}
      </div>
      {message?.name === name ? (
        <div className="void-feature-note" data-tone="warning" role="status">
          <p>
            <InlineCode>{message.text}</InlineCode>
          </p>
        </div>
      ) : hasSteps ? null : needs && saved ? (
        <div className="void-feature-note" role="status">
          <p>
            Saved as on. {title} starts again when you turn on {needs.title}.
          </p>
        </div>
      ) : tokenProblem === 'missing' ? (
        <div className="void-feature-note" data-tone="warning" role="status">
          <p>
            Cloudflare refused the platform’s token. Add{' '}
            <b>{[...checked, ...unchecked].join(' and ')}</b> to it.{' '}
            {unchecked.length > 0 && `Void can’t check ${permissionNames(unchecked)}. `}
            The token’s value stays the same.{planNote && ` ${planNote}`}
          </p>
          <span>
            <Button
              size="small"
              icon={<ExternalLink />}
              iconPosition="end"
              onClick={() => window.open(tokensUrl, '_blank', 'noreferrer')}
            >
              Edit token
            </Button>
            {checkAgain('Check again')}
          </span>
        </div>
      ) : (
        tokenProblem === 'unchecked' && (
          <div className="void-feature-note" role="status">
            <p>
              Cloudflare didn’t answer, so Void doesn’t know if the token has{' '}
              <b>{checked.join(' and ')}</b>. Nothing changed.
            </p>
            <span>{checkAgain('Try again')}</span>
          </div>
        )
      )}
    </li>
  );
}

function FeatureLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link className="void-feature-link" href={href}>
      {children} <ChevronRight aria-hidden="true" size={14} />
    </Link>
  );
}

function RecentFeatureChanges({
  events,
  tz,
}: {
  events: ReadonlyArray<FeatureEventData>;
  tz: string | undefined;
}) {
  return (
    <div className="void-features-recent">
      <AdminCard
        title="Recent changes"
        titleIcon={<History aria-hidden="true" size={18} strokeWidth={1.75} />}
      >
        <ul>
          {events.map(({ id, login, title, on, outcome, at }) => (
            <li key={id}>
              <FeatureAvatar name={login} />
              <span>
                <b>{login}</b> {outcome === 'changed' ? 'turned' : 'tried to turn'}{' '}
                {on ? 'on' : 'off'} {title}
              </span>
              {outcome === 'changed' ? (
                <Badge tone={on ? 'success' : undefined}>{on ? 'on' : 'off'}</Badge>
              ) : (
                <Badge className="void-warning">{outcome}</Badge>
              )}
              <time dateTime={at} suppressHydrationWarning>
                {formatEventAge(at, tz)}
              </time>
            </li>
          ))}
        </ul>
      </AdminCard>
    </div>
  );
}

function FeaturesElsewhere({ signIn }: { signIn: Readonly<{ github: boolean; google: boolean }> }) {
  const authentication = <FeatureLink href="/admin/config/auth">Authentication</FeatureLink>;
  const unavailable = 'Not available on installed platforms yet';
  const rows: ReadonlyArray<
    [name: PlatformCapabilityName, title: string, state: string, link?: ReactNode]
  > = [
    ['githubOAuth', 'GitHub sign-in', signIn.github ? 'On' : 'Off', authentication],
    ['googleOAuth', 'Google sign-in', signIn.google ? 'On' : 'Off', authentication],
    ['flagship', 'Feature flags', unavailable],
    ['githubActions', 'GitHub Actions', unavailable],
    ['managedBuilds', 'Managed builds', unavailable],
  ];
  return (
    <div className="void-features-elsewhere">
      <AdminCard
        title="Not changed on this page"
        titleIcon={<Lock aria-hidden="true" size={18} strokeWidth={1.75} />}
      >
        <ul>
          {rows.map(([name, title, state, link]) => (
            <li key={name}>
              <FeatureIcon name={name} />
              <div>
                <b>{title}</b>
                <p>{state}</p>
              </div>
              {link}
            </li>
          ))}
        </ul>
      </AdminCard>
    </div>
  );
}

function countProjects(count: number): string {
  return `${formatNumber(count)} ${count === 1 ? 'project' : 'projects'}`;
}
