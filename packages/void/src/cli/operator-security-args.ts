import { parseSecurityDigits } from '@void/platform/security-policy';
import { hasOwnKey } from '../shared/has-own-key.ts';
import type { CliInput } from './cli-command.ts';
import { isDollarAmount } from './project-security-args.ts';

const MODES = new Set(['disabled', 'public', 'all', 'selected']);
/** One project's own scan rule (M34). */
const OVERRIDES = new Set(['inherit', 'always', 'never']);
const REASONS = {
  fixed: 'fixed',
  'false-positive': 'false_positive',
  false_positive: 'false_positive',
  'accepted-risk': 'accepted_risk',
  accepted_risk: 'accepted_risk',
};
const MAX_FINDING_IDS = 20;
const ON_OFF_FIELDS = { fallback: 'fallbackToCf', digest: 'digest', 'public-gate': 'publicGate' };

/** An id for a URL path segment. */
function pathId(id: string): string {
  if (id === '.' || id === '..') {
    throw new Error('platform: An object ID cannot be a dot path segment.');
  }
  return encodeURIComponent(id);
}

function list(value: string, name: string): Array<string> {
  const items = [
    ...new Set(
      value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ];
  if (items.length === 0) {
    throw new Error(`platform: --${name} needs at least one id.`);
  }
  return items;
}

function wholeNumber(value: string, name: string): number {
  const number = parseSecurityDigits(value, 16);
  if (number === null || value.startsWith('0') || !Number.isSafeInteger(number)) {
    throw new Error(`platform: --${name} must be a whole number.`);
  }
  return number;
}

function dollars(value: string, name: string): number {
  if (!isDollarAmount(value)) {
    throw new Error(`platform: --${name} must be a dollar amount such as 50 or 12.50.`);
  }
  return Number(value);
}

export type SecurityParsed = {
  /** `budget` reads with no flags and writes with any cap flag, so the request is chosen here. */
  method?: 'GET' | 'POST';
  action?: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown>;
};

/**
 * Fills the request for one `void platform security` command from its route path. The path
 * keeps `:fid`: the runner sends one request per `findingIds` entry. The runner strips the
 * internal body keys.
 */
export function applySecurityArgs(
  action: string,
  path: string,
  input: CliInput,
  parsed: SecurityParsed,
): void {
  const args = input.args as Readonly<Record<string, string | undefined>>;
  // String options hold strings and switches hold `true`; switches are read with `flag`.
  const values = input.values as Readonly<Record<string, string | undefined>>;
  const flag = (name: string) => input.values[name] === true;
  parsed.body = {};
  parsed.path = path;
  if (action === 'budget') {
    const writes =
      ['platform-usd', 'project-default-usd', 'project-caps', 'project', 'usd'].some(
        (name) => values[name] !== undefined,
      ) ||
      flag('platform-off') ||
      flag('clear');
    if (!writes) {
      parsed.method = 'GET';
      return;
    }
    parsed.method = 'POST';
    parsed.action = 'budget-set';
  }
  if (args.id !== undefined) {
    parsed.path = parsed.path.replace(':id', pathId(args.id));
  }
  if (action === 'cancel') {
    parsed.path = parsed.path.replace(':sid', encodeURIComponent(args.sid as string));
    return;
  }
  if (action === 'rescan' && flag('client-assets')) {
    parsed.body = { clientAssets: true };
    return;
  }
  if (action === 'findings') {
    if (flag('urgent')) {
      parsed.query.urgent = 'true';
    }
    if (values.format !== undefined) {
      if (flag('json')) {
        throw new Error('platform: Use --format sarif or --json, not both.');
      }
      if (parsed.query.page !== undefined || parsed.query.limit !== undefined) {
        throw new Error(
          'platform: --format sarif exports every matching finding; drop --page and --limit.',
        );
      }
      // The export reads every page itself (`findings-sarif`); the server never sees it.
      delete parsed.query.format;
      parsed.action = 'findings-sarif';
    }
    return;
  }
  if (action === 'show' || action === 'resolve' || action === 'reopen' || action === 'comment') {
    const ids = list(args.fid as string, 'finding ids');
    if (ids.length > MAX_FINDING_IDS) {
      throw new Error(`platform: Name at most ${MAX_FINDING_IDS} findings at a time.`);
    }
    parsed.body.findingIds = ids;
    if (action === 'show') {
      return;
    }
  }
  switch (action) {
    case 'policy': {
      const mode = args.mode as string;
      const project = values.project;
      if (project !== undefined) {
        if (!OVERRIDES.has(mode)) {
          throw new Error(
            'platform: Usage: void platform security policy --project <project-id> <inherit|always|never>.',
          );
        }
        parsed.action = 'project-policy';
        parsed.path = `/projects/${pathId(project)}/security/policy`;
        parsed.body = { override: mode };
        return;
      }
      if (OVERRIDES.has(mode)) {
        throw new Error(
          `platform: ${mode} is a project rule; name the project: void platform security policy --project <project-id> ${mode}.`,
        );
      }
      if (!MODES.has(mode)) {
        throw new Error(
          'platform: Usage: void platform security policy <disabled|public|all|selected>.',
        );
      }
      parsed.body = { mode };
      return;
    }
    case 'sweeps':
    case 'fallback':
    case 'digest':
    case 'public-gate': {
      const state = args.state;
      if (state !== 'on' && state !== 'off') {
        throw new Error(
          `platform: Usage: void platform security ${action} <on|off>${action === 'sweeps' ? ' [--every-days <n>]' : ''}.`,
        );
      }
      const on = state === 'on';
      const days = values['every-days'];
      parsed.body =
        action === 'sweeps'
          ? {
              sweeps: {
                on,
                ...(days === undefined ? {} : { everyDays: wholeNumber(days, 'every-days') }),
              },
            }
          : { [ON_OFF_FIELDS[action]]: on };
      return;
    }
    case 'webhook': {
      const url = args.url as string;
      if (url !== 'off' && !url.startsWith('https://')) {
        throw new Error('platform: Usage: void platform security webhook <https-url|off>.');
      }
      parsed.body = { url: url === 'off' ? null : url };
      return;
    }
    case 'models': {
      const provider = values.provider;
      const keyStdin = flag('key-stdin');
      const removeKey = flag('remove-key');
      if (provider !== undefined || keyStdin || removeKey) {
        // A provider key has its own route and is changed apart from the policy.
        if (values.default || values.block || values.unblock || flag('accept-provider-notice')) {
          throw new Error(
            'platform: Change a provider key on its own; set models in a separate command.',
          );
        }
        if (provider === undefined) {
          throw new Error('platform: --provider must be openai or anthropic.');
        }
        if (keyStdin === removeKey) {
          throw new Error(
            'platform: Usage: void platform security models --provider <openai|anthropic> (--key-stdin | --remove-key).',
          );
        }
        parsed.action = 'provider-key';
        parsed.path = '/security/provider-keys';
        // `keyStdin` is internal: the runner reads the key and sends it as `key`.
        parsed.body = keyStdin ? { host: provider, keyStdin: true } : { host: provider, key: null };
        return;
      }
      if (!values.default && !values.block && !values.unblock) {
        throw new Error(
          'platform: Usage: void platform security models [--default <id>] [--block <id,…>] [--unblock <id,…>] [--accept-provider-notice], or --provider <openai|anthropic> (--key-stdin | --remove-key).',
        );
      }
      parsed.body = {
        ...(values.default ? { defaultModel: values.default } : {}),
        ...(values.block ? { block: list(values.block, 'block') } : {}),
        ...(values.unblock ? { unblock: list(values.unblock, 'unblock') } : {}),
        ...(flag('accept-provider-notice') ? { acceptProviderNotice: true } : {}),
      };
      return;
    }
    case 'limits': {
      const limits = {
        ...(values.concurrency
          ? { concurrency: wholeNumber(values.concurrency, 'concurrency') }
          : {}),
        ...(values['scan-timeout']
          ? { timeoutMinutes: wholeNumber(values['scan-timeout'], 'scan-timeout') }
          : {}),
        ...(values['scan-input-tokens']
          ? { maxInputTokens: wholeNumber(values['scan-input-tokens'], 'scan-input-tokens') }
          : {}),
        ...(values['scan-output-tokens']
          ? { maxOutputTokens: wholeNumber(values['scan-output-tokens'], 'scan-output-tokens') }
          : {}),
        ...(values['scan-calls']
          ? { modelCallsPerScan: wholeNumber(values['scan-calls'], 'scan-calls') }
          : {}),
        ...(values['scan-usd']
          ? {
              maxScanUsd:
                values['scan-usd'] === 'auto' ? null : dollars(values['scan-usd'], 'scan-usd'),
            }
          : {}),
      };
      if (Object.keys(limits).length === 0) {
        throw new Error(
          'platform: Usage: void platform security limits [--concurrency <n>] [--scan-timeout <minutes>] [--scan-input-tokens <n>] [--scan-output-tokens <n>] [--scan-calls <n>] [--scan-usd <usd|auto>].',
        );
      }
      parsed.body = { limits };
      return;
    }
    case 'budget': {
      const project = values.project;
      const platformChange =
        ['platform-usd', 'project-default-usd', 'project-caps'].some(
          (name) => values[name] !== undefined,
        ) || flag('platform-off');
      if (project !== undefined) {
        if (platformChange) {
          throw new Error(
            'platform: --project changes one project; do not combine it with platform cap flags.',
          );
        }
        if ((values.usd === undefined) === !flag('clear')) {
          throw new Error(
            'platform: Usage: void platform security budget --project <id> (--usd <amount> | --clear).',
          );
        }
        parsed.path = `/projects/${pathId(project)}/security/budget`;
        parsed.body = { monthlyUsd: values.usd === undefined ? null : dollars(values.usd, 'usd') };
        return;
      }
      if (values.usd !== undefined || flag('clear')) {
        throw new Error('platform: --usd and --clear need --project <id>.');
      }
      if (values['platform-usd'] !== undefined && flag('platform-off')) {
        throw new Error('platform: Choose --platform-usd or --platform-off, not both.');
      }
      const caps = values['project-caps'];
      if (caps === 'off' && values['project-default-usd'] !== undefined) {
        throw new Error(
          'platform: --project-caps off cannot be combined with --project-default-usd.',
        );
      }
      const body: Record<string, unknown> = {};
      if (values['platform-usd'] !== undefined) {
        body.platformMonthlyUsd = dollars(values['platform-usd'], 'platform-usd');
      } else if (flag('platform-off')) {
        body.platformMonthlyUsd = null;
      }
      if (values['project-default-usd'] !== undefined) {
        body.projectDefaultMonthlyUsd = dollars(
          values['project-default-usd'],
          'project-default-usd',
        );
      } else if (caps === 'off') {
        body.projectDefaultMonthlyUsd = null;
      } else if (caps === 'on') {
        // The saved default amount; the runner reads it.
        body.projectCapsOn = true;
      }
      // Some cap flag is set here: with none the command is a read (above).
      parsed.body = body;
      return;
    }
    case 'resolve': {
      if (values.reason === undefined) {
        throw new Error('platform: --reason is required: fixed, false-positive or accepted-risk.');
      }
      if (!hasOwnKey(REASONS, values.reason)) {
        throw new Error(
          `platform: Invalid --reason '${values.reason}'. Use one of fixed|false-positive|accepted-risk.`,
        );
      }
      parsed.body.reason = REASONS[values.reason];
      parsed.body.comment = requireText(values.comment, 'comment');
      return;
    }
    case 'reopen':
      parsed.body.comment = requireText(values.comment, 'comment');
      return;
    case 'comment':
      parsed.body.text = requireText(args.text, 'text');
      return;
    case 'model': {
      const useDefault = flag('default');
      const model = args.model;
      if (useDefault === (model !== undefined)) {
        throw new Error(
          'platform: Usage: void platform security model <project-id> <model-id|--default>.',
        );
      }
      parsed.body = {
        model: useDefault ? null : model,
        ...(flag('accept-provider-notice') ? { acceptProviderNotice: true } : {}),
      };
      return;
    }
    case 'bypass':
      parsed.body.reason = requireText(values.reason, 'reason');
      return;
    default:
      return;
  }
}

function requireText(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === '') {
    throw new Error(`platform: ${name} is required.`);
  }
  return value;
}
