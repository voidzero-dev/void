import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import type { VoidConfig } from '../config.ts';
import type { runMySqlMigrations } from '../migrations/runner-mysql.ts';
import type { runPgMigrations } from '../migrations/runner-pg.ts';
import type { EmailHandlersScan } from '../router/email.ts';
import type { CloudflareExecution } from './cloudflare-executor.ts';
import type { RecordedReadinessEnv } from './cloudflare-readiness.ts';
import type { DeployProgress } from './deploy-progress.ts';
import type { renderAddressMap } from './email-cloudflare.ts';
import type { EmailDns, EmailFetch } from './email-cloudflare.ts';
import type {
  EnvSchemaProbeInput,
  EnvSchemaProbeResult,
  EnvSchemaValidateResult,
} from './env-schema-probe.ts';
import type { CliLogger } from './log-file.ts';
import type { DeploymentPlatform } from './project.ts';
import type { DeployEvent, DeployTargetAdapter } from './types.ts';

export type DeployVerification = { ok: true; reason?: never } | { ok: false; reason: string };

export type RunDeployOptions = {
  /** Accepted the existing-Worker handoff in this invocation. */
  reuseExistingWorker?: boolean;
  projectSlug?: string;
  dir?: string;
  spa?: boolean;
  skipBuild?: boolean;
  /** Deploy without applying application or authentication database migrations. */
  skipMigrations?: boolean;
  debug?: boolean;
  platform?: Exclude<DeploymentPlatform, 'none'>;
  provision?: boolean;
  /**
   * Native Cloudflare email: fail the deploy — before any upload — instead of continuing
   * without email when the mail domain is not set up and the step cannot finish it
   * (CI / non-TTY, a blocker, a declined prompt). `--platform cloudflare` only.
   */
  requireEmail?: boolean;
  /** Publish an existing Worker with Durable Objects or Workflows atomically after explicit operator choice. */
  atomic?: boolean;
  /** Maximum readiness probe attempts for Cloudflare deployments (`--platform cloudflare`). */
  readinessAttempts?: number;
  /**
   * Create or update this named Cloudflare Preview instead of deploying production.
   * `--platform cloudflare` only; production traffic is never changed.
   */
  preview?: string;
  /** Print the deployment result as one JSON record on stdout; logs go to stderr. */
  json?: boolean;
  /**
   * Internal: receives the `--json` result record. Only the `--json` child process sets it; its
   * stdout is the parent's stderr.
   */
  writeResult?: (text: string) => void;
  /**
   * Internal: the operator's readiness input, recorded before project code ran.
   * `--platform cloudflare` only.
   */
  readinessEnv?: RecordedReadinessEnv;
};

type DeployDoneEvent = Extract<DeployEvent, { event: 'done' }>;

export type StreamDeployResult = DeployDoneEvent;

export type ResourceSummary = {
  type?: string;
};

/**
 * A pin of every desired id-bearing binding's IDENTITY, keyed `<field>:<binding>` (the config
 * section joined to the binding — both fixed/identifier-shaped, so the pair never collides),
 * captured from the root config AFTER provision/drift resolves every real id and BEFORE the
 * untrusted `vite build` runs. The remote-migrate assert and the emitted-config check both
 * compare against THIS map, so the id defense is symmetric with the pinned `account_id` — see
 * {@link snapshotBindingIdentities}.
 */
export type BindingIdentitySnapshot = Map<string, string>;

/** Runs one Cloudflare operation against the deploy's pinned account and API. */
export type CloudflareDeployRun = (
  operation: CloudflareOperation,
  opts: Pick<CloudflareExecution, 'capture' | 'input' | 'buildOutput'>,
) => CloudflareCommandResult | Promise<CloudflareCommandResult>;

/**
 * The external boundaries of {@link runCloudflareDeploy}. Each defaults to the real one; tests
 * replace them to run the whole deploy without a Cloudflare account, a build or a terminal.
 * Everything else the deploy does runs for real against these.
 */
export interface CloudflareDeployDeps {
  /** Run one Cloudflare operation (default: the in-process executor against the Cloudflare API). */
  runCloudflare?: (
    operation: CloudflareOperation,
    execution: Omit<CloudflareExecution, 'root'>,
  ) => CloudflareCommandResult | Promise<CloudflareCommandResult>;
  /** Run the project's build. Throws or rejects on a nonzero build. */
  runBuild?: (env: NodeJS.ProcessEnv, progress?: DeployProgress) => void | Promise<void>;
  /** Run a static/SPA/SSG preset build command. Throws or rejects on a nonzero build. */
  runStaticBuild?: (
    command: string,
    env: NodeJS.ProcessEnv,
    progress?: DeployProgress,
  ) => void | Promise<void>;
  /**
   * Read the env-INSENSITIVE schema facts (server and required key names) by importing env.ts
   * in an uncredentialed subprocess, so the parent runs no project code. A `schema-error`
   * fails the deploy closed.
   */
  resolveSchemaFacts?: (
    input: EnvSchemaProbeInput,
    env: NodeJS.ProcessEnv,
  ) => EnvSchemaProbeResult | Promise<EnvSchemaProbeResult>;
  /**
   * Validate the emitted Worker `vars` against the schema's validators in the same subprocess,
   * returning the FAILING key NAMES only.
   */
  validateEmittedVars?: (
    input: EnvSchemaProbeInput,
    env: NodeJS.ProcessEnv,
  ) => EnvSchemaValidateResult | Promise<EnvSchemaValidateResult>;
  /** Apply PostgreSQL migrations to `DATABASE_URL`. */
  applyPostgresMigrations?: typeof runPgMigrations;
  /** Apply MySQL migrations to `DATABASE_URL`. */
  applyMySqlMigrations?: typeof runMySqlMigrations;
  /** Ask whether to enable ISR caching during the existing Worker handoff. */
  confirmIsrSetup?: (message: string) => Promise<boolean>;
  /** Ask the one-Enter email setup question. A cancelled prompt is `false`. */
  confirmEmailSetup?: (message: string) => Promise<boolean>;
  /** Whether the run is non-interactive (default: Wrangler's own CI / non-TTY detection). */
  isCI?: boolean;
  /** Public-DNS probes for the email preflight (default: `node:dns/promises`). */
  emailDns?: EmailDns;
  /** Leave the process with this code (tests assert the code without halting). */
  exit?: (code: number) => never;
}

/** {@link CloudflareDeployDeps} with every default resolved once, at the deploy's entry. */
export type ResolvedCloudflareDeployDeps = Required<CloudflareDeployDeps> & {
  /**
   * Whether the deploy stages a Build Output and uploads it straight to the Cloudflare API.
   * False when `runCloudflare` is replaced, so the replacement sees the upload too.
   */
  stagesBuildOutput: boolean;
};

export type CloudflareAuthSecretFailureReason =
  | 'uploader-changed'
  | 'list-failed'
  | 'put-failed'
  | 'verification-failed';

/** A column the emitted auth schema requires, with the constraints that carry correctness. */
type RequiredAuthColumn = {
  column: string;
  /** The emitted field is `unique: true` — a duplicate row here is a duplicate auth identity. */
  unique: boolean;
  /**
   * The emitted field is `required: true` — the column must be NOT NULL. `PRAGMA
   * table_info.notnull` answers this directly, with one exception: the `INTEGER PRIMARY KEY`
   * rowid alias reports `notnull = 0` yet SQLite assigns a rowid on a NULL insert, so it can
   * never hold NULL and must not be rejected. A true alias is identified by the ABSENCE of an
   * `origin = 'pk'` row in `PRAGMA index_list`, not by its declared type — `INTEGER PRIMARY
   * KEY DESC` declares the same type but is no alias and really does store NULL.
   */
  required?: boolean;
  /**
   * This is the table's implicit `id` — the row identity every auth foreign key points at.
   * SQLite requires a PARENT KEY to be uniquely constrained (a PRIMARY KEY or a UNIQUE
   * constraint/index), so an `id` that is an ordinary column cannot carry the auth schema's
   * foreign keys. `PRAGMA foreign_key_check` is the authority on whether an EXISTING foreign
   * key's parent key is usable, but it only validates foreign keys that were actually
   * declared — a child table that declares none at all comes back clean. This flag is
   * therefore asserted on its own, so a non-unique `id` is caught even before any child
   * references it.
   */
  primaryKey?: boolean;
  /** The emitted field carries `references` — the parent table + column it must point at. */
  references?: { table: string; column: string };
};

/**
 * One row of `PRAGMA table_info`. `type` is the type the migration DECLARED, echoed back — one
 * of the conditions for recognizing the `INTEGER PRIMARY KEY` rowid alias, which no column of
 * this PRAGMA distinguishes from an ordinary nullable primary key on its own (`PRAGMA
 * index_list` supplies the discriminator).
 */
export type TableInfoRow = { name: string; type: string | null; notnull: number; pk: number };

/** One table of the emitted auth schema, reduced to what the migrations must reproduce. */
export type RequiredAuthTable = {
  table: string;
  columns: Array<RequiredAuthColumn>;
};

/** What the post-deploy address map prints — the input of {@link renderAddressMap}. */
export type EmailAddressMapInput = Parameters<typeof renderAddressMap>[0];

export interface CloudflareEmailStepInput {
  root: string;
  configPath: string;
  voidConfig: VoidConfig;
  /** The pre-probe root config (step 3) — `send_email` / `addresses` are read from it. */
  rootConfig: Record<string, unknown>;
  handlers: EmailHandlersScan;
  workerName: string;
  accountId: string;
  /** The pinned API base URL; the email step's bearer requests use it like every other Cloudflare request. */
  apiBaseUrl: string;
  runWrangler: CloudflareDeployRun;
  /** wrangler's gate ({@link isWranglerNonInteractiveOrCI}) or the test override. */
  nonInteractive: boolean;
  confirm: (message: string) => Promise<boolean>;
  /** Sends each request; defaults to the global `fetch`. A test double goes here. */
  fetchImpl?: EmailFetch;
  dns: EmailDns;
}

export interface CloudflareEmailStepResult {
  /**
   * True when the step FINISHED: every row read ready, or the one Enter applied the rest.
   * What `--require-email` gates on. A worker can still SHIP with email (the `SEND_EMAIL`
   * binding committed) on a branch that returns false — `map` says so.
   */
  satisfied: boolean;
  /** True when the root wrangler config was rewritten — the caller re-parses `rootConfig`. */
  configWritten: boolean;
  /** Stop before project code, the build, or upload; used for an ambiguous DNS handoff. */
  abortDeploy?: true;
  /** The post-deploy address map, when the worker ships with the binding; `null` otherwise. */
  map: EmailAddressMapInput | null;
}

export type RunDeployTargetAdapter = Pick<
  DeployTargetAdapter<RunDeployOptions, CliLogger>,
  'target' | 'deploy'
>;

export type PrerenderSourceInputs = {
  /** `pages/` exists — file-based pages contribute static + `getPrerenderPaths()` paths. */
  hasPages: boolean;
  /** A custom SSR entry exists — it may export a top-level `getPrerenderPaths()`. */
  hasSsrEntry: boolean;
  /** `routing.prerender` from void.config.ts — compiled in as explicit paths. */
  explicitPrerenderPaths: ReadonlyArray<string> | undefined;
};

export type NonPageBackendInputs = {
  hasRoutes: boolean;
  hasMiddleware: boolean;
  hasWebSockets: boolean;
  hasEmail: boolean;
  authEnabled: boolean;
  hasLive: boolean;
};

export type ApplyDeployEventResult =
  | { kind: 'continue' }
  | { kind: 'start'; deploymentId: string }
  | { kind: 'restore_point'; bookmark: string }
  | { kind: 'done'; event: DeployDoneEvent }
  | { kind: 'error'; message: string; step: string; causes?: Array<string> };
