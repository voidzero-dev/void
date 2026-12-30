import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { constants } from 'node:os';
import { createInterface } from 'node:readline';
import type { Duplex, Readable } from 'node:stream';
import { pipeline } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isRecord } from '@void/deploy-core';
import { join } from 'pathslash';
import type { Connect, Plugin, PreviewServer, ProxyOptions } from 'vite';
import { voidError, voidLog, voidWarn } from './log.ts';
import { envValidationIssues } from './plugin-env-schema.ts';
import { loadLocalEnv } from './shared/env.ts';
import { WORKERD_OUTPUT_DIR, workerdServerEnvVariable } from './workerd-config.ts';

/** How long workerd may take to finish after SIGTERM before it is killed. */
const STOP_TIMEOUT_MS = 5000;

/**
 * Signals that end the Vite process without closing the preview server. SIGTERM is missing:
 * Vite answers it by closing the server, which stops workerd through `closePreviewServer`.
 */
const STOP_SIGNALS: ReadonlyArray<NodeJS.Signals> = ['SIGINT', 'SIGHUP'];

/**
 * Headers that belong to one connection, not to the message (RFC 9110, section 7.6.1). A proxy
 * does not pass them on, and HTTP/2 refuses them in a response. A request keeps its
 * `Transfer-Encoding`, from which Node.js frames the body it passes on.
 */
const CONNECTION_HEADERS = ['connection', 'keep-alive', 'proxy-connection', 'upgrade'];
const REQUEST_CONNECTION_HEADERS = new Set([...CONNECTION_HEADERS, 'http2-settings']);
const RESPONSE_CONNECTION_HEADERS = new Set([...CONNECTION_HEADERS, 'transfer-encoding']);

/** The header names that a `Connection` header lists, which belong to the connection too. */
function listedConnectionHeaders(value: string | Array<string> | undefined): Set<string> {
  return new Set(
    [value ?? []]
      .flat()
      .flatMap((list) => list.split(','))
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== ''),
  );
}

/** The scheme that `X-Forwarded-Proto` names: its first value, when it is `http` or `https`. */
function forwardedProto(value: string | Array<string> | undefined): 'http' | 'https' | undefined {
  const first = [value ?? []].flat()[0]?.split(',')[0].trim().toLowerCase();
  return first === 'http' || first === 'https' ? first : undefined;
}

/**
 * The headers of a request that the preview passes on to workerd: every header, `Host` included,
 * so the Worker sees the URL the client asked for. Headers of the connection and HTTP/2
 * pseudo-headers stay behind; HTTP/2 names the host in `:authority`.
 *
 * `encrypted` says that the request came over TLS, which the preview ends when `preview.https`
 * is set. workerd gets plain HTTP, so such a request is passed on with `X-Forwarded-Proto:
 * https`, from which the Worker takes the scheme of its URL (`withForwardedProto`). The scheme
 * is chosen as the Cloudflare preview chooses it: `X-Forwarded-Proto` of the request, or else
 * the `:scheme` of HTTP/2, or else the connection.
 */
export function forwardedRequestHeaders(
  headers: IncomingHttpHeaders,
  encrypted = false,
): OutgoingHttpHeaders {
  const listed = listedConnectionHeaders(headers.connection);
  const forwarded: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (
      value === undefined ||
      name.startsWith(':') ||
      REQUEST_CONNECTION_HEADERS.has(name) ||
      listed.has(name)
    ) {
      continue;
    }
    forwarded[name] = value;
  }
  const authority = headers[':authority'];
  if (forwarded.host === undefined && typeof authority === 'string') {
    forwarded.host = authority;
  }
  const scheme = headers[':scheme'];
  const secure = scheme === 'http' || scheme === 'https' ? scheme === 'https' : encrypted;
  if (secure && forwardedProto(headers['x-forwarded-proto']) === undefined) {
    forwarded['x-forwarded-proto'] = 'https';
  }
  return forwarded;
}

/** The rules of `preview.proxy`, by their keys. Vite skips a rule without a value. */
type ProxyRules = Readonly<Record<string, string | ProxyOptions | undefined>>;

/**
 * True when Vite's proxy answers a request to upgrade the connection for `url`: a rule of
 * `preview.proxy` that proxies WebSockets has a key that `url` matches, as Vite matches it. A
 * key that starts with `^` is a regular expression, and any other key the start of the URL. A
 * rule proxies WebSockets with `ws`, or with a target for `ws:` or `wss:`. Vite's proxy gives a
 * request for any other rule no answer, so that request is one for workerd.
 */
export function matchesWebSocketProxyRule(rules: ProxyRules, url: string): boolean {
  return Object.entries(rules).some(([context, rule]) => {
    if (!rule) {
      return false;
    }
    const { target, ws = false } = typeof rule === 'string' ? { target: rule } : rule;
    const address = typeof target === 'string' ? target : target instanceof URL ? target.href : '';
    return (
      (ws || address.startsWith('ws:') || address.startsWith('wss:')) &&
      (context.startsWith('^') ? new RegExp(context).test(url) : url.startsWith(context))
    );
  });
}

/**
 * The headers of workerd's response that the preview sends on, from its raw headers: names keep
 * their case, and a repeated header such as `Set-Cookie` keeps every value.
 */
export function forwardedResponseHeaders(
  rawHeaders: ReadonlyArray<string>,
): Array<[name: string, value: string | Array<string>]> {
  const listed = new Set<string>();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if (rawHeaders[index].toLowerCase() === 'connection') {
      for (const name of listedConnectionHeaders(rawHeaders[index + 1])) {
        listed.add(name);
      }
    }
  }
  const headers = new Map<string, { name: string; values: Array<string> }>();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const key = name.toLowerCase();
    if (RESPONSE_CONNECTION_HEADERS.has(key) || listed.has(key)) {
      continue;
    }
    const entry = headers.get(key);
    if (entry) {
      entry.values.push(rawHeaders[index + 1]);
    } else {
      headers.set(key, { name, values: [rawHeaders[index + 1]] });
    }
  }
  return [...headers.values()].map(({ name, values }) => [
    name,
    values.length === 1 ? values[0] : values,
  ]);
}

/**
 * The start of an HTTP/1.1 response, up to the empty line before its body. The preview writes
 * it itself to a connection that Node.js has handed over for an upgrade.
 */
export function responseHead(
  status: number,
  statusText: string,
  headers: ReadonlyArray<readonly [name: string, value: string | ReadonlyArray<string>]>,
): string {
  const lines = [`HTTP/1.1 ${status} ${statusText}`];
  for (const [name, value] of headers) {
    for (const one of [value].flat()) {
      lines.push(`${name}: ${one}`);
    }
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/**
 * The port of the socket named `http` in a line that workerd writes to its control fd, such as
 * `{"event":"listen","socket":"http","port":8787}`.
 */
export function readListenPort(line: string): number | undefined {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  return isRecord(message) &&
    message.event === 'listen' &&
    message.socket === 'http' &&
    typeof message.port === 'number'
    ? message.port
    : undefined;
}

/** The server env values that a workerd build lets workerd pass to the app, from its config. */
export function readBoundServerEnvKeys(config: unknown): Array<string> {
  const bindings = isRecord(config) ? config.secrets_store_secrets : undefined;
  return Array.isArray(bindings)
    ? bindings.flatMap((binding) =>
        isRecord(binding) && typeof binding.secret_name === 'string' ? [binding.secret_name] : [],
      )
    : [];
}

/**
 * Variables to set in the environment of workerd, or to take out of it (`undefined`), and the
 * server env values without a value.
 */
type LocalServerEnv = { variables: Record<string, string | undefined>; missing: Array<string> };

/**
 * The variables that give workerd the local values of the server env values `keys`. A value
 * comes from where the dev server takes it: the shell, then the `.env` file (`local`), both
 * under the name of the value. workerd reads a name with lower-case letters from another
 * variable, which the shell can set for something else, such as `PATH` for a value named
 * `path`. It must not see that one, also when the value is set nowhere: the app then gets the
 * default of `env.ts`, as in the dev server.
 */
export function localServerEnvVariables(
  keys: ReadonlyArray<string>,
  local: Readonly<Record<string, string>>,
  shell: Readonly<Record<string, string | undefined>>,
): LocalServerEnv {
  const variables: Record<string, string | undefined> = {};
  const missing: Array<string> = [];
  for (const key of keys) {
    const value = shell[key] ?? local[key];
    variables[workerdServerEnvVariable(key)] = value;
    if (value === undefined) {
      missing.push(key);
    }
  }
  return { variables, missing };
}

/** How a process ended, for a message. */
function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  return signal === null ? `exited with code ${code}` : `was ended by ${signal}`;
}

/**
 * Sends this process `signal` again, once the preview no longer listens for it. With no listener
 * left, the signal ends the process, as it does when nothing listens for it. A listener that is
 * left gets the signal a second time. That ends the process too when the listener left the exit
 * to the preview's: `signal-exit`, which many tools load, ends a process by the signal only
 * while no other listener is there.
 *
 * Linux gives the first process of a PID namespace no signal whose action is the default. As PID 1
 * of a container without an init, this process therefore stays after the signal it sends itself,
 * and the preview would go on without workerd. There it exits with the status of a process that
 * the signal ended, as Vite does on SIGTERM.
 */
export function endBySignal(
  signal: NodeJS.Signals,
  self: Pick<NodeJS.Process, 'pid' | 'kill' | 'exit'> = process,
): void {
  self.kill(self.pid, signal);
  if (self.pid === 1) {
    self.exit(128 + constants.signals[signal]);
  }
}

/**
 * Begins to close the preview `server`, and reports a close that fails: a rejection left behind
 * would end the process.
 */
function closePreview(server: Pick<PreviewServer, 'close'>): void {
  void server
    .close()
    // A `closePreviewServer` hook of another plugin can reject with anything, also with nothing.
    .catch((error: unknown) => {
      voidError(
        `workerd: the preview could not close: ${error instanceof Error ? error.message : String(error)}`,
      );
    })
    // Some values have no text, such as an object without a prototype, for which `String()`
    // throws.
    .catch(() => {
      voidError('workerd: the preview could not close.');
    });
}

/**
 * Closes the preview `server` whose workerd ended on its own, and marks this process as failed.
 *
 * The process itself goes on. A program that starts the preview through Vite's API may do other
 * work, such as a second server, and decides itself whether to exit. `vite preview` has no other
 * work: it ends once the server is closed, with the exit code that is set here. An exit code
 * that the program has already set stays.
 *
 * workerd can end before Vite listens. Vite's `close()` leaves a server alone that does not
 * listen yet, and does nothing when it is called again, so the server would start to listen
 * afterwards and answer 502 for as long as the process runs. Such a server is closed once it
 * listens.
 */
export function closeLostPreview(
  server: Pick<PreviewServer, 'close' | 'httpServer'>,
  self: Pick<NodeJS.Process, 'exitCode'> = process,
): void {
  self.exitCode ??= 1;
  if (server.httpServer.listening) {
    closePreview(server);
  } else {
    server.httpServer.once('listening', () => closePreview(server));
  }
}

/** The main export of the `workerd` package. */
type WorkerdPackage = { default: string; version: string };

/** The workerd that Miniflare runs, which Void installs with it, so an install has one binary. */
function resolveWorkerd(): WorkerdPackage {
  // Resolved from Miniflare's location: Void does not depend on workerd itself.
  const miniflare = fileURLToPath(import.meta.resolve('miniflare'));
  return createRequire(miniflare)('workerd') as WorkerdPackage;
}

type RunningWorkerd = {
  version: string;
  /** The port workerd listens on, on 127.0.0.1. */
  port: number;
  /** Connections to workerd. Destroying it ends the requests in flight. */
  agent: Agent;
  /** The connections that left `agent` when workerd upgraded them. `stop` ends them too. */
  upgraded: Set<Socket>;
  /** Asks workerd to finish with SIGTERM, and kills it when it has not exited in time. */
  stop: () => Promise<void>;
};

/**
 * Start workerd on the build in `.void/workerd/`, as `workerd serve --experimental .void/workerd/`
 * does, on a port that the OS chooses. State stays where that command keeps it. workerd gets the
 * environment of this process, changed by `variables`, and writes its output to the terminal
 * itself.
 *
 * Resolves once workerd listens, and rejects when it ends before that. After the start, `onExit`
 * reports an exit that `stop` did not ask for.
 */
async function startWorkerd(
  root: string,
  variables: LocalServerEnv['variables'],
  onExit: (exit: string) => void,
): Promise<RunningWorkerd> {
  let workerd: WorkerdPackage;
  try {
    workerd = resolveWorkerd();
  } catch (error) {
    throw new Error(
      `workerd: could not find the workerd binary that Miniflare installs: ${(error as Error).message}`,
      { cause: error },
    );
  }
  const child = spawn(
    workerd.default,
    [
      'serve',
      '--experimental',
      '--socket-addr',
      'http=127.0.0.1:0',
      // workerd writes the port it listens on to fd 3, and prints no `Listening on` line.
      '--control-fd=3',
      join(root, WORKERD_OUTPUT_DIR),
    ],
    {
      cwd: root,
      // Node.js leaves out a variable whose value is `undefined`.
      env: { ...process.env, ...variables },
      stdio: ['ignore', 'inherit', 'inherit', 'pipe'],
      windowsHide: true,
      // Not detached: in Vite's process group, workerd gets every signal sent to the group, so a
      // closed terminal or a kill of the group cannot leave it running. Ctrl-C in a terminal
      // reaches it that way too.
    },
  );
  const agent = new Agent({ keepAlive: false });
  const upgraded = new Set<Socket>();

  let started = false;
  let stopping = false;
  let stopped: Promise<void> | undefined;
  const ended = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
  });
  const running = () => child.exitCode === null && child.signalCode === null;

  const stop = (): Promise<void> => {
    stopped ??= (async () => {
      stopping = true;
      // workerd finishes open requests before it exits, and waits for as long as a WebSocket
      // stays open. The preview is going away.
      agent.destroy();
      for (const socket of upgraded) {
        socket.destroy();
      }
      if (!running()) {
        return;
      }
      // SIGINT would end workerd at once, as a crash does.
      child.kill('SIGTERM');
      const finished = await Promise.race([
        ended.then(() => true),
        delay(STOP_TIMEOUT_MS, false, { ref: false }),
      ]);
      if (!finished && running()) {
        child.kill('SIGKILL');
        await ended;
      }
    })();
    return stopped;
  };

  // workerd must not outlive the Vite process. An exit leaves no time to wait for workerd. On a
  // signal that would end the process without closing the server, stop workerd first, then end
  // the process by that signal, as it would have ended without this listener.
  function stopOnExit(): void {
    if (running()) {
      child.kill('SIGTERM');
    }
  }
  function stopOnSignal(signal: NodeJS.Signals): void {
    void stop().then(() => {
      removeProcessListeners();
      // Also next to another listener for the signal, which may have waited for this one.
      endBySignal(signal);
    });
  }
  function removeProcessListeners(): void {
    process.off('exit', stopOnExit);
    for (const signal of STOP_SIGNALS) {
      process.off(signal, stopOnSignal);
    }
  }
  process.once('exit', stopOnExit);
  for (const signal of STOP_SIGNALS) {
    process.on(signal, stopOnSignal);
  }

  const port = await new Promise<number>((resolve, reject) => {
    // Read every line, so workerd never writes to a closed pipe.
    createInterface({ input: child.stdio[3] as Readable }).on('line', (line) => {
      const listening = readListenPort(line);
      if (listening === undefined || started || stopping) {
        return;
      }
      started = true;
      resolve(listening);
    });
    // The binary could not run. After the start, only a failed kill reports here.
    child.on('error', (error) => {
      if (!started) {
        stopping = true;
        removeProcessListeners();
        reject(new Error(`workerd: could not run workerd: ${error.message}`, { cause: error }));
      }
    });
    child.once('close', (code, signal) => {
      removeProcessListeners();
      if (started) {
        if (!stopping) {
          onExit(describeExit(code, signal));
        }
        return;
      }
      reject(
        new Error(
          stopping
            ? `workerd: the preview stopped before workerd started.`
            : `workerd ${describeExit(code, signal)} before it served ${WORKERD_OUTPUT_DIR}/.`,
        ),
      );
    });
  });
  return { version: workerd.version, port, agent, upgraded, stop };
}

function badGateway(res: ServerResponse, message: string): void {
  res.statusCode = 502;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.end(`502 Bad Gateway\n\n${message}\n`);
}

/** The name of the function with which Vite answers the rules of `preview.proxy`. */
const VITE_PROXY_MIDDLEWARE = 'viteProxyMiddleware';

/**
 * Adds `handle` to the middleware of the preview server right behind Vite's proxy, so it gets
 * each request that the proxy passes on before any other middleware of Vite does.
 *
 * Vite offers a plugin a place ahead of all of its own middleware, or behind its static files.
 * Behind them Vite has compressed the answer, served a file of `dist/`, and rewritten the URL
 * of a `GET` to `/index.html`. Ahead of the proxy, `handle` would have to leave it the requests
 * for its rules, and the keys of the rules do not tell which those are: a rule hands a request
 * back to the app when its `bypass` returns a URL, and Vite skips a rule without a value. A
 * request that the proxy then passes on would go on to Vite's static files, which serve `dist/`
 * with the Worker config in `dist/ssr/`, and get 404 where the dev server answers. So the proxy
 * is found in the stack, by the name that Vite gives its function. Throws when no middleware has
 * that name.
 *
 * The middleware of every other plugin then runs ahead of `handle`, also that of a plugin after
 * Void's.
 */
export function addBehindViteProxy(
  stack: Connect.Server['stack'],
  handle: Connect.SimpleHandleFunction,
): void {
  const proxy = stack.findIndex(
    (layer) => typeof layer.handle === 'function' && layer.handle.name === VITE_PROXY_MIDDLEWARE,
  );
  if (proxy === -1) {
    throw new Error(
      `workerd: the preview cannot serve an app with preview.proxy on this version of Vite: its preview server has no middleware named ${VITE_PROXY_MIDDLEWARE}.`,
    );
  }
  stack.splice(proxy + 1, 0, { route: '', handle });
}

/**
 * Passes a request on to workerd under the URL `path`, and workerd's response back as it is
 * sent.
 */
function forwardToWorkerd(getWorkerd: () => RunningWorkerd | undefined) {
  return (req: IncomingMessage, res: ServerResponse, path: string | undefined): void => {
    const workerd = getWorkerd();
    if (!workerd) {
      badGateway(res, 'workerd is not running.');
      return;
    }
    const headers = forwardedRequestHeaders(
      req.headers,
      (req.socket as { encrypted?: boolean }).encrypted === true,
    );
    // Without a length or `Transfer-Encoding: chunked`, Node.js passes a body on only for some
    // methods. HTTP/2 has neither header, so name the encoding when the request has a body.
    if (
      req.httpVersionMajor >= 2 &&
      headers['content-length'] === undefined &&
      !(req as { stream?: { endAfterHeaders?: boolean } }).stream?.endAfterHeaders
    ) {
      headers['transfer-encoding'] = 'chunked';
    }
    const upstream = request({
      host: '127.0.0.1',
      port: workerd.port,
      agent: workerd.agent,
      method: req.method,
      path,
      headers,
    });
    upstream.on('response', (response) => {
      res.statusCode = response.statusCode ?? 502;
      // HTTP/2 has no reason phrase.
      if (req.httpVersionMajor < 2 && response.statusMessage) {
        res.statusMessage = response.statusMessage;
      }
      for (const [name, value] of forwardedResponseHeaders(response.rawHeaders)) {
        res.setHeader(name, value);
      }
      pipeline(response, res, () => {
        // A client that goes away, or workerd that stops, ends the response; nothing to report.
      });
    });
    upstream.on('error', (error) => {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      badGateway(res, `The preview could not reach workerd: ${error.message}`);
    });
    res.on('close', () => {
      if (!res.writableFinished) {
        upstream.destroy();
      }
    });
    req.pipe(upstream);
  };
}

/** Passes what each of two connections sends on to the other, and ends both with either. */
function joinConnections(client: Duplex, upstream: Socket): void {
  // A WebSocket sends small frames, which must not wait for more data to go with them.
  upstream.setNoDelay(true);
  if (client instanceof Socket) {
    client.setNoDelay(true);
  }
  client.pipe(upstream);
  upstream.pipe(client);
  for (const [one, other] of [
    [client, upstream],
    [upstream, client],
  ] as const) {
    // A connection that breaks reports an error, and then closes.
    one.on('error', () => other.destroy());
    one.on('close', () => other.destroy());
  }
}

/**
 * Passes a request to upgrade its connection on to workerd, as the client of a WebSocket route
 * sends one, and joins the two connections once workerd has switched protocols. Node.js hands
 * such a request over with its connection, and calls no middleware for it.
 *
 * `Connection` and `Upgrade` are headers of one connection: they stay behind as for any other
 * request, and the preview asks workerd for the upgrade itself. The answer of a Worker that
 * does not upgrade, as for a path that is no WebSocket route, goes back to the client.
 */
function upgradeThroughWorkerd(workerd: RunningWorkerd) {
  return (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const upstream = request({
      host: '127.0.0.1',
      port: workerd.port,
      agent: workerd.agent,
      method: req.method,
      path: req.url,
      headers: {
        ...forwardedRequestHeaders(
          req.headers,
          (req.socket as { encrypted?: boolean }).encrypted === true,
        ),
        connection: 'Upgrade',
        upgrade: req.headers.upgrade,
      },
    });
    upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
      workerd.upgraded.add(upstreamSocket);
      upstreamSocket.once('close', () => workerd.upgraded.delete(upstreamSocket));
      socket.write(
        responseHead(response.statusCode ?? 101, response.statusMessage ?? '', [
          ...forwardedResponseHeaders(response.rawHeaders),
          ['Connection', 'Upgrade'],
          ['Upgrade', response.headers.upgrade ?? ''],
        ]),
      );
      // What either side sent right behind its headers is already of the new protocol.
      if (upstreamHead.length > 0) {
        socket.write(upstreamHead);
      }
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      joinConnections(socket, upstreamSocket);
    });
    upstream.on('response', (response) => {
      socket.write(
        responseHead(response.statusCode ?? 502, response.statusMessage ?? '', [
          ...forwardedResponseHeaders(response.rawHeaders),
          // The body ends with the connection: nothing frames it here.
          ['Connection', 'close'],
        ]),
      );
      pipeline(response, socket, () => socket.destroy());
    });
    upstream.on('error', () => socket.destroy());
    // Until workerd answers, its request ends with the connection of the client.
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.end();
  };
}

/**
 * Serves `vite preview` of a `target: "workerd"` app with standalone workerd: the build in
 * `.void/workerd/`, as `workerd serve --experimental .void/workerd/` runs it, with its state in
 * `.void/workerd/.cloudflare/`. Vite's preview server stays in front, so its options and URLs
 * work as for any app, and passes every request on to workerd, also one to upgrade its connection
 * to a WebSocket, apart from those that Vite's proxy answers for a rule of `preview.proxy`. An HTTP
 * request that such a rule hands back to the app (`bypass`) goes on to workerd, under the URL
 * that the rule returns. A request to upgrade its connection that a rule hands back gets no
 * answer, as in any Vite preview. With `preview.https` it ends TLS, and names the scheme for the
 * Worker.
 *
 * A rule does not answer the same requests in the other servers. The Cloudflare preview sends a
 * request for a rule to the Worker. The dev server does not put the proxy first for every
 * request: where the Worker runs first (`run_worker_first`, as for an app with pages), the
 * Worker answers a path that it routes, and Vite's proxy gets only a `GET` or `HEAD` that the app
 * does not route. So a rule for a path that the app routes too, and a rule used with another
 * method, answer differently in the dev server and in this preview.
 *
 * The server env values that the build reads come from the shell and the local `.env` file, as
 * in the dev server, through the variables that workerd reads them from.
 * `readRequiredServerEnvKeys` returns the server keys that `env.ts` requires: the preview warns
 * about one without a value, as the dev server does, and starts.
 */
export function workerdPreviewPlugin(
  root: string,
  readRequiredServerEnvKeys: () => ReadonlyArray<string> = () => [],
): Plugin {
  let workerd: RunningWorkerd | undefined;
  return {
    name: 'void:workerd-preview',
    apply: (_config, environment) => environment.isPreview === true,
    async configurePreviewServer(server) {
      const configPath = join(root, WORKERD_OUTPUT_DIR, 'wrangler.json');
      if (!existsSync(configPath)) {
        throw new Error(
          `workerd: there is no build to preview: ${WORKERD_OUTPUT_DIR}/wrangler.json does not exist. Run vite build first.`,
        );
      }
      const { variables, missing } = localServerEnvVariables(
        readBoundServerEnvKeys(JSON.parse(readFileSync(configPath, 'utf8'))),
        // `void:env` has already reported what it could not read in the file.
        loadLocalEnv(root),
        process.env,
      );
      const required = new Set(readRequiredServerEnvKeys());
      const missingRequired = missing.filter((key) => required.has(key));
      if (missingRequired.length > 0) {
        voidWarn(envValidationIssues(missingRequired));
      }
      const started = await startWorkerd(root, variables, (exit) => {
        voidError(`workerd ${exit}. The preview stops.`);
        closeLostPreview(server);
      });
      workerd = started;
      const onListenError = (error: NodeJS.ErrnoException) => {
        // Vite can retry an occupied port when the caller allows it to choose another.
        if (
          error.code === 'EADDRINUSE' &&
          !server.config.preview.strictPort &&
          server.config.preview.port !== 0
        ) {
          return;
        }
        server.httpServer.off('error', onListenError);
        void started.stop();
        closePreview(server);
      };
      server.httpServer.on('error', onListenError);
      server.httpServer.once('listening', () => server.httpServer.off('error', onListenError));
      server.httpServer.once('close', () => void started.stop());
      voidLog(`Serving ${WORKERD_OUTPUT_DIR}/ with workerd ${started.version}.`);
      const rules: ProxyRules = server.config.preview.proxy ?? {};
      // A request to upgrade its connection reaches no middleware. Vite's proxy listens for
      // those of the rules that proxy WebSockets, so each connection has one listener that
      // answers it. This listener is added before Vite's, and so reads the URL of a request
      // before a rule rewrites it.
      const upgrade = upgradeThroughWorkerd(started);
      server.httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (!matchesWebSocketProxyRule(rules, req.url ?? '')) {
          upgrade(req, socket, head);
        }
      });
      const forward = forwardToWorkerd(() => workerd);
      if (!Object.values(rules).some(Boolean)) {
        // Ahead of Vite's own middleware, which would serve the client build from `dist/`. A
        // request goes on under the URL that the client sent, whatever a middleware ahead made
        // of `req.url`, as in the Cloudflare preview.
        server.middlewares.use((req, res) => forward(req, res, req.originalUrl ?? req.url));
        return;
      }
      // Vite's proxy answers the HTTP requests for its rules and passes every other one on, also
      // one that a rule hands back to the app (`bypass`). Each of them is one for workerd, under
      // the URL that the proxy left in `req.url`, which is the one that `bypass` returned. Vite
      // adds its proxy after this hook, and calls the function that the hook returns once its
      // own middleware is in place.
      return () => {
        try {
          addBehindViteProxy(server.middlewares.stack, (req, res) => forward(req, res, req.url));
        } catch (error) {
          // The preview does not start. Nothing else would stop workerd, and only `close()`
          // takes away what Vite has added to the process for this server, such as its listener
          // for SIGTERM.
          void started.stop();
          closePreview(server);
          throw error;
        }
      };
    },
    async closePreviewServer() {
      await workerd?.stop();
    },
  };
}
