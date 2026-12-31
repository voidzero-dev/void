/** @jsxImportSource react */

import { Badge, Button, Dialog, Switch } from '@nkzw/design';
import type { PlatformCapabilityName, PlatformFeatureGroup } from '@void/platform';
import { Link } from '@void/react';
import {
  Box,
  ChartNoAxesColumn,
  Check,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CirclePlay,
  CircleX,
  Clapperboard,
  Cpu,
  CreditCard,
  Database,
  ExternalLink,
  FileSearch,
  Flag,
  FolderGit2,
  Globe,
  Hammer,
  History,
  Image,
  KeyRound,
  Lock,
  LogIn,
  Mail,
  Minus,
  RefreshCw,
  Route,
  ShieldAlert,
  Sparkles,
  TriangleAlert,
  UserRound,
  Users,
  Waves,
  Waypoints,
  Zap,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useRefetch, useRequest, useView } from 'react-fate';
import type {
  PlatformFeatureConfirmation,
  PlatformFeatureProject,
} from '../../../platform-features.ts';
import { FeaturesView, featuresRequest } from '../../fate/views.ts';
import type { FeatureEventData, FeatureRowData } from '../../features-data.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminCard } from './AdminCard.tsx';
import { formatEventAge, formatNumber, formatProjectAge } from './format.ts';
import { InlineCode } from './InlineCode.tsx';
import { Layout } from './Layout.tsx';
import { Notice } from './Notice.tsx';
import { PageStack } from './PageStack.tsx';
import { SectionStack } from './SectionStack.tsx';

const EMAIL_GUIDE = 'https://void.cloud/guide/platform/installation/credentials#enable-email';

/** The page's data has these after a check, with the buttons to solve them. */
const TOKEN_PROBLEM_ERRORS: ReadonlySet<string | undefined> = new Set([
  'token_permission_missing',
  'token_check_failed',
]);

/** Every feature, in the order that its card lists it. */
const FEATURE_ICONS: Readonly<Record<PlatformCapabilityName, LucideIcon>> = {
  ai: Sparkles,
  webSearch: Globe,
  aiSearch: FileSearch,
  vectorize: Waypoints,
  sandbox: Box,
  dynamicWorkers: Zap,
  securityAudits: ShieldAlert,
  images: Image,
  media: Clapperboard,
  analyticsEngine: ChartNoAxesColumn,
  pipelines: Waves,
  artifacts: FolderGit2,
  customDomains: Route,
  email: Mail,
  githubOAuth: LogIn,
  googleOAuth: LogIn,
  flagship: Flag,
  githubActions: CirclePlay,
  managedBuilds: Hammer,
};
const FEATURE_ORDER = Object.keys(FEATURE_ICONS);

const FEATURE_GROUPS: Readonly<
  Record<PlatformFeatureGroup, Readonly<{ title: string; color: string; Icon: LucideIcon }>>
> = {
  ai: { title: 'AI', color: 'purple', Icon: Sparkles },
  code: { title: 'Running code', color: 'orange', Icon: Cpu },
  media: { title: 'Media and data', color: 'green', Icon: Database },
  domains: { title: 'Domains and mail', color: 'blue', Icon: Globe },
};

/** What the dialog shows, and sends back when it is confirmed. */
type FeatureChangePreview = Omit<PlatformFeatureConfirmation, 'needs' | 'projects'> &
  Readonly<{
    projects: ReadonlyArray<PlatformFeatureProject>;
    /** The feature that this one is a part of, while that one is off. */
    needs: Readonly<{ name: string; title: string }> | null;
  }>;
type FeatureChangeDialog = Readonly<{
  feature: FeatureRowData;
  on: boolean;
  preview: FeatureChangePreview;
}>;
/** The end of the API's message about a conflict. The dialog has previewed the change again by then. */
const PREVIEW_AGAIN = ' Preview the change again, then confirm it.';

type FeatureResponse<T> = Readonly<
  { ok: true; body: T } | { ok: false; error?: string; message: string }
>;
type CheckFeature = (feature: FeatureRowData, on: boolean) => Promise<void>;

async function postFeature<T>(name: string, body: object): Promise<FeatureResponse<T>> {
  try {
    const response = await fetch(`/admin/features/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
      redirect: 'error',
    });
    const result = await response.json<T & { error?: string; message?: string }>();
    return response.ok
      ? { ok: true, body: result }
      : {
          ok: false,
          error: result.error,
          message: result.message ?? 'The platform could not answer. Try again.',
        };
  } catch {
    return {
      ok: false,
      message:
        'The platform didn’t answer. Reload this page to see if the feature changed, then try again.',
    };
  }
}

function previewFeature(name: string, on: boolean) {
  return postFeature<FeatureChangePreview & { changed: boolean }>(name, {
    state: on ? 'on' : 'off',
    dryRun: true,
  });
}

export function FeaturesPage({ path, platformName, username }: AdminPageProps) {
  const request = featuresRequest(path);
  const { features: ref } = useRequest(request);
  const data = useView(FeaturesView, ref);
  const refetch = useRefetch(request);
  const [checking, setChecking] = useState<string | null>(null);
  const [message, setMessage] = useState<Readonly<{ name: string; text: string }> | null>(null);
  const [dialog, setDialog] = useState<FeatureChangeDialog | null>(null);
  const isChecking = useRef(false);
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
    const result = await previewFeature(feature.name, on);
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

  const needsYou = features.filter((feature) => feature.tokenProblem).length;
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
                text: `Saved as ${dialog.on ? 'on' : 'off'}, but Void couldn’t tell the platform’s Workers yet. It tries again within a few minutes.`,
              });
            }
            await refreshOrReload();
          }}
        />
      )}
    </Layout>
  );
}

function FeatureIcon({ name }: { name: PlatformCapabilityName }) {
  const Icon = FEATURE_ICONS[name];
  return (
    <span className="void-feature-icon">
      <Icon aria-hidden="true" strokeWidth={1.75} />
    </span>
  );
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
  check,
}: {
  feature: FeatureRowData;
  checking: string | null;
  message: Readonly<{ name: string; text: string }> | null;
  readOnly: boolean;
  tokensUrl: string;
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
  const { checked, unchecked } = permissions;
  return (
    <li className="void-feature" data-on={on} aria-busy={checking === name}>
      <FeatureIcon name={capability} />
      <div className="void-feature-main">
        <div className="void-feature-title">
          <b>{title}</b>
          {tokenProblem === 'missing' && (
            <Badge className="void-warning">
              <KeyRound aria-hidden="true" />
              Needs a permission
            </Badge>
          )}
          {tokenProblem === 'unchecked' && (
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
        projectCount > 0 && (
          <div className="void-feature-use">
            <span className="void-feature-avatars" aria-hidden="true">
              {feature.projects.map((slug) => (
                <FeatureAvatar key={slug} name={slug} />
              ))}
            </span>
            <span>{countProjects(projectCount)}</span>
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
      ) : needs && saved ? (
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

const AVATAR_COLORS = ['#7a44c8', '#007333', '#005ecd', '#b32576', '#017066', '#9f4c01'];

/** A letter in a color that stays the same for a name. */
function FeatureAvatar({ name }: { name: string }) {
  let hash = 0;
  for (const character of name) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  return (
    <span
      className="void-feature-avatar"
      style={{ background: AVATAR_COLORS[hash % AVATAR_COLORS.length] }}
      aria-hidden="true"
    >
      {name.charAt(0).toUpperCase()}
    </span>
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

function FeatureDialog({
  feature,
  on,
  preview: firstPreview,
  tz,
  onClose,
  onFailed,
  onChanged,
}: FeatureChangeDialog & {
  tz: string | undefined;
  onClose: () => void;
  onFailed: () => Promise<void>;
  onChanged: (published: boolean) => Promise<void>;
}) {
  const { name, capability, title, whenOff } = feature;
  const form = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [preview, setPreview] = useState(firstPreview);
  const { current, projects, work, needs } = preview;
  const mustType = !on && whenOff?.applies === 'now' && projects.length > 0;
  const isReady = !mustType || typed.trim() === name;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !isReady) {
      return;
    }
    setBusy(true);
    setError(null);
    const result = await postFeature<{ published: boolean }>(name, {
      state: on ? 'on' : 'off',
      confirmed: {
        current,
        projects: projects.map(({ id }) => id),
        work,
        needs: needs?.name ?? null,
      },
    });
    if (result.ok) {
      setBusy(false);
      await onChanged(result.body.published);
      return;
    }
    // Someone changed the platform since this preview, so the next click confirms a new one.
    const next = result.error === 'preview_changed' ? await previewFeature(name, on) : null;
    if (next?.ok) {
      setPreview(next.body);
      setTyped('');
    }
    setError(next?.ok ? result.message.replace(PREVIEW_AGAIN, '') : result.message);
    setBusy(false);
    await onFailed();
  }

  return (
    <Dialog
      open
      busy={busy}
      className="void-feature-dialog"
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={
        <span
          className="void-feature-dialog-title"
          data-color={FEATURE_GROUPS[feature.group].color}
        >
          <FeatureIcon name={capability} />
          Turn {on ? 'on' : 'off'} {title}?
        </span>
      }
      footer={
        <>
          <Button size="small" variant="quiet" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={form}
            size="small"
            {...(on ? { variant: 'primary' } : { tone: 'danger' })}
            disabled={busy || !isReady}
          >
            Turn {on ? 'on' : 'off'}
          </Button>
        </>
      }
    >
      <form id={form} className="void-feature-form" onSubmit={submit}>
        {!on && projects.length > 0 && (
          <ul className="void-feature-projects">
            {projects.map(({ id, slug, deployedAt, images }) => (
              <li key={id}>
                <FeatureAvatar name={slug} />
                <b>{slug}</b>
                <span suppressHydrationWarning>
                  {images === undefined
                    ? deployedAt === null
                      ? 'not deployed yet'
                      : `deployed ${formatProjectAge(deployedAt, tz)}`
                    : `${formatNumber(images)} ${images === 1 ? 'image' : 'images'} this month`}
                </span>
              </li>
            ))}
          </ul>
        )}
        <ul className="void-feature-facts">
          {on ? (
            <TurnOnFacts feature={feature} work={work} />
          ) : (
            <TurnOffFacts feature={feature} needs={needs} count={projects.length} />
          )}
        </ul>
        {mustType && (
          <label className="void-feature-typed">
            <span>
              Type <b>{name}</b> to turn it off while projects use it
            </span>
            <input
              className="nkzw-input"
              value={typed}
              placeholder={name}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(event) => setTyped(event.currentTarget.value)}
            />
          </label>
        )}
        {error && <Notice role="alert" status="error" title={<InlineCode>{error}</InlineCode>} />}
      </form>
    </Dialog>
  );
}

const FACT_ICONS = {
  allowed: CircleCheck,
  cost: CreditCard,
  limit: Users,
  warning: TriangleAlert,
  stops: CircleX,
  data: Database,
} as const;

function FeatureFact({ kind, children }: { kind: keyof typeof FACT_ICONS; children: ReactNode }) {
  const Icon = FACT_ICONS[kind];
  return (
    <li data-kind={kind}>
      <Icon aria-hidden="true" strokeWidth={1.75} />
      <span>{children}</span>
    </li>
  );
}

/** `Containers and Cloudchamber`, of permissions such as `Account → Containers → Edit`. */
function permissionNames(permissions: ReadonlyArray<string>): string {
  return permissions.map((permission) => permission.split(' → ')[1]).join(' and ');
}

function TurnOnFacts({ feature, work }: { feature: FeatureRowData; work: ReadonlyArray<string> }) {
  const { title, permissions, cost, projectLimit, warning } = feature;
  const { checked, unchecked } = permissions;
  const all = [...checked, ...unchecked];
  // One level for all that a feature needs.
  const level = checked[0]?.split(' → ').at(-1);
  return (
    <>
      <FeatureFact kind="allowed">
        {level ? (
          <>
            The platform’s token can reach {title}. Void can’t tell Read from {level}
            {unchecked.length > 0 && `, and can’t check ${permissionNames(unchecked)}`}, so check
            that <b>{permissionNames(all)}</b> {all.length === 1 ? 'is' : 'are'} {level}.
          </>
        ) : (
          'The platform’s token needs no other permission.'
        )}
      </FeatureFact>
      <FeatureFact kind="cost">{cost}</FeatureFact>
      {projectLimit && <FeatureFact kind="limit">{projectLimit}</FeatureFact>}
      {work.length > 0
        ? work.map((entry) => (
            <FeatureFact key={entry} kind="warning">
              It {entry}.
            </FeatureFact>
          ))
        : warning && <FeatureFact kind="warning">{warning}</FeatureFact>}
    </>
  );
}

function TurnOffFacts({
  feature: { title, whenOff },
  needs,
  count,
}: {
  feature: FeatureRowData;
  /** From the preview, because another administrator can have turned it on since the page loaded. */
  needs: FeatureChangePreview['needs'];
  count: number;
}) {
  if (!whenOff) {
    return null;
  }
  if (needs) {
    return (
      <>
        <FeatureFact kind="allowed">
          {title} doesn’t work now, because {needs.title} is off.
        </FeatureFact>
        <FeatureFact kind="stops">
          <b>It stays off</b> when you turn on {needs.title}.
        </FeatureFact>
      </>
    );
  }
  const { applies, stops, because, keeps } = whenOff;
  if (applies === 'now') {
    return (
      <>
        <FeatureFact kind="stops">
          <b>
            {count === 0 ? 'Projects stop' : count === 1 ? 'It stops' : `These ${count} stop`}{' '}
            {stops} within about a minute.
          </b>{' '}
          {because}
        </FeatureFact>
        <FeatureFact kind="data">{keeps}</FeatureFact>
      </>
    );
  }
  if (applies === 'new-domains') {
    return (
      <>
        <FeatureFact kind="allowed">{keeps}</FeatureFact>
        <FeatureFact kind="stops">
          <b>Projects can’t add new domains</b> until you turn it on again.
        </FeatureFact>
      </>
    );
  }
  return (
    <>
      {count > 0 && (
        <FeatureFact kind="allowed">
          {count === 1 ? (
            <>
              <b>It keeps working</b> as it is now.
            </>
          ) : (
            <>
              <b>These {count} keep working</b> as they are now.
            </>
          )}
        </FeatureFact>
      )}
      <FeatureFact kind="stops">
        {count > 0 ? (
          <>
            <b>
              {count === 1 ? 'Its' : 'Their'} next deploy or rollback that uses {title} is refused
            </b>
            , and so is any new project’s.
          </>
        ) : (
          <b>A deploy or rollback that uses {title} is refused.</b>
        )}
      </FeatureFact>
      <FeatureFact kind="data">{keeps}</FeatureFact>
    </>
  );
}

function countProjects(count: number): string {
  return `${formatNumber(count)} ${count === 1 ? 'project' : 'projects'}`;
}
