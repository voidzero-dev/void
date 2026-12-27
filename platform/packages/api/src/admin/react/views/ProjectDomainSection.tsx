/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import {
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
import { FormTextInput } from './FormControls.tsx';
import { Notice } from './Notice.tsx';
import { ProjectUrlLink } from './ProjectUrlLink.tsx';
import { SectionStack } from './SectionStack.tsx';
import { StatusBadge } from './StatusBadge.tsx';

const TOKENS = 'https://dash.cloudflare.com/profile/api-tokens';
/** How often an open page asks again while Cloudflare issues the certificate. */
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

/**
 * Whether the domain and one of its names answer over HTTPS. Only the browser can tell: a refused
 * sign-in or a 404 is an answer too, and without a certificate there is none.
 */
async function answersOverHttps(hostname: string): Promise<boolean> {
  const name = Math.random().toString(36).slice(2, 10);
  try {
    await Promise.all(
      [hostname, `x${name}.${hostname}`].map((host) =>
        fetch(`https://${host}/`, { mode: 'no-cors', credentials: 'omit', cache: 'no-store' }),
      ),
    );
    return true;
  } catch {
    return false;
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
        Give {plan.hostname} to {plan.project.slug}
      </h3>
      <dl className="void-admin-domain-facts">
        <Fact icon={<Globe size={15} aria-hidden="true" />} label="Answers">
          <code>{plan.hostname}</code>
          <code>*.{plan.hostname}</code>
        </Fact>
        {plan.forwards && (
          <Fact icon={<CornerDownRight size={15} aria-hidden="true" />} label="Forwards">
            <code>{plan.forwards}</code>
          </Fact>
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
      <ul>
        <li>
          {plan.names
            ? 'The names open right away.'
            : 'The names open with the next deploy that has routing.subdomains.'}
        </li>
        {plan.forwards && (
          <li>
            The app no longer answers on <code>{plan.forwards}</code>. Those addresses forward to
            the same name here until you delete their certificate.
          </li>
        )}
        {plan.forwards && plan.names && (
          <li>
            They forward at once, so first check in Cloudflare that the certificate of{' '}
            <code>{plan.hostname}</code> is active.
          </li>
        )}
      </ul>
      <div className="void-admin-team-actions">
        <Button variant="primary" onClick={onConfirm}>
          Give this domain to {plan.project.slug}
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

/** Unknown until this page's first check answered. */
type HttpsState = 'unknown' | 'answers' | 'issuing';

function RemovalResult({ removal }: { removal: ProjectDomainRemoval }) {
  return (
    <Notice
      status={removal.unfinished.length > 0 ? 'warning' : 'success'}
      title={`${removal.hostname} was taken away`}
      description={
        <SectionStack as="div" gap={3}>
          {removal.unfinished.length > 0 ? (
            <p>It is closed. Void tries the rest again by itself: {removal.unfinished.join(' ')}</p>
          ) : (
            <p>The domain stays in your Cloudflare account.</p>
          )}
          {removal.forwards && (
            <p>
              The names below the platform address answer 404 until a deploy asks for them. Delete
              the certificate for <code>{removal.forwards}</code> if you won&apos;t use them again.
              Otherwise a later owner of this project&apos;s name could turn them on.
            </p>
          )}
        </SectionStack>
      }
    />
  );
}

export function ProjectDomainSection({
  projectId,
  slug,
  domain: initialDomain,
}: {
  projectId: string;
  slug: string;
  domain: ProjectDomainStatus | null;
}) {
  const [domain, setDomain] = useState(initialDomain);
  const [plan, setPlan] = useState<ProjectDomainPlan | null>(null);
  const [refusal, setRefusal] = useState<DomainRefusal | null>(null);
  const [removal, setRemoval] = useState<ProjectDomainRemoval | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [https, setHttps] = useState<HttpsState>('unknown');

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

  const finish = async (status: ProjectDomainStatus) => {
    let { setup } = status;
    while (setup.step !== 'done') {
      try {
        ({ setup } = await change<{ setup: ProjectDomainStatus['setup'] }>(projectId, '/continue'));
      } catch (error) {
        const failed = refusalOf(error);
        setDomain({ ...status, setup: { step: setup.step, error: failed.message } });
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
        setup: { step: 'access', error: null },
      };
      setPlan(null);
      setDomain(status);
      await finish(status);
    });
  const take = () =>
    attempt(async () => {
      setRemoval(await change<ProjectDomainRemoval>(projectId, '/remove'));
      setDomain(null);
      setConfirming(false);
      setHttps('unknown');
    });

  const ready = domain?.setup.step === 'done';
  const hostname = domain?.hostname;
  const answers = https === 'answers';
  useEffect(() => {
    if (!ready || !hostname || answers) {
      return;
    }
    let left = false;
    const check = async () => {
      const answered = await answersOverHttps(hostname);
      if (!left) {
        setHttps(answered ? 'answers' : 'issuing');
      }
    };
    void check();
    const interval = setInterval(() => void check(), HTTPS_RETRY_MS);
    return () => {
      left = true;
      clearInterval(interval);
    };
  }, [ready, hostname, answers]);

  const stepState = (step: 'access' | 'dns'): StepState => {
    const current = domain?.setup.step;
    if (current === 'done' || (step === 'access' && current === 'dns')) {
      return 'done';
    }
    if (current !== step) {
      return 'waiting';
    }
    return busy ? 'running' : domain?.setup.error ? 'failed' : 'waiting';
  };

  return (
    <SectionStack id="domain" className="void-admin-project-domain">
      <h2>Domain of Its Own</h2>
      {!domain && !plan && (
        <>
          <p>
            Give {slug} a whole domain from the platform&apos;s Cloudflare account. The domain and
            every name one level below it belong to this project until you take them away. For a
            browser, they are a separate site from your other apps.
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
                ready
                  ? answers
                    ? 'active'
                    : https === 'issuing'
                      ? 'waiting for the certificate'
                      : 'checking'
                  : domain.setup.error && !busy
                    ? 'needs attention'
                    : 'setting up'
              }
              variant={
                ready && answers ? 'success' : domain.setup.error && !busy ? 'error' : 'info'
              }
            />
          </div>
          <dl className="void-admin-domain-facts">
            <Fact icon={<Globe size={15} aria-hidden="true" />} label="Names">
              <code>*.{domain.hostname}</code>
              {!domain.names
                ? 'open with the next deploy that has routing.subdomains'
                : ready && answers
                  ? 'open'
                  : 'open once HTTPS answers'}
            </Fact>
            {domain.forwards && (
              <Fact icon={<CornerDownRight size={15} aria-hidden="true" />} label="Forwards">
                <code>{domain.forwards}</code>
              </Fact>
            )}
          </dl>
          {!(ready && answers) && (
            <ol className="void-admin-domain-steps" aria-live="polite">
              <Step state={stepState('access')}>Access and routing</Step>
              <Step state={stepState('dns')}>DNS and routes</Step>
              <Step
                state={
                  !ready
                    ? 'waiting'
                    : answers
                      ? 'done'
                      : https === 'issuing'
                        ? 'issuing'
                        : 'running'
                }
              >
                HTTPS answers at {domain.hostname}
              </Step>
            </ol>
          )}
          {ready && https === 'issuing' && (
            <Notice
              status="info"
              title="Cloudflare is still issuing the certificate"
              description={
                <p>
                  This takes up to 24 hours for a new domain. You can leave this page. It checks
                  again while it is open.
                  {domain.names &&
                    domain.forwards &&
                    ' The old names forward here already, so they open once this is done.'}
                </p>
              }
            />
          )}
        </>
      )}
      {refusal && <Refusal refusal={refusal} started={domain !== null} />}
      {domain && !ready && !busy && (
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
            Take the domain away
          </Button>
        </div>
      )}
      {domain && confirming && (
        <SectionStack as="div" className="void-admin-domain-panel" role="group">
          <h3>
            Take {domain.hostname} away from {slug}?
          </h3>
          <ul>
            <li>
              <code>{domain.hostname}</code> and every name below it stop answering.
            </li>
            {domain.forwards && (
              <li>
                <code>{domain.forwards}</code> stops forwarding. Those addresses answer 404 until a
                deploy asks for them.
              </li>
            )}
            <li>
              Void deletes its two DNS records and two routes. The domain stays in your account.
            </li>
          </ul>
          <div className="void-admin-team-actions">
            <Button variant="primary" tone="danger" disabled={busy} onClick={() => void take()}>
              {busy ? 'Closing…' : 'Take it away'}
            </Button>
            <Button variant="quiet" disabled={busy} onClick={() => setConfirming(false)}>
              Keep it
            </Button>
          </div>
        </SectionStack>
      )}
      {removal && !domain && <RemovalResult removal={removal} />}
    </SectionStack>
  );
}
