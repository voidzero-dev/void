import type { OperatorArgs } from './operator-args.ts';
import { OperatorClientError } from './operator-client.ts';

/**
 * A request field or route that only a newer platform understands. An older platform
 * either drops it, so its preview does not confirm it, or refuses the request.
 * Either way the CLI stops before applying anything and says to upgrade, rather
 * than guessing the platform's version or translating the request.
 */
type NewerPlatformField = {
  group: string;
  action: string;
  /** Completes "This platform does not support …". */
  feature: string;
  /** Whether this invocation relies on the field. */
  uses: (body: Record<string, unknown>, path: string) => boolean;
  /** A platform that understands the field echoes it in the preview. */
  confirmed?: (preview: Record<string, unknown>, body: Record<string, unknown>) => boolean;
  /** How an older platform refuses the request. */
  refused?: (error: OperatorClientError) => boolean;
  /** A way forward without upgrading. */
  workaround?: string;
};

const PROJECT_EMAIL_POLICY = 'an email recipient policy for one project (--project)';

/** A platform answers a route that it doesn't have in plain text, and a missing project in JSON. */
function isUnknownRoute(error: OperatorClientError): boolean {
  return error.status === 404 && error.code === 'invalid_response';
}

const NEWER_PLATFORM_FIELDS: ReadonlyArray<NewerPlatformField> = [
  {
    // An older platform ignores outboundOnly and would take over the domain's MX.
    group: 'email',
    action: 'domain-add',
    feature: 'outbound-only email domains',
    uses: (body) => body.outboundOnly === true,
    confirmed: (preview) =>
      (preview.target as Record<string, unknown> | null)?.inboundMode === 'none',
  },
  {
    // An older platform accepts the request and saves it without the setting.
    group: 'zero-trust',
    action: 'configure',
    feature: 'approval before a project goes public (--public-approval)',
    uses: (body) => body.publicApproval !== undefined,
    confirmed: (preview, body) => preview.publicApproval === body.publicApproval,
  },
  {
    // Without a new-project flag the CLI leaves the choice out to keep the saved one,
    // which an older platform refuses.
    group: 'zero-trust',
    action: 'configure',
    feature: 'keeping the saved new-project choice',
    uses: (body) => body.protectNewProjects === undefined,
    refused: (error) =>
      error.code === 'invalid_zero_trust_configuration' &&
      error.message === 'protectNewProjects must be a boolean',
    workaround: 'pass --protect-new-projects or --public-new-projects',
  },
  {
    group: 'email',
    action: 'policy-set',
    feature: PROJECT_EMAIL_POLICY,
    uses: (_body, path) => path.startsWith('/email/projects/'),
    refused: isUnknownRoute,
  },
  {
    group: 'email',
    action: 'policy-clear',
    feature: PROJECT_EMAIL_POLICY,
    uses: () => true,
    refused: isUnknownRoute,
  },
];

function fieldsUsed(args: OperatorArgs): Array<NewerPlatformField> {
  return NEWER_PLATFORM_FIELDS.filter(
    (field) =>
      field.group === args.group &&
      field.action === args.action &&
      field.uses(args.body, args.path),
  );
}

/**
 * The workaround avoids only its own field: with another newer field in the same request,
 * following it would just stop at the next one, so only the upgrade is offered.
 */
function platformUpgradeRequired(
  field: NewerPlatformField,
  used: ReadonlyArray<NewerPlatformField>,
): OperatorClientError {
  const workaround = field.workaround && used.length === 1 ? `, or ${field.workaround}` : '';
  return new OperatorClientError(
    `This platform does not support ${field.feature}. Upgrade it with \`void platform upgrade\`${workaround}. No change was requested.`,
    'unsupported',
  );
}

/** Requests a mutation preview, explaining an older platform's refusal of a newer field. */
export async function requestSupportedPreview(
  args: OperatorArgs,
  request: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  try {
    return await request();
  } catch (error) {
    const used = fieldsUsed(args);
    const refused =
      error instanceof OperatorClientError && used.find((field) => field.refused?.(error));
    throw refused ? platformUpgradeRequired(refused, used) : error;
  }
}

/** Stops before applying when the preview shows the platform dropped a newer field. */
export function assertPreviewConfirmsFields(
  args: OperatorArgs,
  preview: Record<string, unknown>,
): void {
  const used = fieldsUsed(args);
  const dropped = used.find((field) => field.confirmed && !field.confirmed(preview, args.body));
  if (dropped) {
    throw platformUpgradeRequired(dropped, used);
  }
}
