import {
  createErrorRenderer,
  createPagesFallback,
  createRoutingRuntime,
  Hono,
  renderDirectoryNotFound,
} from '../../src/runtime/routing/index.ts';

export function createManagedFallbackWorker(
  pages: boolean,
): (request: Request) => Response | Promise<Response> {
  const errors = createErrorRenderer({ projectRoot: '/project', homeDir: '/home' });
  const worker = new Hono();
  const routing = createRoutingRuntime(worker, { managedDispatch: true });
  worker.use(routing.contextMiddleware);
  worker.get('/fallback', (c) => c.text('fallback'));
  worker.get(
    '/private',
    routing.directoryMiddleware(
      [['routes/_middleware.ts', (c) => c.notFound()]],
      (c) => c.text('private'),
      (c) => renderDirectoryNotFound(c, errors),
    ),
  );
  worker.notFound(
    routing.trackNotFound(pages ? createPagesFallback({ errors, routing }) : undefined),
  );
  return (request: Request) => worker.fetch(request);
}
