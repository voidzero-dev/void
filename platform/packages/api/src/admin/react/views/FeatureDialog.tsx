/** @jsxImportSource react */

import { Button, Dialog } from '@nkzw/design';
import type { PlatformCapabilityName, PlatformFeatureGroup } from '@void/platform';
import {
  Box,
  ChartNoAxesColumn,
  CircleCheck,
  CirclePlay,
  CircleX,
  Clapperboard,
  Cpu,
  CreditCard,
  Database,
  FileSearch,
  Flag,
  FolderGit2,
  Globe,
  Hammer,
  Image,
  LogIn,
  Mail,
  Route,
  ShieldAlert,
  Sparkles,
  TriangleAlert,
  Users,
  Waves,
  Waypoints,
  Zap,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type {
  PlatformFeatureConfirmation,
  PlatformFeatureProject,
} from '../../../platform-features.ts';
import type { FallbackOriginState } from '../../../provisioning/fallback-origin.ts';
import type { FeatureRowData } from '../../features-data.ts';
import { formatNumber, formatProjectAge } from './format.ts';
import { InlineCode } from './InlineCode.tsx';
import { Notice } from './Notice.tsx';

/** Every feature, in the order that its card lists it. */
export const FEATURE_ICONS: Readonly<Record<PlatformCapabilityName, LucideIcon>> = {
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
export const FEATURE_ORDER = Object.keys(FEATURE_ICONS);

export const FEATURE_GROUPS: Readonly<
  Record<PlatformFeatureGroup, Readonly<{ title: string; color: string; Icon: LucideIcon }>>
> = {
  ai: { title: 'AI', color: 'purple', Icon: Sparkles },
  code: { title: 'Running code', color: 'orange', Icon: Cpu },
  media: { title: 'Media and data', color: 'green', Icon: Database },
  domains: { title: 'Domains and mail', color: 'blue', Icon: Globe },
};

/** What the dialog shows, and sends back when it is confirmed. */
export type FeatureChangePreview = Omit<
  PlatformFeatureConfirmation,
  'needs' | 'projects' | 'repair'
> &
  Readonly<{
    projects: ReadonlyArray<PlatformFeatureProject>;
    /** The feature that this one is a part of, while that one is off. */
    needs: Readonly<{ name: string; title: string }> | null;
  }>;
export type FeatureChangeDialog = Readonly<{
  feature: FeatureRowData;
  on: boolean;
  preview: FeatureChangePreview;
}>;
export type FeatureRefusal = Readonly<{
  ok: false;
  error?: string;
  message: string;
  details?: Readonly<{
    /** What Cloudflare refused the platform's token for. */
    permission?: string;
    /** Why Cloudflare can't use the fallback origin of custom domains. */
    fallbackOrigin?: FallbackOriginState;
  }>;
}>;
type FeatureResponse<T> = Readonly<{ ok: true; body: T }> | FeatureRefusal;
export async function postFeature<T>(name: string, body: object): Promise<FeatureResponse<T>> {
  try {
    const response = await fetch(`/admin/features/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
      redirect: 'error',
    });
    const result = await response.json<T & Partial<FeatureRefusal>>();
    return response.ok
      ? { ok: true, body: result }
      : {
          ok: false,
          error: result.error,
          details: result.details,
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

export function previewFeature(name: string, on: boolean) {
  return postFeature<FeatureChangePreview & { changed: boolean }>(name, {
    state: on ? 'on' : 'off',
    dryRun: true,
  });
}

/** The end of the API's message about a conflict. The dialog has previewed the change again by then. */
const PREVIEW_AGAIN = ' Preview the change again, then confirm it.';

/** What a page says when a setting is saved, and the platform's Workers don't have it yet. */
export function savedButNotPublished(on: boolean): string {
  return `Saved as ${on ? 'on' : 'off'}, but Void couldn’t tell the platform’s Workers yet. It tries again within a few minutes.`;
}

export function FeatureIcon({ name }: { name: PlatformCapabilityName }) {
  const Icon = FEATURE_ICONS[name];
  return (
    <span className="void-feature-icon">
      <Icon aria-hidden="true" strokeWidth={1.75} />
    </span>
  );
}

const AVATAR_COLORS = ['#7a44c8', '#007333', '#005ecd', '#b32576', '#017066', '#9f4c01'];

/** A letter in a color that stays the same for a name. */
export function FeatureAvatar({ name }: { name: string }) {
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

export function FeatureDialog({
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
export function permissionNames(permissions: ReadonlyArray<string>): string {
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
