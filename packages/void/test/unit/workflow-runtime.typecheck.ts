import { WorkflowEntrypoint } from 'cloudflare:workers';
import { defineWorkflow, defineWorkflowEntrypoint } from '../../src/runtime/workflows/index.ts';
import type {
  NativeWorkflowParams,
  WorkflowBinding,
  WorkflowEvent,
} from '../../src/runtime/workflows/index.ts';
import type { StandardSchemaV1 } from '../../src/standard-schema.ts';

declare const binding: Workflow;

const required = defineWorkflow<{ userId: string }>({ async run() {} });
void required.create({ params: { userId: 'user' } });
void required.create(binding, { params: { userId: 'user' } });
void required.createBatch([{ params: { userId: 'user' } }]);
void required.createBatch(binding, [{ params: { userId: 'user' } }]);

// @ts-expect-error The handler expects a userId.
void required.create();
// @ts-expect-error Options without params are incomplete.
void required.create({ id: 'instance' });
// @ts-expect-error An explicit binding does not make params optional.
void required.create(binding);
// @ts-expect-error Each batch entry needs a payload.
void required.createBatch([{}]);
// @ts-expect-error Each explicit-binding batch entry needs a payload.
void required.createBatch(binding, [{ id: 'instance' }]);

const optional = defineWorkflow<{ userId: string } | undefined>({ async run() {} });
void optional.create();
void optional.create(binding);
void optional.createBatch([{}]);

const noParams = defineWorkflow({ async run() {} });
void noParams.create();
void noParams.createBatch(binding, [{ id: 'instance' }]);

interface WorkflowEnv {
  MAILER: string;
}

const envWorkflow = defineWorkflow<{ id: number }, WorkflowEnv>({
  async run(_event, _step, { env }) {
    env.MAILER.toUpperCase();
  },
});
declare const workerEnv: WorkflowEnv, ctx: ExecutionContext;
new envWorkflow.class(ctx, workerEnv);
declare const wrongBinding: Workflow<{ name: string }>;
declare const narrowerBinding: Workflow<{ id: number; recipient: string }>;
// @ts-expect-error The definition cannot supply the recipient required by this binding.
void envWorkflow.create(narrowerBinding, { params: { id: 1 } });
// @ts-expect-error The batch also sends only the definition's payload.
void envWorkflow.createBatch(narrowerBinding, [{ params: { id: 1 } }]);
declare const broaderBinding: Workflow<{ id: number | string }>;
void envWorkflow.create(broaderBinding, { params: { id: 1 } });
declare const oneOfTwoBindings: typeof broaderBinding | typeof narrowerBinding;
// @ts-expect-error The receiver could be the binding requiring a recipient.
void envWorkflow.create(oneOfTwoBindings, { params: { id: 1 } });
// @ts-expect-error This binding can't receive the declared payload.
void envWorkflow.create(wrongBinding, { params: { id: 1 } });
// @ts-expect-error Batch options must agree with the supplied binding.
void envWorkflow.createBatch(wrongBinding, [{ params: { id: 1 } }]);

const converted = defineWorkflow({
  params: {} as StandardSchemaV1<string, { id: number }>,
  async run(event) {
    event.payload.id.toFixed();
  },
});
declare const convertedBinding: Workflow<{ id: number }>;
void converted.create(convertedBinding, { params: '1' });
// @ts-expect-error The schema's output is missing recipient.
void converted.create(narrowerBinding, { params: '1' });
declare const stringBinding: Workflow<string>;
// @ts-expect-error The binding receives the parsed object.
void converted.create(stringBinding, { params: '1' });

defineWorkflow<{ userId: string } | undefined>({
  async run(event) {
    if (event.payload) {
      // @ts-expect-error Cloudflare uses an empty object when the caller omits params.
      event.payload.userId.toUpperCase();
    }
    event.payload.userId?.toUpperCase();
  },
});

defineWorkflow({
  params: {} as StandardSchemaV1<string | undefined, { id: number } | undefined>,
  async run(event) {
    // @ts-expect-error Undefined schema outputs arrive as an empty object.
    event.payload.id.toFixed();
    event.payload.id?.toFixed();
  },
});

const narrowHandler = async (_event: WorkflowEvent<{ id: number } | undefined>) => {};
// @ts-expect-error This handler cannot receive the empty object produced by omitted params.
defineWorkflow<{ id: number } | undefined>({ run: narrowHandler });
// @ts-expect-error This annotation excludes Cloudflare's empty payload.
defineWorkflow({ run: narrowHandler });

const inferred = defineWorkflow({ async run(_event: WorkflowEvent<{ id: number }>) {} });
// @ts-expect-error The event annotation must still require params.
void inferred.create();
// @ts-expect-error The event annotation determines the id type.
void inferred.create({ params: { id: 'x' } });

class OptionalNative extends WorkflowEntrypoint<WorkflowEnv, { id: number } | undefined> {
  override async run(_event: WorkflowEvent<{ id: number } | undefined>) {}
}
const native = defineWorkflowEntrypoint({ class: OptionalNative });
declare const nativeBinding: WorkflowBinding<NativeWorkflowParams<typeof OptionalNative>>;
void native.create({ params: { id: 1 } });
void native.create(nativeBinding, { params: { id: 1 } });
void native.createBatch(nativeBinding, [{ params: { id: 1 } }]);
// @ts-expect-error This native Workflow does not supply the recipient required by the receiver.
void native.create(narrowerBinding, { params: { id: 1 } });
// @ts-expect-error Each instance would be missing the receiver's required recipient.
void native.createBatch(narrowerBinding, [{ params: { id: 1 } }]);
// @ts-expect-error The generated binding also requires params.
void native.create(nativeBinding);
// @ts-expect-error This native class can't receive the empty object used for omitted params.
void native.create();
// @ts-expect-error Passing undefined would deliver an empty object.
void native.create({ params: undefined });

class AcceptsEmpty extends WorkflowEntrypoint<WorkflowEnv, { id?: number }> {
  override async run(_event: WorkflowEvent<{ id?: number }>) {}
}
void defineWorkflowEntrypoint({ class: AcceptsEmpty }).create();

class VoidNative extends WorkflowEntrypoint<WorkflowEnv, void> {
  override async run(_event: WorkflowEvent<void>) {}
}
const voidNative = defineWorkflowEntrypoint({ class: VoidNative });
// @ts-expect-error This native class expects void but the engine delivers an empty object.
void voidNative.create();

const noPayload = defineWorkflow<void>({
  async run(event) {
    const empty: Record<string, undefined> = event.payload;
    return empty;
  },
});
void noPayload.create();
