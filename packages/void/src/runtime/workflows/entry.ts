import type {
  WorkflowEntrypoint,
  WorkflowEvent,
  WorkflowStep,
  WorkflowStepConfig,
  WorkflowStepContext,
  WorkflowStepRollbackOptions,
} from 'cloudflare:workers';
import { withRuntimeEnv } from '../env/runtime.ts';
import type { RuntimeEnv } from '../env/runtime.ts';

type StepCallback<T> = (context: WorkflowStepContext) => Promise<T>;

// Workflows invokes these callbacks over RPC. Each invocation needs its own
// request scope: a D1 session belongs to the step attempt that opened it.
function scopedStep(step: WorkflowStep, env: RuntimeEnv): WorkflowStep {
  function scoped<Input, Output>(callback: (input: Input) => Output) {
    return typeof callback === 'function'
      ? (input: Input) => withRuntimeEnv(env, () => callback(input))
      : callback;
  }

  function scopedConfig(config: WorkflowStepConfig) {
    const retries = config?.retries;
    return typeof retries?.delay === 'function'
      ? { ...config, retries: { ...retries, delay: scoped(retries.delay) } }
      : config;
  }

  function scopedRollback<T>(options?: WorkflowStepRollbackOptions<T>) {
    return typeof options?.rollback === 'function'
      ? {
          ...options,
          rollback: scoped(options.rollback),
          ...(options.rollbackConfig && { rollbackConfig: scopedConfig(options.rollbackConfig) }),
        }
      : options;
  }

  function runStep<T extends Rpc.Serializable<T>>(
    name: string,
    configOrCallback: WorkflowStepConfig | StepCallback<T>,
    callbackOrRollback?: StepCallback<T> | WorkflowStepRollbackOptions<T>,
    rollback?: WorkflowStepRollbackOptions<T>,
  ) {
    if (typeof configOrCallback === 'function') {
      return step.do(
        name,
        scoped(configOrCallback),
        scopedRollback(callbackOrRollback as WorkflowStepRollbackOptions<T> | undefined),
      );
    }
    return step.do(
      name,
      scopedConfig(configOrCallback),
      scoped(callbackOrRollback as StepCallback<T>),
      scopedRollback(rollback),
    );
  }

  return {
    // The overloads narrow the callback context from retries.delay. The engine
    // supplies that context unchanged to each callback.
    do: runStep as WorkflowStep['do'],
    sleep: (name, duration) => step.sleep(name, duration),
    sleepUntil: (name, timestamp) => step.sleepUntil(name, timestamp),
    waitForEvent: (name, options) => step.waitForEvent(name, options),
  };
}

type Entrypoint = new (
  ctx: ExecutionContext,
  env: RuntimeEnv,
) => WorkflowEntrypoint<RuntimeEnv, unknown>;

/** Create the class exported by the generated Worker for either Workflow definition form. */
export function createWorkflowEntrypoint(
  Workflow: Entrypoint,
  options: {
    isrDeploymentId?: string;
    validateEnv?: (env: RuntimeEnv) => Promise<void>;
    remoteEnv?: (env: RuntimeEnv) => RuntimeEnv;
  },
): Entrypoint {
  return class extends Workflow {
    constructor(ctx: ExecutionContext, env: RuntimeEnv) {
      super(ctx, env.__VOID_REMOTE === '1' && options.remoteEnv ? options.remoteEnv(env) : env);
    }

    override async run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep) {
      const env = this.env;
      if (options.isrDeploymentId !== undefined) {
        env.__VOID_ISR_DEPLOYMENT_ID ??= options.isrDeploymentId;
      }
      if (options.validateEnv) {
        await options.validateEnv(env);
      }
      return withRuntimeEnv(env, () => super.run(event, scopedStep(step, env)));
    }
  };
}
