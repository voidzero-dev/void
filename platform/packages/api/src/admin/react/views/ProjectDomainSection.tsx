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
import type { ProjectDomainSetup } from '../../../schema.ts';
import { formatDateTime } from './format.ts';
import { FormTextInput } from './FormControls.tsx';
import { Notice } from './Notice.tsx';
import { ProjectUrlLink } from './ProjectUrlLink.tsx';
import { SectionStack } from './SectionStack.tsx';
import { StatusBadge } from './StatusBadge.tsx';

const TOKENS = 'https://dash.cloudflare.com/profile/api-tokens';
/** How often an open page repeats the HTTPS check. After each failed check, it waits twice as long. */
const HTTPS_RETRY_MS = 15_000;
const HTTPS_RETRY_MAX_MS = 5 * 60_000;
const SESSION_EXPIRED = 'session_expired';
const NO_RESPONSE = 'no_response';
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

const change = <T,>(projectId: string, action: string, body: object) =>
  requestDomain<T>(projectId, action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });

async function requestDomain<T>(projectId: string, action: string, init: RequestInit): Promise<T> {
  const response = await fetch(`/admin/projects/${projectId}/domain${action}`, {
    ...init,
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
    : { code: NO_RESPONSE, message: 'The platform did not respond. Try again.' };
}

type DomainRequestKind = 'review' | 'assignment' | 'setup' | 'removal';

function DomainErrorNotice({
  failure,
  request,
}: {
  failure: DomainErrorResponse;
  request: DomainRequestKind;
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
  const changes = request === 'assignment' || request === 'removal';
  return (
    <Notice
      status="error"
      role="alert"
      title={
        failure.code === NO_RESPONSE
          ? 'The platform did not respond'
          : conflicts
            ? 'The domain is already in use'
            : failure.code === 'zone_not_found'
              ? 'Domain not found'
              : permissions
                ? 'Missing permissions'
                : request !== 'assignment' && DOMAIN_CHANGED.has(failure.code)
                  ? 'The project’s domain has changed'
                  : request === 'setup'
                    ? 'Setup failed'
                    : request === 'removal'
                      ? 'The domain can’t be removed'
                      : 'The domain can’t be assigned'
      }
      description={
        <SectionStack as="div" gap={3} className="void-admin-domain-error">
          <p>
            {permissions && failure.code !== 'zone_not_found'
              ? "The platform's runtime token is missing these permissions for the domain. Add them to the token, then try again."
              : failure.code === NO_RESPONSE
                ? changes
                  ? 'The change may have been made. Try again.'
                  : 'Try again.'
                : failure.message}
            {failure.code === 'preview_changed' &&
              (request === 'assignment'
                ? ' Review it again.'
                : ' Reload the page and review it again.')}
            {failure.code === 'domain_not_found' && ' Reload the page.'}
            {(request === 'review' || request === 'assignment') &&
              (permissions ?? conflicts) &&
              ' Nothing changed.'}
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
          {plan.state.subdomains && <code>*.{plan.hostname}</code>}
        </Fact>
        {plan.oldSubdomains && plan.state.subdomains && (
          <SubdomainRedirect
            label="Redirects"
            oldSubdomains={plan.oldSubdomains}
            hostname={plan.hostname}
          />
        )}
        <Fact icon={<ShieldCheck size={15} aria-hidden="true" />} label="Access">
          {plan.state.protected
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
      {!plan.state.subdomains && (
        <p>
          Subdomains are disabled. <EnableSubdomains />
        </p>
      )}
      {plan.oldSubdomains && plan.state.subdomains && (
        <>
          <p>The old subdomains are redirected once the new domain works over HTTPS.</p>
          <p>
            If the app reads the subdomain from the hostname, first deploy a version that accepts
            both <code>{plan.oldSubdomains.slice(1)}</code> and <code>.{plan.hostname}</code>.
          </p>
        </>
      )}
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

type StepState = 'waiting' | 'running' | 'done' | 'failed' | 'issuing' | 'retrying';

const STEP_ICONS: Record<StepState, ReactNode> = {
  waiting: <CircleDashed size={18} aria-hidden="true" />,
  running: <LoaderCircle size={18} className="void-admin-domain-spin" aria-hidden="true" />,
  done: <CircleCheck size={18} aria-hidden="true" />,
  failed: <CircleAlert size={18} aria-hidden="true" />,
  issuing: <Clock size={18} aria-hidden="true" />,
  retrying: <Clock size={18} aria-hidden="true" />,
};
const STEP_LABELS: Record<StepState, string> = {
  waiting: 'not started',
  running: 'running',
  done: 'done',
  failed: 'failed',
  issuing: 'waiting for Cloudflare',
  retrying: 'waiting for the next check',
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
 * platform returned for the response, over because the setup is back at an earlier step, or stopped
 * until the page is loaded again.
 */
type HttpsWait = Readonly<
  | { kind: 'unchecked' }
  | { kind: 'certificate' }
  | { kind: 'failed'; reason: string }
  | { kind: 'restarted' }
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
  domain,
  onDomainChange: setDomain,
  tz,
}: {
  projectId: string;
  domain: ProjectDomainStatus | null;
  /** The page also shows the domain in the project's details and before a deletion. */
  onDomainChange: (domain: ProjectDomainStatus | null) => void;
  tz: string | undefined;
}) {
  const [plan, setPlan] = useState<ProjectDomainPlan | null>(null);
  const [failure, setFailure] = useState<{
    response: DomainErrorResponse;
    request: DomainRequestKind;
  } | null>(null);
  const [removal, setRemoval] = useState<ProjectDomainRemoval | null>(null);
  /** The domain as the open confirmation shows it. The HTTPS check can change `domain` meanwhile. */
  const [confirming, setConfirming] = useState<ProjectDomainStatus | null>(null);
  const [running, setRunning] = useState<DomainRequestKind | null>(null);
  const busy = running !== null;
  const [wait, setWait] = useState<HttpsWait>({ kind: 'unchecked' });
  /** Gets the focus when the button that had it is gone. */
  const heading = useRef<HTMLHeadingElement>(null);
  /** The page stays where it is, so nothing else moves under the pointer. */
  const focusSection = () => heading.current?.focus({ preventScroll: true });

  /**
   * Run one request, and show its error in this section. An earlier error stays until the request
   * ends, so that the button that sent the request doesn't move.
   */
  const attempt = async (
    first: DomainRequestKind,
    work: (goOnWith: (next: DomainRequestKind) => void) => Promise<void>,
  ) => {
    let request = first;
    setRunning(first);
    try {
      await work((next) => {
        request = next;
      });
      setFailure(null);
    } catch (error) {
      setFailure({ response: errorResponseOf(error), request });
    } finally {
      setRunning(null);
    }
  };

  /** Access and routing, then DNS. The effect below does the last step. */
  const finish = async (assigned: ProjectDomainStatus) => {
    let status = assigned;
    while (status.setup.step === 'access' || status.setup.step === 'dns') {
      try {
        status = await change<ProjectDomainStatus>(projectId, '/continue', {
          hostname: status.hostname,
          assignment: status.state.assignment,
          revision: status.setup.revision,
        });
      } catch (error) {
        const { code, message } = errorResponseOf(error);
        if (code !== SESSION_EXPIRED) {
          setDomain({ ...status, setup: { ...status.setup, error: message } });
        }
        throw error;
      }
      setDomain(status);
      setFailure(null);
      setWait({ kind: 'unchecked' });
    }
  };

  const showDomain = (status: ProjectDomainStatus) => {
    setPlan(null);
    setFailure(null);
    setWait({ kind: 'unchecked' });
    setDomain(status);
    focusSection();
  };
  /**
   * Show the plan for `hostname`. If the project already has the domain, for example from another
   * tab, show how far its setup is instead, and return true.
   */
  const showPlan = async (hostname: string): Promise<boolean> => {
    const current = await change<ProjectDomainPlan>(projectId, '/plan', { hostname });
    const assigned =
      current.state.assignment &&
      (await requestDomain<ProjectDomainStatus | null>(projectId, '', {
        headers: { Accept: 'application/json' },
      }));
    if (assigned) {
      showDomain(assigned);
      return true;
    }
    setPlan(current);
    return false;
  };

  const review = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const hostname = String(new FormData(event.currentTarget).get('hostname') ?? '')
      .trim()
      .toLowerCase();
    setRemoval(null);
    void attempt('review', async () => {
      await showPlan(hostname);
    });
  };
  const assign = (planned: ProjectDomainPlan) =>
    attempt('assignment', async (goOnWith) => {
      const { hostname } = planned;
      let added: ProjectDomainPlan & Readonly<{ setup: ProjectDomainSetup }>;
      try {
        added = await change(projectId, '', { hostname, expected: planned.state });
      } catch (error) {
        if (errorResponseOf(error).code !== 'preview_changed') {
          throw error;
        }
        // The project can already have the domain from a request whose response was lost.
        const assigned = await showPlan(hostname).catch((planError: unknown) => {
          setPlan(null);
          throw planError;
        });
        if (assigned) {
          return;
        }
        // The current plan is shown with the error, so it can be reviewed again.
        throw error;
      }
      const status: ProjectDomainStatus = {
        hostname: added.hostname,
        oldSubdomains: added.oldSubdomains,
        state: added.state,
        setup: added.setup,
      };
      showDomain(status);
      goOnWith('setup');
      await finish(status);
    });
  const remove = (assigned: ProjectDomainStatus) =>
    attempt('removal', async () => {
      setRemoval(
        await change<ProjectDomainRemoval>(projectId, '/remove', {
          hostname: assigned.hostname,
          expected: assigned.state,
        }),
      );
      setDomain(null);
      setConfirming(null);
      focusSection();
    });

  const step = domain?.setup.step;
  const active = step === 'done';
  const waiting = step === 'https';
  const hostname = domain?.hostname;
  const assignment = domain?.state.assignment;
  const revision = domain?.setup.revision;
  const paused = wait.kind === 'stopped';
  useEffect(() => {
    if (!waiting || !hostname || paused) {
      return;
    }
    let left = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      const responses = await checkProjectDomainOverHttps(hostname);
      if (left) {
        return;
      }
      let next: HttpsWait;
      try {
        // Without responses, this only reads the current status. The setup can have started again or
        // completed meanwhile, for example in another tab.
        const status = await change<ProjectDomainStatus>(projectId, '/continue', {
          hostname,
          assignment,
          revision,
          responses: responses ?? undefined,
        });
        // The domain that the page shows now can be another assignment.
        if (left) {
          return;
        }
        setDomain(status);
        const { setup } = status;
        if (setup.step === 'https') {
          // Another revision starts its own check right away.
          next = { kind: setup.revision === revision ? 'certificate' : 'unchecked' };
        } else {
          next = { kind: setup.step === 'done' ? 'unchecked' : 'restarted' };
        }
      } catch (error) {
        if (left) {
          return;
        }
        const failed = errorResponseOf(error);
        if (failed.code === SESSION_EXPIRED || DOMAIN_CHANGED.has(failed.code)) {
          setFailure({ response: failed, request: 'setup' });
          setWait({ kind: 'stopped' });
          return;
        }
        next = responses ? { kind: 'failed', reason: failed.message } : { kind: 'certificate' };
      }
      setWait(next);
      // This only runs while the domain still waits for the check: the effect ends with that step.
      // Without a certificate, the platform only reads the status, so this doesn't wait longer.
      failures = next.kind === 'failed' ? failures + 1 : 0;
      timer = setTimeout(
        () => void check(),
        Math.min(HTTPS_RETRY_MS * 2 ** Math.max(failures - 1, 0), HTTPS_RETRY_MAX_MS),
      );
    };
    void check();
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [waiting, hostname, assignment, revision, projectId, paused, setDomain]);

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
  const canContinue = !active && !waiting && running !== 'assignment';
  const checking = waiting && !paused;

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
            focusSection();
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
              {domain.setup.activatedAt && domain.state.subdomains && (
                <StatusBadge label="enabled" variant="success" />
              )}
              {!domain.state.subdomains && <StatusBadge label="disabled" variant="neutral" />}
            </Fact>
            {domain.oldSubdomains && domain.state.subdomains && (
              <SubdomainRedirect
                label={domain.setup.activatedAt ? 'Redirects' : 'Redirects once active'}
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
          {!domain.state.subdomains && (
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
                state={
                  !checking
                    ? 'waiting'
                    : wait.kind === 'certificate'
                      ? 'issuing'
                      : wait.kind === 'failed'
                        ? 'retrying'
                        : 'running'
                }
              >
                HTTPS check for <code>{domain.hostname}</code>
              </Step>
            </ol>
          )}
          {checking && (wait.kind === 'certificate' || wait.kind === 'failed') && (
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
                    {domain.state.oldSubdomainsServed &&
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
      {failure && failure.request !== 'removal' && (
        <DomainErrorNotice failure={failure.response} request={failure.request} />
      )}
      {domain && canContinue && (
        <>
          {failure?.request !== 'setup' && domain.setup.error && (
            <Notice status="error" title="Setup failed" description={domain.setup.error} />
          )}
          {wait.kind === 'restarted' && !failure && !domain.setup.error && (
            <Notice
              status="info"
              title="The setup started again"
              description="This domain was assigned again, for example in another tab."
            />
          )}
          <div className="void-admin-team-actions">
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void attempt('setup', () => finish(domain))}
            >
              <Route size={15} aria-hidden="true" /> Continue
            </Button>
          </div>
        </>
      )}
      {domain && !confirming && (
        <div>
          <Button
            variant="quiet"
            tone="danger"
            disabled={busy}
            onClick={() => setConfirming(domain)}
          >
            Remove domain
          </Button>
        </div>
      )}
      {domain && confirming && (
        <SectionStack as="div" className="void-admin-domain-panel" role="group">
          <h3 ref={focusHeading} tabIndex={-1}>
            Remove <code>{confirming.hostname}</code> from this project?
          </h3>
          <ul>
            <li>
              The project will no longer be served on <code>{confirming.hostname}</code> and{' '}
              <code>*.{confirming.hostname}</code>.
            </li>
            {confirming.oldSubdomains && confirming.state.oldSubdomainsServed && (
              <li>
                <code>{confirming.oldSubdomains}</code> keeps working.
              </li>
            )}
            {confirming.oldSubdomains &&
              confirming.state.subdomains &&
              !confirming.state.oldSubdomainsServed && (
                <li>
                  <code>{confirming.oldSubdomains}</code>{' '}
                  {confirming.setup.activatedAt ? 'is no longer redirected. It returns' : 'returns'}{' '}
                  404 until the next deploy or rollback with <code>routing.subdomains</code>.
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
              onClick={() => void remove(confirming)}
            >
              {running === 'removal' ? 'Removing…' : 'Remove domain'}
            </Button>
            <Button
              variant="quiet"
              disabled={busy}
              onClick={() => {
                setConfirming(null);
                setFailure(null);
                // An expired session stops the HTTPS check. Try it again.
                setWait((current) =>
                  current.kind === 'stopped' ? { kind: 'unchecked' } : current,
                );
                focusSection();
              }}
            >
              Cancel
            </Button>
          </div>
          {failure?.request === 'removal' && (
            <DomainErrorNotice failure={failure.response} request="removal" />
          )}
        </SectionStack>
      )}
      {removal && !domain && <RemovalResult removal={removal} />}
    </SectionStack>
  );
}
