import type { OperatorArgs } from './operator-args.ts';
import { OperatorClientError } from './operator-client.ts';

/**
 * A request field that only a newer platform understands. An older platform
 * drops it, so its preview does not confirm it. The CLI then stops before applying anything and says to upgrade, rather
 * than guessing the platform's version or translating the request.
 */
type NewerPlatformField = {
  group: string;
  action: string;
  /** Completes "This platform does not support …". */
  feature: string;
  /** Whether this invocation relies on the field. */
  uses: (body: Record<string, unknown>) => boolean;
  /** A platform that understands the field echoes it in the preview. */
  confirmed: (preview: Record<string, unknown>, body: Record<string, unknown>) => boolean;
};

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
];

function fieldsUsed(args: OperatorArgs): Array<NewerPlatformField> {
  return NEWER_PLATFORM_FIELDS.filter(
    (field) => field.group === args.group && field.action === args.action && field.uses(args.body),
  );
}

function platformUpgradeRequired(field: NewerPlatformField): OperatorClientError {
  return new OperatorClientError(
    `This platform does not support ${field.feature}. Upgrade it with \`void platform upgrade\`. No change was requested.`,
    'unsupported',
  );
}

/** Stops before applying when the preview shows the platform dropped a newer field. */
export function assertPreviewConfirmsFields(
  args: OperatorArgs,
  preview: Record<string, unknown>,
): void {
  const dropped = fieldsUsed(args).find((field) => !field.confirmed(preview, args.body));
  if (dropped) {
    throw platformUpgradeRequired(dropped);
  }
}
