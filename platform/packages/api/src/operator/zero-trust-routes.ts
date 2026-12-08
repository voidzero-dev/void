import { Hono } from 'hono';
import { getProject } from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { SecurityApiError } from '../security/errors.ts';
import {
  assertPublicGateOff,
  openPublicRequestView,
  publicGateIsOn,
  publicRequestView,
} from '../security/public-gate.ts';
import {
  ZeroTrustCloudflareError,
  ZeroTrustPublicPathOverrideUnsupportedError,
} from '../zero-trust/cloudflare.ts';
import {
  ZeroTrustConfigurationError,
  ZeroTrustSavedConfigurationError,
  normalizeZeroTrustConfigureInput,
  readZeroTrustConfigurationStrict,
  redactedZeroTrustConfiguration,
} from '../zero-trust/configuration.ts';
import { ZeroTrustUnavailableError } from '../zero-trust/errors.ts';
import {
  allowPublicProjectsPlatformZeroTrust,
  checkProtectedProjectsOnly,
  configurePlatformZeroTrust,
  disablePlatformZeroTrust,
  reconcilePlatformZeroTrust,
} from '../zero-trust/installation.ts';
import { reconcileProjectZeroTrust, setProjectZeroTrustProtection } from '../zero-trust/project.ts';
import { getProjectZeroTrustState, operatorProjectZeroTrustState } from '../zero-trust/state.ts';
import { zeroTrustStatus } from '../zero-trust/status.ts';
import { dryRun, OperatorError, preview, readBody } from './common.ts';

export const zeroTrustOperatorRoutes = new Hono<ApiEnv>();

async function requireOperatorProject(db: Db, projectId: string, active: boolean): Promise<void> {
  const project = await getProject(db, projectId);
  if (!project) {
    throw new OperatorError(404, 'Project not found.', 'not_found');
  }
  if (active && project.status === 'deleting') {
    throw new OperatorError(409, 'Project is being deleted.', 'project_deleting');
  }
}

/** Map Zero Trust failures for operators; the admin UI uses the same mapping. */
export function zeroTrustOperatorError(error: unknown, failure: string): OperatorError {
  if (error instanceof SecurityApiError) {
    // The public gate refuses an installation disable or public-only switch (spec §5.5).
    return new OperatorError(error.status, error.message, error.code, error.details);
  }
  if (error instanceof ZeroTrustSavedConfigurationError) {
    // Stored state, not the request, is wrong; retrying the request cannot help.
    return new OperatorError(500, error.message, 'invalid_saved_zero_trust_configuration');
  }
  if (error instanceof ZeroTrustConfigurationError) {
    return new OperatorError(400, error.message, 'invalid_zero_trust_configuration');
  }
  if (error instanceof ZeroTrustPublicPathOverrideUnsupportedError) {
    return new OperatorError(409, error.message, 'public_path_override_unsupported');
  }
  if (error instanceof ZeroTrustUnavailableError) {
    return new OperatorError(error.status, error.message, 'zero_trust_unavailable');
  }
  if (error instanceof ZeroTrustCloudflareError && [401, 403].includes(error.status)) {
    console.error(`[zero-trust] ${failure}`, error);
    return new OperatorError(
      502,
      'Cloudflare rejected the Zero Trust API token.',
      'zero_trust_reconciliation_failed',
    );
  }
  console.error(`[zero-trust] ${failure}`, error);
  return new OperatorError(
    502,
    'Cloudflare Zero Trust reconciliation failed. Inspect the saved status before retrying.',
    'zero_trust_reconciliation_failed',
  );
}

function operationError(error: unknown): never {
  throw zeroTrustOperatorError(error, 'operator operation failed');
}

zeroTrustOperatorRoutes.get('/zero-trust', async (context) =>
  context.json(
    await zeroTrustStatus(context.env, context.get('db'), {
      check: context.req.query('check') === 'true',
    }),
  ),
);

function isAllowPublicProjectsOnlyRequest(body: Record<string, unknown>): boolean {
  if (body.protectedProjectsOnly !== false) {
    return false;
  }
  const hasIdps = Array.isArray(body.identityProviderIds) && body.identityProviderIds.length > 0;
  const hasPolicies = Array.isArray(body.policyIds) && body.policyIds.length > 0;
  return (
    !body.apiToken &&
    !hasIdps &&
    !hasPolicies &&
    body.publicAccess === undefined &&
    body.protectNewProjects === undefined &&
    body.existingProjects === undefined &&
    body.healthAccessMode === undefined
  );
}

zeroTrustOperatorRoutes.post('/zero-trust/configure', async (context) => {
  const body = await readBody(context);
  if (isAllowPublicProjectsOnlyRequest(body)) {
    if (dryRun(body)) {
      const saved = await readZeroTrustConfigurationStrict(context.get('db'));
      if (!saved) {
        operationError(new ZeroTrustUnavailableError('Project Zero Trust is not configured.'));
      }
      return context.json(
        preview('zero-trust.configure', 'platform', {
          accountId: context.env.CF_ACCOUNT_ID,
          protectedProjectsOnly: false,
          credential: 'keep-existing',
        }),
      );
    }
    try {
      return context.json({
        ok: true,
        configuration: await allowPublicProjectsPlatformZeroTrust(context.get('db')),
      });
    } catch (error) {
      operationError(error);
    }
  }
  let input;
  try {
    input = normalizeZeroTrustConfigureInput(body);
  } catch (error) {
    operationError(error);
  }
  if (dryRun(body)) {
    // A preview must fail wherever, and with the same code as, the real configure.
    // The gate refusal comes first there (#64), so it does here too.
    try {
      if (input.publicAccess) {
        await assertPublicGateOff(context.get('db'), context.env);
      }
      await checkProtectedProjectsOnly(
        context.get('db'),
        await readZeroTrustConfigurationStrict(context.get('db')),
        input,
      );
    } catch (error) {
      operationError(error);
    }
    return context.json(
      preview('zero-trust.configure', 'platform', {
        accountId: context.env.CF_ACCOUNT_ID,
        ...(input.publicAccess ? { appAccess: 'public' } : {}),
        identityProviderIds: input.identityProviderIds,
        policyIds: input.policyIds,
        protectNewProjects: input.protectNewProjects,
        ...(input.protectedProjectsOnly !== undefined
          ? { protectedProjectsOnly: input.protectedProjectsOnly }
          : {}),
        ...(input.healthAccessMode ? { healthAccessMode: input.healthAccessMode } : {}),
        existingProjects: input.existingProjects ?? null,
        credential: 'replace-encrypted',
      }),
    );
  }
  try {
    return context.json({
      ok: true,
      configuration: await configurePlatformZeroTrust(context.env, context.get('db'), input, {
        requestUrl: context.req.url,
      }),
    });
  } catch (error) {
    operationError(error);
  }
});

zeroTrustOperatorRoutes.post('/zero-trust/reconcile', async (context) => {
  const body = await readBody(context);
  if (body.healthAccessMode !== undefined && body.healthAccessMode !== 'public-path-override') {
    throw new OperatorError(
      400,
      'healthAccessMode must be public-path-override.',
      'invalid_argument',
    );
  }
  const healthAccessMode =
    body.healthAccessMode === 'public-path-override'
      ? ('public-path-override' as const)
      : undefined;
  if (dryRun(body)) {
    return context.json(
      preview('zero-trust.reconcile', 'platform', {
        configuration: redactedZeroTrustConfiguration(
          await readZeroTrustConfigurationStrict(context.get('db')),
        ),
        ...(healthAccessMode ? { healthAccessMode } : {}),
      }),
    );
  }
  try {
    return context.json({
      ok: true,
      configuration: await reconcilePlatformZeroTrust(
        context.env,
        context.get('db'),
        healthAccessMode ? { healthAccessMode } : undefined,
      ),
    });
  } catch (error) {
    operationError(error);
  }
});

zeroTrustOperatorRoutes.post('/zero-trust/disable', async (context) => {
  const body = await readBody(context);
  if (dryRun(body)) {
    let saved;
    try {
      await assertPublicGateOff(context.get('db'), context.env);
      saved = await readZeroTrustConfigurationStrict(context.get('db'));
      if (saved?.protectedProjectsOnly && saved.enabled) {
        throw new ZeroTrustUnavailableError(
          'Turn off protected-projects-only before disabling project protection.',
        );
      }
    } catch (error) {
      operationError(error);
    }
    return context.json(
      preview('zero-trust.disable', 'platform', {
        configuration: redactedZeroTrustConfiguration(saved),
        result: 'All project hostnames become public.',
        ...(saved?.healthAccessMode === 'public-path-override'
          ? {
              warning:
                'Disabling Project Zero Trust removes the dispatch /health public path override. If Cloudflare Access Default-Deny is enabled on this account, System Health and future upgrade/repair probes will be blocked until Zero Trust is re-enabled or a manual health exception is configured.',
            }
          : {}),
      }),
    );
  }
  try {
    return context.json({
      ok: true,
      configuration: await disablePlatformZeroTrust(context.env, context.get('db')),
    });
  } catch (error) {
    operationError(error);
  }
});

zeroTrustOperatorRoutes.get('/zero-trust/projects/:id', async (context) => {
  const projectId = context.req.param('id');
  await requireOperatorProject(context.get('db'), projectId, false);
  return context.json({
    project: operatorProjectZeroTrustState(
      await getProjectZeroTrustState(context.get('db'), projectId),
    ),
  });
});

zeroTrustOperatorRoutes.post('/zero-trust/projects/:id', async (context) => {
  const body = await readBody(context);
  if (typeof body.protected !== 'boolean') {
    throw new OperatorError(400, 'protected must be a boolean.', 'invalid_argument');
  }
  const projectId = context.req.param('id');
  await requireOperatorProject(context.get('db'), projectId, true);
  if (dryRun(body)) {
    const previous = await getProjectZeroTrustState(context.get('db'), projectId);
    // Gate on: turning protection off becomes a public request, not a change (spec §5.5).
    let gateOn = false;
    try {
      gateOn = await publicGateIsOn(context.get('db'), context.env);
      if (
        !body.protected &&
        (await readZeroTrustConfigurationStrict(context.get('db')))?.protectedProjectsOnly
      ) {
        throw new ZeroTrustUnavailableError(
          'This installation requires all projects to stay protected.',
        );
      }
    } catch (error) {
      operationError(error);
    }
    return context.json(
      preview('zero-trust.project', projectId, {
        previous: operatorProjectZeroTrustState(previous),
        protected: body.protected,
        publicGate: gateOn,
        publicRequest: await openPublicRequestView(context.get('db'), projectId),
        heldByGate: gateOn && body.protected === false && previous?.desired_protected === true,
      }),
    );
  }
  try {
    const result = await setProjectZeroTrustProtection(
      context.env,
      context.get('db'),
      projectId,
      body.protected,
      { requester: { userId: context.get('user').id, via: 'operator' } },
    );
    const request = result.publicRequest;
    const held = !!request && result.held && request.state !== 'canceled';
    return context.json(
      {
        ok: true,
        project: operatorProjectZeroTrustState(result.row),
        ...(request
          ? {
              publicRequest: await publicRequestView(context.get('db'), request),
              ...(held ? { held: true } : {}),
            }
          : {}),
      },
      held ? 202 : 200,
    );
  } catch (error) {
    operationError(error);
  }
});

zeroTrustOperatorRoutes.post('/zero-trust/projects/:id/reconcile', async (context) => {
  const body = await readBody(context);
  const projectId = context.req.param('id');
  await requireOperatorProject(context.get('db'), projectId, true);
  if (dryRun(body)) {
    return context.json(
      preview('zero-trust.project-reconcile', projectId, {
        project: operatorProjectZeroTrustState(
          await getProjectZeroTrustState(context.get('db'), projectId),
        ),
      }),
    );
  }
  try {
    return context.json({
      ok: true,
      project: operatorProjectZeroTrustState(
        await reconcileProjectZeroTrust(context.env, context.get('db'), projectId),
      ),
    });
  } catch (error) {
    operationError(error);
  }
});
