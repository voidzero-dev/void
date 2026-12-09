export type AiGatewayRequest = Readonly<{
  provider: string;
  endpoint: string;
  headers: Record<string, string>;
  query: unknown;
}>;

export type AiGateway = Readonly<{
  getUrl(provider?: string): string | Promise<string>;
  run(request: AiGatewayRequest): Promise<Response>;
}>;

export type AiBinding = Readonly<{
  run(
    model: string,
    inputs?: unknown,
    options?: Record<string, unknown>,
    // oxlint-disable-next-line quality/no-unknown-returns -- Workers AI returns provider-specific values or a stream.
  ): Promise<ReadableStream | unknown>;
  gateway(id: string): AiGateway;
  // oxlint-disable-next-line quality/no-unknown-returns -- Workers AI owns the model-list response.
  models(inputs?: unknown): Promise<unknown>;
  // oxlint-disable-next-line quality/no-unknown-returns -- Workers AI owns the format-conversion response.
  toMarkdown(inputs?: unknown, options?: unknown): Promise<unknown>;
}>;

export type ProxyBody = Record<string, unknown>;

/**
 * The Quick Action surface of Cloudflare's `BrowserRun` binding. The proxy
 * forwards validated, already-parsed tenant input, so it calls the binding
 * through this untyped signature instead of the per-action overloads.
 */
export type BrowserRunQuickActions = Readonly<{
  quickAction(action: string, options: unknown): Promise<Response>;
}>;

/**
 * The part of Cloudflare's Images binding the proxy calls with validated,
 * already-parsed tenant input, without the binding's per-option overloads.
 */
export type ImagesTransformer = Readonly<{
  transform(transform: Record<string, unknown>): ImagesTransformer;
  output(options: unknown): Promise<{
    image(): ReadableStream<Uint8Array>;
    contentType(): string;
  }>;
}>;
export type ImagesBinding = Readonly<{
  input(stream: ReadableStream<Uint8Array>, options?: Record<string, unknown>): ImagesTransformer;
  // oxlint-disable-next-line quality/no-unknown-returns -- Images owns the info response.
  info(stream: ReadableStream<Uint8Array>, options?: Record<string, unknown>): Promise<unknown>;
}>;

/**
 * Account-level Cloudflare `send_email` binding.
 *
 * CF returns a result object on success (currently `{ messageId?: string }`);
 * older workerd builds returned nothing. Both are handled at runtime — the
 * proxy reads `result?.messageId` optionally and falls back to `""`.
 */
export type SendEmailBinding = Readonly<{
  send(message: unknown): Promise<{ messageId?: string } | void>;
}>;
export type Env = Readonly<{
  AI: AiBinding;
  /** Account-level Browser Run binding, reached by tenants only through `BrowserRun`. */
  BROWSER?: BrowserRunQuickActions;
  /**
   * Per-project Quick Action rate limits, set in the Worker config to Cloudflare's
   * Workers Paid and Workers Free account rates. A project's published rate picks one.
   */
  BROWSER_RATE_LIMIT?: RateLimit;
  BROWSER_RATE_LIMIT_FREE?: RateLimit;
  /** Account-level Images binding, reached by tenants only through `Images`. */
  IMAGES?: ImagesBinding;
  /** Signed usage events for Browser Run Quick Actions. */
  USAGE_QUEUE?: Queue<unknown>;
  /** The requests dataset, where Browser Run time is reported for usage pages. */
  ANALYTICS?: AnalyticsEngineDataset;
  AI_GATEWAY_ID?: string;
  JWT_SECRET: string;
  EMAIL_SIGNING_SECRET: string;
  ROUTING: KVNamespace;

  CF_ACCOUNT_ID: string;
  CF_API_TOKEN: string;
  API: Fetcher;
  DISPATCH: DispatchNamespace;
  PLATFORM_CAPABILITIES?: string;
  PLATFORM_HEALTH_PROBE_TOKEN?: string;
  PLATFORM_INSTALLATION_ID?: string;
  PLATFORM_TRAFFIC_STATE?: string;
  SEND_EMAIL: SendEmailBinding;

  /**
   * Platform mail zone for this environment — `mail.void.cloud` in
   * production, `mail.voidcloud.dev` in staging. Declared as a `vars`
   * entry in every `wrangler.jsonc` scope (wrangler does not inherit vars
   * into a named env) and mirrored into deployed user workers as the
   * `__VOID_EMAIL_DOMAIN` plain-text binding. Never defaulted in code: see
   * `readSenderDomain` in `email.ts`.
   */
  EMAIL_SENDER_DOMAIN: string;
}>;

export type JwtPayload = Readonly<{
  sub: string;
  aud: 'api' | 'prerender';
  exp: number;
  project?: string;
  build?: string;
  credential?: string;
}>;

export type ProxyEnv = Readonly<{
  Bindings: Env;
  Variables: { projectId: string; body: ProxyBody };
}>;
