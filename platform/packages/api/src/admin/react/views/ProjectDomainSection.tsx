/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { checkProjectDomainOverHttps } from '@void/platform';
import {
  CalendarCheck,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Clock,
  CornerDownRight,
  Globe,
  LoaderCircle,
  Route,
  ShieldCheck,
  Waypoints,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type {
  ProjectDomainPlan,
  ProjectDomainRemoval,
  ProjectDomainStatus,
} from '../../../project-domain.ts';
import { formatDateTime } from './format.ts';
import { FormTextInput } from './FormControls.tsx';
import { Notice } from './Notice.tsx';
import { ProjectUrlLink } from './ProjectUrlLink.tsx';
import { SectionStack } from './SectionStack.tsx';
import { StatusBadge } from './StatusBadge.tsx';

const TOKENS = 'https://dash.cloudflare.com/profile/api-tokens';
/** How often an open page repeats the HTTPS check until it passes. */
const HTTPS_RETRY_MS = 15_000;
const SESSION_EXPIRED = 'session_expired';
/** The domain was removed or replaced, for example in another tab. */
const DOMAIN_CHANGED = new Set(['preview_changed', 'domain_not_found']);

type DomainErrorResponse = Readonly<{
  code: string;
  message: string;
  details?: {
    permissions?: ReadonlyArray<string>;
    conflicts?: ReadonlyArray<{ type: string; name: string; target: string }>;
  };
}>;

class DomainRequestError extends Error {
  constructor(readonly failure: DomainErrorResponse) {
    super(failure.message);
  }
}

async function change<T>(projectId: string, action: string, body: object): Promise<T> {
  const response = await fetch(`/admin/projects/${projectId}/domain${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    redirect: 'manual',
  });
  // Only the sign-in check redirects these requests.
  if (response.type === 'opaqueredirect') {
    throw new DomainRequestError({
      code: SESSION_EXPIRED,
      message: 'Your session has expired. Sign in again.',
    });
  }
  const responseBody = await response.json<{
    result?: T;
    error?: string;
    message?: string;
    details?: DomainErrorResponse['details'];
  }>();
  if (!response.ok || responseBody.result === undefined) {
    throw new DomainRequestError({
      code: responseBody.error ?? 'request_failed',
      message: responseBody.message ?? 'The request failed. Try again.',
      details: responseBody.details,
    });
  }
  return responseBody.result;
}

function errorResponseOf(error: unknown): DomainErrorResponse {
  return error instanceof DomainRequestError
    ? error.failure
    : { code: 'request_failed', message: 'The platform did not respond. Try again.' };
}

/** `change`: what failed. Before a setup, nothing has changed. */
function DomainErrorNotice({
  failure,
  change: failed,
}: {
  failure: DomainErrorResponse;
  change: 'assignment' | 'setup' | 'removal';
}) {
  const { permissions, conflicts } = failure.details ?? {};
  if (failure.code === SESSION_EXPIRED) {
    return (
      <Notice
        status="error"
        role="alert"
        title="Your session has expired"
        description={
          <p>
            {/* Loading the page again leads to the sign-in page. */}
            <a href="">Sign in again</a>
          </p>
        }
      />
    );
  }
  return (
    <Notice
      status="error"
      role="alert"
      title={
        conflicts
          ? 'The domain is already in use'
          : failure.code === 'zone_not_found'
            ? 'Domain not found'
            : permissions
              ? 'Missing permissions'
              : DOMAIN_CHANGED.has(failure.code)
                ? 'The project’s domain has changed'
                : failed === 'setup'
                  ? 'Setup failed'
                  : failed === 'removal'
                    ? 'The domain can’t be removed'
                    : 'The domain can’t be assigned'
      }
      description={
        <SectionStack as="div" gap={3} className="void-admin-domain-error">
          <p>
            {permissions
              ? "The platform's runtime token is missing these permissions for the domain. Add them to the token, then try again."
              : failure.message}
            {failed === 'assignment' && (permissions ?? conflicts) && ' Nothing changed.'}
          </p>
          {permissions && (
            <>
              <ul className="void-admin-domain-permissions">
                {permissions.map((permission) => (
                  <li key={permission}>
                    <StatusBadge label={permission} variant="error" />
                  </li>
                ))}
              </ul>
              <p>
                <a href={TOKENS} target="_blank" rel="noopener noreferrer">
                  Edit the runtime token in Cloudflare
                </a>
                . The token&apos;s value doesn&apos;t change.
              </p>
            </>
          )}
          {conflicts && (
            <ul className="void-admin-domain-records">
              {conflicts.map(({ type, name, target }) => (
                <li key={`${type} ${name} ${target}`}>
                  <span>{type}</span> <code>{name}</code> <span>{target}</span>
                </li>
              ))}
            </ul>
          )}
        </SectionStack>
      }
    />
  );
}

function Fact({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div>
      <dt>
        {icon} {label}
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

/** The old subdomains and the subdomains they redirect to. */
function SubdomainRedirect({
  label,
  oldSubdomains,
  hostname,
}: {
  label: string;
  oldSubdomains: string;
  hostname: string;
}) {
  return (
    <Fact icon={<CornerDownRight size={15} aria-hidden="true" />} label={label}>
      <span>
        <code>{oldSubdomains}</code> → <code>*.{hostname}</code>
      </span>
    </Fact>
  );
}

function EnableSubdomains() {
  return (
    <>
      To enable them, set <code>routing.subdomains</code> in <code>void.config.ts</code> and deploy
      the project.
    </>
  );
}

/** For a heading that replaces the focused button. */
const focusHeading = (heading: HTMLHeadingElement | null) => heading?.focus();

function DomainPlan({
  plan,
  busy,
  onConfirm,
  onCancel,
}: {
  plan: ProjectDomainPlan;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <SectionStack as="div" className="void-admin-domain-panel">
      <h3 ref={focusHeading} tabIndex={-1}>
        Assign <code>{plan.hostname}</code> to <code>{plan.project.slug}</code>
      </h3>
      <dl className="void-admin-domain-facts">
        <Fact icon={<Globe size={15} aria-hidden="true" />} label="Hostnames">
          <code>{plan.hostname}</code>
          <code>*.{plan.hostname}</code>
        </Fact>
        {plan.oldSubdomains && plan.subdomains && (
          <SubdomainRedirect
            label="Redirects"
            oldSubdomains={plan.oldSubdomains}
            hostname={plan.hostname}
          />
        )}
        <Fact icon={<ShieldCheck size={15} aria-hidden="true" />} label="Access">
          {plan.project.protected
            ? 'Sign-in required (same as the project)'
            : 'Public (same as the project)'}
        </Fact>
        <Fact icon={<Waypoints size={15} aria-hidden="true" />} label="Creates in Cloudflare">
          {plan.creates.length === 0
            ? 'Nothing. All DNS records and Workers routes exist.'
            : plan.creates.map(({ kind, name }) => (
                <span key={`${kind} ${name}`} className="void-admin-domain-create">
                  {kind === 'route' ? 'Workers route' : 'DNS record'} <code>{name}</code>
                </span>
              ))}
        </Fact>
      </dl>
      <p>
        {plan.subdomains ? (
          <>The old subdomains are redirected once the new domain works over HTTPS.</>
        ) : (
          <>
            Subdomains are disabled. <EnableSubdomains />
          </>
        )}
      </p>
      <div className="void-admin-team-actions">
        <Button variant="primary" disabled={busy} onClick={onConfirm}>
          Assign domain
        </Button>
        <Button variant="quiet" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </SectionStack>
  );
}

type StepState = 'waiting' | 'running' | 'done' | 'failed' | 'issuing';

const STEP_ICONS: Record<StepState, ReactNode> = {
  waiting: <CircleDashed size={18} aria-hidden="true" />,
  running: <LoaderCircle size={18} className="void-admin-domain-spin" aria-hidden="true" />,
  done: <CircleCheck size={18} aria-hidden="true" />,
  failed: <CircleAlert size={18} aria-hidden="true" />,
  issuing: <Clock size={18} aria-hidden="true" />,
};
const STEP_LABELS: Record<StepState, string> = {
  waiting: 'not started',
  running: 'running',
  done: 'done',
  failed: 'failed',
  issuing: 'waiting for Cloudflare',
};

function Step({ state, children }: { state: StepState; children: ReactNode }) {
  return (
    <li data-state={state}>
      {STEP_ICONS[state]}
      <span>{children}</span>
      <span className="void-admin-domain-step-state">{STEP_LABELS[state]}</span>
    </li>
  );
}

/**
 * The state of the HTTPS check on this page: not run yet, no certificate, the error that the
 * platform returned for the response, or stopped until the page is loaded again.
 */
type HttpsWait = Readonly<
  | { kind: 'unchecked' }
  | { kind: 'certificate' }
  | { kind: 'failed'; reason: string }
  | { kind: 'stopped' }
>;

function RemovalResult({ removal }: { removal: ProjectDomainRemoval }) {
  return (
    <Notice
      status={removal.unfinished.length > 0 ? 'warning' : 'success'}
      title={`${removal.hostname} was removed`}
      description={
        <SectionStack as="div" gap={3}>
          {removal.unfinished.length > 0 ? (
            <p>
              The project is no longer served on this domain. Void tries the remaining steps again
              automatically: {removal.unfinished.join(' ')}
            </p>
          ) : (
            <p>The domain is still in your Cloudflare account.</p>
          )}
          {removal.oldSubdomains &&
            (removal.oldSubdomainsServed ? (
              <p>
                <code>{removal.oldSubdomains}</code> keeps working.
              </p>
            ) : (
              <p>
                <code>{removal.oldSubdomains}</code> returns 404 until the next deploy or rollback
                with <code>routing.subdomains</code>. If you no longer need these subdomains, delete
                their certificate in Cloudflare. Otherwise the next project with this name can use
                them.
              </p>
            ))}
        </SectionStack>
      }
    />
  );
}

export function ProjectDomainSection({
  projectId,
  domain: initialDomain,
  tz,
}: {
  projectId: string;
  domain: ProjectDomainStatus | null;
  tz: string | undefined;
}) {
  const [domain, setDomain] = useState(initialDomain);
  const [plan, setPlan] = useState<ProjectDomainPlan | null>(null);
  const [failure, setFailure] = useState<DomainErrorResponse | null>(null);
  const [removal, setRemoval] = useState<ProjectDomainRemoval | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState<HttpsWait>({ kind: 'unchecked' });
  /** Gets the focus when the button that had it is gone. */
  const heading = useRef<HTMLHeadingElement>(null);

  /** Run one request, and show its error in this section. */
  const attempt = async (work: () => Promise<void>) => {
    setBusy(true);
    setFailure(null);
    try {
      await work();
    } catch (error) {
      setFailure(errorResponseOf(error));
    } finally {
      setBusy(false);
    }
  };

  /** Access and routing, then DNS. The effect below does the last step. */
  const finish = async (status: ProjectDomainStatus) => {
    let { setup } = status;
    while (setup.step === 'access' || setup.step === 'dns') {
      try {
        ({ setup } = await change<{ setup: ProjectDomainStatus['setup'] }>(projectId, '/continue', {
          hostname: status.hostname,
        }));
      } catch (error) {
        const { code, message } = errorResponseOf(error);
        if (code !== SESSION_EXPIRED) {
          setDomain({ ...status, setup: { ...setup, error: message } });
        }
        throw error;
      }
      setDomain({ ...status, setup });
      setFailure(null);
    }
  };

  const review = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const hostname = String(new FormData(event.currentTarget).get('hostname') ?? '')
      .trim()
      .toLowerCase();
    setRemoval(null);
    void attempt(async () =>
      setPlan(await change<ProjectDomainPlan>(projectId, '/plan', { hostname })),
    );
  };
  const assign = (planned: ProjectDomainPlan) =>
    attempt(async () => {
      const added = await change<ProjectDomainPlan>(projectId, '', { hostname: planned.hostname });
      const status: ProjectDomainStatus = {
        hostname: added.hostname,
        oldSubdomains: added.oldSubdomains,
        subdomains: added.subdomains,
        setup: {
          step: 'access',
          error: null,
          oldSubdomainsServed: added.subdomains && added.oldSubdomains !== null,
          activatedAt: null,
        },
      };
      setPlan(null);
      setWait({ kind: 'unchecked' });
      setDomain(status);
      heading.current?.focus();
      await finish(status);
    });
  const remove = (assigned: ProjectDomainStatus) =>
    attempt(async () => {
      setRemoval(
        await change<ProjectDomainRemoval>(projectId, '/remove', { hostname: assigned.hostname }),
      );
      setDomain(null);
      setConfirming(false);
      heading.current?.focus();
    });

  const step = domain?.setup.step;
  const active = step === 'done';
  const waiting = step === 'https';
  const hostname = domain?.hostname;
  useEffect(() => {
    if (!waiting || !hostname) {
      return;
    }
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      const result = await checkProjectDomainOverHttps(hostname);
      if (left) {
        return;
      }
      let next: HttpsWait = { kind: 'certificate' };
      if (result) {
        try {
          const { setup } = await change<{ setup: ProjectDomainStatus['setup'] }>(
            projectId,
            '/continue',
            { hostname, ...result },
          );
          setDomain((current) => current && { ...current, setup });
          return;
        } catch (error) {
          const failed = errorResponseOf(error);
          if (left) {
            return;
          }
          if (failed.code === SESSION_EXPIRED || DOMAIN_CHANGED.has(failed.code)) {
            setFailure(failed);
            setWait({ kind: 'stopped' });
            return;
          }
          next = { kind: 'failed', reason: failed.message };
        }
      }
      if (!left) {
        setWait(next);
        timer = setTimeout(() => void check(), HTTPS_RETRY_MS);
      }
    };
    void check();
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [waiting, hostname, projectId]);

  const stepState = (name: 'access' | 'dns'): StepState => {
    if (active || waiting || (name === 'access' && step === 'dns')) {
      return 'done';
    }
    if (step !== name) {
      return 'waiting';
    }
    return busy ? 'running' : domain?.setup.error ? 'failed' : 'waiting';
  };
  const stopped = !active && !waiting && !busy;
  const checking = waiting && wait.kind !== 'stopped';

  return (
    <SectionStack id="domain" className="void-admin-project-domain">
      <h2 ref={heading} tabIndex={-1}>
        Project Domain
      </h2>
      {!domain && !plan && (
        <>
          <p>
            Serve this project and its subdomains on a separate domain. Browsers then treat it as a
            different site from your other projects.
          </p>
          <form className="void-admin-stack void-admin-domain-form" onSubmit={review}>
            <FormTextInput
              label="Domain"
              name="hostname"
              required
              maxLength={253}
              placeholder="example-previews.dev"
              description="The domain has to be active in the platform's Cloudflare account."
              autoComplete="off"
              width={320}
            />
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? 'Checking…' : 'Review'}
            </Button>
          </form>
        </>
      )}
      {plan && !domain && (
        <DomainPlan
          plan={plan}
          busy={busy}
          onConfirm={() => void assign(plan)}
          onCancel={() => {
            setPlan(null);
            heading.current?.focus();
          }}
        />
      )}
      {domain && (
        <>
          <div className="void-admin-domain-title">
            <ProjectUrlLink url={`https://${domain.hostname}`} />
            <StatusBadge
              label={
                active
                  ? 'active'
                  : checking
                    ? wait.kind === 'certificate'
                      ? 'waiting for the certificate'
                      : 'checking'
                    : domain.setup.error && !busy
                      ? 'setup failed'
                      : 'setting up'
              }
              variant={active ? 'success' : domain.setup.error && stopped ? 'error' : 'info'}
            />
          </div>
          <dl className="void-admin-domain-facts">
            <Fact icon={<Globe size={15} aria-hidden="true" />} label="Subdomains">
              <code>*.{domain.hostname}</code>
              {active && domain.subdomains && <StatusBadge label="enabled" variant="success" />}
              {!domain.subdomains && <StatusBadge label="disabled" variant="neutral" />}
            </Fact>
            {domain.oldSubdomains && domain.subdomains && (
              <SubdomainRedirect
                label={active ? 'Redirects' : 'Redirects once active'}
                oldSubdomains={domain.oldSubdomains}
                hostname={domain.hostname}
              />
            )}
            {domain.setup.activatedAt && (
              <Fact icon={<CalendarCheck size={15} aria-hidden="true" />} label="Active since">
                {formatDateTime(domain.setup.activatedAt, tz)}
              </Fact>
            )}
          </dl>
          {!domain.subdomains && (
            <Notice
              status="info"
              title="Subdomains are disabled"
              description={
                <p>
                  <EnableSubdomains />
                </p>
              }
            />
          )}
          {!active && (
            <ol className="void-admin-domain-steps" aria-live="polite">
              <Step state={stepState('access')}>Cloudflare Access and routing</Step>
              <Step state={stepState('dns')}>DNS records and Workers routes</Step>
              <Step
                state={!checking ? 'waiting' : wait.kind === 'certificate' ? 'issuing' : 'running'}
              >
                HTTPS check for <code>{domain.hostname}</code>
              </Step>
            </ol>
          )}
          {checking && wait.kind !== 'unchecked' && (
            <Notice
              status="info"
              title={
                wait.kind === 'certificate'
                  ? 'Cloudflare is still issuing the certificate'
                  : 'The HTTPS check hasn’t passed yet'
              }
              description={
                <SectionStack as="div" gap={3}>
                  <p>
                    {wait.kind === 'certificate'
                      ? 'This can take up to 24 hours for a new domain.'
                      : wait.reason}
                  </p>
                  <p>
                    {domain.setup.oldSubdomainsServed &&
                      'The old subdomains keep working until then. '}
                    Keep this page open or come back later. It checks again automatically while it
                    is open.
                  </p>
                </SectionStack>
              }
            />
          )}
        </>
      )}
      {failure && (
        <DomainErrorNotice
          failure={failure}
          change={confirming ? 'removal' : domain ? 'setup' : 'assignment'}
        />
      )}
      {domain && stopped && (
        <>
          {!failure && domain.setup.error && (
            <Notice status="error" title="Setup failed" description={domain.setup.error} />
          )}
          <div className="void-admin-team-actions">
            <Button variant="primary" onClick={() => void attempt(() => finish(domain))}>
              <Route size={15} aria-hidden="true" /> Continue
            </Button>
          </div>
        </>
      )}
      {domain && !confirming && !busy && (
        <div>
          <Button
            variant="quiet"
            tone="danger"
            onClick={() => {
              setFailure(null);
              setConfirming(true);
            }}
          >
            Remove domain
          </Button>
        </div>
      )}
      {domain && confirming && (
        <SectionStack as="div" className="void-admin-domain-panel" role="group">
          <h3 ref={focusHeading} tabIndex={-1}>
            Remove <code>{domain.hostname}</code> from this project?
          </h3>
          <ul>
            <li>
              The project will no longer be served on <code>{domain.hostname}</code> and{' '}
              <code>*.{domain.hostname}</code>.
            </li>
            {domain.oldSubdomains && domain.setup.oldSubdomainsServed && (
              <li>
                <code>{domain.oldSubdomains}</code> keeps working.
              </li>
            )}
            {domain.oldSubdomains && domain.setup.activatedAt && domain.subdomains && (
              <li>
                <code>{domain.oldSubdomains}</code> is no longer redirected. It returns 404 until
                the next deploy or rollback with <code>routing.subdomains</code>.
              </li>
            )}
            <li>
              Void deletes the DNS records and Workers routes that it created. The domain stays in
              your Cloudflare account.
            </li>
          </ul>
          <div className="void-admin-team-actions">
            <Button
              variant="primary"
              tone="danger"
              disabled={busy}
              onClick={() => void remove(domain)}
            >
              {busy ? 'Removing…' : 'Remove domain'}
            </Button>
            <Button
              variant="quiet"
              disabled={busy}
              onClick={() => {
                setConfirming(false);
                setFailure(null);
                heading.current?.focus();
              }}
            >
              Cancel
            </Button>
          </div>
        </SectionStack>
      )}
      {removal && !domain && <RemovalResult removal={removal} />}
    </SectionStack>
  );
}
