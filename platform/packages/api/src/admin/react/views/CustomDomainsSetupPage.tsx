/** @jsxImportSource react */

import { Badge, Button, Switch } from '@nkzw/design';
import { Link } from '@void/react';
import {
  ArrowLeft,
  Box,
  Check,
  CircleCheck,
  CircleDashed,
  CircleX,
  CloudCog,
  ExternalLink,
  Globe,
  RefreshCw,
  Server,
  ShieldCheck,
} from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useRefetch, useRequest, useView } from 'react-fate';
import type { FallbackOriginState } from '../../../provisioning/fallback-origin.ts';
import { CustomDomainsView, customDomainsRequest } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminCard } from './AdminCard.tsx';
import { FeatureDialog, postFeature, savedButNotPublished } from './FeatureDialog.tsx';
import type { FeatureChangePreview, FeatureRefusal } from './FeatureDialog.tsx';
import { InlineCode } from './InlineCode.tsx';
import { Layout } from './Layout.tsx';
import { Notice } from './Notice.tsx';
import { PageStack } from './PageStack.tsx';
import { SectionStack } from './SectionStack.tsx';

export function CustomDomainsSetupPage({ path, platformName, username }: AdminPageProps) {
  const request = customDomainsRequest(path);
  const { customDomains: ref } = useRequest(request);
  const data = useView(CustomDomainsView, ref);
  const refetch = useRefetch(request);
  const [busy, setBusy] = useState<'check' | 'on' | 'off' | null>(null);
  const [refusal, setRefusal] = useState<FeatureRefusal | null>(null);
  /** The state that is saved, while the platform's Workers don't have it yet. */
  const [unpublished, setUnpublished] = useState<'on' | 'off' | null>(null);
  const [turnOff, setTurnOff] = useState<FeatureChangePreview | null>(null);
  if (!data) {
    throw new Error('Custom domains are unavailable.');
  }
  const { setup, feature, readOnlyReason, tokensUrl, links, apiHostname, tz } = data;

  const refresh = async () => {
    try {
      await refetch();
    } catch {
      window.location.reload();
    }
  };
  const run = async (kind: 'check' | 'on' | 'off', work: () => Promise<void>) => {
    if (busy) {
      return;
    }
    setBusy(kind);
    setRefusal(null);
    setUnpublished(null);
    await work();
    setBusy(null);
  };
  /** Turns custom domains on, or sets the fallback origin while the page shows them as on. */
  const turnOn = (work: ReadonlyArray<string>) =>
    run('on', async () => {
      const result = await postFeature<{ published: boolean }>(feature.name, {
        state: 'on',
        // The last step says what this does. While the feature is on, its button repairs it.
        confirmed: {
          current: feature.on ? 'on' : 'off',
          projects: [],
          work,
          repair: feature.on,
        },
      });
      if (!result.ok) {
        setRefusal(result);
      } else if (!result.body.published) {
        setUnpublished('on');
      }
      await refresh();
    });
  const previewTurnOff = () =>
    run('off', async () => {
      const result = await postFeature<FeatureChangePreview>(feature.name, {
        state: 'off',
        dryRun: true,
      });
      if (result.ok) {
        setTurnOff(result.body);
        return;
      }
      setRefusal(result);
      await refresh();
    });

  const header = (
    <SectionStack as="header" gap={2}>
      <Link className="void-feature-link" href="/admin/features">
        <ArrowLeft aria-hidden="true" size={14} /> Features
      </Link>
      <h1>Custom domains</h1>
      <p>
        Lets a project use its own domain, such as <code>wiki.corp.example</code>. You do these
        steps once for the platform.
      </p>
    </SectionStack>
  );
  if (!setup || !links) {
    return (
      <Layout title="Custom domains" platformName={platformName} username={username}>
        <PageStack>
          {header}
          <Notice
            status="info"
            title={
              <>
                This platform only has a workers.dev address. Add a domain first with{' '}
                <code>void platform domain set &lt;domain&gt;</code>.
              </>
            }
          />
        </PageStack>
      </Layout>
    );
  }

  const { zone, target, permissions, stepsDone } = setup;
  const fallbackOrigin = latestFallbackOrigin(
    setup.fallbackOrigin,
    refusal?.details?.fallbackOrigin,
  );
  // Setting the fallback origin can show that the token only has Read, which the check can't tell.
  const refusedPermission =
    refusal?.error === 'token_permission_missing' ? (refusal.details?.permission ?? null) : null;
  // The DNS check also passes for a wildcard record, and Cloudflare can still want one for the hostname.
  const isRecordRefused = stepsDone === 3 && hasReason(fallbackOrigin);
  /** The step that Cloudflare sends the administrator back to, after its check passed. */
  const reopenedStep = refusedPermission ? 1 : isRecordRefused ? 3 : null;
  const stepState = (step: number) => {
    if (step === 4 && feature.on && fallbackOrigin.kind === 'active') {
      return 'done';
    }
    if (reopenedStep && (step === reopenedStep || step === 4)) {
      return step === reopenedStep ? 'now' : 'wait';
    }
    return step <= stepsDone ? 'done' : step === stepsDone + 1 ? 'now' : 'wait';
  };
  const checkAgain = (
    <Button
      size="small"
      variant="quiet"
      icon={<RefreshCw />}
      disabled={busy !== null}
      onClick={() => void run('check', refresh)}
    >
      Check again
    </Button>
  );
  /**
   * Each of the first three steps is done, the administrator’s turn, or couldn’t be checked. A later
   * one can be done already: the installer’s wildcard record is there before the first step.
   */
  const badge = (step: number, state: 'done' | 'missing' | 'unchecked', done: string) =>
    stepState(step) === 'done' || state === 'done' ? (
      <Badge tone="success">
        <Check aria-hidden="true" />
        {done}
      </Badge>
    ) : stepState(step) === 'wait' ? null : state === 'missing' ? (
      <Badge className="void-warning">Your turn</Badge>
    ) : (
      <Badge>
        <CircleDashed aria-hidden="true" />
        Couldn’t check
      </Badge>
    );
  const record = isRecordRefused ? 'missing' : setup.record;
  const originNote = fallbackOriginNote({
    state: fallbackOrigin,
    isOn: feature.on,
    // Each step before has to be done first, and says what to do.
    isReady: stepsDone === 3,
    target,
    zone,
  });

  return (
    <Layout title="Custom domains" platformName={platformName} username={username}>
      <PageStack>
        {header}
        {readOnlyReason && (
          <Notice status="info" title={<InlineCode>{readOnlyReason}</InlineCode>} />
        )}
        <div className="void-setup-columns">
          <ol className="void-setup-steps nkzw-panel void-admin-card">
            <SetupStep
              step={1}
              state={stepState(1)}
              title={`Give the platform’s token ${permissions.length === 1 ? 'one permission' : 'two permissions'}`}
              status={badge(
                1,
                refusedPermission || permissions.some(({ state }) => state === 'missing')
                  ? 'missing'
                  : 'unchecked',
                'Checked just now',
              )}
            >
              <ul className="void-setup-permissions">
                {permissions.map(({ name, use, state: checked }) => {
                  const state = name === refusedPermission ? 'missing' : checked;
                  return (
                    <li key={name} data-state={state}>
                      {state === 'done' ? (
                        <CircleCheck aria-label="Allowed" size={17} />
                      ) : state === 'missing' ? (
                        <CircleX aria-label="Missing" size={17} />
                      ) : (
                        <CircleDashed aria-label="Couldn’t check" size={17} />
                      )}
                      <b>{name.replace(/^Zone → /, '')}</b>
                      <span>
                        on {zone}, {use}
                      </span>
                    </li>
                  );
                })}
              </ul>
              <p>
                Void can’t tell Read from Edit for SSL and Certificates, so check that it’s Edit.
              </p>
              {stepState(1) === 'now' && (
                <div className="void-setup-actions">
                  <SetupLink href={tokensUrl}>Edit token</SetupLink>
                  {checkAgain}
                </div>
              )}
            </SetupStep>
            <SetupStep
              step={2}
              state={stepState(2)}
              title="Turn on Cloudflare for SaaS"
              status={badge(2, setup.saas, 'On')}
            >
              <p>
                In Cloudflare, for {zone}. {feature.cost}
                {stepState(2) !== 'done' &&
                  ' On plans below Enterprise, Cloudflare asks for payment details.'}
              </p>
              {stepState(2) === 'now' && (
                <div className="void-setup-actions">
                  <SetupLink href={links.saas}>Open Custom Hostnames in Cloudflare</SetupLink>
                  {checkAgain}
                </div>
              )}
            </SetupStep>
            <SetupStep
              step={3}
              state={stepState(3)}
              title="Add one DNS record"
              status={badge(3, record, 'Found')}
            >
              <p>
                The address that every custom domain points to.
                {record !== 'done' &&
                  ' Void doesn’t have permission to change your DNS, so you add it.'}
              </p>
              {record !== 'done' && (
                <dl className="void-setup-record">
                  <div>
                    <dt>Type</dt>
                    <dd>AAAA</dd>
                  </div>
                  <div>
                    <dt>Name</dt>
                    <dd>{recordName(target, zone)}</dd>
                  </div>
                  <div>
                    <dt>Content</dt>
                    <dd>100::</dd>
                  </div>
                  <div>
                    <dt>Proxy</dt>
                    <dd>
                      <CloudCog aria-hidden="true" size={16} /> Proxied
                    </dd>
                  </div>
                </dl>
              )}
              {stepState(3) === 'now' && (
                <>
                  {isRecordRefused ? (
                    <p role="status">
                      Void found an address for {target}, but Cloudflare can’t use it yet. Check
                      that this record exists.
                    </p>
                  ) : (
                    setup.recordProblem && <p role="status">{setup.recordProblem}</p>
                  )}
                  <div className="void-setup-actions">
                    <SetupLink href={links.dns}>Open DNS in Cloudflare</SetupLink>
                    {checkAgain}
                  </div>
                </>
              )}
            </SetupStep>
            <SetupStep
              step={4}
              state={stepState(4)}
              title="Turn on"
              status={
                <span className="void-feature-switch" aria-busy={busy === 'on' || busy === 'off'}>
                  <Switch
                    label="Custom domains"
                    checked={feature.on}
                    disabled={readOnlyReason !== null || (!feature.on && stepsDone < 3)}
                    onChange={(on) => void (on ? turnOn(setup.work) : previewTurnOff())}
                  />
                </span>
              }
            >
              {!feature.on && setup.customDomainRoutes && (
                <p>
                  First update the Void CLI of everyone who manages this platform, and of every CI
                  job that does. In older versions, <code>void platform upgrade</code>,{' '}
                  <code>repair</code>, <code>enable</code> and <code>rollback</code> fail once
                  custom domains are on.
                </p>
              )}
              {stepState(4) === 'done' ? (
                <p>
                  The fallback origin of {zone} is <code>{target}</code>, and it’s active.
                </p>
              ) : (
                <p>
                  Void sets <code>{target}</code> as the fallback origin, waits until Cloudflare
                  says it’s active, then turns the feature on. If the zone already has another
                  fallback origin, it stops and shows you which.
                </p>
              )}
              {busy === 'on' && (
                <p role="status">Waiting for Cloudflare. This can take up to a minute.</p>
              )}
              {originNote && (
                <div className="void-feature-note" data-tone={originNote.tone} role="status">
                  <p>{originNote.text}</p>
                  <span>
                    {originNote.fix && (
                      <Button
                        size="small"
                        variant="primary"
                        disabled={readOnlyReason !== null || busy !== null}
                        onClick={() => void turnOn(setup.work)}
                      >
                        {originNote.fix}
                      </Button>
                    )}
                    {originNote.opens && (
                      <SetupLink href={links[originNote.opens]}>
                        {originNote.opens === 'dns'
                          ? 'Open DNS in Cloudflare'
                          : 'Open in Cloudflare'}
                      </SetupLink>
                    )}
                    {checkAgain}
                  </span>
                </div>
              )}
              {unpublished && (
                <div className="void-feature-note" data-tone="warning" role="status">
                  <p>{savedButNotPublished(unpublished === 'on')}</p>
                </div>
              )}
              {refusal && !(originNote && refusal.error === 'invalid_state') && (
                <div className="void-feature-note" data-tone="warning" role="alert">
                  <p>
                    <InlineCode>{refusal.message}</InlineCode>
                  </p>
                </div>
              )}
            </SetupStep>
          </ol>
          <aside className="void-setup-same">
            <AdminCard
              title="What stays the same"
              titleIcon={<ShieldCheck aria-hidden="true" size={18} strokeWidth={1.75} />}
              footer={
                setup.customDomainRoutes
                  ? 'Each custom domain adds one route, only for that domain.'
                  : `${zone} already sends every request to Void, so a domain adds no route.`
              }
            >
              <ul>
                <li>
                  <Server aria-hidden="true" />
                  <span>
                    <b>{apiHostname}</b>
                    the API, these pages and sign-in
                  </span>
                </li>
                <li>
                  <Box aria-hidden="true" />
                  <span>
                    <b>{target.replace(/^cname/, '*')}</b>
                    your projects
                  </span>
                </li>
                <li>
                  <Globe aria-hidden="true" />
                  <span>
                    <b>Other hostnames in {zone}</b>
                    no new routes
                  </span>
                </li>
              </ul>
            </AdminCard>
          </aside>
        </div>
      </PageStack>
      {turnOff && (
        <FeatureDialog
          feature={feature}
          on={false}
          preview={turnOff}
          tz={tz}
          onClose={() => setTurnOff(null)}
          // A reload would lose the dialog's error.
          onFailed={async () => {
            await refetch().catch(() => {});
          }}
          onChanged={async (published) => {
            setTurnOff(null);
            setUnpublished(published ? null : 'off');
            await refresh();
          }}
        />
      )}
    </Layout>
  );
}

/**
 * The zone's fallback origin, or why Cloudflare just refused to set it. Cloudflare can leave the reason
 * out of what it says about the zone, so a refusal with one holds until the origin works, is another
 * one, or has its own reason.
 */
function latestFallbackOrigin(
  saved: FallbackOriginState,
  refused: FallbackOriginState | undefined,
): FallbackOriginState {
  if (!refused || saved.kind === 'active' || saved.kind === 'other') {
    return saved;
  }
  if (saved.kind === 'none') {
    return refused;
  }
  return hasReason(refused) && !hasReason(saved) ? refused : saved;
}

function hasReason(state: FallbackOriginState): boolean {
  return 'reason' in state && state.reason !== null;
}

type FallbackOriginNote = Readonly<{
  text: ReactNode;
  tone?: 'warning';
  /** The button that sets the fallback origin while the feature is on. The switch does it before. */
  fix?: string;
  opens?: 'dns' | 'saas';
}>;

/** What keeps custom domains from working after the first three steps, and how to fix it. */
function fallbackOriginNote({
  state,
  isOn,
  isReady,
  target,
  zone,
}: {
  state: FallbackOriginState;
  isOn: boolean;
  isReady: boolean;
  target: string;
  zone: string;
}): FallbackOriginNote | null {
  if (state.kind === 'other') {
    return {
      tone: 'warning',
      opens: 'saas',
      text: (
        <>
          The fallback origin of {zone} is <b>{state.origin}</b>. Another service probably uses it.
          If you change it, Cloudflare sends that service’s requests to Void. Change it to{' '}
          <b>{target}</b> only if nothing uses it anymore.
          {isOn && ' Until then, custom domains don’t work.'}
        </>
      ),
    };
  }
  if (!isReady || state.kind === 'active') {
    return null;
  }
  if (state.kind === 'setting-up' || state.kind === 'failed') {
    const { kind, reason } = state;
    const hasFailed = kind === 'failed';
    return {
      ...(hasFailed || reason ? { tone: 'warning' } : {}),
      ...(hasFailed && isOn ? { fix: 'Try again' } : {}),
      ...(reason ? { opens: 'dns' } : {}),
      text: (
        <>
          {hasFailed ? 'Cloudflare couldn’t set up' : 'Cloudflare is still setting up'}{' '}
          <b>{target}</b> as the fallback origin{reason ? `: ${reason}` : '.'}
          {reason && (
            <>
              {' '}
              If <b>{target}</b> has no DNS record, add a proxied AAAA record that points to{' '}
              <b>100::</b>.
            </>
          )}
          {hasFailed &&
            !isOn &&
            (reason ? ' Then turn custom domains on again.' : ' Turn custom domains on again.')}
          {isOn && ' Until it’s active, custom domains don’t work.'}
        </>
      ),
    };
  }
  if (!isOn) {
    return null;
  }
  return state.kind === 'none'
    ? {
        tone: 'warning',
        fix: 'Set fallback origin',
        text: (
          <>
            {zone} has no fallback origin. Custom domains are on, but don’t work until it is{' '}
            <b>{target}</b>.
          </>
        ),
      }
    : {
        opens: 'saas',
        text: (
          <>
            Cloudflare didn’t confirm the fallback origin, so Void doesn’t know if it is{' '}
            <b>{target}</b>. Check again in a minute. If this happens again, open Cloudflare. If{' '}
            {zone} has no fallback origin there, set it to <b>{target}</b>.
          </>
        ),
      };
}

function SetupStep({
  step,
  state,
  title,
  status,
  children,
}: {
  step: number;
  state: 'done' | 'now' | 'wait';
  title: string;
  status: ReactNode;
  children: ReactNode;
}) {
  return (
    <li
      className="void-setup-step"
      data-state={state}
      aria-current={state === 'now' ? 'step' : undefined}
    >
      <span className="void-setup-number">
        {state === 'done' ? <Check aria-label="Done" size={16} /> : step}
      </span>
      <div className="void-setup-body">
        <div className="void-setup-title">
          <h3>{title}</h3>
          {status}
        </div>
        {children}
      </div>
    </li>
  );
}

function SetupLink({ href, children }: { href: string; children: string }) {
  return (
    <Button
      size="small"
      variant="primary"
      icon={<ExternalLink />}
      iconPosition="end"
      onClick={() => window.open(href, '_blank', 'noreferrer')}
    >
      {children}
    </Button>
  );
}

/** How Cloudflare's dashboard names the record: without the zone. */
function recordName(target: string, zone: string): string {
  return target.endsWith(`.${zone}`) ? target.slice(0, -zone.length - 1) : target;
}
