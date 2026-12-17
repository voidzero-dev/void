import { WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { isWorkflowName } from '../../shared/resource-name.ts';
import { flattenIssues } from '../../standard-schema.ts';
import type { StandardSchemaV1 } from '../../standard-schema.ts';
import type { CloudBindings } from '../env/bindings.ts';
import { getRuntimeEnv, withRuntimeEnv } from '../env/runtime.ts';
import { createResourceBinding } from '../resource-binding.ts';

export type { WorkflowEvent, WorkflowStep };

// Inferring a binding needs the event parameter. Inspecting the return type here would
// make a class that starts its own Workflow depend on its own inferred result.
type NativeWorkflowClass = new (...args: Array<never>) => Rpc.WorkflowEntrypointBranded & {
  run(...args: Array<never>): void;
};

/** Params type of a native class, read from its `run(event)` annotation. */
export type NativeWorkflowParams<TClass extends NativeWorkflowClass> = Parameters<
  InstanceType<TClass>['run']
>[0] extends { payload: infer TParams }
  ? TParams
  : unknown;

/** Context passed to a `defineWorkflow()` run function next to the event and step. */
export type WorkflowContext<TEnv = CloudBindings> = {
  readonly env: TEnv;
  readonly ctx: ExecutionContext;
};

/** Options for starting one Workflow instance. */
export type WorkflowCreateOptions<TParams> = Omit<WorkflowInstanceCreateOptions, 'params'> &
  (undefined extends TParams ? { params?: TParams | undefined } : { params: TParams });

type WorkflowCreateArguments<TParams> = undefined extends TParams
  ? [options?: WorkflowCreateOptions<TParams>]
  : [options: WorkflowCreateOptions<TParams>];

/** Start instances with shared params or give each instance its own options. */
export type WorkflowBatchOptions<TParams> = WorkflowBatchCreateOptions<TParams> &
  (undefined extends TParams
    ? unknown
    : { count: number; params: TParams } | { instances: Array<WorkflowCreateOptions<TParams>> });

/** Native binding for a local Workflow. Omitted params are delivered as an empty object. */
export type WorkflowBinding<TParams> =
  Record<string, never> extends TParams
    ? Workflow<NativeWorkflowInput<TParams>>
    : Omit<Workflow<TParams>, 'create' | 'createBatch'> & {
        create(options: WorkflowCreateOptions<Exclude<TParams, void>>): Promise<WorkflowInstance>;
        createBatch(
          options: WorkflowBatchOptions<Exclude<TParams, void>>,
        ): Promise<WorkflowBatchCreateResult>;
        /** @deprecated Use the object form to receive per-instance errors. */
        createBatch(
          instances: Array<WorkflowCreateOptions<Exclude<TParams, void>>>,
        ): Promise<Array<WorkflowInstance>>;
      };

// Cloudflare delivers an empty object when an instance starts without params.
type WorkflowPayload<TParams> =
  | Exclude<TParams, void>
  | (undefined extends TParams ? Record<string, undefined> : never);

// Workflow.create is a method, so its parameter is bivariant. Compare the
// delivered payload directly with what the concrete binding accepts.
type AcceptsPayload<TBinding extends Workflow, TPayload> = TBinding extends Workflow
  ? [TPayload] extends [NonNullable<Parameters<TBinding['create']>[0]>['params']]
    ? true
    : false
  : never;

type CompatibleBinding<TBinding extends Workflow, TPayload> = TBinding &
  (false extends AcceptsPayload<TBinding, TPayload> ? never : unknown);

export type WorkflowApi<TClass, TParams, TBindingParams = TParams> = {
  class: TClass;
  /** @internal Called by Void's generated Worker entry. */
  __bind(bindingName: string, resourceName?: string): void;
  /** Start an instance with the input that Cloudflare delivers to the entrypoint. */
  create(...args: WorkflowCreateArguments<TParams>): Promise<WorkflowInstance>;
  create<TBinding extends Workflow>(
    binding: CompatibleBinding<TBinding, TBindingParams>,
    ...args: WorkflowCreateArguments<TParams>
  ): Promise<WorkflowInstance>;
  /** Start up to 100 instances and receive per-instance creation errors. */
  createBatch(options: WorkflowBatchOptions<TParams>): Promise<WorkflowBatchCreateResult>;
  createBatch<TBinding extends Workflow>(
    binding: CompatibleBinding<TBinding, TBindingParams>,
    options: WorkflowBatchOptions<TParams>,
  ): Promise<WorkflowBatchCreateResult>;
  /** Get a handle to an existing instance. */
  get(id: string): Promise<WorkflowInstance>;
  get(binding: Workflow<TBindingParams>, id: string): Promise<WorkflowInstance>;
};

type WorkflowCallback<TParams, TEnv, TResult> = (
  event: Readonly<WorkflowEvent<TParams>>,
  step: WorkflowStep,
  context: WorkflowContext<TEnv>,
) => TResult;

export type WorkflowRun<TParams, TEnv = CloudBindings> = WorkflowCallback<
  TParams,
  TEnv,
  Promise<unknown>
>;

export type WorkflowClass<TParams, TEnv = CloudBindings> = new (
  ctx: ExecutionContext,
  env: TEnv,
) => WorkflowEntrypoint<TEnv, TParams>;

/** An instance fails with this error when its input does not match the params schema. */
export class WorkflowParamsError extends Error {
  readonly issues: ReadonlyArray<{ message: string; path?: string }>;

  constructor(issues: ReadonlyArray<StandardSchemaV1.Issue>) {
    const flattened = flattenIssues(issues);
    super(
      `workflows: invalid params: ${flattened
        .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
        .join('; ')}`,
    );
    this.name = 'WorkflowParamsError';
    this.issues = flattened;
  }
}

function isWorkflowBinding<T>(value: Workflow | T): value is Workflow {
  const binding = value as Partial<Workflow> | undefined;
  return (
    typeof value === 'object' &&
    typeof binding?.create === 'function' &&
    typeof binding.get === 'function'
  );
}

function createWorkflowApi<TClass, TParams, TBindingParams = TParams>(
  definitionName: string | undefined,
  workflowClass: TClass,
): WorkflowApi<TClass, TParams, TBindingParams> {
  if (definitionName !== undefined && !isWorkflowName(definitionName)) {
    throw new Error('workflows: name must contain a letter or digit.');
  }
  const binding = createResourceBinding<Workflow>(
    { name: definitionName },
    'workflows',
    'the workflow definition',
  );

  return {
    class: workflowClass,
    __bind: binding.bind,
    async create(
      bindingOrOptions?: Workflow | WorkflowCreateOptions<TParams>,
      maybeOptions?: WorkflowCreateOptions<TParams>,
    ) {
      const explicit = isWorkflowBinding(bindingOrOptions);
      const target = explicit ? bindingOrOptions : binding.get();
      const options = explicit ? maybeOptions : bindingOrOptions;
      return target.create(options);
    },
    async createBatch(
      bindingOrOptions: Workflow | WorkflowBatchOptions<TParams>,
      maybeOptions?: WorkflowBatchOptions<TParams>,
    ) {
      const explicit = isWorkflowBinding(bindingOrOptions);
      const target = explicit ? bindingOrOptions : binding.get();
      const options = explicit ? maybeOptions : bindingOrOptions;
      if (!options || Array.isArray(options)) {
        throw new TypeError('workflows: createBatch() expects { instances } or { count, params }.');
      }
      return target.createBatch(options);
    },
    get(bindingOrId: Workflow | string, maybeId?: string) {
      if (typeof bindingOrId === 'string') {
        return binding.get().get(bindingOrId);
      }
      if (maybeId === undefined) {
        throw new Error('workflows: get(binding, id) requires an instance id.');
      }
      return bindingOrId.get(maybeId);
    },
  };
}

type WorkflowDefinitionBase = { name?: string | undefined };

// TypeScript must be able to resolve the binding before checking a step that starts its own
// Workflow. The callback result is forwarded by the entrypoint and never inferred by the API.
// oxlint-disable-next-line typescript/no-explicit-any -- An unconstrained contextual return prevents recursive inference.
type DefinitionRun<TParams, TEnv> = WorkflowCallback<TParams, TEnv, any>;

type DefinedWorkflow<Wire, Params, Env> = WorkflowApi<WorkflowClass<Wire, Env>, Params, Wire>;

/**
 * Define a Workflow from a run function. Void generates the Cloudflare
 * `WorkflowEntrypoint` class. Default-export the result from a file in `workflows/`.
 */
export function defineWorkflow<TSchema extends StandardSchemaV1, TEnv = CloudBindings>(
  definition: WorkflowDefinitionBase & {
    /** Parse the incoming payload before invoking the application callback. */
    params: TSchema;
    run: DefinitionRun<StandardSchemaV1.InferOutput<TSchema>, TEnv>;
  },
): DefinedWorkflow<
  Exclude<StandardSchemaV1.InferInput<TSchema>, void>,
  NativeWorkflowInput<StandardSchemaV1.InferInput<TSchema>>,
  TEnv
>;
export function defineWorkflow<TParams = unknown, TEnv = CloudBindings>(
  definition: WorkflowDefinitionBase & {
    params?: undefined;
    run: DefinitionRun<WorkflowPayload<TParams>, TEnv>;
  },
): DefinedWorkflow<WorkflowPayload<TParams>, TParams, TEnv>;
export function defineWorkflow(
  definition: WorkflowDefinitionBase & {
    params?: StandardSchemaV1;
    run(
      this: void,
      event: Omit<WorkflowEvent<unknown>, 'payload'> & { readonly payload: unknown },
      step: WorkflowStep,
      context: WorkflowContext<Record<string, unknown>>,
    ): unknown;
  },
): WorkflowApi<WorkflowClass<unknown, Record<string, unknown>>, unknown> {
  if (typeof definition.run !== 'function') {
    throw new Error('workflows: defineWorkflow() requires a run function.');
  }
  const { params, run } = definition;

  class VoidWorkflow extends WorkflowEntrypoint<Record<string, unknown>, unknown> {
    override async run(
      event: Readonly<WorkflowEvent<unknown>>,
      step: WorkflowStep,
    ): Promise<unknown> {
      return withRuntimeEnv(
        this.env,
        async () => {
          const context = { env: getRuntimeEnv(), ctx: this.ctx };
          if (!params) {
            return run(event, step, context);
          }
          const result = await params['~standard'].validate(event.payload);
          if (result.issues) {
            throw new WorkflowParamsError(result.issues);
          }
          return run({ ...event, payload: result.value }, step, context);
        },
        this.ctx,
      );
    }
  }

  return createWorkflowApi(definition.name, VoidWorkflow);
}

// A native class receives Cloudflare's event as declared in its own run method.
type NativeWorkflowInput<TParams> =
  Record<string, never> extends TParams ? TParams | undefined : Exclude<TParams, void>;

/**
 * Register a native Cloudflare `WorkflowEntrypoint` class without changing it.
 * Default-export the result from a file in `workflows/`.
 */
export function defineWorkflowEntrypoint<TClass extends NativeWorkflowClass>(
  definition: WorkflowDefinitionBase & { class: TClass },
): WorkflowApi<
  TClass,
  NativeWorkflowInput<NativeWorkflowParams<TClass>>,
  Exclude<NativeWorkflowParams<TClass>, void>
> {
  if (!(definition.class?.prototype instanceof WorkflowEntrypoint)) {
    throw new Error(
      'workflows: defineWorkflowEntrypoint() requires a class extending WorkflowEntrypoint.',
    );
  }
  return createWorkflowApi(definition.name, definition.class);
}
