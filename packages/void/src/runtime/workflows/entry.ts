import type {
  WorkflowEvent,
  WorkflowStep,
  WorkflowStepConfig,
  WorkflowStepContext,
  WorkflowStepRollbackOptions,
} from 'cloudflare:workers';
import { withRuntimeEnv } from '../env/runtime.ts';
import type { RuntimeEnv } from '../env/runtime.ts';
import type { WaitUntilHost } from '../request-scope.ts';
import type { WorkflowClass } from './index.ts';

type StepCallback<T> = (context: WorkflowStepContext) => Promise<T>;

// Workflows invokes these callbacks over RPC. Each invocation needs its own
// request scope: a D1 session belongs to the step attempt that opened it. The Workflow's own
// `ctx` keeps their `waitUntil()` work alive.
function scopedStep(step: WorkflowStep, env: RuntimeEnv, host: WaitUntilHost): WorkflowStep {
  function scoped<Input, Output>(callback: (input: Input) => Output | Promise<Output>) {
    return typeof callback === 'function'
      ? // Await inside the request: a step can return a query, which runs once it's awaited.
        (input: Input) => withRuntimeEnv(env, async (): Promise<Output> => callback(input), host)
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

/** Create the class exported by the generated Worker for either Workflow definition form. */
export function createWorkflowEntrypoint(
  Workflow: WorkflowClass<unknown, RuntimeEnv>,
  options: {
    isrDeploymentId?: (env: RuntimeEnv) => string;
    validateEnv?: (env: RuntimeEnv) => Promise<void>;
    remoteEnv?: (env: RuntimeEnv) => RuntimeEnv;
  },
): WorkflowClass<unknown, RuntimeEnv> {
  return class extends Workflow {
    constructor(ctx: ExecutionContext, env: RuntimeEnv) {
      super(ctx, env.__VOID_REMOTE === '1' && options.remoteEnv ? options.remoteEnv(env) : env);
    }

    override async run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep) {
      const env = this.env;
      if (options.isrDeploymentId !== undefined) {
        env.__VOID_ISR_DEPLOYMENT_ID ??= options.isrDeploymentId(env);
      }
      if (options.validateEnv) {
        await options.validateEnv(env);
      }
      return withRuntimeEnv(env, () => super.run(event, scopedStep(step, env, this.ctx)), this.ctx);
    }
  };
}
