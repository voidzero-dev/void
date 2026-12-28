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
import { CustomDomainsView, customDomainsRequest } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminCard } from './AdminCard.tsx';
import { FeatureDialog, postFeature } from './FeatureDialog.tsx';
import type { FeatureChangePreview } from './FeatureDialog.tsx';
import { Layout } from './Layout.tsx';
import { Notice } from './Notice.tsx';
import { PageStack } from './PageStack.tsx';
import { SectionStack } from './SectionStack.tsx';

export function CustomDomainsSetupPage({ path, platformName, username }: AdminPageProps) {
  const request = customDomainsRequest(path);
  const { customDomains: ref } = useRequest(request);
  const data = useView(CustomDomainsView, ref);
  const refetch = useRefetch(request);
  const [busy, setBusy] = useState<'check' | 'change' | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [turnOff, setTurnOff] = useState<FeatureChangePreview | null>(null);
  if (!data) {
    throw new Error('Custom domains are unavailable.');
  }
  const { setup, feature, readOnlyReason, tokensUrl, links, tz } = data;

  const refresh = async () => {
    try {
      await refetch();
    } catch {
      window.location.reload();
    }
  };
  const run = async (kind: 'check' | 'change', work: () => Promise<void>) => {
    if (busy) {
      return;
    }
    setBusy(kind);
    setMessage(null);
    await work();
    setBusy(null);
  };
  const change = (on: boolean) =>
    run('change', async () => {
      const result = on
        ? await postFeature<{ published: boolean }>(feature.name, { state: 'on' })
        : await postFeature<FeatureChangePreview>(feature.name, { state: 'off', dryRun: true });
      if (!result.ok) {
        setMessage(result.message);
      } else if ('projects' in result.body) {
        setTurnOff(result.body);
        return;
      }
      await refresh();
    });

  const header = (
    <SectionStack as="header" gap={2}>
      <Link className="void-feature-link" href="/admin/features">
        <ArrowLeft aria-hidden="true" size={14} /> Features
      </Link>
      <h1>Custom domains</h1>
      <p>
        Lets a project answer on a domain of its own, such as <code>wiki.corp.example</code>. You do
        these steps once for the platform.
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
  const stepState = (step: number) =>
    step <= stepsDone ? 'done' : step === stepsDone + 1 ? 'now' : 'wait';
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
  /** Each of the first three steps is done, the administrator’s turn, or couldn’t be checked. */
  const badge = (step: number, state: 'done' | 'missing' | 'unchecked', done: string) =>
    stepState(step) === 'done' ? (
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

  return (
    <Layout title="Custom domains" platformName={platformName} username={username}>
      <PageStack>
        {header}
        {readOnlyReason && <Notice status="info" title={readOnlyReason} />}
        <div className="void-setup-columns">
          <ol className="void-setup-steps nkzw-panel void-admin-card">
            <SetupStep
              step={1}
              state={stepState(1)}
              title="Allow it on the platform’s token"
              status={badge(
                1,
                permissions.some(({ state }) => state === 'missing') ? 'missing' : 'unchecked',
                'Checked just now',
              )}
            >
              <ul className="void-setup-permissions">
                {permissions.map(({ name, use, state }) => (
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
                ))}
              </ul>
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
              status={badge(3, setup.record, 'Found')}
            >
              <p>
                The address that every custom domain points to. Void doesn’t have permission to
                change your DNS, so you add it.
              </p>
              {stepState(3) !== 'done' && (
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
                  {setup.recordProblem && <p role="status">{setup.recordProblem}</p>}
                  <div className="void-setup-actions">
                    <SetupLink href={links.dns}>Open DNS in Cloudflare</SetupLink>
                    {checkAgain}
                  </div>
                </>
              )}
            </SetupStep>
            <SetupStep
              step={4}
              state={feature.on ? 'done' : stepState(4)}
              title="Turn on"
              status={
                <span className="void-feature-switch" aria-busy={busy === 'change'}>
                  <Switch
                    label="Custom domains"
                    checked={feature.on}
                    disabled={readOnlyReason !== null || (!feature.on && stepsDone < 3)}
                    onChange={(on) => void change(on)}
                  />
                </span>
              }
            >
              <p>
                Void sets <code>{target}</code> as the fallback origin, waits until Cloudflare says
                it’s active, then turns the feature on. If the zone already has another fallback
                origin, it stops and shows you which.
              </p>
              {busy === 'change' && !feature.on && (
                <p role="status">Waiting for Cloudflare. This can take up to a minute.</p>
              )}
              {setup.otherFallbackOrigin && !feature.on && (
                <div className="void-feature-note" data-tone="warning" role="status">
                  <p>
                    The zone already has the fallback origin <b>{setup.otherFallbackOrigin}</b>. Set
                    it to <b>{target}</b> in Cloudflare.
                  </p>
                  <span>
                    <SetupLink href={links.saas}>Open in Cloudflare</SetupLink>
                    {checkAgain}
                  </span>
                </div>
              )}
              {message && !setup.otherFallbackOrigin && (
                <div className="void-feature-note" data-tone="warning" role="alert">
                  <p>{message}</p>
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
                  ? 'A domain only ever adds a route for its own name.'
                  : `${zone} already sends every request to Void, so a domain adds no route.`
              }
            >
              <ul>
                <li>
                  <Server aria-hidden="true" />
                  <span>
                    <b>{zone}</b>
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
                    <b>Other names in the zone</b>
                    no new route for them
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
          projects={turnOff.projects}
          tz={tz}
          onClose={() => setTurnOff(null)}
          onChanged={async () => {
            setTurnOff(null);
            await refresh();
          }}
        />
      )}
    </Layout>
  );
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
