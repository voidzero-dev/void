/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { PROJECT_DOMAIN_CHECK_PATH } from '@void/platform';
import type { ProjectDomainAnswer } from '@void/platform';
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
import { useEffect, useState } from 'react';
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
/** How often an open page asks the domain again until it answers. */
const HTTPS_RETRY_MS = 15_000;

type DomainRefusal = Readonly<{
  code: string;
  message: string;
  details?: {
    permissions?: ReadonlyArray<string>;
    conflicts?: ReadonlyArray<{ type: string; name: string; target: string }>;
  };
}>;

class DomainRequestError extends Error {
  constructor(readonly refusal: DomainRefusal) {
    super(refusal.message);
  }
}

async function change<T>(projectId: string, action: string, body: object = {}): Promise<T> {
  const response = await fetch(`/admin/projects/${projectId}/domain${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const answer = await response.json<{
    result?: T;
    error?: string;
    message?: string;
    details?: DomainRefusal['details'];
  }>();
  if (!response.ok || answer.result === undefined) {
    throw new DomainRequestError({
      code: answer.error ?? 'request_failed',
      message: answer.message ?? 'The request failed. Try again.',
      details: answer.details,
    });
  }
  return answer.result;
}

function refusalOf(error: unknown): DomainRefusal {
  return error instanceof DomainRequestError
    ? error.refusal
    : { code: 'request_failed', message: 'The platform did not answer. Try again.' };
}

/** What the domain said over HTTPS: the platform's own answer, or one that this page can't read. */
type HttpsAnswer = Readonly<{ answer: ProjectDomainAnswer } | { reached: true }>;

/**
 * Ask the domain and one of its names over HTTPS, and return null when either doesn't answer. Only a
 * browser can tell whether it accepts the certificate. The platform decides whether the answer is
 * its own.
 */
async function askOverHttps(hostname: string): Promise<HttpsAnswer | null> {
  const name = `x${Math.random().toString(36).slice(2, 10)}.${hostname}`;
  const ask = (mode: RequestMode) =>
    Promise.all(
      [hostname, name].map((host) =>
        fetch(`https://${host}${PROJECT_DOMAIN_CHECK_PATH}`, {
          mode,
          credentials: 'omit',
          cache: 'no-store',
        }),
      ),
    );
  try {
    const [domain, subdomain] = await Promise.all(
      (await ask('cors')).map((response) => response.json<ProjectDomainAnswer>()),
    );
    return domain.installationId === subdomain.installationId
      ? { answer: subdomain }
      : { reached: true };
  } catch {
    // A sign-in or another server doesn't let this page read its answer. Did anything answer?
    return ask('no-cors').then(
      () => ({ reached: true }) as const,
      () => null,
    );
  }
}

/** `started`: the project has the domain already, so an earlier step did change something. */
function Refusal({ refusal, started }: { refusal: DomainRefusal; started: boolean }) {
  const { permissions, conflicts } = refusal.details ?? {};
  return (
    <Notice
      status="error"
      role="alert"
      title={
        conflicts
          ? 'The domain has something on it'
          : permissions
            ? 'The platform is missing a permission'
            : started
              ? "This step didn't finish"
              : 'Nothing changed'
      }
      description={
        <SectionStack as="div" gap={3} className="void-admin-domain-refusal">
          <p>
            {refusal.message}
            {!started && (permissions ?? conflicts) && ' Nothing changed.'}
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
                . Its value stays the same.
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

/** The old addresses, and where each of them leads. */
function OldAddresses({
  label,
  forwards,
  hostname,
}: {
  label: string;
  forwards: string;
  hostname: string;
}) {
  return (
    <Fact icon={<CornerDownRight size={15} aria-hidden="true" />} label={label}>
      <span>
        <code>{forwards}</code> → the same name on <code>{hostname}</code>
      </span>
    </Fact>
  );
}

function SubdomainsNeedSetting() {
  return (
    <>
      Subdomains need <code>routing.subdomains</code> in the app&apos;s config. They open with the
      next deploy that has it.
    </>
  );
}

function DomainPlan({
  plan,
  onConfirm,
  onCancel,
}: {
  plan: ProjectDomainPlan;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <SectionStack as="div" className="void-admin-domain-panel">
      <h3>
        Give <code>{plan.hostname}</code> to <code>{plan.project.slug}</code>
      </h3>
      <dl className="void-admin-domain-facts">
        <Fact icon={<Globe size={15} aria-hidden="true" />} label="Answers">
          <code>{plan.hostname}</code>
          <code>*.{plan.hostname}</code>
        </Fact>
        {plan.forwards && plan.names && (
          <OldAddresses label="Forwards" forwards={plan.forwards} hostname={plan.hostname} />
        )}
        <Fact icon={<ShieldCheck size={15} aria-hidden="true" />} label="Access">
          {plan.project.protected ? 'sign-in, like the project' : 'public, like the project'}
        </Fact>
        <Fact icon={<Waypoints size={15} aria-hidden="true" />} label="Creates in Cloudflare">
          {plan.creates.length === 0
            ? 'Nothing, everything is there'
            : plan.creates.map(({ kind, name }) => (
                <span key={`${kind} ${name}`} className="void-admin-domain-create">
                  {kind === 'route' ? 'Route' : 'DNS'} <code>{name}</code>
                </span>
              ))}
        </Fact>
      </dl>
      <p>
        {plan.names ? (
          <>Old addresses start forwarding when the new domain&apos;s certificate is ready.</>
        ) : (
          <SubdomainsNeedSetting />
        )}
      </p>
      <div className="void-admin-team-actions">
        <Button variant="primary" onClick={onConfirm}>
          Give to this project
        </Button>
        <Button variant="quiet" onClick={onCancel}>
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
 * Why the last step waits, as this page last saw it: not checked yet, no certificate, or what the
 * platform said about the answer.
 */
type HttpsWait = Readonly<
  { kind: 'unchecked' } | { kind: 'certificate' } | { kind: 'refused'; why: string }
>;

function RemovalResult({ removal }: { removal: ProjectDomainRemoval }) {
  return (
    <Notice
      status={removal.unfinished.length > 0 ? 'warning' : 'success'}
      title={`${removal.hostname} was removed`}
      description={
        <SectionStack as="div" gap={3}>
          {removal.unfinished.length > 0 ? (
            <p>It is closed. Void tries the rest again by itself: {removal.unfinished.join(' ')}</p>
          ) : (
            <p>The domain stays in your Cloudflare account.</p>
          )}
          {removal.forwards &&
            (removal.oldNamesStay ? (
              <p>
                <code>{removal.forwards}</code> answers as before.
              </p>
            ) : (
              <p>
                <code>{removal.forwards}</code> answers 404 until a deploy with{' '}
                <code>routing.subdomains</code>. Delete its certificate if you won&apos;t use those
                addresses again. Otherwise a later owner of this project&apos;s name could open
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
  const [refusal, setRefusal] = useState<DomainRefusal | null>(null);
  const [removal, setRemoval] = useState<ProjectDomainRemoval | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState<HttpsWait>({ kind: 'unchecked' });

  /** Run one request, and show a refusal where the person looks. */
  const attempt = async (work: () => Promise<void>) => {
    setBusy(true);
    setRefusal(null);
    try {
      await work();
    } catch (error) {
      setRefusal(refusalOf(error));
    } finally {
      setBusy(false);
    }
  };

  /** Access and routing, then DNS. The effect below does the last step. */
  const finish = async (status: ProjectDomainStatus) => {
    let { setup } = status;
    while (setup.step === 'access' || setup.step === 'dns') {
      try {
        ({ setup } = await change<{ setup: ProjectDomainStatus['setup'] }>(projectId, '/continue'));
      } catch (error) {
        const failed = refusalOf(error);
        setDomain({ ...status, setup: { ...setup, error: failed.message } });
        throw error;
      }
      setDomain({ ...status, setup });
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
  const give = (planned: ProjectDomainPlan) =>
    attempt(async () => {
      const added = await change<ProjectDomainPlan>(projectId, '', { hostname: planned.hostname });
      const status: ProjectDomainStatus = {
        hostname: added.hostname,
        forwards: added.forwards,
        names: added.names,
        setup: {
          step: 'access',
          error: null,
          oldNames: added.names && added.forwards ? 'answer' : 'closed',
          answeredAt: null,
        },
      };
      setPlan(null);
      setWait({ kind: 'unchecked' });
      setDomain(status);
      await finish(status);
    });
  const remove = () =>
    attempt(async () => {
      setRemoval(await change<ProjectDomainRemoval>(projectId, '/remove'));
      setDomain(null);
      setConfirming(false);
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
      const answer = await askOverHttps(hostname);
      if (left) {
        return;
      }
      let next: HttpsWait = { kind: 'certificate' };
      if (answer) {
        try {
          const { setup } = await change<{ setup: ProjectDomainStatus['setup'] }>(
            projectId,
            '/continue',
            answer,
          );
          setDomain((current) => current && { ...current, setup });
          return;
        } catch (error) {
          next = { kind: 'refused', why: refusalOf(error).message };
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

  return (
    <SectionStack id="domain" className="void-admin-project-domain">
      <h2>Project Domain</h2>
      {!domain && !plan && (
        <>
          <p>
            Give this project a whole domain from the platform&apos;s Cloudflare account. The domain
            and every subdomain one level below it belong to the project until you remove them. For
            a browser, they are a separate site from your other apps.
          </p>
          <form className="void-admin-stack void-admin-domain-form" onSubmit={review}>
            <FormTextInput
              label="Domain"
              name="hostname"
              required
              maxLength={253}
              placeholder="example-previews.dev"
              description="Add it to the account first and wait until it is active."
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
        <DomainPlan plan={plan} onConfirm={() => void give(plan)} onCancel={() => setPlan(null)} />
      )}
      {domain && (
        <>
          <div className="void-admin-domain-title">
            <ProjectUrlLink url={`https://${domain.hostname}`} />
            <StatusBadge
              label={
                active
                  ? 'active'
                  : waiting
                    ? wait.kind === 'certificate'
                      ? 'waiting for the certificate'
                      : 'checking'
                    : domain.setup.error && !busy
                      ? 'needs attention'
                      : 'setting up'
              }
              variant={active ? 'success' : domain.setup.error && stopped ? 'error' : 'info'}
            />
          </div>
          <dl className="void-admin-domain-facts">
            <Fact icon={<Globe size={15} aria-hidden="true" />} label="Subdomains">
              <code>*.{domain.hostname}</code>
              {active && domain.names && <StatusBadge label="open" variant="success" />}
              {!domain.names && <StatusBadge label="closed" variant="neutral" />}
            </Fact>
            {domain.forwards && domain.names && (
              <OldAddresses
                label={active ? 'Forwards' : 'Will forward'}
                forwards={domain.forwards}
                hostname={domain.hostname}
              />
            )}
            {domain.setup.answeredAt && (
              <Fact icon={<CalendarCheck size={15} aria-hidden="true" />} label="Active since">
                {formatDateTime(domain.setup.answeredAt, tz)}
              </Fact>
            )}
          </dl>
          {!domain.names && (
            <Notice
              status="info"
              title="Subdomains are closed"
              description={
                <p>
                  <SubdomainsNeedSetting />
                </p>
              }
            />
          )}
          {!active && (
            <ol className="void-admin-domain-steps" aria-live="polite">
              <Step state={stepState('access')}>Access and routing</Step>
              <Step state={stepState('dns')}>DNS and routes</Step>
              <Step
                state={!waiting ? 'waiting' : wait.kind === 'certificate' ? 'issuing' : 'running'}
              >
                HTTPS answers at <code>{domain.hostname}</code>
              </Step>
            </ol>
          )}
          {waiting && wait.kind !== 'unchecked' && (
            <Notice
              status="info"
              title={
                wait.kind === 'certificate'
                  ? 'Cloudflare is still issuing the certificate'
                  : 'The domain answers, but it isn’t ready yet'
              }
              description={
                <SectionStack as="div" gap={3}>
                  <p>
                    {wait.kind === 'certificate'
                      ? 'This takes up to 24 hours for a new domain.'
                      : wait.why}
                  </p>
                  <p>
                    {domain.setup.oldNames === 'answer' &&
                      'Old addresses keep working until the certificate is ready. '}
                    Come back to this page to finish. While it is open, it checks again by itself.
                  </p>
                </SectionStack>
              }
            />
          )}
        </>
      )}
      {refusal && <Refusal refusal={refusal} started={domain !== null} />}
      {domain && stopped && (
        <>
          {!refusal && domain.setup.error && (
            <Notice
              status="error"
              title="This step didn't finish"
              description={domain.setup.error}
            />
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
          <Button variant="quiet" tone="danger" onClick={() => setConfirming(true)}>
            Remove domain
          </Button>
        </div>
      )}
      {domain && confirming && (
        <SectionStack as="div" className="void-admin-domain-panel" role="group">
          <h3>
            Remove <code>{domain.hostname}</code> from this project?
          </h3>
          <ul>
            <li>
              <code>{domain.hostname}</code> and every subdomain stop answering.
            </li>
            {domain.forwards && domain.setup.oldNames === 'answer' && (
              <li>
                <code>{domain.forwards}</code> goes on answering as before.
              </li>
            )}
            {domain.forwards && domain.setup.oldNames === 'forward' && domain.names && (
              <li>
                <code>{domain.forwards}</code> stops forwarding. Those addresses answer 404 until a
                deploy with <code>routing.subdomains</code>. That deploy checks their certificate.
              </li>
            )}
            <li>
              Void deletes its two DNS records and two routes. The domain stays in your account.
            </li>
          </ul>
          <div className="void-admin-team-actions">
            <Button variant="primary" tone="danger" disabled={busy} onClick={() => void remove()}>
              {busy ? 'Removing…' : 'Remove domain'}
            </Button>
            <Button variant="quiet" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </SectionStack>
      )}
      {removal && !domain && <RemovalResult removal={removal} />}
    </SectionStack>
  );
}
