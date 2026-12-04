/// <reference lib="dom" />

import type { StandardSchemaV1 } from '../standard-schema.ts';
import type { VoidActionError } from './action-result.ts';
import type { FormMethod } from './form-presentation.ts';
import { decodePagePath } from './url.ts';

/** Hints that tell the browser or agent how a tool behaves. */
export type AgentToolAnnotations = {
  /** The tool only reads data, so an agent can call it without asking. */
  readOnlyHint?: boolean;
  /** The tool has effects that are hard to undo, so the agent may ask the user first. */
  consequentialHint?: boolean;
  /** The tool can return content from sources the app does not control. */
  untrustedContentHint?: boolean;
};

export type AgentToolContext = {
  /** Aborted when the agent or the user cancels the call. */
  readonly signal: AbortSignal;
};

/** An MCP tool result. `execute` may return one to control exactly what the agent receives. */
export type AgentToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/** A WebMCP tool that a page offers to agents in the browser. */
export type AgentTool<TInput = Record<string, unknown>> = {
  /** 1 to 128 ASCII letters, digits, `_`, `-` or `.`. */
  name: string;
  title?: string;
  /** What the tool does for the user, and when an agent should use it. */
  description: string;
  /**
   * A Standard Schema that validates each call. A schema that implements Standard JSON
   * Schema also describes the tool's parameters to the agent.
   */
  input?: StandardSchemaV1<unknown, TInput>;
  /** A JSON Schema describing the parameters, when `input` cannot describe them. */
  inputSchema?: Record<string, unknown>;
  annotations?: AgentToolAnnotations;
  /** Whether a call can run now. A disabled tool stays registered and rejects calls. */
  enabled?: boolean | (() => boolean);
  /**
   * Runs a call. A string is sent as text and other values as JSON; an `AgentToolResult` is sent
   * as it is. An error thrown here reaches the agent as an error result with its message.
   */
  execute(input: TInput, context: AgentToolContext): unknown;
};

/** Options for the WebMCP tool that `useForm()` offers with `tool`. */
export type FormToolOptions = {
  /** 1 to 128 ASCII letters, digits, `_`, `-` or `.`. */
  name: string;
  title?: string;
  /** What submitting the form does for the user, and when an agent should do it. */
  description: string;
  /** The method the form submits with. Defaults to `"post"`. */
  method?: FormMethod;
  /** A Standard Schema that validates the form's values before they are filled in. */
  input?: StandardSchemaV1;
  /** A JSON Schema describing the fields, when the defaults and `input` cannot. */
  inputSchema?: Record<string, unknown>;
  annotations?: AgentToolAnnotations;
  /** Fill in the form without submitting it, so the user reviews and submits it. */
  confirm?: boolean;
  /** Whether a call can run now. A disabled tool stays registered and rejects calls. */
  enabled?: boolean | (() => boolean);
};

/** How a form submission started by an agent ended. */
export type FormToolOutcome =
  | { status: 'success' }
  | { status: 'invalid'; errors: Record<string, string> }
  | { status: 'error'; error: VoidActionError }
  | { status: 'cancelled' };

/** The parts of an adapter's `useForm()` that its form tool drives. */
export type FormToolHost = {
  isPending(): boolean;
  values(): Record<string, unknown>;
  fill(values: Record<string, unknown>): void;
  submit(method: FormMethod): Promise<FormToolOutcome>;
};

/** A page the `navigate` tool can open. `path` uses `[param]` for each route param. */
export type NavigateToolPage = { path: string; title?: string };

/** The subset of JSON Schema that form tools infer from their defaults. */
type InferredJsonSchema = {
  type?: 'string' | 'number' | 'boolean' | 'array' | 'object';
  items?: InferredJsonSchema;
  properties?: Record<string, InferredJsonSchema>;
  additionalProperties?: boolean;
};

type ModelContextTool = {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations?: AgentToolAnnotations;
  execute(input: unknown, options: AgentToolContext): Promise<AgentToolResult>;
};

type ModelContext = {
  registerTool(tool: ModelContextTool, options: { signal: AbortSignal }): unknown;
};

type Registration = { tool: ModelContextTool; controller: AbortController | null };

const TOOL_NAME = /^[\w.-]{1,128}$/;

/** Registrations by name. The last one registered is the one the browser has. */
const registrations = new Map<string, Array<Registration>>();

/** Define a tool for `useAgentTool()`, inferring its input type from `input`. */
export function defineAgentTool<TInput = Record<string, unknown>>(
  tool: AgentTool<TInput>,
): AgentTool<TInput> {
  assertToolName(tool.name);
  return tool;
}

function assertToolName(name: string): void {
  if (!TOOL_NAME.test(name)) {
    throw new TypeError(
      `Invalid agent tool name "${name}". Use 1 to 128 ASCII letters, digits, "_", "-" or ".".`,
    );
  }
}

function getModelContext(): ModelContext | undefined {
  if (typeof document === 'undefined') {
    return undefined;
  }
  const context: unknown = (document as { modelContext?: unknown }).modelContext;
  if (
    typeof context === 'object' &&
    context !== null &&
    typeof (context as Partial<ModelContext>).registerTool === 'function'
  ) {
    return context as ModelContext;
  }
  return undefined;
}

/** Whether the browser offers WebMCP tools to agents. */
export function isWebMcpSupported(): boolean {
  return getModelContext() !== undefined;
}

function activate(context: ModelContext, registration: Registration): void {
  const controller = new AbortController();
  registration.controller = controller;
  void new Promise((resolve) => {
    resolve(context.registerTool(registration.tool, { signal: controller.signal }));
  }).catch((error: unknown) => {
    if (!controller.signal.aborted) {
      console.error(`[void] Could not register the agent tool "${registration.tool.name}".`, error);
    }
  });
}

function deactivate(registration: Registration | undefined): void {
  registration?.controller?.abort();
  if (registration) {
    registration.controller = null;
  }
}

/**
 * Offer a tool to agents until the returned function is called. Does nothing in browsers
 * without WebMCP. When two tools share a name, the newer one is offered until it is removed.
 */
export function registerAgentTool<TInput>(tool: AgentTool<TInput>): () => void {
  assertToolName(tool.name);
  const context = getModelContext();
  if (!context) {
    return () => {};
  }
  const registration: Registration = { tool: toModelContextTool(tool), controller: null };
  let stack = registrations.get(tool.name);
  if (!stack) {
    stack = [];
    registrations.set(tool.name, stack);
  }
  deactivate(stack.at(-1));
  stack.push(registration);
  activate(context, registration);

  let removed = false;
  return () => {
    if (removed) {
      return;
    }
    removed = true;
    const current = registrations.get(tool.name);
    const index = current?.indexOf(registration) ?? -1;
    if (!current || index === -1) {
      return;
    }
    const wasActive = index === current.length - 1;
    current.splice(index, 1);
    deactivate(registration);
    const next = current.at(-1);
    if (wasActive && next) {
      activate(context, next);
    }
    if (current.length === 0) {
      registrations.delete(tool.name);
    }
  };
}

function isEnabled(enabled: AgentTool['enabled']): boolean {
  return typeof enabled === 'function' ? enabled() : enabled !== false;
}

function toModelContextTool<TInput>(tool: AgentTool<TInput>): ModelContextTool {
  const inputSchema = resolveInputSchema(tool.input, tool.inputSchema);
  return {
    name: tool.name,
    ...(tool.title === undefined ? {} : { title: tool.title }),
    description: tool.description,
    ...(inputSchema ? { inputSchema } : {}),
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
    async execute(rawInput, { signal }) {
      try {
        if (!isEnabled(tool.enabled)) {
          throw new Error(`The tool "${tool.name}" is not available right now.`);
        }
        const input = isRecord(rawInput) ? rawInput : {};
        const value = tool.input ? await parseInput(tool.input, input) : (input as TInput);
        return toToolResult(await tool.execute(value, { signal }));
      } catch (error) {
        // Browsers report a rejected call without its message, so send the message as a result.
        if (signal.aborted) {
          throw error;
        }
        return textResult(errorMessage(error), true);
      }
    },
  };
}

function textResult(text: string, isError = false): AgentToolResult {
  return isError
    ? { content: [{ type: 'text', text }], isError }
    : { content: [{ type: 'text', text }] };
}

function isToolResult(value: unknown): value is AgentToolResult {
  return isRecord(value) && Array.isArray(value.content);
}

function toToolResult(value: unknown): AgentToolResult {
  if (isToolResult(value)) {
    return value;
  }
  if (value === undefined || value === null) {
    return textResult('Done.');
  }
  return textResult(typeof value === 'string' ? value : JSON.stringify(value));
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return typeof error === 'string' ? error : 'The tool failed.';
}

type StandardJsonSchemaProps = {
  jsonSchema?: { input?: (options: { target: string }) => Record<string, unknown> };
};

/** The tool's JSON Schema: `inputSchema`, else the one `input` describes through Standard JSON Schema. */
export function resolveInputSchema(
  input: StandardSchemaV1<unknown, unknown> | undefined,
  inputSchema: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (inputSchema) {
    return inputSchema;
  }
  const convert = (input?.['~standard'] as StandardJsonSchemaProps | undefined)?.jsonSchema?.input;
  if (typeof convert !== 'function') {
    return undefined;
  }
  try {
    const { $schema: _dialect, ...schema } = convert({ target: 'draft-2020-12' });
    return schema;
  } catch {
    return undefined;
  }
}

async function parseInput<TOutput>(
  schema: StandardSchemaV1<unknown, TOutput>,
  value: unknown,
): Promise<TOutput> {
  const result = await schema['~standard'].validate(value);
  if (result.issues) {
    throw new Error(`The input is invalid. ${formatIssues(result.issues)}`);
  }
  return result.value;
}

function formatIssues(issues: ReadonlyArray<StandardSchemaV1.Issue>): string {
  return issues
    .map((issue) => {
      const path = issue.path
        ?.map((segment) => String(typeof segment === 'object' ? segment.key : segment))
        .join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFileValue(value: unknown): boolean {
  return (
    (typeof Blob !== 'undefined' && value instanceof Blob) ||
    (typeof FileList !== 'undefined' && value instanceof FileList)
  );
}

function inferValueSchema(value: unknown): InferredJsonSchema {
  if (typeof value === 'string') {
    return { type: 'string' };
  }
  if (typeof value === 'number') {
    return { type: 'number' };
  }
  if (typeof value === 'boolean') {
    return { type: 'boolean' };
  }
  if (Array.isArray(value)) {
    return value.length > 0
      ? { type: 'array', items: inferValueSchema(value[0]) }
      : { type: 'array' };
  }
  if (isRecord(value)) {
    return { type: 'object' };
  }
  return {};
}

/** Form fields an agent can fill in: every default except files, which agents cannot send. */
function formToolFields(defaults: Record<string, unknown>): Array<string> {
  return Object.keys(defaults).filter((field) => !isFileValue(defaults[field]));
}

function inferFormInputSchema(
  defaults: Record<string, unknown>,
  fields: ReadonlyArray<string>,
): InferredJsonSchema {
  const properties: Record<string, InferredJsonSchema> = {};
  for (const field of fields) {
    properties[field] = inferValueSchema(defaults[field]);
  }
  return { type: 'object', properties, additionalProperties: false };
}

function currentPath(): string {
  return typeof window === 'undefined' ? '/' : window.location.pathname + window.location.search;
}

/**
 * The tool `useForm()` offers with `tool`. A call fills in the form, so the user sees the
 * values, then submits it like the user would, unless `confirm` is set.
 */
export function createFormAgentTool(
  options: FormToolOptions,
  defaults: Record<string, unknown>,
  host: FormToolHost,
): AgentTool {
  const fields = formToolFields(defaults);
  return {
    name: options.name,
    ...(options.title === undefined ? {} : { title: options.title }),
    description: options.description,
    inputSchema:
      resolveInputSchema(options.input, options.inputSchema) ??
      inferFormInputSchema(defaults, fields),
    ...(options.annotations ? { annotations: options.annotations } : {}),
    ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
    async execute(values, { signal }) {
      if (host.isPending()) {
        throw new Error('The form is already being submitted. Wait for it to finish.');
      }
      for (const field of Object.keys(values)) {
        if (!fields.includes(field)) {
          throw new Error(
            `The form has no field "${field}". Its fields are: ${fields.join(', ') || 'none'}.`,
          );
        }
      }
      if (options.input) {
        await parseInput(options.input, { ...host.values(), ...values });
      }
      signal.throwIfAborted();
      host.fill(values);
      if (options.confirm) {
        return {
          status: 'requires_user_action',
          message: 'The form is filled in. Ask the user to review and submit it.',
        };
      }
      const outcome = await host.submit(options.method ?? 'post');
      switch (outcome.status) {
        case 'success':
          return { status: 'submitted', url: currentPath() };
        case 'invalid':
          throw new Error(
            `The form was not submitted. ${Object.entries(outcome.errors)
              .map(([field, message]) => `${field}: ${message}`)
              .join('; ')}`,
          );
        case 'error':
          throw new Error(outcome.error.message);
        case 'cancelled':
          throw new Error('The submission was cancelled.');
      }
    },
  };
}

/** Offer a form's tool while it is mounted. Adapters call this from their mount hooks. */
export function registerFormAgentTool(
  options: FormToolOptions,
  defaults: Record<string, unknown>,
  host: FormToolHost,
): () => void {
  return registerAgentTool(createFormAgentTool(options, defaults, host));
}

/**
 * Offer a `navigate` tool that opens one of the app's pages. Generated client entries call this
 * when the adapter's `webmcp.navigate` option is set.
 */
export function registerNavigateTool(
  router: { visit(url: string): Promise<unknown> },
  matchRoute: (path: string) => string | null,
  pages: ReadonlyArray<NavigateToolPage>,
): () => void {
  const list = pages
    .map((page) => (page.title ? `${page.path} (${page.title})` : page.path))
    .join(', ');
  return registerAgentTool<{ path?: unknown }>({
    name: 'navigate',
    description:
      'Open a page of this app. Use when the user wants something on a page that is not open. Each page offers its own tools.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: `The page path, optionally with a query string. Replace each [param] with a value. Pages: ${list}`,
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async execute(input) {
      const path = typeof input.path === 'string' ? input.path.trim() : '';
      const url =
        path.startsWith('/') && !path.startsWith('//') ? new URL(path, location.origin) : null;
      if (
        !url ||
        url.origin !== location.origin ||
        matchRoute(decodePagePath(url.pathname)) === null
      ) {
        throw new Error(`No page matches "${path}". Pages: ${list}`);
      }
      await router.visit(url.pathname + url.search + url.hash);
      return { url: currentPath(), title: document.title };
    },
  });
}
