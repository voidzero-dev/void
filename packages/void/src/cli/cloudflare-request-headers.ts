/**
 * The headers the cf CLI sends on every Cloudflare API request, computed with standalone cf
 * 1.1.0's own rules (its `version`, `request-headers`, `agent-context` and
 * `CLOUDFLARE_API_HEADERS` modules). Cloudflare sees what a developer running cf would send,
 * not what the cf children did: they had no terminal, so they always reported
 * `non-interactive`, and their User-Agent carried a ` void/<version>` suffix.
 *
 *   User-Agent: cf-cli/<CLI_VERSION or 1.1.0>
 *   X-CF-CLI-Mode: ci | interactive | non-interactive
 *   X-CF-CLI-Agent: <harness id>, only under a coding agent
 *   then each header in CLOUDFLARE_API_HEADERS, which wins over all of the above
 *
 * Node-only: the platform Worker keeps the client's defaults (`cf-cli/1.1.0`, `non-interactive`).
 */
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { CLOUDFLARE_CLI_VERSION } from '@void/deploy-cloudflare/api';
import { isRecord } from '@void/deploy-core';
import { isCI as ciInfoIsCI } from 'ci-info';

type CfEnv = Readonly<Record<string, string | undefined>>;

export type CloudflareCliContext = Readonly<{
  env: CfEnv;
  /** ci-info's verdict, which cf reads once at startup. */
  isCI: boolean;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
}>;

function processContext(): CloudflareCliContext {
  return {
    env: process.env,
    isCI: ciInfoIsCI,
    stdinIsTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true,
  };
}

const UNSET = new Set(['', '0', 'false', 'no', 'off']);

/** A variable's trimmed value, or undefined when it is missing or a "no" word, as cf reads them. */
function cfEnvSetting(env: CfEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || UNSET.has(value.toLowerCase()) ? undefined : value;
}

/** Returns the harness id when its variables are set. */
type AgentDetector = (env: CfEnv) => string | null;

const CLAUDE_CODE_AI_AGENT = /^claude-code(?:_(\d+-\d+-\d+)_agent|_agent)?$/;

/** cf's harness detectors, in cf's order; the first match names the agent. */
const AGENT_DETECTORS: ReadonlyArray<AgentDetector> = [
  (env) => (env.OPENCODE === '1' ? 'opencode' : null),
  (env) => (cfEnvSetting(env, 'QWEN_CODE_SESSION_ID') ? 'qwen-code' : null),
  (env) => (env.PI_CODING_AGENT === 'true' || env.AI_AGENT === 'pi' ? 'pi' : null),
  (env) => (env.DSH_SHELL === '1' ? 'deepseek-harness' : null),
  (env) => (env.CURSOR_AGENT === '1' ? 'cursor-agent' : null),
  (env) =>
    env.CLAUDECODE === '1' || CLAUDE_CODE_AI_AGENT.test(cfEnvSetting(env, 'AI_AGENT') ?? '')
      ? 'claude-code'
      : null,
  (env) => (cfEnvSetting(env, 'CODEX_THREAD_ID') ? 'codex' : null),
  (env) => (cfEnvSetting(env, 'AMP_CURRENT_THREAD_ID') ? 'amp' : null),
  (env) =>
    env.ANTIGRAVITY_AGENT === '1' || cfEnvSetting(env, 'ANTIGRAVITY_CONVERSATION_ID')
      ? 'antigravity'
      : null,
  (env) => (env.GEMINI_CLI === '1' ? 'gemini-agent' : null),
  (env) => (env.AUGMENT_AGENT === '1' ? 'auggie' : null),
  (env) => (env.CRUSH === '1' || env.AI_AGENT === 'crush' ? 'crush' : null),
  (env) => (env.COPILOT_CLI === '1' ? 'copilot-cli' : null),
  (env) =>
    /^kiro-[a-z]+$/.test(cfEnvSetting(env, 'AWS_SDK_UA_APP_ID') ?? '') ||
    cfEnvSetting(env, 'KIRO_SESSION_ID')
      ? 'kiro'
      : null,
  (env) =>
    typeof env.MATTERHORN_TASK === 'string' || cfEnvSetting(env, 'MATTERHORN_SESSION_ID')
      ? 'junie'
      : null,
  (env) => (env.GOOSE_TERMINAL === '1' || env.AGENT === 'goose' ? 'goose' : null),
  (env) => (env.CLINE_ACTIVE === 'true' ? 'cline' : null),
  (env) =>
    env.AI_AGENT === 'github_copilot_vscode_agent' || env.COPILOT_AGENT === '1'
      ? 'vscode-copilot-agent'
      : null,
  (env) => (cfEnvSetting(env, 'OZ_RUN_ID') ? 'warp' : null),
];

/** The coding agent cf would report, or undefined outside one. */
function cloudflareCliAgent(env: CfEnv): string | undefined {
  for (const detect of AGENT_DETECTORS) {
    const id = detect(env);
    if (id) {
      return id;
    }
  }
  // An AI_AGENT no detector claimed is still an agent, just an unnamed one.
  return cfEnvSetting(env, 'AI_AGENT') === undefined ? undefined : 'unknown';
}

/** `X-CF-CLI-Mode`: CI first, then whether both stdin and stdout are terminals. */
function cloudflareCliMode(context: CloudflareCliContext): string {
  if (context.isCI) {
    return 'ci';
  }
  return context.stdinIsTTY && context.stdoutIsTTY ? 'interactive' : 'non-interactive';
}

/** Headers cf refuses to take from CLOUDFLARE_API_HEADERS, because the request owns them. */
const PROTECTED_API_HEADERS = new Set([
  'host',
  'content-type',
  'content-encoding',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
]);

function invalidApiHeaders(reason: string): Error {
  return new Error(`CLOUDFLARE_API_HEADERS ${reason}`);
}

/** CLOUDFLARE_API_HEADERS as cf validates it: a JSON object of string header values. */
function cloudflareApiHeadersFromEnv(env: CfEnv): Headers {
  const headers = new Headers();
  const raw = env.CLOUDFLARE_API_HEADERS;
  if (!raw) {
    return headers;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidApiHeaders('must be a JSON object with string values.');
  }
  if (!isRecord(parsed)) {
    throw invalidApiHeaders('must be a JSON object with string values.');
  }
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') {
      throw invalidApiHeaders('must contain only string values.');
    }
    try {
      // cf checks with these node:http validators, which refuse control characters such as \x7f.
      validateHeaderName(name);
      validateHeaderValue(name, value);
    } catch {
      throw invalidApiHeaders('contains an invalid HTTP header name or value.');
    }
    if (PROTECTED_API_HEADERS.has(name.toLowerCase())) {
      throw invalidApiHeaders(`cannot set the protected header "${name}".`);
    }
    if (headers.has(name)) {
      throw invalidApiHeaders(`contains duplicate header "${name}".`);
    }
    headers.set(name, value);
  }
  return headers;
}

/** cf's User-Agent, which honors CLI_VERSION as cf's version module does. */
export function cloudflareCliUserAgent(env: CfEnv = process.env): string {
  return `cf-cli/${env.CLI_VERSION ?? CLOUDFLARE_CLI_VERSION}`;
}

/**
 * The headers that say which client is calling: User-Agent, mode and agent. A tail WebSocket
 * handshake sends only these: cf applies CLOUDFLARE_API_HEADERS to its API fetch alone.
 */
export function cloudflareCliIdentityHeaders(
  context: CloudflareCliContext = processContext(),
): Headers {
  const headers = new Headers({
    'User-Agent': cloudflareCliUserAgent(context.env),
    'X-CF-CLI-Mode': cloudflareCliMode(context),
  });
  const agent = cloudflareCliAgent(context.env);
  if (agent) {
    headers.set('X-CF-CLI-Agent', agent);
  }
  return headers;
}

/** Every header cf adds to a Cloudflare API request. Throws on an invalid CLOUDFLARE_API_HEADERS. */
export function cloudflareCliRequestHeaders(
  context: CloudflareCliContext = processContext(),
): Headers {
  const headers = cloudflareCliIdentityHeaders(context);
  // Last, so an operator's gateway headers win, as in cf.
  for (const [name, value] of cloudflareApiHeadersFromEnv(context.env)) {
    headers.set(name, value);
  }
  return headers;
}

/**
 * A fetch that sends cf's headers, set last as cf's own fetch wrapper does. Wraps `fetcher`, or
 * the global fetch read at call time so test doubles installed later apply. Throws here on an
 * invalid CLOUDFLARE_API_HEADERS, so a caller that treats a failed request as "unknown" still
 * stops with cf's message.
 */
export function withCloudflareCliHeaders(fetcher?: typeof fetch): typeof fetch {
  cloudflareCliRequestHeaders();
  return async (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    for (const [name, value] of cloudflareCliRequestHeaders()) {
      headers.set(name, value);
    }
    return await (fetcher ?? globalThis.fetch)(input, { ...init, headers });
  };
}
