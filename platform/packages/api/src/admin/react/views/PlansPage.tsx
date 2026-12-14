/** @jsxImportSource react */

import { Button } from '@astryxdesign/core/Button';
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from '@astryxdesign/core/Table';
import { useToast } from '@astryxdesign/core/Toast';
import {
  PLAN_EDITABLE_LIMIT_KEYS,
  PLAN_LIMIT_FIELDS,
  PLAN_LIMIT_GROUPS,
  PLAN_LIMITS,
} from '@void/platform/plans';
import type { EditablePlanLimit, PlatformPlanDefinition } from '@void/platform/plans';
import { formatPlanSecurityCap, planSecurityCap } from '@void/platform/security-policy';
import type { SecurityPlanCap } from '@void/platform/security-policy';
import { Link } from '@void/react';
import { useEffect, useState } from 'react';
import { useRequest, useView } from 'react-fate';
import type { AiLoggingMode, PlanAiLoggingSettings } from '../../../ai-logging-policy.ts';
import { PlansView, plansRequest, pageMode } from '../../fate/views.ts';
import type { AdminPlanPreview, AdminPlanProgress } from '../../plans.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { FormCheckbox, FormNumberInput, FormSelector, FormTextInput } from './FormControls.tsx';
import { Layout } from './Layout.tsx';
import { PageStack } from './PageStack.tsx';
import { SectionStack } from './SectionStack.tsx';

const HOME = '/admin/config/plans';
/** The admin sections of these limits, leaving out empty ones. */
function limitGroups(keys: ReadonlyArray<EditablePlanLimit>) {
  return PLAN_LIMIT_GROUPS.map((title) => ({
    title,
    keys: keys.filter((key) => PLAN_LIMIT_FIELDS[key].group === title),
  })).filter((group) => group.keys.length > 0);
}
function limit(value: number, key?: EditablePlanLimit) {
  return value === 0
    ? key === 'buildTimeoutMinutes'
      ? '60 minutes (platform maximum)'
      : 'Unlimited'
    : value.toLocaleString('en-US');
}
const aiLoggingLabels: Record<AiLoggingMode, string> = {
  inherit: 'Inherit (AI Gateway setting)',
  off: 'Off',
  metadata: 'Metadata only',
  full: 'Full (prompts and responses)',
};
function aiLoggingMode(modes: PlanAiLoggingSettings['modes'], planId: string): AiLoggingMode {
  return Object.hasOwn(modes, planId) ? modes[planId] : 'inherit';
}
/** The form value of a cap: `inherit`, `none` or cents, compared on submit (`securityCapInitial`). */
function securityCapFormValue(cap: SecurityPlanCap): string {
  return typeof cap === 'number' ? String(cap) : cap;
}
function securityCapLabel(cap: SecurityPlanCap): string {
  return cap === 'inherit'
    ? 'Policy default'
    : cap === 'none'
      ? 'No cap'
      : formatPlanSecurityCap(cap);
}
function usePlans(path: string) {
  const { plans: ref } = useRequest(plansRequest(path), { mode: pageMode.catalog });
  const data = useView(PlansView, ref);
  if (!data) {
    throw new Error('Plans are unavailable.');
  }
  return data;
}

function usePlanConfirmation(path: string) {
  const toast = useToast();
  useEffect(() => {
    const url = new URL(window.location.href);
    interface PlanNotices {
      [notice: string]: string | undefined;
    }
    const messages: PlanNotices = {
      'plan-saved': 'Plan saved.',
      'plan-removed': 'Plan removed.',
      'plans-updated': 'Account updates complete.',
    };
    const notice = url.searchParams.get('notice') ?? '';
    const message = Object.hasOwn(messages, notice) ? messages[notice] : undefined;
    if (!message) {
      return;
    }
    url.searchParams.delete('notice');
    url.searchParams.delete('revision');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    toast({ body: message, isAutoHide: true, autoHideDuration: 4000 });
  }, [path, toast]);
}
function PlanAction({
  action,
  id,
  revision,
  label,
  archived,
}: {
  action: string;
  id: string;
  revision: number;
  label: string;
  archived?: boolean;
}) {
  return (
    <form method="post" action={`${HOME}/preview`}>
      <input type="hidden" name="action" defaultValue={action} />
      <input type="hidden" name="id" defaultValue={id} />
      <input type="hidden" name="revision" defaultValue={revision} />
      {archived !== undefined && (
        <input type="hidden" name="archived" defaultValue={String(archived)} />
      )}
      <Button type="submit" label={label} variant="secondary" />
    </form>
  );
}

export function PlansPage({ path, platformName, username }: AdminPageProps) {
  usePlanConfirmation(path);
  const { catalog, accounts, aiLogging, securityCaps, insightsCaps, securityAudits } =
    usePlans(path);
  const pending = catalog.reconciliation && !catalog.reconciliation.complete;
  const publishPending = aiLogging.publish && !aiLogging.publish.complete;
  return (
    <Layout platformName={platformName} username={username} title="Plans">
      <SectionStack>
        <div className="void-admin-plan-heading">
          <h1>Plans</h1>
          <Button href={`${HOME}/new`} label="Add plan" />
        </div>
        <p>
          Default for new accounts:{' '}
          <strong>{catalog.plans.find((p) => p.id === catalog.defaultPlanId)?.name}</strong>.
          Changes to this default leave existing accounts on their current plans.
        </p>
      </SectionStack>
      {pending && (
        <SectionStack aria-label="Pending plan update">
          <h2>Account updates pending</h2>
          <p>
            Finish this update before changing plans again. Recorded usage and billing periods are
            preserved.
          </p>
          {catalog.reconciliation?.error && (
            <p role="alert">{catalog.reconciliation.error.message}</p>
          )}
          <form method="post" action={`${HOME}/resume`}>
            <input type="hidden" name="revision" defaultValue={catalog.revision} />
            <Button type="submit" label="Continue account updates" />
          </form>
        </SectionStack>
      )}
      {!pending && publishPending && (
        <SectionStack aria-label="Pending AI logging publish">
          <h2>AI logging publish pending</h2>
          <p>
            {aiLogging.remaining} projects still use their previous AI Gateway logging setting.
            Updates continue every hour, or continue them now.
          </p>
          {aiLogging.publish?.error && <p role="alert">{aiLogging.publish.error}</p>}
          <form method="post" action={`${HOME}/resume`}>
            <input type="hidden" name="revision" defaultValue={catalog.revision} />
            <Button type="submit" label="Continue AI logging publish" />
          </form>
        </SectionStack>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHeaderCell>Plan</TableHeaderCell>
            <TableHeaderCell>Status</TableHeaderCell>
            <TableHeaderCell>Accounts</TableHeaderCell>
            <TableHeaderCell>Monthly requests</TableHeaderCell>
            <TableHeaderCell>Build size</TableHeaderCell>
            <TableHeaderCell>AI Gateway logging</TableHeaderCell>
            {securityAudits && <TableHeaderCell>Security scan cap</TableHeaderCell>}
            <TableHeaderCell>Actions</TableHeaderCell>
          </TableRow>
        </TableHeader>
        <TableBody>
          {catalog.plans.map((plan) => (
            <TableRow key={plan.id}>
              <TableCell>
                <Link className="void-admin-resource-link" href={`${HOME}/${plan.id}/edit`}>
                  {plan.name}
                </Link>
                <div>
                  <code>{plan.id}</code>
                </div>
              </TableCell>
              <TableCell>
                {plan.archived
                  ? 'Archived'
                  : plan.id === catalog.defaultPlanId
                    ? 'Default'
                    : 'Active'}
              </TableCell>
              <TableCell>{accounts.find((a) => a.planId === plan.id)?.count ?? 0}</TableCell>
              <TableCell>{limit(plan.limits.requestsPerMonth)}</TableCell>
              <TableCell>
                {plan.buildInstanceType === 'standard-3' ? 'Standard' : 'Large'}
              </TableCell>
              <TableCell>{aiLoggingLabels[aiLoggingMode(aiLogging.modes, plan.id)]}</TableCell>
              {securityAudits && (
                <TableCell>{securityCapLabel(planSecurityCap(securityCaps, plan.id))}</TableCell>
              )}
              <TableCell>
                <Button
                  href={`${HOME}/${plan.id}/edit`}
                  label="Edit"
                  variant="secondary"
                  size="sm"
                />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <InsightsCapsSection
        plans={catalog.plans.map((plan) => ({ id: plan.id, name: plan.name }))}
        caps={insightsCaps}
      />
    </Layout>
  );
}

const INSIGHT_TIERS = ['5m', '15m', '30m', '1h', '1d'] as const;

/**
 * Per-owner custom report caps of each plan ('plans:insights-caps'). Each form saves one
 * plan; a plan without a saved entry shows its defaults.
 */
function InsightsCapsSection({
  plans,
  caps,
}: {
  plans: ReadonlyArray<{ id: string; name: string }>;
  caps: ReadonlyArray<{
    planId: string;
    saved: boolean;
    caps: Readonly<{
      reports: number;
      tiers: ReadonlyArray<string>;
      runsPerDay: number;
      previewsPerHour: number;
      submitsPerHour: number;
      boost: boolean;
    }>;
  }>;
}) {
  return (
    <SectionStack id="plans:insights-caps" aria-label="Insights caps">
      <h2>Insights caps</h2>
      <p>
        Custom report limits for each owner on a plan, across all their projects. Reports 0 means no
        limit.
      </p>
      {plans.map((plan) => {
        const entry = caps.find((item) => item.planId === plan.id);
        if (!entry) {
          return null;
        }
        return (
          <SectionStack
            key={plan.id}
            as="form"
            method="post"
            action="/admin/insights/caps"
            aria-label={`Insights caps for ${plan.name}`}
          >
            <h3>
              {plan.name} <code>{plan.id}</code>
              {entry.saved ? '' : ' (defaults)'}
            </h3>
            <input type="hidden" name="planId" value={plan.id} />
            <input type="hidden" name="boostField" value="yes" />
            <div className="void-admin-plan-fields">
              <FormNumberInput
                label="Running reports"
                name="reports"
                initialValue={entry.caps.reports}
                min={0}
                required
              />
              <FormNumberInput
                label="Runs per day"
                name="runsPerDay"
                initialValue={entry.caps.runsPerDay}
                min={0}
                required
              />
              <FormNumberInput
                label="Previews per hour"
                name="previewsPerHour"
                initialValue={entry.caps.previewsPerHour}
                min={0}
                required
              />
              <FormNumberInput
                label="Submits per hour"
                name="submitsPerHour"
                initialValue={entry.caps.submitsPerHour}
                min={0}
                required
              />
            </div>
            <fieldset className="void-admin-security-models">
              <legend>Tiers allowed</legend>
              {INSIGHT_TIERS.map((tier) => (
                <div key={tier}>
                  <FormCheckbox
                    label={`Every ${tier}`}
                    name={`tier:${tier}`}
                    submitValue="yes"
                    initialValue={entry.caps.tiers.includes(tier)}
                  />
                </div>
              ))}
            </fieldset>
            <FormCheckbox
              label="Deploy boost of the Insights lists"
              name="boost"
              submitValue="yes"
              initialValue={entry.caps.boost}
            />
            <div>
              <Button type="submit" label={`Save ${plan.name} caps`} variant="secondary" />
            </div>
          </SectionStack>
        );
      })}
    </SectionStack>
  );
}

export function PlanEditPage({ path, platformName, username }: AdminPageProps) {
  usePlanConfirmation(path);
  const {
    catalog,
    accounts,
    aiLogging,
    securityCaps,
    securityAudits,
    editableLimits,
    selectedPlanId,
  } = usePlans(path);
  const plan = catalog.plans.find((p) => p.id === selectedPlanId);
  const securityCap = plan ? planSecurityCap(securityCaps, plan.id) : 'inherit';
  const pending = catalog.reconciliation && !catalog.reconciliation.complete;
  const count = accounts.find((a) => a.planId === plan?.id)?.count ?? 0;
  const shownFields = limitGroups(editableLimits);
  return (
    <Layout
      platformName={platformName}
      username={username}
      title={plan ? `Edit ${plan.name}` : 'Add plan'}
    >
      <h1>{plan ? `Edit ${plan.name}` : 'Add plan'}</h1>
      {pending ? (
        <p>
          Finish the pending <Link href={HOME}>account update</Link> before changing plans.
        </p>
      ) : (
        <>
          <PageStack
            as="form"
            method="post"
            action={`${HOME}/preview`}
            className="void-admin-plan-form"
          >
            <SectionStack as="div">
              <input type="hidden" name="action" defaultValue={plan ? 'set' : 'add'} />
              <input type="hidden" name="revision" defaultValue={catalog.revision} />
              {plan ? (
                <>
                  <input type="hidden" name="id" defaultValue={plan.id} />
                  <p>
                    Plan ID: <code>{plan.id}</code> · {count} accounts
                    {plan.archived ? ' · Archived' : ''}
                  </p>
                </>
              ) : (
                <FormTextInput
                  label="Plan ID"
                  name="id"
                  required
                  maxLength={64}
                  description="A stable ID using lowercase letters, digits, and hyphens."
                />
              )}
              <FormTextInput
                label="Display name"
                name="name"
                initialValue={plan?.name ?? ''}
                required
                maxLength={80}
              />
            </SectionStack>
            {plan ? (
              <>
                <p>
                  0 means unlimited by the plan. Build timeouts always have a maximum of 60 minutes.
                </p>
                {shownFields.map((group) => (
                  <SectionStack key={group.title}>
                    <h2>{group.title}</h2>
                    <div className="void-admin-plan-fields">
                      {group.keys.map((key) => (
                        <FormNumberInput
                          key={`${plan.id}:${key}`}
                          name={key}
                          label={PLAN_LIMIT_FIELDS[key].label}
                          initialValue={plan.limits[key]}
                          min={0}
                          max={key === 'buildTimeoutMinutes' ? 60 : undefined}
                          required
                        />
                      ))}
                    </div>
                  </SectionStack>
                ))}
                <SectionStack>
                  <p>
                    The default CPU limit must fit the maximum app CPU limit. An unlimited default
                    requires an unlimited maximum.
                  </p>
                  <h2>Build size and permissions</h2>
                  <FormSelector
                    label="Build size"
                    name="buildInstanceType"
                    initialValue={plan.buildInstanceType}
                    options={[
                      { value: 'standard-3', label: 'Standard · 2 vCPU, 8 GiB' },
                      { value: 'standard-4', label: 'Large · 4 vCPU, 12 GiB' },
                    ]}
                  />
                  <FormCheckbox
                    label="Allow short project names (five characters or fewer)"
                    name="allowShortSlugs"
                    submitValue="true"
                    initialValue={plan.allowShortSlugs}
                  />
                  {/* The page value can come from a cached read; only a changed selector is sent. */}
                  <input
                    type="hidden"
                    name="aiLoggingInitial"
                    defaultValue={aiLoggingMode(aiLogging.modes, plan.id)}
                  />
                  <FormSelector
                    label="AI Gateway logging default"
                    name="aiLogging"
                    initialValue={aiLoggingMode(aiLogging.modes, plan.id)}
                    options={Object.entries(aiLoggingLabels).map(([value, label]) => ({
                      value,
                      label,
                    }))}
                  />
                  <p>
                    Applies to projects on this plan that have no project setting. Accounts on a
                    plan missing from the catalog follow the signup default plan.
                  </p>
                  {securityAudits && (
                    <>
                      {/* Like the AI logging selector, only a changed value is sent. */}
                      <input
                        type="hidden"
                        name="securityCapInitial"
                        defaultValue={securityCapFormValue(securityCap)}
                      />
                      <FormSelector
                        label="Security scan cap"
                        name="securityCapMode"
                        initialValue={typeof securityCap === 'number' ? 'amount' : securityCap}
                        options={[
                          { value: 'inherit', label: 'Policy default' },
                          { value: 'amount', label: 'Monthly amount' },
                          { value: 'none', label: 'No cap' },
                        ]}
                      />
                      <FormTextInput
                        label="Monthly amount per project (USD)"
                        name="securityCapUsd"
                        initialValue={
                          typeof securityCap === 'number' ? String(securityCap / 100) : ''
                        }
                        maxLength={16}
                        width={220}
                      />
                      <p>
                        The most each project on this plan may spend on security scans in a month. A
                        limit set for one project in Security still comes first. Policy default uses
                        the default project cap while project caps are on.
                      </p>
                    </>
                  )}
                  <p>
                    Existing URLs remain available. Storage figures are informational; static
                    deployment retention is unchanged.
                  </p>
                </SectionStack>
              </>
            ) : (
              <FormSelector
                label="Copy limits, build size, and permissions from"
                name="copyFrom"
                initialValue={catalog.defaultPlanId}
                options={catalog.plans.map((p) => ({ value: p.id, label: `${p.name} (${p.id})` }))}
              />
            )}
            <Button type="submit" label="Review changes" />
          </PageStack>
          {plan && (
            <PageStack>
              <SectionStack>
                <h2>Plan management</h2>
                <div className="void-admin-plan-actions">
                  {!plan.archived && plan.id !== catalog.defaultPlanId && (
                    <PlanAction
                      action="default"
                      id={plan.id}
                      revision={catalog.revision}
                      label="Make signup default"
                    />
                  )}
                  {plan.id !== catalog.defaultPlanId && (
                    <PlanAction
                      action="archive"
                      id={plan.id}
                      revision={catalog.revision}
                      archived={!plan.archived}
                      label={plan.archived ? 'Restore assignments' : 'Archive plan'}
                    />
                  )}
                  {Object.hasOwn(PLAN_LIMITS, plan.id) && (
                    <PlanAction
                      action="reset"
                      id={plan.id}
                      revision={catalog.revision}
                      label="Reset original limits"
                    />
                  )}
                </div>
                {plan.id === catalog.defaultPlanId && (
                  <p>Choose another signup default before archiving this plan.</p>
                )}
              </SectionStack>
              <SectionStack>
                <h2>Remove plan</h2>
                <p>Accounts keep their recorded usage when moved to a replacement plan.</p>
                <SectionStack
                  as="form"
                  method="post"
                  action={`${HOME}/preview`}
                  className="void-admin-plan-form"
                >
                  <input type="hidden" name="action" defaultValue="remove" />
                  <input type="hidden" name="id" defaultValue={plan.id} />
                  <input type="hidden" name="revision" defaultValue={catalog.revision} />
                  <FormSelector
                    label="Replacement plan"
                    name="replacementPlanId"
                    initialValue=""
                    options={[
                      ...(!count && plan.id !== catalog.defaultPlanId
                        ? [{ value: '', label: 'No replacement needed' }]
                        : [{ value: '', label: 'Choose a replacement' }]),
                      ...catalog.plans
                        .filter((p) => p.id !== plan.id && !p.archived)
                        .map((p) => ({ value: p.id, label: `${p.name} (${p.id})` })),
                    ]}
                  />
                  <Button type="submit" label="Review removal" variant="destructive" />
                </SectionStack>
              </SectionStack>
            </PageStack>
          )}
        </>
      )}
    </Layout>
  );
}

function differences(
  before: PlatformPlanDefinition | undefined,
  after: PlatformPlanDefinition | undefined,
  aiLogging: Readonly<{ before: AiLoggingMode | undefined; after: AiLoggingMode }>,
  /** `null` leaves the scan cap row out (security audits off). */
  securityCap: Readonly<{ before: SecurityPlanCap | undefined; after: SecurityPlanCap }> | null,
) {
  if (!after) {
    return [{ label: 'Plan', before: before?.name ?? '—', after: 'Removed' }];
  }
  const rows = [
    { label: 'Display name', before: before?.name ?? '—', after: after.name },
    {
      label: 'Assignments',
      before: before?.archived ? 'Archived' : before ? 'Active' : '—',
      after: after.archived ? 'Archived' : 'Active',
    },
    {
      label: 'Build size',
      before: before?.buildInstanceType ?? '—',
      after: after.buildInstanceType,
    },
    {
      label: 'Short project names',
      before: before ? (before.allowShortSlugs ? 'Allowed' : 'Not allowed') : '—',
      after: after.allowShortSlugs ? 'Allowed' : 'Not allowed',
    },
    {
      label: 'AI Gateway logging default',
      before: aiLogging.before ? aiLoggingLabels[aiLogging.before] : '—',
      after: aiLoggingLabels[aiLogging.after],
    },
    ...(securityCap
      ? [
          {
            label: 'Security scan cap',
            before: securityCap.before === undefined ? '—' : securityCapLabel(securityCap.before),
            after: securityCapLabel(securityCap.after),
          },
        ]
      : []),
    ...PLAN_EDITABLE_LIMIT_KEYS.map((key) => ({
      label: PLAN_LIMIT_FIELDS[key].label,
      before: before ? limit(before.limits[key], key) : '—',
      after: limit(after.limits[key], key),
    })),
  ];
  return rows.filter((row) => row.before !== row.after);
}
export function PlanPreviewPage({
  preview,
  platformName,
  username,
}: {
  preview: AdminPlanPreview;
  platformName: string;
  username?: string;
}) {
  const { before, after, target } = preview;
  const beforePlan = before.plans.find((p) => p.id === target);
  const changes = differences(
    beforePlan,
    after.plans.find((p) => p.id === target),
    {
      before: beforePlan ? aiLoggingMode(preview.aiLoggingBefore, target) : undefined,
      after: aiLoggingMode(preview.aiLoggingAfter, target),
    },
    preview.securityAudits
      ? {
          before: beforePlan ? planSecurityCap(preview.securityCapsBefore, target) : undefined,
          after: planSecurityCap(preview.securityCapsAfter, target),
        }
      : null,
  );
  if (before.defaultPlanId !== after.defaultPlanId) {
    changes.push({
      label: 'Signup default',
      before: before.defaultPlanId,
      after: after.defaultPlanId,
    });
  }
  if (preview.action === 'remove' && preview.body.replacementPlanId) {
    changes.push({
      label: 'Move accounts to',
      before: target,
      after: String(preview.body.replacementPlanId),
    });
    const replacement = after.plans.find((p) => p.id === preview.body.replacementPlanId);
    if (replacement) {
      changes.push(
        ...differences(
          beforePlan,
          replacement,
          {
            before: aiLoggingMode(preview.aiLoggingBefore, target),
            after: aiLoggingMode(preview.aiLoggingAfter, replacement.id),
          },
          preview.securityAudits
            ? {
                before: planSecurityCap(preview.securityCapsBefore, target),
                after: planSecurityCap(preview.securityCapsAfter, replacement.id),
              }
            : null,
        ).filter((row) => row.label !== 'Display name'),
      );
    }
  }
  return (
    <Layout platformName={platformName} username={username} title="Review plan change">
      <SectionStack>
        <h1>Review plan change</h1>
        <p>
          <strong>{preview.affectedAccounts}</strong> existing accounts affected.
        </p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHeaderCell>Setting</TableHeaderCell>
              <TableHeaderCell>Current</TableHeaderCell>
              <TableHeaderCell>Proposed</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            {changes.map((row) => (
              <TableRow key={row.label}>
                <TableHeaderCell>{row.label}</TableHeaderCell>
                <TableCell>{row.before}</TableCell>
                <TableCell>{row.after}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {preview.warnings.map((warning) => (
          <p key={warning} role="alert">
            {warning}
          </p>
        ))}
      </SectionStack>
      {preview.overLimitAccounts.length > 0 && (
        <SectionStack>
          <h2>Accounts above proposed quotas</h2>
          <p>
            This preview samples up to {preview.usageSampleSize} accounts. Other affected accounts
            may also be above the limits.
          </p>
          <ul>
            {preview.overLimitAccounts.map((a) => (
              <li key={a.id}>
                <Link className="void-admin-resource-link" href={`/admin/users/${a.id}`}>
                  {a.login}
                </Link>
                :{' '}
                {a.reasons
                  .map((key) => PLAN_LIMIT_FIELDS[key as EditablePlanLimit].label)
                  .join(', ')}
              </li>
            ))}
          </ul>
        </SectionStack>
      )}
      <SectionStack>
        <p>
          Recorded usage and billing periods are preserved. Lowering quotas can restrict existing
          apps. Raising quotas leaves manual administrator suspensions in place.
        </p>
        <form method="post" action={`${HOME}/apply`} className="void-admin-plan-actions">
          <input type="hidden" name="action" defaultValue={preview.action} />
          <input type="hidden" name="id" defaultValue={target} />
          <input type="hidden" name="revision" defaultValue={preview.expectedRevision} />
          <input type="hidden" name="body" defaultValue={JSON.stringify(preview.body)} />
          <Button
            type="submit"
            label="Apply changes"
            variant={preview.action === 'remove' ? 'destructive' : 'primary'}
          />
          <Button href={HOME} label="Cancel" variant="secondary" />
        </form>
      </SectionStack>
    </Layout>
  );
}

export function PlanProgressPage({
  initial,
  returnTo,
  target,
  platformName,
  username,
}: {
  initial: AdminPlanProgress;
  returnTo: string;
  target?: string;
  platformName: string;
  username?: string;
}) {
  const [state, setState] = useState(initial);
  const [counts, setCounts] = useState({ accounts: initial.accounts, projects: initial.projects });
  const [running, setRunning] = useState(false);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Reset the counters and resume form when switching polling sessions.
    setState(initial);
    setCounts({ accounts: initial.accounts, projects: initial.projects });
    setRunning(!initial.complete && !initial.error);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let previous = initial;
    async function advance() {
      try {
        const response = await fetch(`${HOME}/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ expectedRevision: initial.revision }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]),
          redirect: 'error',
        });
        if (!response.ok) {
          throw new Error(
            'Account updates paused. Reload plans to inspect the saved configuration, then retry.',
          );
        }
        const next = await response.json<AdminPlanProgress>();
        if (
          next.revision !== initial.revision ||
          typeof next.complete !== 'boolean' ||
          !Number.isSafeInteger(next.processed) ||
          next.processed < 0 ||
          (!next.complete &&
            !next.error &&
            (next.processed <= 0 || next.cursor === previous.cursor))
        ) {
          throw new Error('Account updates stopped making progress. Inspect plans, then retry.');
        }
        if (controller.signal.aborted) {
          return;
        }
        setState(next);
        setCounts((count) => ({
          accounts: count.accounts + (next.accounts ?? 0),
          projects: count.projects + (next.projects ?? 0),
        }));
        previous = next;
        if (next.complete || next.error) {
          setRunning(false);
        }
        if (next.complete) {
          window.location.replace(returnTo);
          return;
        }
        if (!next.complete && !next.error) {
          timer = setTimeout(() => void advance(), 1000);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setRunning(false);
          setState((previous) => ({
            ...previous,
            error:
              error instanceof Error ? error.message : 'Account updates paused. Retry from plans.',
          }));
        }
      }
    }
    if (!initial.complete && !initial.error) {
      void advance();
    }
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [initial, returnTo]);
  return (
    <Layout platformName={platformName} username={username} title="Updating accounts">
      <SectionStack>
        <h1>{state.error ? 'Account updates paused' : 'Updating accounts'}</h1>
        <p role="status">
          {state.complete
            ? 'Account updates complete.'
            : state.error
              ? 'Account updates paused.'
              : 'Updating accounts…'}{' '}
          {counts.accounts} accounts updated
          {counts.projects ? `, AI logging published to ${counts.projects} projects` : ''} in this
          session.
        </p>
        {state.error && <p role="alert">{state.error}</p>}
        {!state.complete && (
          <form method="post" action={`${HOME}/resume`}>
            <input type="hidden" name="revision" defaultValue={state.revision} />
            {target && <input type="hidden" name="id" defaultValue={target} />}
            <Button type="submit" label="Continue account updates" isDisabled={running} />
          </form>
        )}
        <p>
          Usage totals and billing periods are preserved. If you leave this page, you can continue
          any pending updates from Plans.
        </p>
      </SectionStack>
    </Layout>
  );
}
