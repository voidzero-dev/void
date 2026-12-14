import { EventEmitter, once } from 'node:events';
import { createServer, request } from 'node:http';
import type { ClientRequest, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { withConditionalPlatformWorkerCreate } from '../../src/cli/platform-installer-process.ts';

// These tests drive real sockets: the proxy has no timers of its own, so a
// broken stream shows up as a client that never settles. The per-test timeout
// turns that hang into a failure.
const TIMEOUT = { timeout: 5000 };

const servers: Array<Server> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});

async function upstream(
  handle: (incoming: IncomingMessage, outgoing: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handle);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/client/v4`;
}

type CreateResponseOutcome = Readonly<{ status?: number; body: string; error?: string }>;

/** Send Wrangler's guarded create and report how the response ended. */
function create(
  apiBaseUrl: string,
  send: (outgoing: ClientRequest) => void = (outgoing) => outgoing.end('script'),
): Promise<CreateResponseOutcome> {
  return new Promise((resolve) => {
    const url = `${apiBaseUrl}/accounts/account/workers/scripts/worker?excludeScript=true`;
    let status: number | undefined;
    let received = '';
    const outgoing = request(url, { method: 'PUT' }, (response) => {
      status = response.statusCode;
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (received += chunk));
      response.on('end', () => resolve({ status, body: received }));
      response.on('error', (error) => resolve({ status, body: received, error: error.message }));
    });
    outgoing.on('error', (error) => resolve({ status, body: received, error: error.message }));
    send(outgoing);
  });
}

describe('conditional Worker create proxy', () => {
  it('reports an upstream that fails before its headers as a proxy error', TIMEOUT, async () => {
    const upstreamUrl = await upstream((incoming) => {
      incoming.resume();
      incoming.on('end', () => incoming.socket.destroy());
    });

    let outcome: CreateResponseOutcome | undefined;
    const refusal = await withConditionalPlatformWorkerCreate(
      'account',
      'worker',
      async (apiBaseUrl) => {
        outcome = await create(apiBaseUrl);
      },
      upstreamUrl,
    ).catch((error: unknown) => (error as Error).message);

    expect(outcome).toEqual({
      status: 502,
      body: '{"success":false,"errors":[{"message":"Cloudflare API proxy request failed"}]}',
    });
    // Cloudflare never answered the create, so the guard refuses the deployment.
    expect(refusal).toBe(
      'platform: Wrangler did not use the guarded create endpoint for new Worker worker; refusing an unverified deployment.',
    );
  });

  it('ends the client response when the upstream drops mid-body', TIMEOUT, async () => {
    const upstreamUrl = await upstream((incoming, outgoing) => {
      incoming.resume();
      incoming.on('end', () => {
        outgoing.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '64' });
        outgoing.write('{"success":true,', () => outgoing.socket!.destroy());
      });
    });

    const outcome = await withConditionalPlatformWorkerCreate(
      'account',
      'worker',
      create,
      upstreamUrl,
    );

    expect(outcome).toEqual({ status: 200, body: '{"success":true,', error: 'aborted' });
  });

  it('forwards a complete response when the upstream closes after it', TIMEOUT, async () => {
    const upstreamUrl = await upstream((incoming, outgoing) => {
      incoming.resume();
      incoming.on('end', () => {
        outgoing.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        outgoing.end('{"success":true}', () => outgoing.socket?.destroy());
      });
    });

    const outcome = await withConditionalPlatformWorkerCreate(
      'account',
      'worker',
      create,
      upstreamUrl,
    );

    expect(outcome).toEqual({ status: 200, body: '{"success":true}' });
  });

  it('closes the upstream response when the client goes away mid-body', TIMEOUT, async () => {
    const upstreamEvents = new EventEmitter();
    const closed = once(upstreamEvents, 'close');
    const upstreamUrl = await upstream((incoming, outgoing) => {
      incoming.resume();
      incoming.on('end', () => {
        outgoing.writeHead(200, { 'Content-Type': 'application/json' });
        outgoing.write('{"success":true,');
        outgoing.on('close', () => upstreamEvents.emit('close'));
      });
    });

    await withConditionalPlatformWorkerCreate(
      'account',
      'worker',
      (apiBaseUrl) =>
        new Promise<void>((resolve) => {
          const outgoing = request(
            `${apiBaseUrl}/accounts/account/workers/scripts/worker`,
            { method: 'PUT' },
            (response) => {
              response.once('data', () => {
                outgoing.destroy();
                resolve();
              });
            },
          );
          outgoing.on('error', () => {});
          outgoing.end('script');
        }),
      upstreamUrl,
    );

    await closed;
  });

  it('closes the upstream request when the client stops mid-upload', TIMEOUT, async () => {
    const upstreamEvents = new EventEmitter();
    const receiving = once(upstreamEvents, 'receiving');
    const aborted = once(upstreamEvents, 'aborted');
    const upstreamUrl = await upstream((incoming) => {
      incoming.once('data', () => upstreamEvents.emit('receiving'));
      incoming.on('error', (error) => upstreamEvents.emit('aborted', error.message));
    });

    let outcome: CreateResponseOutcome | undefined;
    const refusal = await withConditionalPlatformWorkerCreate(
      'account',
      'worker',
      async (apiBaseUrl) => {
        outcome = await create(apiBaseUrl, (outgoing) => {
          outgoing.setHeader('Content-Length', '64');
          outgoing.write('partial');
          void receiving.then(() => outgoing.destroy());
        });
      },
      upstreamUrl,
    ).catch((error: unknown) => (error as Error).message);

    expect(outcome).toEqual({ status: undefined, body: '', error: 'socket hang up' });
    expect(refusal).toBe(
      'platform: Wrangler did not use the guarded create endpoint for new Worker worker; refusing an unverified deployment.',
    );
    expect(await aborted).toEqual(['aborted']);
  });
});
