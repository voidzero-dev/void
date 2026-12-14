import { Hono } from 'hono';
import {
  CUSTOM_HOSTNAME_SHAPE,
  approveDomainChallenge,
  getVerifiedZones,
  setVerifiedZones,
} from '../custom-domain-verification.ts';
import { getProject } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { OperatorError, dryRun, preview, readBody, stringField } from './common.ts';

const MAX_VERIFIED_ZONES = 100;

/** A comma- or space-separated zone list, or `none` to turn verification off. */
function parseVerifiedZones(input: string): ReadonlyArray<string> {
  if (input === 'none') {
    return [];
  }
  const zones = [
    ...new Set(
      input
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(Boolean),
    ),
  ].sort();
  const invalid = zones.find((zone) => !CUSTOM_HOSTNAME_SHAPE.test(zone));
  if (invalid) {
    throw new OperatorError(400, `${invalid} is not a DNS zone name.`, 'invalid_argument');
  }
  if (zones.length > MAX_VERIFIED_ZONES) {
    throw new OperatorError(
      400,
      `List at most ${MAX_VERIFIED_ZONES} verified zones.`,
      'invalid_argument',
    );
  }
  return zones;
}

export const customDomainOperatorRoutes = new Hono<ApiEnv>();

customDomainOperatorRoutes.get('/custom-domains/verified-zones', async (context) =>
  context.json({ verifiedZones: await getVerifiedZones(context.get('db')) }),
);
customDomainOperatorRoutes.post('/custom-domains/verified-zones', async (context) => {
  const body = await readBody(context);
  const verifiedZones = parseVerifiedZones(stringField(body, 'zones', { maxLength: 100 * 254 }));
  const action = 'custom-domains.verified-zones.set';
  const target = { verifiedZones };
  if (dryRun(body)) {
    return context.json(
      preview(action, target, { previous: await getVerifiedZones(context.get('db')) }),
    );
  }
  await setVerifiedZones(context.get('db'), verifiedZones);
  return context.json({ action, target });
});
customDomainOperatorRoutes.post('/projects/:id/custom-domains/approve', async (context) => {
  const body = await readBody(context);
  const hostname = stringField(body, 'hostname', { maxLength: 253 }).toLowerCase();
  if (!CUSTOM_HOSTNAME_SHAPE.test(hostname)) {
    throw new OperatorError(400, `${hostname} is not a hostname.`, 'invalid_argument');
  }
  const project = await getProject(context.get('db'), context.req.param('id'));
  if (!project) {
    throw new OperatorError(404, 'Project not found.');
  }
  const action = 'custom-domains.approve';
  const target = { projectId: project.id, slug: project.slug, hostname };
  if (dryRun(body)) {
    return context.json(preview(action, target));
  }
  await approveDomainChallenge(context.get('db'), project.id, hostname, context.get('user').id);
  return context.json({ action, target });
});
