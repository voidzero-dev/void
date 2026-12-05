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
import { constants } from 'node:os';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isRecord } from '@void/deploy-core';
import { join } from 'pathslash';
import type { Connect, Plugin } from 'vite';
import { voidError, voidLog, voidWarn } from './log.ts';
import { envValidationIssues } from './plugin-env-schema.ts';
import { loadLocalEnv } from './shared/env.ts';
import { WORKERD_OUTPUT_DIR, workerdServerEnvVariable } from './workerd-config.ts';

/** How long workerd may take to finish after SIGTERM before it is killed. */
const STOP_TIMEOUT_MS = 5000;

/** The most output of workerd that the error of a failed start repeats. */
const STARTUP_OUTPUT_LIMIT = 16_000;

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
 * is set. workerd gets plain HTTP from the preview, so a request over HTTPS is passed on with
 * `X-Forwarded-Proto: https`, from which the Worker of a workerd build takes the scheme of its
 * URL (`withForwardedProto`). The scheme is the one that the Cloudflare preview gives a Worker:
 * what the request names in `X-Forwarded-Proto`, or else in the `:scheme` of HTTP/2, or else
 * that of the connection.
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

/**
 * True when a request for `url` is one for Vite's proxy: `url` matches one of `contexts`, the
 * keys of `preview.proxy`, as Vite matches them. A key that starts with `^` is a regular
 * expression, and any other key the start of the URL.
 */
export function matchesProxyRule(contexts: ReadonlyArray<string>, url: string): boolean {
  return contexts.some(
    (context) =>
      (context.startsWith('^') && new RegExp(context).test(url)) || url.startsWith(context),
  );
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

/** Variables to add to the environment of workerd, and the server env values without a value. */
type LocalServerEnv = { variables: Record<string, string>; missing: Array<string> };

/**
 * The variables that give workerd the local values of the server env values `keys`. A value
 * comes from where the dev server takes it: the shell, then the `.env` file (`local`). A
 * variable that the shell already sets for workerd wins over both.
 */
export function localServerEnvVariables(
  keys: ReadonlyArray<string>,
  local: Readonly<Record<string, string>>,
  shell: Readonly<Record<string, string | undefined>>,
): LocalServerEnv {
  const variables: Record<string, string> = {};
  const missing: Array<string> = [];
  for (const key of keys) {
    const variable = workerdServerEnvVariable(key);
    if (shell[variable] !== undefined) {
      continue;
    }
    const value = shell[key] ?? local[key];
    if (value === undefined) {
      missing.push(key);
    } else {
      variables[variable] = value;
    }
  }
  return { variables, missing };
}

/** How a process ended, for a message. */
function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  return signal === null ? `exited with code ${code}` : `was ended by ${signal}`;
}

/**
 * Ends this process as `signal` does when nothing listens for it: sends it the signal.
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
  /** Asks workerd to finish with SIGTERM, and kills it when it has not exited in time. */
  stop: () => Promise<void>;
};

/**
 * Start workerd on the build in `.void/workerd/`, as `workerd serve --experimental .void/workerd/`
 * does, on a port that the OS chooses. State stays where that command keeps it. workerd gets the
 * environment of this process and `variables`.
 *
 * Resolves once workerd listens. Rejects with workerd's output when it ends before that. After
 * the start, `onExit` reports an exit that `stop` did not ask for, once workerd's output is shown.
 */
async function startWorkerd(
  root: string,
  variables: Readonly<Record<string, string>>,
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
      env: { ...process.env, ...variables },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Not detached: in Vite's process group, workerd gets every signal sent to the group, so a
      // closed terminal or a kill of the group cannot leave it running. Ctrl-C in a terminal
      // reaches it that way too.
    },
  );
  const agent = new Agent({ keepAlive: false });

  // Output waits until workerd listens: a failed start repeats it in its error instead.
  let started = false;
  let startupOutput: Array<[stream: NodeJS.WriteStream, chunk: Buffer]> = [];
  let startupOutputSize = 0;
  const show = (stream: NodeJS.WriteStream) => (chunk: Buffer) => {
    if (started) {
      stream.write(chunk);
      return;
    }
    startupOutput.push([stream, chunk]);
    startupOutputSize += chunk.length;
    while (startupOutputSize > STARTUP_OUTPUT_LIMIT && startupOutput.length > 1) {
      const [, dropped] = startupOutput.shift() ?? [];
      startupOutputSize -= dropped?.length ?? 0;
    }
  };
  child.stdout?.on('data', show(process.stdout));
  child.stderr?.on('data', show(process.stderr));

  let stopping = false;
  let stopped: Promise<void> | undefined;
  const ended = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
  });
  const running = () => child.exitCode === null && child.signalCode === null;

  const stop = (): Promise<void> => {
    stopped ??= (async () => {
      stopping = true;
      // workerd finishes open requests before it exits, and the preview is going away.
      agent.destroy();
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
      if (process.listenerCount(signal) === 0) {
        endBySignal(signal);
      }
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
      for (const [stream, chunk] of startupOutput) {
        stream.write(chunk);
      }
      startupOutput = [];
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
    // 'close' comes after the last output.
    child.once('close', (code, signal) => {
      removeProcessListeners();
      if (started) {
        if (!stopping) {
          onExit(describeExit(code, signal));
        }
        return;
      }
      if (stopping) {
        reject(new Error(`workerd: the preview stopped before workerd started.`));
        return;
      }
      const output = startupOutput
        .map(([, chunk]) => chunk.toString())
        .join('')
        .trim();
      reject(
        new Error(
          `workerd ${describeExit(code, signal)} before it served ${WORKERD_OUTPUT_DIR}/.${output === '' ? '' : `\n${output}`}`,
        ),
      );
    });
  });
  return { version: workerd.version, port, agent, stop };
}

function badGateway(res: ServerResponse, message: string): void {
  res.statusCode = 502;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.end(`502 Bad Gateway\n\n${message}\n`);
}

/** The name of the function with which Vite answers the rules of `preview.proxy`. */
const VITE_PROXY_MIDDLEWARE = 'viteProxyMiddleware';

/**
 * Adds `handle` to the middleware of the preview server, right behind Vite's proxy: it gets the
 * requests that the proxy passes on, before any other middleware of Vite does. A rule of
 * `preview.proxy` passes a request on when its `bypass` returns a URL, which is then `req.url`.
 *
 * Vite offers a plugin a place ahead of all of its own middleware or behind all of it, and
 * between the proxy and the end are its static files, which would answer from `dist/`. So the
 * proxy is found in the stack, by the name that Vite gives its function. Should a later Vite
 * name it otherwise, `handle` goes to the end, where it still gets what Vite did not answer.
 */
export function useBehindViteProxy(
  stack: Connect.Server['stack'],
  handle: Connect.NextHandleFunction,
): void {
  const proxy = stack.findIndex(
    (layer) => typeof layer.handle === 'function' && layer.handle.name === VITE_PROXY_MIDDLEWARE,
  );
  stack.splice(proxy === -1 ? stack.length : proxy + 1, 0, { route: '', handle });
}

/**
 * Passes a request on to workerd, and workerd's response back as it is sent. The request goes
 * on as it came, unless `path` names another URL for it.
 */
function forwardToWorkerd(getWorkerd: () => RunningWorkerd | undefined) {
  return (
    req: IncomingMessage & { originalUrl?: string },
    res: ServerResponse,
    path = req.originalUrl ?? req.url,
  ): void => {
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

/**
 * Serves `vite preview` of a `target: "workerd"` app with standalone workerd: the build in
 * `.void/workerd/`, as `workerd serve --experimental .void/workerd/` runs it, with its state in
 * `.void/workerd/.wrangler/`. Vite's preview server stays in front, so its options and URLs work
 * as for any app, and passes every request on to workerd, apart from those for a rule of
 * `preview.proxy`. A request that such a rule hands back (`bypass`) goes on to workerd too. With
 * `preview.https` it ends TLS, and names the scheme for the Worker.
 *
 * The build is served as it is. The server env values that it reads come from the shell and the
 * local `.env` file, as in the dev server, through the variables that workerd reads them from.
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
        void server.close().finally(() => process.exit(1));
      });
      workerd = started;
      server.httpServer.once('close', () => void started.stop());
      voidLog(`Serving ${WORKERD_OUTPUT_DIR}/ with workerd ${started.version}.`);
      const forward = forwardToWorkerd(() => workerd);
      const proxied = Object.keys(server.config.preview.proxy ?? {});
      // Ahead of Vite's own middleware, which would serve the client build from `dist/`. Vite's
      // proxy is among it, so a request for a rule of `preview.proxy` goes on to it.
      server.middlewares.use((req, res, next) => {
        if (matchesProxyRule(proxied, req.url ?? '')) {
          next();
        } else {
          forward(req, res);
        }
      });
      if (proxied.length === 0) {
        return;
      }
      // Vite calls the returned function once its own middleware is in place. A rule can hand a
      // request back to the app (`bypass`), under the URL that it returns. The app is workerd,
      // not the files in `dist/`, so workerd gets that request, under that URL.
      return () => {
        useBehindViteProxy(server.middlewares.stack, (req, res) => forward(req, res, req.url));
      };
    },
    async closePreviewServer() {
      await workerd?.stop();
    },
  };
}
