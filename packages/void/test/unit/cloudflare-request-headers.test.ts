import { cloudflareBearerAuth } from '@void/deploy-cloudflare/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { cloudflareApiForCredentials } from '../../src/cli/cloudflare-api-client.ts';
import { fetchWithSessionBearer } from '../../src/cli/email-cloudflare.ts';
import { setD1ReadReplicationViaApi } from '../../src/cli/provision.ts';

const ci = vi.hoisted(() => ({ value: false }));
vi.mock('ci-info', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ci-info')>()),
  get isCI() {
    return ci.value;
  },
}));

/** Every variable cf reads to name a coding agent, so the host's own agent can't leak in. */
const AGENT_VARIABLES = [
  'OPENCODE',
  'QWEN_CODE_SESSION_ID',
  'PI_CODING_AGENT',
  'AI_AGENT',
  'DSH_SHELL',
  'CURSOR_AGENT',
  'CLAUDECODE',
  'CODEX_THREAD_ID',
  'AMP_CURRENT_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'GEMINI_CLI',
  'AUGMENT_AGENT',
  'CRUSH',
  'COPILOT_CLI',
  'AWS_SDK_UA_APP_ID',
  'KIRO_SESSION_ID',
  'MATTERHORN_TASK',
  'MATTERHORN_SESSION_ID',
  'GOOSE_TERMINAL',
  'AGENT',
  'CLINE_ACTIVE',
  'COPILOT_AGENT',
  'OZ_RUN_ID',
];

let sent: Array<Headers> = [];

const terminal = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

/** Test runs have no terminal, so set `isTTY` as a terminal or a pipe would. */
function setTerminal(stdin: boolean, stdout: boolean): void {
  process.stdin.isTTY = stdin;
  process.stdout.isTTY = stdout;
}

beforeEach(() => {
  sent = [];
  ci.value = false;
  for (const name of [...AGENT_VARIABLES, 'CLI_VERSION', 'CLOUDFLARE_API_HEADERS']) {
    vi.stubEnv(name, undefined);
  }
  setTerminal(false, false);
  vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(new Headers(init?.headers));
    return Response.json({ success: true, errors: [], messages: [], result: {} });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.stdin.isTTY = terminal.stdin;
  process.stdout.isTTY = terminal.stdout;
});

/** Send one request through the client the CLI builds for a deploy, and return its headers. */
async function deployRequestHeaders(): Promise<Headers> {
  const api = cloudflareApiForCredentials(
    { auth: cloudflareBearerAuth('token') },
    { apiBaseUrl: 'https://api.example.test/client/v4' },
  );
  await api.request('GET', '/user');
  return sent.at(-1)!;
}

describe("cf's request headers", () => {
  it.each([
    { name: 'CI', isCI: true, stdin: true, stdout: true, mode: 'ci' },
    { name: 'a terminal', isCI: false, stdin: true, stdout: true, mode: 'interactive' },
    { name: 'piped stdin', isCI: false, stdin: false, stdout: true, mode: 'non-interactive' },
    { name: 'piped stdout', isCI: false, stdin: true, stdout: false, mode: 'non-interactive' },
  ])('sends mode $mode in $name, with no agent header outside an agent', async (mode) => {
    ci.value = mode.isCI;
    setTerminal(mode.stdin, mode.stdout);
    const headers = await deployRequestHeaders();
    expect(headers.get('User-Agent')).toBe('cf-cli/1.1.0');
    expect(headers.get('X-CF-CLI-Mode')).toBe(mode.mode);
    expect(headers.has('X-CF-CLI-Agent')).toBe(false);
    expect(headers.get('Authorization')).toBe('Bearer token');
  });

  it.each([
    { env: { CLAUDECODE: '1' }, agent: 'claude-code' },
    { env: { AI_AGENT: 'claude-code_2-1-0_agent' }, agent: 'claude-code' },
    { env: { CODEX_THREAD_ID: 'thread' }, agent: 'codex' },
    { env: { CURSOR_AGENT: '1', CLAUDECODE: '1' }, agent: 'cursor-agent' },
    { env: { CODEX_THREAD_ID: 'false' }, agent: undefined },
    { env: { AI_AGENT: 'my-own-agent' }, agent: 'unknown' },
  ])('names the agent from $env as cf does', async ({ env, agent }) => {
    for (const [name, value] of Object.entries(env)) {
      vi.stubEnv(name, value);
    }
    const headers = await deployRequestHeaders();
    expect(headers.get('X-CF-CLI-Agent') ?? undefined).toBe(agent);
  });

  it('takes the User-Agent version from CLI_VERSION, as cf does', async () => {
    vi.stubEnv('CLI_VERSION', '9.9.9');
    expect((await deployRequestHeaders()).get('User-Agent')).toBe('cf-cli/9.9.9');
  });

  it('sends them on Cloudflare calls outside the client', async () => {
    ci.value = true;
    vi.stubEnv('CLAUDECODE', '1');
    await setD1ReadReplicationViaApi(
      {
        databaseId: 'db',
        accountId: 'acct',
        apiBaseUrl: 'https://api.example.test/client/v4',
        readReplication: true,
      },
      'token',
    );
    const headers = sent.at(-1)!;
    expect(headers.get('User-Agent')).toBe('cf-cli/1.1.0');
    expect(headers.get('X-CF-CLI-Mode')).toBe('ci');
    expect(headers.get('X-CF-CLI-Agent')).toBe('claude-code');
  });
});

describe('CLOUDFLARE_API_HEADERS', () => {
  it('adds each header last, so a gateway header can replace any other', async () => {
    vi.stubEnv(
      'CLOUDFLARE_API_HEADERS',
      JSON.stringify({ 'CF-Access-Client-Id': 'gateway', 'User-Agent': 'corp-proxy' }),
    );
    const headers = await deployRequestHeaders();
    expect(headers.get('CF-Access-Client-Id')).toBe('gateway');
    expect(headers.get('User-Agent')).toBe('corp-proxy');
    expect(headers.get('X-CF-CLI-Mode')).toBe('non-interactive');
  });

  it.each([
    ['not json', 'must be a JSON object with string values.'],
    ['["a"]', 'must be a JSON object with string values.'],
    ['{"X-Count":1}', 'must contain only string values.'],
    ['{"Bad Name":"x"}', 'contains an invalid HTTP header name or value.'],
    [JSON.stringify({ 'X-A': 'a\u0001b' }), 'contains an invalid HTTP header name or value.'],
    [JSON.stringify({ 'X-A': 'a\u007fb' }), 'contains an invalid HTTP header name or value.'],
    ['{"Content-Type":"text/plain"}', 'cannot set the protected header "Content-Type".'],
    ['{"X-A":"1","x-a":"2"}', 'contains duplicate header "x-a".'],
  ])("refuses %s with cf's message and sends nothing", async (value, reason) => {
    vi.stubEnv('CLOUDFLARE_API_HEADERS', value);
    await expect(deployRequestHeaders()).rejects.toThrow(`CLOUDFLARE_API_HEADERS ${reason}`);
    expect(sent).toEqual([]);
  });
});

describe('every Cloudflare request outside the deploy client', () => {
  const base = 'https://api.example.test/client/v4';

  it('sends CLOUDFLARE_API_HEADERS with the email session bearer', async () => {
    vi.stubEnv('CLOUDFLARE_API_HEADERS', JSON.stringify({ 'X-Gateway': 'gateway' }));
    const reply = await fetchWithSessionBearer(
      undefined,
      'bearer',
      'GET',
      '/zones',
      undefined,
      base,
    );
    expect(reply.ok).toBe(true);
    expect(sent.at(-1)!.get('X-Gateway')).toBe('gateway');
    expect(sent.at(-1)!.get('Authorization')).toBe('Bearer bearer');
  });

  it('sends CLOUDFLARE_API_HEADERS with D1 read replication', async () => {
    vi.stubEnv('CLOUDFLARE_API_HEADERS', JSON.stringify({ 'X-Gateway': 'gateway' }));
    await setD1ReadReplicationViaApi(
      { databaseId: 'db', accountId: 'acct', apiBaseUrl: base, readReplication: true },
      'token',
    );
    expect(sent.at(-1)!.get('X-Gateway')).toBe('gateway');
  });

  it('stops on an invalid CLOUDFLARE_API_HEADERS instead of reporting a failed request', async () => {
    vi.stubEnv('CLOUDFLARE_API_HEADERS', 'not json');
    await expect(
      fetchWithSessionBearer(undefined, 'bearer', 'GET', '/zones', undefined, base),
    ).rejects.toThrow('CLOUDFLARE_API_HEADERS must be a JSON object with string values.');
    expect(sent).toEqual([]);
  });
});
