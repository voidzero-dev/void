import { spawnSync } from 'node:child_process';
import { readFileSync, writeSync } from 'node:fs';
import { findEnvFile } from '../codegen/env-types.ts';
import type { SelfHostSchemaFacts, SelfHostSchemaFailureReason } from './env-validation.ts';

/**
 * Runs the project's env.ts for a deploy in a child process, so each check evaluates the
 * file and everything it imports as they are now, not as Node cached them before the build.
 * The caller passes the build env with deploy credentials removed. Three operations: `facts`
 * (server and required key names) and `validate-emitted` (emitted vars that fail the
 * schema) for a self-host deploy, and `validate-managed` (missing and invalid keys) for a
 * managed one. The child writes its result to fd 3 and its stdout/stderr are ignored, so
 * user output cannot corrupt the result or print a secret into the deploy log.
 * Anything unexpected fails closed.
 */

/** argv[2] marker that runs this module as the child. */
const PROBE_MARKER = '__void-deploy-env-schema-probe__';

const RESULT_FD = 3;

type EnvSchemaProbeOp = 'facts' | 'validate-emitted' | 'validate-managed';

export type EnvSchemaProbeInput = { root: string; emittedVars?: Record<string, unknown> };

export type ManagedEnvProbeInput = {
  root: string;
  remoteSecrets: Array<string>;
  workerVars?: Record<string, string>;
};

type ChildInput = { op: EnvSchemaProbeOp; root: string; varsOnStdin: boolean };

export type EnvSchemaProbeResult =
  | { kind: 'ok'; facts: SelfHostSchemaFacts }
  | { kind: 'schema-error'; reason: SelfHostSchemaFailureReason };

export type EnvSchemaValidateResult =
  | { kind: 'invalid-keys'; invalidKeys: Array<string> }
  | { kind: 'schema-error'; reason: SelfHostSchemaFailureReason };

/** The keys that stop a managed deploy. An app without a schema has none. */
export type ManagedEnvReport = {
  missing: Array<string>;
  invalid: Array<{ key: string; messages: Array<string> }>;
};

type ManagedEnvProbeResult =
  | { kind: 'managed-report'; report: ManagedEnvReport }
  | { kind: 'managed-error'; message: string };

type EnvSchemaProbeRawResult =
  | EnvSchemaProbeResult
  | EnvSchemaValidateResult
  | ManagedEnvProbeResult;

export type EnvSchemaProbeSpawnResult = {
  status: number | null;
  fd3: string | null;
  error?: Error | null;
  signal?: NodeJS.Signals | null;
};

export type EnvSchemaProbeSpawn = (
  command: string,
  args: Array<string>,
  options: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
) => EnvSchemaProbeSpawnResult;

const defaultSpawn: EnvSchemaProbeSpawn = (command, args, options) => {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    stdio: [options.input === undefined ? 'ignore' : 'pipe', 'ignore', 'ignore', 'pipe'],
    encoding: 'utf8',
  });
  const fd3 = result.output?.[RESULT_FD];
  return {
    status: result.status,
    fd3: typeof fd3 === 'string' ? fd3 : fd3 === null || fd3 === undefined ? null : String(fd3),
    error: result.error ?? null,
    signal: result.signal ?? null,
  };
};

/** Run this module as the child for one operation and parse its fd-3 result. */
async function spawnEnvSchemaProbe(
  op: EnvSchemaProbeOp,
  root: string,
  /** Sent as JSON on stdin, which keeps values out of the child's arguments. */
  stdin: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv,
  spawn: EnvSchemaProbeSpawn,
): Promise<EnvSchemaProbeRawResult> {
  const childInput: ChildInput = { op, root, varsOnStdin: stdin !== undefined };
  const self = import.meta.filename;
  const result = spawn(process.execPath, [self, PROBE_MARKER, JSON.stringify(childInput)], {
    cwd: root,
    env,
    input: JSON.stringify(stdin),
  });
  if (result.error) {
    throw new Error(`could not spawn the env-schema probe: ${result.error.message}`);
  }
  if (result.signal) {
    throw new Error(`the env-schema probe was killed by signal ${result.signal}`);
  }
  if (result.status !== 0) {
    throw new Error(`the env-schema probe exited with code ${String(result.status)}.`);
  }
  const parsed = parseProbeResult(result.fd3 ?? '');
  if (!parsed) {
    throw new Error('the env-schema probe produced no parseable result.');
  }
  return parsed;
}

/** Runs before the build so a broken env.ts fails before any account operation. */
export async function resolveEnvSchemaFactsViaSubprocess(
  input: EnvSchemaProbeInput,
  env: NodeJS.ProcessEnv,
  spawn: EnvSchemaProbeSpawn = defaultSpawn,
): Promise<EnvSchemaProbeResult> {
  // File discovery executes no project code. An absent schema has no validators
  // to isolate; use the same resolver as the child, including sourceDir/extensions.
  if (findEnvFile(input.root) === null) {
    return { kind: 'ok', facts: { hasSchema: false, serverKeys: [], requiredKeys: [] } };
  }
  const result = await spawnEnvSchemaProbe('facts', input.root, undefined, env, spawn);
  if (result.kind !== 'ok' && result.kind !== 'schema-error') {
    // The `facts` operation emits nothing else; treat it as an infra fault.
    throw new Error('the env-schema probe returned an unexpected result for the facts operation.');
  }
  return result;
}

/** Runs after the build so it validates exactly the vars the Worker ships. */
export async function validateEmittedVarsViaSubprocess(
  input: EnvSchemaProbeInput,
  env: NodeJS.ProcessEnv,
  spawn: EnvSchemaProbeSpawn = defaultSpawn,
): Promise<EnvSchemaValidateResult> {
  const result = await spawnEnvSchemaProbe(
    'validate-emitted',
    input.root,
    input.emittedVars,
    env,
    spawn,
  );
  if (result.kind !== 'invalid-keys' && result.kind !== 'schema-error') {
    // The `validate-emitted` operation emits nothing else; treat it as infra.
    throw new Error(
      'the env-schema probe returned an unexpected result for the validate-emitted operation.',
    );
  }
  return result;
}

/**
 * Validate a managed deploy's env: client values from `env`, server keys by remote secret name.
 * Throws the child's own error, such as an env.ts that does not load.
 */
export async function validateManagedEnvViaSubprocess(
  { root, remoteSecrets, workerVars }: ManagedEnvProbeInput,
  env: NodeJS.ProcessEnv,
): Promise<ManagedEnvReport> {
  const stdin = { remoteSecrets, workerVars };
  const result = await spawnEnvSchemaProbe('validate-managed', root, stdin, env, defaultSpawn);
  if (result.kind === 'managed-error') {
    throw new Error(result.message);
  }
  if (result.kind !== 'managed-report') {
    throw new Error(
      'the env-schema probe returned an unexpected result for the validate-managed operation.',
    );
  }
  return result.report;
}

function parseProbeResult(fd3: string): EnvSchemaProbeRawResult | undefined {
  const trimmed = fd3.trim();
  if (!trimmed) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') {
    return undefined;
  }
  const record = parsed as {
    kind?: unknown;
    facts?: unknown;
    reason?: unknown;
    invalidKeys?: unknown;
    report?: unknown;
    message?: unknown;
  };
  if (record.kind === 'ok' && isSchemaFacts(record.facts)) {
    return { kind: 'ok', facts: record.facts };
  }
  if (
    record.kind === 'invalid-keys' &&
    Array.isArray(record.invalidKeys) &&
    record.invalidKeys.every((k) => typeof k === 'string')
  ) {
    return { kind: 'invalid-keys', invalidKeys: record.invalidKeys };
  }
  if (
    record.kind === 'schema-error' &&
    (record.reason === 'schema-load-failed' || record.reason === 'schema-validation-error')
  ) {
    return { kind: 'schema-error', reason: record.reason };
  }
  if (record.kind === 'managed-report' && isManagedEnvReport(record.report)) {
    return { kind: 'managed-report', report: record.report };
  }
  if (record.kind === 'managed-error' && typeof record.message === 'string') {
    return { kind: 'managed-error', message: record.message };
  }
  return undefined;
}

function isSchemaFacts(value: unknown): value is SelfHostSchemaFacts {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const f = value as { hasSchema?: unknown; serverKeys?: unknown; requiredKeys?: unknown };
  return (
    typeof f.hasSchema === 'boolean' &&
    Array.isArray(f.requiredKeys) &&
    f.requiredKeys.every((k) => typeof k === 'string') &&
    Array.isArray(f.serverKeys) &&
    f.serverKeys.every((k) => typeof k === 'string')
  );
}

function isManagedEnvReport(value: unknown): value is ManagedEnvReport {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const report = value as { missing?: unknown; invalid?: unknown };
  return (
    Array.isArray(report.missing) &&
    report.missing.every((key) => typeof key === 'string') &&
    Array.isArray(report.invalid) &&
    report.invalid.every(
      (entry: { key?: unknown; messages?: unknown } | null) =>
        typeof entry?.key === 'string' &&
        Array.isArray(entry.messages) &&
        entry.messages.every((message) => typeof message === 'string'),
    )
  );
}

function emitResult(result: EnvSchemaProbeRawResult): void {
  writeSync(RESULT_FD, JSON.stringify(result));
}

async function runFactsChild(root: string): Promise<void> {
  const { deriveSelfHostSchemaFacts, SelfHostSchemaError } = await import('./env-validation.ts');
  try {
    const facts = await deriveSelfHostSchemaFacts(root);
    emitResult({ kind: 'ok', facts });
  } catch (err) {
    if (err instanceof SelfHostSchemaError) {
      emitResult({ kind: 'schema-error', reason: err.reason });
      return;
    }
    throw err;
  }
}

/** The parent already found the emitted config, so a read failure here fails closed. */
async function runValidateEmittedChild({ root, varsOnStdin }: ChildInput): Promise<void> {
  const { computeInvalidEmittedKeys, readEmittedWorkerVars, SelfHostSchemaError } =
    await import('./env-validation.ts');
  const emitted = varsOnStdin
    ? { ok: true as const, vars: JSON.parse(readFileSync(0, 'utf8')) as Record<string, unknown> }
    : readEmittedWorkerVars(root);
  if (!emitted.ok) {
    emitResult({ kind: 'schema-error', reason: 'schema-load-failed' });
    return;
  }
  try {
    const invalidKeys = await computeInvalidEmittedKeys(root, emitted.vars);
    emitResult({ kind: 'invalid-keys', invalidKeys });
  } catch (err) {
    if (err instanceof SelfHostSchemaError) {
      emitResult({ kind: 'schema-error', reason: err.reason });
      return;
    }
    throw err;
  }
}

async function runValidateManagedChild(root: string): Promise<void> {
  const { validateProdEnv } = await import('./env-validation.ts');
  const input = JSON.parse(readFileSync(0, 'utf8')) as Omit<ManagedEnvProbeInput, 'root'>;
  try {
    const { report } = await validateProdEnv(root, { productionOnly: true, ...input });
    // The full report also holds the resolved values, which stay in this process.
    const { missing, invalid } = report;
    emitResult({ kind: 'managed-report', report: { missing, invalid } });
  } catch (err) {
    emitResult({
      kind: 'managed-error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function runEnvSchemaProbeChild(rawInput: string): Promise<void> {
  const input = JSON.parse(rawInput) as ChildInput;
  if (input.op === 'validate-emitted') {
    await runValidateEmittedChild(input);
    return;
  }
  if (input.op === 'validate-managed') {
    await runValidateManagedChild(input.root);
    return;
  }
  await runFactsChild(input.root);
}

// Child entry. Any unexpected failure exits nonzero; the parent fails closed on that.
if (process.argv[2] === PROBE_MARKER) {
  await runEnvSchemaProbeChild(process.argv[3] ?? 'null').then(
    () => process.exit(0),
    () => process.exit(1),
  );
}
