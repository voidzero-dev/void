import { Hono } from 'hono';
import type { ApiEnv } from '../env.ts';
import { dryRun, readBody } from './common.ts';
import { erasePerson } from './people-operations.ts';

/** People analytics operator routes (design doc 0103). */
export const peopleOperatorRoutes = new Hono<ApiEnv>();

// `void platform people erase <sub>`: the `sub` travels in the body, never in the URL.
peopleOperatorRoutes.post('/people/erase', async (context) => {
  const body = await readBody(context);
  return context.json(
    await erasePerson(context.get('db'), context.env, {
      sub: body.sub,
      project: body.project,
      dryRun: dryRun(body),
    }),
  );
});
