/**
 * `SecurityScanControl`: the scanner controller's RPC into the API (design doc 0095).
 * Only the installation's controller holds this binding; its `props` name the
 * installation, and scan id + attempt come from the controller, never the container.
 * Every call is fenced by `attempt` (spec §6.2, T10).
 */
import { deadline } from '@void/deploy-core/async';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { getPlatformCapabilities } from '../capabilities.ts';
import { createDb } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { withFeatureSettings } from '../feature-settings.ts';
import { confirmFeatureSettings } from '../installation-record.ts';
import {
  securityScannerIdentity,
  securityScannerTarget,
} from '../provisioning/security-scanner.ts';
import type { SecurityScannerIdentity } from '../provisioning/security-scanner.ts';
import type { ScanFence, ScanResultReport } from '../security-scanner-controller-runtime.ts';
import { checkScanFence } from './fence.ts';
import { reportSecurityScanToGitHub } from './github-check.ts';
import { ingestSecurityScanResult } from './ingest.ts';
import { prepareSecurityScanInput } from './input/prepare.ts';
import { handleSecurityModelRequest, securityModelProxyDeps } from './model-proxy.ts';
import { recheckPublicRequestForScan } from './public-gate-flow.ts';
import {
  deleteSecurityRuntimeCopyForScan,
  noteSecurityRuntimeCopyOutcome,
  prepareSecurityRuntimeCopy,
} from './runtime-copy.ts';
import type { SecurityCopyOutcome } from './runtime-copy.ts';

export { checkScanFence, judgeScanFence } from './fence.ts';

const UNAVAILABLE: ScanFence = { ok: false, reason: 'unavailable' };
/** How long a controller waits for `input()` (its `INPUT_TIMEOUT_MS`), when it sends no time. */
const INPUT_WAIT_MS = 120_000;

function logFailure(what: string, scanId: string, attempt: number, error: unknown): void {
  console.error(`[security-scan] ${what}`, {
    scanId,
    attempt,
    error: error instanceof Error ? error.message : String(error),
  });
}

export class SecurityScanControl extends WorkerEntrypoint<
  ApiEnv['Bindings'],
  SecurityScannerIdentity
> {
  /** Keeps the Worker alive for best-effort work after the call returns. */
  private later(work: Promise<unknown>): void {
    try {
      this.ctx.waitUntil(work);
    } catch {
      // No execution context (a unit test): the work is already running.
      void work;
    }
  }

  /**
   * The bindings a call from this installation's scanner may use, with the current feature
   * settings, or null when the binding props name another caller or security audits are off.
   */
  private async trustedEnv(scanId: unknown, attempt: unknown): Promise<ApiEnv['Bindings'] | null> {
    const expected = securityScannerIdentity(securityScannerTarget(this.env).installationKey);
    const props = this.ctx.props;
    if (
      props?.protocol !== expected.protocol ||
      props.installation !== expected.installation ||
      typeof scanId !== 'string' ||
      scanId.length === 0 ||
      scanId.length > 64 ||
      typeof attempt !== 'number' ||
      !Number.isSafeInteger(attempt) ||
      attempt <= 0
    ) {
      return null;
    }
    // The controller ends the scan when a call gets no bindings.
    const env = await confirmFeatureSettings(await withFeatureSettings(this.env), 'securityAudits');
    return getPlatformCapabilities(env).securityAudits ? env : null;
  }

  async heartbeat(scanId: string, attempt: number): Promise<ScanFence> {
    const env = await this.trustedEnv(scanId, attempt);
    if (!env) {
      return UNAVAILABLE;
    }
    return checkScanFence(createDb(env.HYPERDRIVE.connectionString), scanId, attempt);
  }

  /**
   * The scan input tar, or `null` (fenced off or missing: `input_unavailable`). The
   * controller stops waiting after `timeoutMs`; building the input stops then too.
   */
  async input(
    scanId: string,
    attempt: number,
    timeoutMs?: number,
  ): Promise<ReadableStream<Uint8Array> | null> {
    const env = await this.trustedEnv(scanId, attempt);
    if (!env) {
      return null;
    }
    const db = createDb(env.HYPERDRIVE.connectionString);
    if (!(await checkScanFence(db, scanId, attempt)).ok) {
      return null;
    }
    const wait =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
        ? Math.min(Math.max(0, timeoutMs), INPUT_WAIT_MS)
        : INPUT_WAIT_MS;
    using signal = deadline(wait, {
      reason: () => new Error(`the scanner controller stopped waiting after ${wait / 1000} s`),
    });
    try {
      const input = await prepareSecurityScanInput(env, db, scanId, attempt, signal);
      if (input === null) {
        // A scan with nothing to send is stored here (`no changes`, backlog only).
        await recheckPublicRequestForScan(env, db, scanId);
        this.later(reportSecurityScanToGitHub(env, db, scanId));
      }
      return input;
    } catch (error) {
      logFailure('scan input could not be built', scanId, attempt, error);
      return null;
    }
  }

  /** The attempt's runtime copy (M30, spec §8.6); without one the scan is static-only. */
  async copy(scanId: string, attempt: number): Promise<SecurityCopyOutcome> {
    const env = await this.trustedEnv(scanId, attempt);
    if (!env) {
      return { ok: false, reason: 'fence' };
    }
    const db = createDb(env.HYPERDRIVE.connectionString);
    let outcome: SecurityCopyOutcome;
    try {
      outcome = await prepareSecurityRuntimeCopy(env, db, scanId, attempt);
    } catch (error) {
      logFailure('runtime copy could not be made', scanId, attempt, error);
      outcome = { ok: false, reason: 'create_failed' };
    }
    try {
      // A copy that was wanted and not made shows as a coverage note, not only in a log.
      await noteSecurityRuntimeCopyOutcome(db, scanId, attempt, outcome);
    } catch (error) {
      logFailure('runtime copy note could not be stored', scanId, attempt, error);
    }
    return outcome;
  }

  /** The model proxy: every model call of this scan attempt (spec §15.1). */
  async model(scanId: string, attempt: number, request: Request): Promise<Response> {
    const env = await this.trustedEnv(scanId, attempt);
    if (!env) {
      return new Response('forbidden', { status: 403 });
    }
    return handleSecurityModelRequest(securityModelProxyDeps(env), scanId, attempt, request);
  }

  /** Result ingest: `ok: true` once stored or requeued, so the container can go. */
  async result(
    scanId: string,
    attempt: number,
    report: ScanResultReport,
  ): Promise<{ ok: boolean }> {
    const env = await this.trustedEnv(scanId, attempt);
    if (!env) {
      return { ok: false };
    }
    try {
      const db = createDb(env.HYPERDRIVE.connectionString);
      const ingested = await ingestSecurityScanResult(env, db, scanId, attempt, {
        status: report?.status,
        findings: typeof report?.findings === 'string' ? report.findings : null,
      });
      if (ingested.ok) {
        // The attempt is over (stored or requeued): its copy goes now; the reaper retries.
        this.later(
          Promise.resolve()
            .then(() => deleteSecurityRuntimeCopyForScan(env, scanId, attempt))
            .catch((error: unknown) => {
              logFailure('runtime copy delete failed', scanId, attempt, error);
            }),
        );
      }
      if (ingested.ok && ingested.kind === 'stored') {
        // The public gate judges the stored result (a gate scan, or any scan of the live deployment).
        await recheckPublicRequestForScan(env, db, scanId);
        // Hosted only (M28): the `Void Security Audit` check, off the RPC path.
        this.later(reportSecurityScanToGitHub(env, db, scanId));
      }
      return { ok: ingested.ok };
    } catch (error) {
      logFailure('scan result could not be stored', scanId, attempt, error);
      return { ok: false };
    }
  }
}
