/** @jsxImportSource react */

import { RadioGroup } from '@nkzw/design';
import type { EmailRecipientPolicy } from '../../../email/settings.ts';
import { useResettableState } from '../use-resettable-state.ts';
import { FormTextArea } from './FormControls.tsx';

const POLICY_LABELS: Readonly<Record<EmailRecipientPolicy['mode'], string>> = {
  verified: 'Verified recipients only',
  domains: 'Verified recipients and allowed domains',
  any: 'Anyone',
};

export function recipientPolicyLabel({ mode }: Pick<EmailRecipientPolicy, 'mode'>): string {
  return POLICY_LABELS[mode];
}

/** Up to three domains, and the rest behind a disclosure, since a policy can list 100. */
export function RecipientPolicyDomains({ domains }: { domains: ReadonlyArray<string> }) {
  if (domains.length === 0) {
    return '-';
  }
  if (domains.length <= 3) {
    return domains.join(', ');
  }
  return (
    <details>
      <summary>{`${domains.slice(0, 2).join(', ')} and ${domains.length - 2} more`}</summary>
      {domains.slice(2).join(', ')}
    </details>
  );
}

/** The fields of a recipient policy form. `inherited` adds a first choice, the platform's policy. */
export function RecipientPolicyFields({
  policy,
  mode: initialMode = policy.mode,
  inherited,
}: {
  policy: EmailRecipientPolicy;
  mode?: string;
  inherited?: EmailRecipientPolicy;
}) {
  const [mode, setMode] = useResettableState<string>(initialMode);
  return (
    <>
      <RadioGroup
        label="Recipient policy"
        name="mode"
        value={mode}
        onChange={setMode}
        options={[
          ...(inherited
            ? [
                {
                  value: 'platform',
                  label: "The platform's policy",
                  description: `${recipientPolicyLabel(inherited)} (default)`,
                },
              ]
            : []),
          {
            value: 'verified',
            label: POLICY_LABELS.verified,
            description: inherited
              ? "Only this project's verified destinations"
              : "Only each project's verified destinations (default)",
          },
          {
            value: 'domains',
            label: POLICY_LABELS.domains,
            description:
              "Verified destinations, plus any address on these domains. Addresses on the platform's own mail domain stay verified-destination-only.",
          },
          {
            value: 'any',
            label: POLICY_LABELS.any,
            description:
              "Addresses on the platform's own mail domain stay verified-destination-only, so no project reaches another project's inbox without its consent.",
          },
        ]}
      />
      {inherited?.mode === 'domains' && initialMode !== 'platform' && (
        <div>
          {"The platform's policy allows: "}
          <RecipientPolicyDomains domains={inherited.domains} />
        </div>
      )}
      <FormTextArea
        label="Allowed domains"
        name="domains"
        initialValue={policy.domains.join('\n')}
        width={360}
        placeholder="example.com, corp.example.net"
      />
    </>
  );
}
