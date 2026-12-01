import { WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { isWorkflowName } from '../../shared/resource-name.ts';
import { flattenIssues } from '../../standard-schema.ts';
import type { StandardSchemaV1 } from '../../standard-schema.ts';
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
export type WorkflowContext<TEnv> = {
  readonly env: TEnv;
  readonly ctx: ExecutionContext;
};

/** Options for starting one Workflow instance. */
export type WorkflowCreateOptions<TParams> = Omit<WorkflowInstanceCreateOptions, 'params'> &
  (undefined extends TParams ? { params?: TParams } : { params: TParams });

type WorkflowCreateArguments<TParams> = undefined extends TParams
  ? [options?: WorkflowCreateOptions<TParams>]
  : [options: WorkflowCreateOptions<TParams>];

/** Native binding for a local Workflow. Omitted params are delivered as an empty object. */
export type WorkflowBinding<TParams> =
  Record<string, never> extends TParams
    ? Workflow<NativeWorkflowInput<TParams>>
    : Omit<Workflow<TParams>, 'create' | 'createBatch'> & {
        create(options: WorkflowCreateOptions<Exclude<TParams, void>>): Promise<WorkflowInstance>;
        createBatch(
          options: WorkflowBatchCreateOptions<TParams> &
            (
              | { count: number; params: Exclude<TParams, void> }
              | { instances: Array<WorkflowCreateOptions<Exclude<TParams, void>>> }
            ),
        ): Promise<WorkflowBatchCreateResult>;
        /** @deprecated Use the object form to receive per-instance errors. */
        createBatch(
          instances: Array<WorkflowCreateOptions<Exclude<TParams, void>>>,
        ): Promise<Array<WorkflowInstance>>;
      };

// Cloudflare delivers an empty object when create() omits params or a schema returns undefined.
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
  /** Start a new instance. Params are validated when the definition has a `params` schema. */
  create(...args: WorkflowCreateArguments<TParams>): Promise<WorkflowInstance>;
  create<TBinding extends Workflow>(
    binding: CompatibleBinding<TBinding, TBindingParams>,
    ...args: WorkflowCreateArguments<TParams>
  ): Promise<WorkflowInstance>;
  /** Start up to 100 instances. Each instance's params are validated first. */
  createBatch(
    instances: ReadonlyArray<WorkflowCreateOptions<TParams>>,
  ): Promise<WorkflowBatchCreateResult>;
  createBatch<TBinding extends Workflow>(
    binding: CompatibleBinding<TBinding, TBindingParams>,
    instances: ReadonlyArray<WorkflowCreateOptions<TParams>>,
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

export type WorkflowRun<TParams, TEnv> = WorkflowCallback<TParams, TEnv, Promise<unknown>>;

export type WorkflowClass<TParams, TEnv = Record<string, unknown>> = new (
  ctx: ExecutionContext,
  env: TEnv,
) => WorkflowEntrypoint<TEnv, TParams>;

/** Error thrown by `create()` and `createBatch()` when params fail the definition's schema. */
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
  schema: StandardSchemaV1 | undefined,
): WorkflowApi<TClass, TParams, TBindingParams> {
  if (definitionName !== undefined && !isWorkflowName(definitionName)) {
    throw new Error('workflows: name must contain a letter or digit.');
  }
  const binding = createResourceBinding<Workflow>(
    { name: definitionName },
    'workflows',
    'the workflow definition',
  );

  async function prepare(
    options: WorkflowInstanceCreateOptions = {},
  ): Promise<WorkflowInstanceCreateOptions> {
    if (!schema) {
      return options;
    }
    const result = await schema['~standard'].validate(options.params);
    if (result.issues) {
      throw new WorkflowParamsError(result.issues);
    }
    return { ...options, params: result.value };
  }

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
      return target.create(schema ? await prepare(options) : options);
    },
    async createBatch(
      bindingOrInstances: Workflow | ReadonlyArray<WorkflowCreateOptions<TParams>>,
      maybeInstances?: ReadonlyArray<WorkflowCreateOptions<TParams>>,
    ) {
      const explicit = isWorkflowBinding(bindingOrInstances);
      const target = explicit ? bindingOrInstances : binding.get();
      const instances = explicit ? (maybeInstances ?? []) : bindingOrInstances;
      const prepared = await Promise.all(Array.from(instances, prepare));
      return target.createBatch({ instances: prepared });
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

type WorkflowDefinitionBase = { name?: string };

// TypeScript must be able to resolve the binding before checking a step that starts its own
// Workflow. The callback result is forwarded by the entrypoint and never inferred by the API.
// oxlint-disable-next-line typescript/no-explicit-any -- An unconstrained contextual return prevents recursive inference.
type DefinitionRun<TParams, TEnv> = WorkflowCallback<WorkflowPayload<TParams>, TEnv, any>;

type DefinedWorkflow<Input, Output, Env> = WorkflowApi<
  WorkflowClass<WorkflowPayload<Output>, Env>,
  Input,
  WorkflowPayload<Output>
>;

/**
 * Define a Workflow from a run function. Void generates the Cloudflare
 * `WorkflowEntrypoint` class. Default-export the result from a file in `workflows/`.
 */
export function defineWorkflow<TSchema extends StandardSchemaV1, TEnv = Record<string, unknown>>(
  definition: WorkflowDefinitionBase & {
    /** Standard Schema that validates params in `create()` and `createBatch()`. */
    params: TSchema;
    run: DefinitionRun<StandardSchemaV1.InferOutput<TSchema>, TEnv>;
  },
): DefinedWorkflow<
  StandardSchemaV1.InferInput<TSchema>,
  StandardSchemaV1.InferOutput<TSchema>,
  TEnv
>;
export function defineWorkflow<TParams = unknown, TEnv = Record<string, unknown>>(
  definition: WorkflowDefinitionBase & {
    params?: undefined;
    run: DefinitionRun<TParams, TEnv>;
  },
): DefinedWorkflow<TParams, TParams, TEnv>;
export function defineWorkflow(
  definition: WorkflowDefinitionBase & {
    params?: StandardSchemaV1;
    run: WorkflowCallback<unknown, Record<string, unknown>, unknown>;
  },
): WorkflowApi<WorkflowClass<unknown>, unknown> {
  if (typeof definition.run !== 'function') {
    throw new Error('workflows: defineWorkflow() requires a run function.');
  }
  const run = definition.run;

  class VoidWorkflow extends WorkflowEntrypoint<Record<string, unknown>, unknown> {
    override async run(
      event: Readonly<WorkflowEvent<unknown>>,
      step: WorkflowStep,
    ): Promise<unknown> {
      return withRuntimeEnv(this.env, () =>
        run(event, step, { env: getRuntimeEnv(), ctx: this.ctx }),
      );
    }
  }

  return createWorkflowApi(definition.name, VoidWorkflow, definition.params);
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
  return createWorkflowApi(definition.name, definition.class, undefined);
}
